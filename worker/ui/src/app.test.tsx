// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Toaster } from "@subboost/ui/components/ui/toaster";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./app";
import { ADMIN_TOKEN_STORAGE_KEY } from "./lib/admin-token";
import type { AppState, StatusRecord } from "./lib/types";

/**
 * 守护「保存源之后自动刷新」这条回归：
 * 以前改完源必须回页头手动点一次刷新，节点快照与订阅缓存才会跟上；
 * 现在保存成功就自动跑一轮，失败只提示、不再把用户挡在旧数据上。
 */

const SOURCE: AppState["sources"][number] = {
  id: "s1",
  name: "示例源 A",
  kind: "remote",
  url: "https://example.com/sub?token=<token>",
  enabled: true,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

const STATE: AppState = {
  // 版本号只是占位：这条用例不断言版本，避免版本升级时跟着红
  app: { name: "SubBoost Lite", version: "0.0.0" },
  sources: [SOURCE],
  subscriptions: [
    {
      id: "sub1",
      name: "默认订阅",
      sourceIds: ["s1"],
      sourceMode: "explicit",
      chainIds: [],
      monitorNodeIds: [],
      link: "https://worker.example.com/sub/tokenvalue",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    },
  ],
  config: {},
  configIsDefault: true,
  status: null,
};

/** 第二个源：删源用例需要「删掉一个还剩一个」，否则订阅页面只剩空状态 */
const SECOND_SOURCE: AppState["sources"][number] = {
  id: "s2",
  name: "示例源 B",
  kind: "manual",
  manualText: "ss://demo",
  enabled: true,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

/** 更新时间更晚的第二个源：保存源时的 `baseUpdatedAt` 必须取这个值（列表里最新的一条） */
const SECOND_SOURCE_NEWER: AppState["sources"][number] = {
  ...SECOND_SOURCE,
  updatedAt: "2026-11-05T00:00:00.000Z",
};

/** 一条订阅同时挂着两个源：删掉其中一个后，绑定应当只剩另一个 */
const TWO_SOURCE_STATE: AppState = {
  ...STATE,
  sources: [SOURCE, SECOND_SOURCE],
  subscriptions: [{ ...STATE.subscriptions[0], sourceIds: ["s1", "s2"] }],
};

const REFRESHED_STATUS: StatusRecord = {
  lastRunAt: "2026-10-12T00:00:00.000Z",
  lastTrigger: "manual",
  durationMs: 120,
  sources: [{ sourceId: "s1", ok: true, nodeCount: 3 }],
  subscriptions: [{ subscriptionId: "sub1", ok: true, nodeCount: 3 }],
};

type RecordedCall = { method: string; path: string };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * 按路由返回响应；`saveStatus` / `refreshStatus` 模拟保存或刷新失败，
 * `saveConflict` / `updateConflict` 模拟乐观并发冲突（409 CONFLICT），
 * `stateFailures` 让 `/api/state` 前 N 次返回 500（模拟冷启动抖动，用来验证重试入口）。
 */
function stubApi(
  options: {
    saveStatus?: number;
    saveConflict?: boolean;
    updateConflict?: boolean;
    /** 订阅的删除 / 轮换类写接口撞冲突：用来验证版本确实随请求发出去了 */
    subsConflict?: boolean;
    refreshStatus?: number;
    refreshError?: boolean;
    /** 409 撞锁时返回的 error 文案：用来确认前端按 code 判定，不按文案 */
    refreshLockedText?: string;
    state?: AppState;
    /** 挂住保存请求：用来观察「响应还没回来」时的界面状态 */
    saveGate?: Promise<void>;
    stateFailures?: number;
  } = {}
) {
  const state = options.state ?? STATE;
  let stateFailuresLeft = options.stateFailures ?? 0;
  const calls: RecordedCall[] = [];
  /** 写请求的 body：乐观并发用例要断言 `baseUpdatedAt` 真的发出去了 */
  const bodies: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const conflictBody = { error: "数据已被其他标签页修改，请刷新后重试", code: "CONFLICT" };

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path });

    if (path === "/api/state") {
      if (stateFailuresLeft > 0) {
        stateFailuresLeft -= 1;
        return jsonResponse({ error: "服务暂时不可用" }, 500);
      }
      return jsonResponse(state);
    }
    if (path === "/api/sources" && method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        sources: AppState["sources"];
        baseUpdatedAt?: string;
      };
      bodies.push({ method, path, body });
      if (options.saveGate) await options.saveGate;
      // 与 Worker 一致：别人先写过就 409，且这次不落库
      if (options.saveConflict) return jsonResponse(conflictBody, 409);
      const status = options.saveStatus ?? 200;
      if (status !== 200) return jsonResponse({ error: "源保存失败" }, status);
      // 与 Worker 一致：保存源时剔掉 explicit 订阅里指向已删除源的绑定，并随响应回传
      const alive = new Set(body.sources.map((source) => source.id));
      const subscriptions = state.subscriptions.map((subscription) =>
        subscription.sourceMode === "explicit"
          ? { ...subscription, sourceIds: subscription.sourceIds.filter((id) => alive.has(id)) }
          : subscription
      );
      return jsonResponse({ sources: body.sources, subscriptions });
    }
    if (path.startsWith("/api/subscriptions/") && method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push({ method, path, body });
      if (options.updateConflict) return jsonResponse(conflictBody, 409);
      const id = path.split("/")[3];
      const target = state.subscriptions.find((item) => item.id === id) ?? state.subscriptions[0];
      return jsonResponse({ subscription: { ...target, name: String(body.name ?? target.name) } });
    }
    if (path.startsWith("/api/subscriptions/") && method === "DELETE") {
      if (options.subsConflict) return jsonResponse(conflictBody, 409);
      return new Response(null, { status: 204 });
    }
    if (path === "/api/refresh" && method === "POST") {
      if (options.refreshError) throw new TypeError("Failed to fetch");
      const status = options.refreshStatus ?? 200;
      // 与 Worker 一致：锁被占用时返回 409 + code，前端据此转轮询而不是报失败
      // 与 Worker 一致：锁被占用时返回 409 + code，前端据此转轮询而不是报失败。
      // `refreshLockedText` 用于验证前端不依赖中文文案
      if (status === 409)
        return jsonResponse(
          { error: options.refreshLockedText ?? "刷新进行中", code: "REFRESH_IN_PROGRESS" },
          409
        );
      if (status !== 200) return jsonResponse({ error: "刷新失败" }, status);
      return jsonResponse({ status: REFRESHED_STATUS });
    }
    return jsonResponse({ error: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchImpl);
  return {
    calls,
    bodies,
    refreshes: () => calls.filter((call) => call.method === "POST" && call.path === "/api/refresh"),
    stateCalls: () => calls.filter((call) => call.path === "/api/state"),
    /** 保存源的写请求，用例按顺序拿请求体断言 */
    saves: () => bodies.filter((entry) => entry.method === "PUT" && entry.path === "/api/sources"),
    /** 修改订阅的写请求 */
    updates: () => bodies.filter((entry) => entry.method === "PATCH"),
    /** 订阅的写请求（删除 / 轮换 / 短链）：path 里带着查询串，用来断言版本真的发出去了 */
    subscriptionWrites: () =>
      calls.filter((call) => call.path.startsWith("/api/subscriptions/") && call.method !== "GET"),
  };
}

/** 打开「示例源 A」的编辑弹窗并提交保存 */
async function saveSourceA() {
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 示例源 A" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  return dialog;
}

/** jsdom 没有 ResizeObserver：Radix Select 的触发器要靠它，不 stub 会在渲染弹窗时抛错 */
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  window.localStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, "test-token");
  window.location.hash = "#/sources";
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.location.hash = "";
});

describe("保存源后自动刷新", () => {
  it("保存成功后自动发起一轮刷新，并把结果写回状态", async () => {
    const api = stubApi();
    await saveSourceA();

    await waitFor(() => expect(api.refreshes()).toHaveLength(1));
    // 刷新结果落到 state.status：源卡片上的节点数随刷新一起更新，不用手动刷新页面
    await waitFor(() => expect(screen.getAllByText("3 个节点").length).toBeGreaterThan(0));
  });

  it("保存失败时不刷新，错误留在弹窗里", async () => {
    const api = stubApi({ saveStatus: 400 });
    const dialog = await saveSourceA();

    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(api.refreshes()).toHaveLength(0);
  });
});

describe("保存源的请求预算", () => {
  it("一次保存只发 PUT /api/sources 与 POST /api/refresh，不再回拉 state 和 dashboard", async () => {
    const api = stubApi();
    await saveSourceA();
    await waitFor(() => expect(api.refreshes()).toHaveLength(1));

    const saveIndex = api.calls.findIndex(
      (call) => call.method === "PUT" && call.path === "/api/sources"
    );
    expect(saveIndex).toBeGreaterThanOrEqual(0);
    expect(api.calls.slice(saveIndex)).toEqual([
      { method: "PUT", path: "/api/sources" },
      { method: "POST", path: "/api/refresh" },
    ]);
    // 初始进入只拉一次 /api/state；保存后不再有任何 /api/dashboard
    expect(api.calls.filter((call) => call.path === "/api/state")).toHaveLength(1);
    expect(api.calls.filter((call) => call.path === "/api/dashboard")).toHaveLength(0);
  });
});

describe("刷新失败的 Promise 处理", () => {
  it("handleRefresh 内部 catch 并提示，不把拒绝漏给全局", async () => {
    const api = stubApi({ refreshStatus: 500 });
    render(
      <>
        <App />
        <Toaster />
      </>
    );
    await screen.findByText("示例源 A");

    fireEvent.click(screen.getByLabelText("立即刷新"));

    await waitFor(() => expect(api.refreshes()).toHaveLength(1));
    expect((await screen.findAllByText("刷新失败")).length).toBeGreaterThan(0);
  });
});

/**
 * P0-3：`/api/state` 偶发失败（网络抖动、Worker 冷启动）过去会把用户留在死胡同——
 * 页面只剩一行「加载失败」，没有任何重试入口。`loadState()` 本身是幂等的，
 * 所以兜底分支直接给一个重试按钮。
 */
describe("/api/state 失败后的重试入口", () => {
  it("首次加载失败显示重试按钮，点击后成功渲染", async () => {
    const api = stubApi({ stateFailures: 1 });
    render(<App />);

    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.getByText("加载失败，请重新输入 token。")).toBeTruthy();
    expect(api.stateCalls()).toHaveLength(1);

    fireEvent.click(retry);

    expect(await screen.findByText("示例源 A")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(api.stateCalls()).toHaveLength(2);
  });
});

/**
 * P0-1 前端：撞上服务端刷新锁（409「刷新进行中」）不是失败。
 * 过去提示「刷新失败」+「刷新进行中」互相打脸；现在转成轮询，
 * 这里让 `/api/state` 直接返回 `refreshInProgress: false`，一次轮询就收敛。
 */
describe("刷新进行中时转轮询", () => {
  it("409 后提示「刷新仍在后台进行」，收敛后给出成功结论", async () => {
    const api = stubApi({ refreshStatus: 409 });
    render(
      <>
        <App />
        <Toaster />
      </>
    );
    await screen.findByText("示例源 A");
    // 提示栈是模块级状态，上一个用例的 toast 可能还挂着：先记下基线，只断言本次没有新增失败提示
    const failureToastsBefore = screen.queryAllByText("刷新失败").length;

    fireEvent.click(screen.getByLabelText("立即刷新"));

    await waitFor(() => expect(api.refreshes()).toHaveLength(1));
    expect((await screen.findAllByText("刷新仍在后台进行")).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("刷新完成")).length).toBeGreaterThan(0);
    // 收敛靠 /api/state 轮询：进入页面 1 次 + 轮询 1 次
    await waitFor(() => expect(api.stateCalls().length).toBeGreaterThanOrEqual(2));
    expect(screen.queryAllByText("刷新失败")).toHaveLength(failureToastsBefore);
  });

  it("只认状态码与错误码：服务端文案换了也照旧转轮询", async () => {
    const api = stubApi({ refreshStatus: 409, refreshLockedText: "上一轮还没结束" });
    render(
      <>
        <App />
        <Toaster />
      </>
    );
    await screen.findByText("示例源 A");
    const failureToastsBefore = screen.queryAllByText("刷新失败").length;

    fireEvent.click(screen.getByLabelText("立即刷新"));

    await waitFor(() => expect(api.refreshes()).toHaveLength(1));
    expect((await screen.findAllByText("刷新仍在后台进行")).length).toBeGreaterThan(0);
    // 文案里没有「刷新进行中」，判定必须靠 409 + REFRESH_IN_PROGRESS，否则这里会冒出失败提示
    // 基线里可能还留着上一个用例的失败提示（toast 会自行消失），所以只断言「没有新增」
    expect(screen.queryAllByText("刷新失败").length).toBeLessThanOrEqual(failureToastsBefore);
  });
});

describe("无障碍基线", () => {
  it("提供跳到主内容的 skip link，并把主区域标成可聚焦目标", async () => {
    stubApi();
    render(<App />);
    await screen.findByText("示例源 A");

    const link = screen.getByRole("link", { name: "跳到主内容" });
    expect(link.getAttribute("href")).toBe("#main-content");
    const main = document.querySelector("main");
    expect(main?.id).toBe("main-content");
    expect(main?.getAttribute("tabindex")).toBe("-1");

    // hash 路由里不能真改 #：点击后焦点落在 main，地址栏仍是当前页
    fireEvent.click(link);
    expect(document.activeElement).toBe(main);
    expect(window.location.hash).toBe("#/sources");
  });

  it("桌面导航支持 roving tabIndex 与左右方向键切换", async () => {
    stubApi();
    render(<App />);
    await screen.findByText("示例源 A");

    const nav = screen.getByRole("tablist", { name: "主导航" });
    const active = within(nav).getByRole("tab", { name: /源管理/ });
    expect(active.getAttribute("tabindex")).toBe("0");
    expect(within(nav).getByRole("tab", { name: /仪表板/ }).getAttribute("tabindex")).toBe("-1");

    fireEvent.keyDown(active, { key: "ArrowRight" });
    await waitFor(() => expect(window.location.hash).toBe("#/subscriptions"));
  });
});

/**
 * 回归：删掉源之后管理端只更新了 sources，订阅里的旧 sourceIds 一直留着，
 * 「修改订阅」弹窗就持续提示「该订阅原本还挂着 1 个已被删除的源」，要整页刷新才消失。
 * 现在保存源的响应带回剔除后的订阅，卡片与弹窗立即按现存源显示。
 */
describe("删除源后订阅绑定立即同步", () => {
  it("按保存响应里的订阅更新，修改订阅时不再提示已被删除的源", async () => {
    stubApi({ state: TWO_SOURCE_STATE });
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "删除 示例源 A" }));
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByText("示例源 A")).toBeNull());

    // 切到「订阅链接」：不需要刷新页面，绑定已经按保存响应收敛
    fireEvent.click(screen.getAllByRole("tab", { name: /订阅链接/u })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "修改 默认订阅 的源" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(/已被删除的源/u)).toBeNull();
    // 仍然存在的源保持勾选，用户看到的绑定与后端一致
    expect(
      within(dialog).getByRole("button", { name: /示例源 B/u }).getAttribute("aria-pressed")
    ).toBe("true");
  });
});

/**
 * P1-2 客户端：两个写接口都带 `baseUpdatedAt` 做乐观并发。
 *
 * 冲突（409 CONFLICT）不是普通失败：要提示「数据已变化」并重拉一次 `/api/state`，
 * 同时把正在编辑的弹窗原样留着——用户填的内容不能因为别人先改了一笔就白填。
 */
describe("写接口的乐观并发", () => {
  it("保存源时带上本地源列表里最新的 updatedAt", async () => {
    const api = stubApi({ state: { ...TWO_SOURCE_STATE, sources: [SOURCE, SECOND_SOURCE_NEWER] } });
    await saveSourceA();
    await waitFor(() => expect(api.saves()).toHaveLength(1));

    // 取列表里最大的 updatedAt（ISO 8601 的字典序即时间序），不是第一个源的值
    expect(api.saves()[0].body.baseUpdatedAt).toBe(SECOND_SOURCE_NEWER.updatedAt);
  });

  it("保存源撞上 409 时提示「数据已变化」、重拉一次 /api/state，并保留正在编辑的内容", async () => {
    const api = stubApi({ saveConflict: true });
    render(
      <>
        <App />
        <Toaster />
      </>
    );
    // 提示栈是模块级状态，前面用例的 toast 可能还挂着：先记下基线，只断言本次没有新增
    const savedToastsBefore = screen.queryAllByText("已保存源").length;
    fireEvent.click(await screen.findByRole("button", { name: "编辑 示例源 A" }));
    const dialog = await screen.findByRole("dialog");
    const nameInput = within(dialog).getByDisplayValue("示例源 A");
    fireEvent.change(nameInput, { target: { value: "示例源 A 改名" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    expect((await screen.findAllByText("数据已变化")).length).toBeGreaterThan(0);
    // 进入页面拉 1 次 + 冲突后重拉 1 次
    await waitFor(() => expect(api.stateCalls()).toHaveLength(2));

    // 弹窗没关、草稿没被清空，用户不用重填
    const stillOpen = await screen.findByRole("dialog");
    expect(within(stillOpen).getByDisplayValue("示例源 A 改名")).toBeTruthy();
    // 这次保存没有成功：不该出现成功提示，也不该顺手跑自动刷新
    expect(screen.queryAllByText("已保存源")).toHaveLength(savedToastsBefore);
    expect(api.refreshes()).toHaveLength(0);
  });

  it("修改订阅时带上目标订阅的 updatedAt，409 时同样提示并重拉", async () => {
    const api = stubApi({ updateConflict: true });
    render(
      <>
        <App />
        <Toaster />
      </>
    );
    await screen.findByText("示例源 A");
    fireEvent.click(screen.getAllByRole("tab", { name: /订阅链接/u })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "修改 默认订阅 的源" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修改" }));

    await waitFor(() => expect(api.updates()).toHaveLength(1));
    expect(api.updates()[0].body.baseUpdatedAt).toBe(STATE.subscriptions[0].updatedAt);

    expect((await screen.findAllByText("数据已变化")).length).toBeGreaterThan(0);
    await waitFor(() => expect(api.stateCalls()).toHaveLength(2));
    expect(screen.queryAllByText("已更新订阅")).toHaveLength(0);
  });

  it("保存失败的其它错误保持原提示，不当成冲突", async () => {
    const api = stubApi({ saveStatus: 400 });
    const dialog = await saveSourceA();

    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(screen.queryAllByText("数据已变化")).toHaveLength(0);
    // 只有进入页面的那一次 /api/state，没有多余的冲突重拉
    expect(api.stateCalls()).toHaveLength(1);
  });
});

/**
 * 回归：订阅侧写接口以前是无条件整表覆盖，两个标签页各删一条，后写的那次会把对方删掉的
 * 记录写回来。现在请求里带上本地持有的整张订阅表版本，服务端对不上就 409。
 */
describe("订阅写接口的版本基线", () => {
  it("删除订阅把整张表的版本放进查询串，409 时提示并重拉", async () => {
    const api = stubApi({ subsConflict: true });
    render(
      <>
        <App />
        <Toaster />
      </>
    );
    await screen.findByText("示例源 A");
    fireEvent.click(screen.getAllByRole("tab", { name: /订阅链接/u })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "删除 默认订阅" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));

    await waitFor(() => expect(api.subscriptionWrites()).toHaveLength(1));
    const [write] = api.subscriptionWrites();
    expect(write.method).toBe("DELETE");
    // 版本是「整张订阅表里最新的 updatedAt」，不是某条记录的
    expect(write.path).toContain(
      `baseUpdatedAt=${encodeURIComponent(STATE.subscriptions[0].updatedAt)}`
    );

    expect((await screen.findAllByText("数据已变化")).length).toBeGreaterThan(0);
    await waitFor(() => expect(api.stateCalls()).toHaveLength(2));
  });
});

/**
 * 回归：删除源以前要等 `PUT /api/sources` 回来才更新列表，而这次保存会清掉全部订阅缓存，
 * 生产上几百毫秒到数秒都有可能，用户看到的是「点了删除没反应，过一会儿才开始刷新」。
 * 现在确认后立即移除卡片、页头进入刷新态；失败按原位置放回，列表不能因为一次失败少一条。
 */
describe("删除源的即时反馈", () => {
  it("确认删除后卡片立即消失、页头进入刷新态，不等保存响应", async () => {
    let releaseSave: () => void = () => {};
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const api = stubApi({ state: TWO_SOURCE_STATE, saveGate });
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: "删除 示例源 A" }));
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "删除" }));

    // 保存请求被网关挂住：卡片已经不在列表里，页头也已经切到刷新态
    await waitFor(() => expect(screen.queryByText("示例源 A")).toBeNull());
    expect(api.saves()).toHaveLength(1);
    const headerRefresh = screen.getByRole("button", { name: "刷新中…" }) as HTMLButtonElement;
    expect(headerRefresh.disabled).toBe(true);
    // 刷新必须等落库完成，不能抢跑
    expect(api.refreshes()).toHaveLength(0);

    releaseSave();
    await waitFor(() => expect(api.refreshes()).toHaveLength(1));
  });

  it("保存失败时把源放回原位并提示", async () => {
    let releaseSave: () => void = () => {};
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    stubApi({ state: TWO_SOURCE_STATE, saveStatus: 500, saveGate });
    render(
      <>
        <App />
        <Toaster />
      </>
    );

    fireEvent.click(await screen.findByRole("button", { name: "删除 示例源 A" }));
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByText("示例源 A")).toBeNull());

    releaseSave();
    // 落库失败：源回到列表（不能静默消失），并给出失败提示
    await waitFor(() => expect(screen.getByText("示例源 A")).toBeTruthy());
    expect((await screen.findAllByText("删除失败")).length).toBeGreaterThan(0);
  });
});
