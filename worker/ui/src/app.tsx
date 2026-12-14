import { latestUpdatedAt } from "@subboost/server-core/records/latest-updated-at";
import * as React from "react";
import { Activity, LayoutDashboard, Layers, Link2, LoaderCircle, Settings } from "lucide-react";
import { Icon } from "@subboost/ui/components/ui/icon";
import { Button } from "@subboost/ui/components/ui/button";
import { ConfirmDialogHost, confirmDialog } from "@subboost/ui/components/ui/confirm-dialog";
import { useToast } from "@subboost/ui/components/ui/toaster";
import { AppShell, type AppNavItem } from "./components/app-shell";
import { ConfigPanel } from "./components/config-panel";
import { DashboardPanel } from "./components/dashboard-panel";
import { SourcesPanel } from "./components/sources-panel";
import { StatusPanel } from "./components/status-panel";
import { SubscriptionsPanel, type SubscriptionUpdatePatch } from "./components/subscriptions-panel";
import { DemoBanner } from "./components/demo-banner";
import { TokenGate } from "./components/token-gate";
import { clearAdminToken, readAdminToken, writeAdminToken } from "./lib/admin-token";
import {
  createApiClient,
  getApiErrorStatus,
  isRefreshInProgressError,
  isTimeoutError,
} from "./lib/api-client";
import { isAbortError, useLatestRequest } from "./lib/use-latest-request";
import { watchRefreshCompletion } from "./lib/refresh-watch";
import {
  DEFAULT_CONFIG_SECTION,
  formatAppHash,
  isPageId,
  parseAppHash,
  type AppRoute,
  type ConfigSection,
} from "./lib/routes";
import { toSourceInput } from "./lib/source-input";
import type {
  AppState,
  ChainOption,
  ConfigPreview,
  DashboardStats,
  MonitorServersResponse,
  ParseNodesResponse,
  SourceInput,
  SourceNodesResponse,
  SubscriptionNodesResponse,
  SubscriptionMonitorNodesResponse,
  StatusRecord,
  SubscriptionSourceMode,
} from "./lib/types";
import {
  readDismissedVersion,
  resolveUpdateNotice,
  writeDismissedVersion,
  type UpdateCheckResponse,
  type UpdateNotice,
} from "./lib/update-notice";
import { runPageTransition } from "./lib/view-transition";

// 构建期常量（由 vite.config.ts 的 define 注入）。写成模块内的本地常量而
// 不是跨文件导入，正式构建才能把它折叠成 false，进而摇掉演示分支与它的 chunk。
const DEMO_MODE: boolean = __SUBBOOST_DEMO__;

/**
 * 刷新请求单独用更长的超时：服务端预算是 12 分钟，用默认的 20 秒必然假失败。
 * 真超时也不报错，转成轮询 `/api/state` 等这一轮结束（见 `lib/refresh-watch.ts`）。
 */
const REFRESH_REQUEST_TIMEOUT_MS = 120_000;

type SubscriptionResponse = { subscription: AppState["subscriptions"][number] };
/** `PUT /api/sources` 的响应：带回剔除失效绑定后的订阅，管理端据此立即更新卡片 */
type SaveSourcesResponse = {
  sources: AppState["sources"];
  /** 某条订阅读不出来时后端会省略该字段（保存本身已成功），此时沿用当前列表 */
  subscriptions?: AppState["subscriptions"];
};
/** 排序接口只回源列表，不动订阅 */
type SourcesResponse = { sources: AppState["sources"] };
type StatusResponse = { status: StatusRecord };
type ConfigResponse = { config: Record<string, unknown>; configIsDefault: boolean };

function readRouteFromHash(): AppRoute {
  if (typeof window === "undefined") return parseAppHash("");
  return parseAppHash(window.location.hash);
}

/** 「生成配置」有未保存的修改时，离开前先确认 */
function confirmDiscardConfigChanges(): Promise<boolean> {
  return confirmDialog({
    title: "放弃未保存的配置修改？",
    description: "「生成配置」里还有没保存的修改，离开后会丢失。",
    confirmText: "放弃并离开",
    cancelText: "留在本页",
    variant: "warning",
  });
}

/* 客户端所持记录的版本由 `@subboost/server-core/records/latest-updated-at` 计算：
 * 服务端比对时用的是同一个函数，两边各写一份会让冲突检测在口径分叉时静默失效。 */

const NAV_ITEMS: AppNavItem[] = [
  { id: "dashboard", label: "仪表板", icon: <Icon icon={LayoutDashboard} size="md" /> },
  { id: "sources", label: "源管理", icon: <Icon icon={Layers} size="md" /> },
  { id: "subscriptions", label: "订阅链接", icon: <Icon icon={Link2} size="md" /> },
  { id: "status", label: "刷新状态", icon: <Icon icon={Activity} size="md" /> },
  { id: "config", label: "生成配置", icon: <Icon icon={Settings} size="md" /> },
];

export function App() {
  const { toast } = useToast();
  const [token, setToken] = React.useState<string | null>(() =>
    // 演示构建不需要真实凭据：给一个非空占位直接进入（鉴权由内存后端统一注入）
    DEMO_MODE ? "demo-session" : readAdminToken()
  );
  const [state, setState] = React.useState<AppState | null>(null);
  const [stats, setStats] = React.useState<DashboardStats | null>(null);
  const [statsLoading, setStatsLoading] = React.useState(false);
  /** 仪表板统计的数据版本：只有会改变聚合结果的刷新成功后才递增 */
  const [dataVersion, setDataVersion] = React.useState(0);
  const [loading, setLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  /** 自动刷新是否已在跑：连续保存时不再叠一轮，避免撞上服务端的刷新锁 */
  const refreshingRef = React.useRef(false);
  /** 删除源的请求在飞：页头先切到刷新态，别让用户对着没反应的列表等 PUT */
  const [deleting, setDeleting] = React.useState(false);
  /** 刷新期间又保存了一次：等当前这轮结束后补跑，别把后一次改动落下 */
  const autoRefreshPendingRef = React.useRef(false);
  const [route, setRoute] = React.useState<AppRoute>(() => readRouteFromHash());
  const page = route.page;
  const routeRef = React.useRef(route);
  /** 由生成配置页上报；只在事件回调里读取，不触发重渲染 */
  const configDirtyRef = React.useRef(false);
  /**
   * 新版本检测结果与「已忽略版本」。
   * 检测只在登录后跑一次：它考的是部署版本，不会因为页内操作变化。
   */
  const [updateCheck, setUpdateCheck] = React.useState<UpdateCheckResponse | null>(null);
  const [dismissedVersion, setDismissedVersion] = React.useState<string | null>(() =>
    readDismissedVersion()
  );
  const updateCheckedRef = React.useRef(false);

  React.useEffect(() => {
    routeRef.current = route;
  }, [route]);

  const handleUnauthorized = React.useCallback(() => {
    clearAdminToken();
    setToken(null);
    setState(null);
    setStats(null);
  }, []);

  const client = React.useMemo(
    () =>
      createApiClient({
        getToken: () => token,
        onUnauthorized: handleUnauthorized,
        // 演示构建把所有 /api 请求交给浏览器内存里的真实路由处理。
        // 这里用动态 import，正式构建折叠掉该分支后，演示代码与它的 chunk 都不会产生。
        ...(DEMO_MODE
          ? {
              fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
                import("./demo/demo-backend").then((mod) =>
                  mod.getDemoBackend().dispatch(input, init)
                )) as typeof fetch,
            }
          : {}),
      }),
    [token, handleUnauthorized]
  );

  const stateRequests = useLatestRequest();
  const statsRequests = useLatestRequest();

  const loadState = React.useCallback(async () => {
    const request = stateRequests.begin();
    setLoading(true);
    try {
      const next = await client.get<AppState>("/api/state", { signal: request.signal });
      if (!stateRequests.isLatest(request.id)) return;
      setState(next);
    } catch (err) {
      // 过期请求与主动取消都不该写状态，也不该弹错
      if (!stateRequests.isLatest(request.id) || isAbortError(err)) return;
      const message = err instanceof Error ? err.message : "加载失败";
      toast({ variant: "destructive", title: "加载失败", description: message });
    } finally {
      if (stateRequests.isLatest(request.id)) setLoading(false);
    }
  }, [client, stateRequests, toast]);

  const loadStats = React.useCallback(async () => {
    const request = statsRequests.begin();
    setStatsLoading(true);
    try {
      const next = await client.get<DashboardStats>("/api/dashboard", { signal: request.signal });
      if (!statsRequests.isLatest(request.id)) return;
      setStats(next);
    } catch (err) {
      // 仪表板允许降级：/api/state 的数据仍可渲染大部分内容；取消与过期静默
      if (!statsRequests.isLatest(request.id) || isAbortError(err)) return;
    } finally {
      if (statsRequests.isLatest(request.id)) setStatsLoading(false);
    }
  }, [client, statsRequests]);

  React.useEffect(() => {
    if (token) void loadState().catch(() => {});
  }, [token, loadState]);

  const hasState = state !== null;
  React.useEffect(() => {
    // 仪表板统计只在页面激活且数据版本变化时拉：保存源等写操作不再顺带请求 /api/dashboard
    if (!hasState || page !== "dashboard") return;
    void loadStats().catch(() => {});
  }, [hasState, page, dataVersion, loadStats]);

  /**
   * 登录后问一次「仓库上有没有更新的版本」。
   *
   * 失败一律静默：检测只是锦上添花，网络或上游出问题时不能让页头变成报错现场。
   * 用 ref 兜住重复执行（React 严格模式会跑两遍 effect），一轮会话只问一次。
   */
  React.useEffect(() => {
    if (!state || updateCheckedRef.current) return;
    updateCheckedRef.current = true;
    let cancelled = false;
    void client
      .get<UpdateCheckResponse>("/api/update-check")
      .then((result) => {
        if (!cancelled) setUpdateCheck(result);
      })
      .catch(() => {
        // 抓不到上游版本就不提示，不打扰用户
      });
    return () => {
      cancelled = true;
    };
  }, [client, state]);

  const updateNotice: UpdateNotice | null = React.useMemo(
    () => resolveUpdateNotice(updateCheck, dismissedVersion),
    [updateCheck, dismissedVersion]
  );

  const handleDismissUpdate = React.useCallback((latestVersion: string) => {
    writeDismissedVersion(latestVersion);
    setDismissedVersion(latestVersion);
  }, []);

  // 用 hash 保存当前页面，刷新/前进后退都能回到同一页
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      const next = parseAppHash(window.location.hash);
      const current = routeRef.current;
      if (next.page === current.page && next.configSection === current.configSection) return;
      if (current.page === "config" && next.page !== "config" && configDirtyRef.current) {
        // 浏览器前进/后退离开生成配置：先把地址栏放回去，确认放弃后再真正离开
        window.history.replaceState(null, "", formatAppHash(current));
        void confirmDiscardConfigChanges()
          .then((confirmed) => {
            if (!confirmed) return;
            configDirtyRef.current = false;
            window.history.replaceState(null, "", formatAppHash(next));
            setRoute(next);
          })
          .catch(() => {});
        return;
      }
      setRoute(next);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // 关闭或刷新标签页时由浏览器弹出它自己的确认框
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!configDirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const handleConfigDirtyChange = React.useCallback((dirty: boolean) => {
    configDirtyRef.current = dirty;
  }, []);

  /** 返回 false 表示没有换页（例如在确认框里选择了留下），外壳据此决定是否回到顶部 */
  const navigate = React.useCallback((next: string): boolean | Promise<boolean> => {
    if (!isPageId(next)) return false;
    const current = routeRef.current;
    if (next === current.page) return true;

    const go = () => {
      const nextRoute: AppRoute = { page: next, configSection: DEFAULT_CONFIG_SECTION };
      // 用 View Transition 包住页面状态更新，实现新旧页面的交叉过渡而不是硬切
      runPageTransition(() => {
        routeRef.current = nextRoute;
        setRoute(nextRoute);
        const hash = formatAppHash(nextRoute);
        if (typeof window !== "undefined" && window.location.hash !== hash) {
          window.location.hash = hash;
        }
      });
      return true;
    };

    if (current.page === "config" && configDirtyRef.current) {
      return confirmDiscardConfigChanges().then((confirmed) => {
        if (!confirmed) return false;
        configDirtyRef.current = false;
        return go();
      });
    }
    return go();
  }, []);

  /** 子页切换不新增历史记录：前进/后退仍然是在页面之间走 */
  const handleConfigSectionChange = React.useCallback((section: ConfigSection) => {
    const nextRoute: AppRoute = { page: "config", configSection: section };
    routeRef.current = nextRoute;
    setRoute(nextRoute);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", formatAppHash(nextRoute));
    }
  }, []);

  const handleAuthenticated = (nextToken: string) => {
    writeAdminToken(nextToken);
    setToken(nextToken);
  };

  const handleLogout = async () => {
    if (routeRef.current.page === "config" && configDirtyRef.current) {
      if (!(await confirmDiscardConfigChanges())) return;
      configDirtyRef.current = false;
    }
    clearAdminToken();
    setToken(null);
    setState(null);
    setStats(null);
  };

  /**
   * 刷新请求超时或撞上服务端的刷新锁时，转成轮询 `/api/state` 等这一轮结束。
   *
   * 超时**不等于**失败：服务端预算是 12 分钟，锁还在就说明那一轮还在跑。
   * 以前这里直接 toast「刷新失败」，用户重试又拿到「刷新进行中」，两条提示互相打脸。
   * 现在改为等结束后按最终 `status.ok` 给结论。
   */
  const watchRefresh = React.useCallback(
    async (options?: { automatic?: boolean }): Promise<void> => {
      const result = await watchRefreshCompletion({
        poll: () => client.get<AppState>("/api/state"),
        // 老版本 Worker 不返回该字段：undefined 按 false 处理，一次轮询就收敛
        isRunning: (next) => next.refreshInProgress === true,
        onState: (next) => setState(next),
      });

      if (!result.state) {
        // 一次都没读到：既不能断言成功也不能断言失败，如实说明即可
        toast({
          variant: "warning",
          title: "暂时读不到刷新结果",
          description: "状态接口连续失败，稍后回到本页会看到最终结果。",
        });
        return;
      }
      if (result.timedOut) {
        toast({
          variant: "warning",
          title: "刷新仍在后台进行",
          description: "等待超过 10 分钟仍未结束，稍后回到本页可看到最终结果。",
        });
        return;
      }
      if (result.state.status?.ok === false) {
        toast({
          variant: "destructive",
          title: options?.automatic ? "自动刷新失败" : "刷新失败",
          description: result.state.status.error ?? "刷新未成功，请到「刷新状态」页查看明细。",
        });
        return;
      }
      // 刷新会改变仪表板的节点与告警聚合：数据版本 +1，仪表板页跟着重拉一次
      setDataVersion((current) => current + 1);
      toast({ variant: "success", title: options?.automatic ? "已自动刷新" : "刷新完成" });
    },
    [client, toast]
  );

  /**
   * 跑一轮刷新：抓取/解析全部启用的源，并重新生成订阅缓存。
   * `automatic` 只影响提示文案——自动刷新是保存后的收尾动作，不该读起来像用户手动点了一次。
   * 失败在本函数内 toast：调用方多数是 fire-and-forget，不能让 Promise 拒绝漏到全局。
   */
  const handleRefresh = React.useCallback(
    async (options?: { automatic?: boolean }): Promise<void> => {
      setRefreshing(true);
      try {
        const result = await client.send<StatusResponse>("POST", "/api/refresh", undefined, {
          timeoutMs: REFRESH_REQUEST_TIMEOUT_MS,
        });
        setState((current) => (current ? { ...current, status: result.status } : current));
        // 刷新会改变仪表板的节点与告警聚合：数据版本 +1，仪表板页跟着重拉一次
        setDataVersion((current) => current + 1);
        toast({ variant: "success", title: options?.automatic ? "已自动刷新" : "刷新完成" });
      } catch (err) {
        if (isAbortError(err)) return;
        const message = err instanceof Error ? err.message : "刷新失败";
        // 超时与「刷新撞锁」都不是失败：服务端那一轮还在跑，转轮询等它结束。
        if (isTimeoutError(err) || isRefreshInProgressError(err)) {
          toast({
            variant: "warning",
            title: "刷新仍在后台进行",
            description: "完成后会自动更新，可继续其它操作。",
          });
          // refreshing 在整段期间保持 true，避免用户重复点击再撞一次锁
          await watchRefresh(options);
          return;
        }
        toast({
          variant: "destructive",
          title: options?.automatic ? "自动刷新失败" : "刷新失败",
          description: message,
        });
      } finally {
        setRefreshing(false);
      }
    },
    [client, toast, watchRefresh]
  );

  /**
   * 保存源之后自动跑一轮刷新，用户不用再回页头手动点一次。
   * handleRefresh 已在内部消化失败；这里只负责合并连续保存，避免撞上服务端的刷新锁。
   */
  const autoRefreshAfterSave = React.useCallback(async (): Promise<void> => {
    if (refreshingRef.current) {
      autoRefreshPendingRef.current = true;
      return;
    }
    refreshingRef.current = true;
    try {
      do {
        autoRefreshPendingRef.current = false;
        await handleRefresh({ automatic: true });
      } while (autoRefreshPendingRef.current);
    } finally {
      refreshingRef.current = false;
    }
  }, [handleRefresh]);

  /**
   * 写接口回 409 表示数据已被其他标签页改过：提示一句并重拉最新状态，
   * 让用户手里的表单与刚发生的变化对齐。表单内容归弹窗所有，这里不动它。
   */
  const handleWriteConflict = (err: unknown): void => {
    if (getApiErrorStatus(err) !== 409) return;
    toast({
      variant: "warning",
      title: "数据已变化",
      description: "其他标签页刚刚修改过，已为你重新加载最新数据。",
    });
    void loadState().catch(() => {});
  };

  /**
   * 本地持有的订阅表版本。
   *
   * 订阅侧所有写接口都在改同一张 `meta:subs`：比较的版本必须是整张表的
   * （`latestUpdatedAt`）。只比某一条记录的 updatedAt 挡不住
   * 「A 改订阅 1、B 改订阅 2」这种互相整表覆盖。
   */
  const subsBaseUpdatedAt = (): string => (state ? latestUpdatedAt(state.subscriptions) : "");

  /**
   * 订阅写接口的统一入口：没有 JSON body 的几个把版本放在查询串里。
   *
   * 409 交给 `handleWriteConflict` 提示并重拉；错误继续往上抛，
   * 让弹窗保留用户正在编辑的内容并展示服务端给的原因。
   */
  const sendSubscriptionWrite = async <T,>(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<T> => {
    const baseUpdatedAt = subsBaseUpdatedAt();
    const target = baseUpdatedAt
      ? `${path}?baseUpdatedAt=${encodeURIComponent(baseUpdatedAt)}`
      : path;
    try {
      return await client.send<T>(method, target, body);
    } catch (err) {
      handleWriteConflict(err);
      throw err;
    }
  };

  const commitSources = async (sources: SourceInput[], baseUpdatedAt: string): Promise<void> => {
    const result = await client.send<SaveSourcesResponse>("PUT", "/api/sources", {
      sources,
      ...(baseUpdatedAt ? { baseUpdatedAt } : {}),
    });
    // 响应带回最新 sources，以及剔除失效绑定后的 subscriptions：删掉源之后订阅卡片与
    // 「修改订阅」弹窗立即按现存源显示，不必再等一次整页刷新。仍然不回拉 /api/state
    // 与 /api/dashboard，一次保存还是 2 个请求。
    setState((current) =>
      current
        ? {
            ...current,
            sources: result.sources,
            subscriptions: result.subscriptions ?? current.subscriptions,
          }
        : current
    );
    // 保存后只补一轮刷新（节点快照与订阅缓存），一次保存共 2 个请求
    void autoRefreshAfterSave().catch(() => {});
  };

  const handleSaveSources = async (sources: SourceInput[]) => {
    // 乐观并发：带上本地所持源列表里最新的 updatedAt。服务端比对不一致就回 409，
    // 两个标签页同时编辑才不会让后写的那次静默覆盖别人。空列表没有可比较的版本，不传。
    const baseUpdatedAt = state ? latestUpdatedAt(state.sources) : "";
    try {
      await commitSources(sources, baseUpdatedAt);
    } catch (err) {
      handleWriteConflict(err);
      // 继续往上抛：弹窗据此保留用户正在编辑的内容，并展示服务端给的原因
      throw err;
    }
  };

  /**
   * 删除源：本地先移除卡片，再整表保存。
   *
   * 以前走弹窗里的 `onSave`，要等 `PUT /api/sources` 回来才更新列表；这次保存还要清掉
   * 全部订阅缓存（见 `store.saveSources`），生产上几百毫秒到数秒都有可能，用户看到的就是
   * 「点了删除没反应」。现在先移除、失败再放回原位，同时把页头切到刷新态——删除后本来
   * 就要跑一轮自动刷新，进度提示不必等落库完成才出现。
   */
  const handleDeleteSource = async (sourceId: string): Promise<void> => {
    if (!state) return;
    const index = state.sources.findIndex((item) => item.id === sourceId);
    const removed = index >= 0 ? state.sources[index] : null;
    if (!removed) return;
    // baseUpdatedAt 取「删除前」那份列表的版本：服务端存储里还是这一份
    const baseUpdatedAt = latestUpdatedAt(state.sources);
    const next = state.sources.filter((item) => item.id !== sourceId).map(toSourceInput);

    setState((current) =>
      current
        ? { ...current, sources: current.sources.filter((item) => item.id !== sourceId) }
        : current
    );
    setDeleting(true);
    try {
      await commitSources(next, baseUpdatedAt);
    } catch (err) {
      // 落库失败：按原位置放回去。列表不能因为一次失败的删除少一条
      setState((current) => {
        if (!current || current.sources.some((item) => item.id === sourceId)) return current;
        const restored = [...current.sources];
        restored.splice(Math.min(index, restored.length), 0, removed);
        return { ...current, sources: restored };
      });
      handleWriteConflict(err);
      throw err;
    } finally {
      setDeleting(false);
    }
  };

  const handleReorderSources = async (ids: string[]) => {
    const result = await client.send<SourcesResponse>("PUT", "/api/sources/order", { ids });
    setState((current) => (current ? { ...current, sources: result.sources } : current));
  };

  const handleReorderSubscriptions = async (ids: string[]) => {
    const result = await client.send<{ subscriptions: AppState["subscriptions"] }>(
      "PUT", "/api/subscriptions/order", { ids }
    );
    setState((current) => (current ? { ...current, subscriptions: result.subscriptions } : current));
  };

  const handleParseNodes = React.useCallback(
    async (text: string) => client.send<ParseNodesResponse>("POST", "/api/nodes/parse", { text }),
    [client]
  );

  /** 拉取监控实例的服务器列表，供「只监控这些服务器」勾选 */
  const handlePreviewMonitorServers = React.useCallback(
    async (input: { baseUrl: string; appPassword?: string }) =>
      client.send<MonitorServersResponse>("POST", "/api/monitor/servers", input),
    [client]
  );

  /** 某条订阅可勾选的监控节点（读快照，不打上游） */
  const handleLoadSubscriptionMonitorNodes = React.useCallback(
    async (subscriptionId: string) =>
      client.get<SubscriptionMonitorNodesResponse>(
        `/api/subscriptions/${encodeURIComponent(subscriptionId)}/monitor-nodes`
      ),
    [client]
  );
  const handleLoadNodes = React.useCallback(
    async (sourceId: string) =>
      client.get<SourceNodesResponse>(`/api/sources/${encodeURIComponent(sourceId)}/nodes`),
    [client]
  );

  /** 节点排序画布：按订阅读取合并后的节点，`order=source` 用于重置为源顺序 */
  const handleLoadSubscriptionNodes = React.useCallback(
    async (subscriptionId: string, options?: { order?: "saved" | "source" }) => {
      const suffix = options?.order === "source" ? "?order=source" : "";
      return client.get<SubscriptionNodesResponse>(
        `/api/subscriptions/${encodeURIComponent(subscriptionId)}/nodes${suffix}`
      );
    },
    [client]
  );

  const handleCreateSubscription = async (input: {
    name: string;
    sourceIds: string[];
    sourceMode: SubscriptionSourceMode;
    chainIds: string[];
  }) => {
    const baseUpdatedAt = subsBaseUpdatedAt();
    try {
      const result = await client.send<SubscriptionResponse>("POST", "/api/subscriptions", {
        ...input,
        ...(baseUpdatedAt ? { baseUpdatedAt } : {}),
      });
      setState((current) =>
        current
          ? { ...current, subscriptions: [...current.subscriptions, result.subscription] }
          : current
      );
    } catch (err) {
      handleWriteConflict(err);
      throw err;
    }
  };
  const handleUpdateSubscription = async (id: string, patch: SubscriptionUpdatePatch) => {
    // 乐观并发：带上本地那份订阅表的版本（服务端比较的也是整张表，因为写的就是整张表）
    const baseUpdatedAt = subsBaseUpdatedAt();
    try {
      const result = await client.send<SubscriptionResponse>(
        "PATCH",
        `/api/subscriptions/${encodeURIComponent(id)}`,
        { ...patch, ...(baseUpdatedAt ? { baseUpdatedAt } : {}) }
      );
      setState((current) =>
        current
          ? {
              ...current,
              subscriptions: current.subscriptions.map((item) =>
                item.id === id ? result.subscription : item
              ),
            }
          : current
      );
    } catch (err) {
      handleWriteConflict(err);
      // 继续往上抛：弹窗据此保留用户正在编辑的内容，并展示服务端给的原因
      throw err;
    }
  };

  const handleRotateSubscription = async (id: string) => {
    const result = await sendSubscriptionWrite<SubscriptionResponse>(
      "POST",
      `/api/subscriptions/${encodeURIComponent(id)}/rotate`
    );
    setState((current) =>
      current
        ? {
            ...current,
            subscriptions: current.subscriptions.map((item) =>
              item.id === id ? result.subscription : item
            ),
          }
        : current
    );
  };

  /** 短链与 token 链接指向同一条订阅；生成后按 id 替换该项，弹窗与列表立即刷新 */
  const handleCreateShortLink = async (id: string) => {
    const result = await sendSubscriptionWrite<SubscriptionResponse>(
      "POST",
      `/api/subscriptions/${encodeURIComponent(id)}/short-link`
    );
    setState((current) =>
      current
        ? {
            ...current,
            subscriptions: current.subscriptions.map((item) =>
              item.id === id ? result.subscription : item
            ),
          }
        : current
    );
  };

  const handleRevokeShortLink = async (id: string) => {
    const result = await sendSubscriptionWrite<SubscriptionResponse>(
      "DELETE",
      `/api/subscriptions/${encodeURIComponent(id)}/short-link`
    );
    setState((current) =>
      current
        ? {
            ...current,
            subscriptions: current.subscriptions.map((item) =>
              item.id === id ? result.subscription : item
            ),
          }
        : current
    );
  };

  /** 轮换短链：旧短码立即失效，token 链接不变；弹窗与列表按 id 替换该项 */
  const handleRotateShortLink = async (id: string) => {
    const result = await sendSubscriptionWrite<SubscriptionResponse>(
      "POST",
      `/api/subscriptions/${encodeURIComponent(id)}/short-link/rotate`
    );
    setState((current) =>
      current
        ? {
            ...current,
            subscriptions: current.subscriptions.map((item) =>
              item.id === id ? result.subscription : item
            ),
          }
        : current
    );
  };

  const handleDeleteSubscription = async (id: string) => {
    await sendSubscriptionWrite<void>("DELETE", `/api/subscriptions/${encodeURIComponent(id)}`);
    setState((current) =>
      current
        ? { ...current, subscriptions: current.subscriptions.filter((item) => item.id !== id) }
        : current
    );
  };

  const handleSaveConfig = async (config: Record<string, unknown>) => {
    const result = await client.send<ConfigResponse>("PUT", "/api/config", config);
    setState((current) =>
      current ? { ...current, config: result.config, configIsDefault: result.configIsDefault } : current
    );
  };

  const handleResetConfig = async () => {
    const result = await client.send<ConfigResponse>("DELETE", "/api/config");
    setState((current) =>
      current ? { ...current, config: result.config, configIsDefault: result.configIsDefault } : current
    );
  };

  const handlePreviewConfig = React.useCallback(
    async (config: Record<string, unknown>) =>
      client.send<ConfigPreview>("POST", "/api/config/preview", { config }),
    [client]
  );
  if (!token) return <TokenGate onAuthenticated={handleAuthenticated} />;

  /* 可勾进订阅的链：链建好后就是一个源，这里把配置里的链投影成选项（不用 useMemo：本行在早返回之后） */
  const chainOptions: ChainOption[] = (() => {
    const raw = state?.config?.proxyChains;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        id: typeof item.id === "string" ? item.id.trim() : "",
        name: typeof item.name === "string" ? item.name.trim() : "",
        enabled: item.enabled !== false,
      }))
      .filter((item) => item.id);
  })();

  const navItems = NAV_ITEMS.map((item) =>
    item.id === "sources" && state
      ? { ...item, badge: state.sources.length }
      : item.id === "subscriptions" && state
        ? { ...item, badge: state.subscriptions.length }
        : item
  );

  return (
    <>
      <AppShell
        title={state?.app.name ?? "SubBoost Lite"}
        version={state?.app.version ?? ""}
        onLogout={DEMO_MODE ? undefined : () => void handleLogout().catch(() => {})}
        navItems={state ? navItems : undefined}
        activeNav={page}
        onNavigate={navigate}
        onRefresh={state ? () => void handleRefresh().catch(() => {}) : undefined}
        refreshing={refreshing || deleting}
        updateNotice={updateNotice}
        onDismissUpdate={handleDismissUpdate}
      >
        {loading && !state ? (
          <div className="space-y-4">
            <div className="skeleton h-28 w-full animate-shimmer" aria-hidden="true" />
            <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
              {[0, 1, 2, 3].map((index) => (
                <div key={index} className="skeleton h-24 w-full animate-shimmer" aria-hidden="true" />
              ))}
            </div>
            <div className="skeleton h-64 w-full animate-shimmer" aria-hidden="true" />
            <p className="flex items-center justify-center gap-2 py-2 text-sm text-fg-45">
              <Icon icon={LoaderCircle} size="md" className="animate-spin" />
              加载中…
            </p>
          </div>
        ) : state ? (
          <>
            {page === "dashboard" ? (
              <DashboardPanel
                state={state}
                stats={stats}
                statsLoading={statsLoading}
                refreshing={refreshing}
                onRefresh={handleRefresh}
                onNavigate={navigate}
                onLoadNodes={handleLoadNodes}
              />
            ) : null}
            {page === "sources" ? (
              <SourcesPanel
                state={state}
                onSave={handleSaveSources}
                onDelete={handleDeleteSource}
                onReorder={handleReorderSources}
                onParseNodes={handleParseNodes}
                onPreviewMonitorServers={handlePreviewMonitorServers}
                onLoadNodes={handleLoadNodes}
              />
            ) : null}
            {page === "subscriptions" ? (
              <SubscriptionsPanel
                state={state}
                chains={chainOptions}
                onCreate={handleCreateSubscription}
                onReorder={handleReorderSubscriptions}
                onUpdate={handleUpdateSubscription}
                onRotate={handleRotateSubscription}
                onCreateShortLink={handleCreateShortLink}
                onRevokeShortLink={handleRevokeShortLink}
                onRotateShortLink={handleRotateShortLink}
                onDelete={handleDeleteSubscription}
                onLoadMonitorNodes={handleLoadSubscriptionMonitorNodes}
              />
            ) : null}
            {page === "status" ? (
              <StatusPanel state={state} onRefresh={handleRefresh} refreshing={refreshing} onReorderSources={handleReorderSources} onReorderSubscriptions={handleReorderSubscriptions} />
            ) : null}
            {page === "config" ? (
              <ConfigPanel
                state={state}
                section={route.configSection}
                onSectionChange={handleConfigSectionChange}
                onSave={handleSaveConfig}
                onReset={handleResetConfig}
                onPreview={handlePreviewConfig}
                onDirtyChange={handleConfigDirtyChange}
                onLoadNodes={handleLoadNodes}
                onLoadSubscriptionNodes={handleLoadSubscriptionNodes}
              />
            ) : null}
          </>
        ) : (
          // state 为 null 且不在加载中：多半是首次 /api/state 失败（网络抖动、冷启动）。
          // loadState 是幂等的，直接给一个重试入口，别把用户留在死胡同里。
          <div className="py-24 text-center text-fg-45">
            <p>{DEMO_MODE ? "演示数据加载失败，请刷新重试。" : "加载失败，请重新输入 token。"}</p>
            <Button variant="secondary" className="mt-4" onClick={() => void loadState().catch(() => {})}>
              重试
            </Button>
          </div>
        )}
      </AppShell>
      <ConfirmDialogHost />
      {DEMO_MODE ? <DemoBanner /> : null}
    </>
  );
}
