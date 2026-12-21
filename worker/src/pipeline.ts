import { buildGenerateOptionsFromConfig, normalizeProxyChains } from "@subboost/core/subscription/config-utils";
import { configToYaml, generateClashConfig, generateClashYaml } from "@subboost/core/generator";
import { buildNodeContentKey, stableJsonStringify } from "@subboost/core/node-identity";
import {
  collectChainSourceIds,
  type ProxyChainStatus,
  type ResolvedProxyChain,
} from "@subboost/core/subscription/chain-nodes";
import {
  applyNodeOrder,
  monitorServerIdOf,
  nodeOrderEntry,
  normalizeNodeOrder,
} from "@subboost/core/subscription/node-order";
import { getNodeOriginName, getNodeSourceIds, SOURCE_IDS_KEY, withNodeSourceId } from "@subboost/core/subscription/node-source-state";
import { buildBase64Subscription } from "@subboost/core/subscription/share-links";
import { buildV2rayNInnerSubscription } from "@subboost/core/subscription/v2rayn-inner";
import type { SubscriptionResponseInfo } from "@subboost/core/subscription/subscription-response-info";
import type { ProxyChain } from "@subboost/core/types/config";
import type { ParsedNode } from "@subboost/core/types/node";
import pkg from "../package.json";
import { sha256Hex } from "./crypto";
import { recordMetric } from "./metrics";
import { refreshSource, sanitizeErrorMessage, type RefreshSourceResult } from "./sources";
import {
  isSubscriptionInfoNodeName,
  monitorNameCore,
} from "@subboost/core/subscription/info-node-name";
import { createEmptySubscriptionNode } from "@subboost/core/subscription/empty-subscription-node";
import { resolveNodeNames, toCanvasNodeSummary } from "./node-renames";
import { collectGeoLookupIps, createGeoIpLookup, type GeoIpLookup } from "./geoip";
import type { fetchText } from "./safe-fetch";
import type { Store } from "./store";
import {
  MAX_CANVAS_NODES,
  ON_DEMAND_CONCURRENCY,
  ON_DEMAND_SOFT_DEADLINE_MS,
  REFRESH_CONCURRENCY,
  REFRESH_GENERATE_CONCURRENCY,
  REFRESH_SOFT_DEADLINE_MS,
  type CacheRecord,
  type NodeRenames,
  type SnapshotRecord,
  type SourceDto,
  type SourceRefreshStatus,
  type StatusRecord,
  type StoredSubscription,
  type SubscriptionCanvasNodes,
  type SubscriptionRefreshStatus,
  type SubscriptionSourceMode,
  resolveSourceMode,
} from "./types";


export type PipelineDeps = {
  store: Store;
  fetchText: typeof fetchText;
  now: () => Date;
  defaultUserAgent: string;
  /**
   * 只用于记指标（`metrics.ts`）的可选环境。
   *
   * 不把 `store` 包一层「metrics store」：埋点是旁路，多绕一层反而容易让写操作被顺带包进去。
   * 可选是因为 cron 与测试会自己拼 `PipelineDeps`，缺它时 `recordMetric` 静默 no-op。
   */
  env?: Env;
};

export type GenerateSubscriptionResult =
  | { kind: "ok"; cache: CacheRecord; info: SubscriptionResponseInfo | null }
  | { kind: "no-nodes" };

export type GetOrGenerateResult =
  | {
      kind: "ok";
      sub: StoredSubscription;
      cache: CacheRecord;
      info: SubscriptionResponseInfo | null;
    }
  | { kind: "not-found" }
  | { kind: "no-nodes" };

/**
 * 缓存记录的**结构/语义**版本，需要人工判断。
 *
 * 订阅 YAML 的缓存新鲜度只由哈希决定（哈希一致就直接复用旧产物），所以缓存记录
 * 本身变化时不会自动失效：升级部署后客户端仍会拿到旧记录，表现为「代码改了，
 * 输出的配置没变」。与 `GENERATOR_VERSION` 的分工：那个跟着部署版本自动走，
 * 负责「生成逻辑变了」这类每次改动都会发生的事；这个只负责「记录结构/字段语义变了」，
 * 由人工判断，用来兜底同版本内重写生成逻辑的补丁。两者都进哈希，不要删掉任何一个。
 * 4：缓存记录里多了 `shareLinks`（`?format=b64` 的正文），旧记录缺这个字段必须重算。
 * 5：多了 `v2raynLinks`（`?format=v2rayn` 的正文），同样必须重算。
 * 6：跨源合并对信息节点改用「名称 + 内容」去重，并接入监控源（`kind: "monitor"`）；
 *    旧缓存里那些被吞掉的信息节点与缺失的流量节点必须重算。
 * 7：节点排序阶段对信息节点同样按「名称 + 内容」判重。信息节点的节点体都是
 *    `{type:"direct"}`，指纹一致，旧逻辑只留第一条：只改代码不换哈希的话，
 *    「代码改了、客户端还只看到一个流量节点」会原样复现。
 */
export const GENERATOR_CACHE_VERSION = 7;

/**
 * 生成器的部署版本，直接取 `worker/package.json` 的 `version`。
 *
 * 生成逻辑几乎每次改动都会动，靠人记得 bump 常量不可靠——漏 bump 的表现是
 * 「代码改了、客户端还拿旧 YAML」，排查成本极高。仓库规范本来就要求每次改动都升
 * 版本号，这里直接复用它，让「部署即失效」。
 *
 * 不要改回手写字面量：版本号一旦与部署脱钩，这个机制就退化回手工常量。
 */
export const GENERATOR_VERSION: string = pkg.version;

/**
 * 配置级哈希：配置 + 生成器版本。
 *
 * `generatorVersion` 进哈希是「部署即失效」的关键：生成逻辑改了但哈希不变时，
 * 客户端会一直拿到旧产物。默认取部署版本，只有测试才需要显式覆盖。
 */
export async function computeConfigHash(
  config: Record<string, unknown>,
  generatorVersion: string = GENERATOR_VERSION
): Promise<string> {
  return sha256Hex(
    stableJsonStringify({
      generator: GENERATOR_CACHE_VERSION,
      generatorVersion,
      config,
    })
  );
}

/**
 * 订阅输出的缓存键：配置 + 这条订阅的源/链勾选 + 生成器版本。
 *
 * 只按配置算哈希会漏掉订阅级改动——勾上一条链或改选源都属于「输出变了但配置没变」，
 * 结果是旧的 YAML 一直被复用，用户看到链不生效。
 *
 * `sourceMode` 必须进哈希：`explicit` 空绑定与 `all` 的 `sourceIds` 都是空数组，
 * 哈希一致就会把「暂无绑定源」的占位配置当成「全部启用源」的旧产物复用。
 *
 * `monitorDigest` 同理：监控源的内容只随上游流量变化，配置本身一个字都不改。
 * 不把它算进哈希，定时刷新拉到新流量后客户端会一直拿到第一次生成的旧数字。
 *
 * `generatorVersion` 是部署版本（默认 `GENERATOR_VERSION`）：部署一次就换一次哈希，
 * 不需要任何人记得 bump 常量。只有测试才显式传值。
 */
export async function computeSubscriptionCacheHash(
  config: Record<string, unknown>,
  sub: Pick<StoredSubscription, "sourceIds" | "chainIds"> & {
    sourceMode?: SubscriptionSourceMode;
  },
  monitorDigest = "",
  generatorVersion: string = GENERATOR_VERSION
): Promise<string> {
  return sha256Hex(
    stableJsonStringify({
      generator: GENERATOR_CACHE_VERSION,
      generatorVersion,
      config,
      sourceMode: resolveSourceMode(sub),
      sourceIds: [...(sub.sourceIds ?? [])].sort(),
      chainIds: [...(sub.chainIds ?? [])].sort(),
      ...(monitorDigest ? { monitorDigest } : {}),
    })
  );
}

/**
 * 监控源的流量新鲜度摘要。
 *
 * 用快照的 `fetchedAt` 而不是节点内容：节点内容变了摘要自然会变，而「同一份流量被
 * 重新抓过一次」不该白白让缓存失效——`fetchedAt` 只在真正刷新时更新，粒度正好。
 * 没有监控源时返回空串，哈希与升级前完全一致，不影响纯机场订阅。
 */
export function buildMonitorDigest(
  targets: ReadonlyArray<{ id: string; kind: string }>,
  snapshots: ReadonlyArray<SnapshotRecord | null>
): string {
  const parts: string[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    if (targets[index].kind !== "monitor") continue;
    const snapshot = snapshots[index];
    parts.push(`${targets[index].id}@${snapshot?.fetchedAt ?? "none"}`);
  }
  return parts.sort().join("|");
}

/**
 * 生成前规范化配置：`dnsYaml` 为空白字符串时视为未提供。
 * 生成器把任何字符串类型的 `dnsYaml` 都当作显式基础配置并跳过默认 general 段，
 * 而 `buildDefaultUserConfig` 的默认值恰好是空串，直接透传会丢失 mixed-port/dns 等默认段。
 */
export function normalizeConfigForGeneration(config: Record<string, unknown>): Record<string, unknown> {
  if (typeof config.dnsYaml === "string" && config.dnsYaml.trim() === "") {
    const rest = { ...config };
    delete rest.dnsYaml;
    return rest;
  }
  return config;
}

async function runWithConcurrency<T, R>(
  limit: number,
  items: T[],
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function run() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => run());
  await Promise.all(runners);
  return results;
}

/**
 * 该订阅实际要生成哪些链。
 *
 * 链在订阅里就是一个「源」：只有 `chainIds` 里点名的链才会进这条订阅的配置，
 * 全局链不会漏进每一条订阅。停用的链保留在结果里，由解析层给出 `disabled` 状态。
 */
export function selectSubscriptionChains(
  config: Record<string, unknown>,
  sub: Pick<StoredSubscription, "chainIds">
): ProxyChain[] {
  const ids = Array.isArray(sub.chainIds) ? sub.chainIds : [];
  if (ids.length === 0) return [];
  const wanted = new Set(ids);
  return normalizeProxyChains(config.proxyChains).filter((chain) => wanted.has(chain.id));
}

type SourceLike = { id: string; enabled: boolean; nodeRenames?: NodeRenames };

/**
 * 订阅实际用到的源：`all` = 全部已启用源，`explicit` = 只取点名的源。
 * `extraIds` 是链引用节点所在的源，订阅没勾也要一起进快照，否则链的组引用会悬空。
 */
function targetSources<T extends SourceLike>(
  sub: Pick<StoredSubscription, "sourceIds"> & { sourceMode?: SubscriptionSourceMode },
  sources: T[],
  extraIds: string[]
): T[] {
  const enabled = sources.filter((source) => source.enabled);
  const byId = new Map(enabled.map((source) => [source.id, source]));
  const picked =
    resolveSourceMode(sub) === "all"
      ? enabled
      : sub.sourceIds
          .map((id) => byId.get(id))
          .filter((source): source is T => Boolean(source));

  const used = new Set(picked.map((source) => source.id));
  const out = [...picked];
  for (const id of extraIds) {
    if (used.has(id)) continue;
    const source = byId.get(id);
    if (!source) continue;
    used.add(id);
    out.push(source);
  }
  return out;
}

/**
 * 跨源去重键。
 *
 * 普通节点按内容指纹去重（改名不影响身份，凭据/端口变化即视为新节点）。
 * 信息节点（`剩余流量：…` 这类）不能这样算：它们的节点体通常就是 `{type:"direct"}`，
 * 指纹完全一致，第二个源的同类型信息节点会被整条丢掉，只留下一条把两个源 id 并起来。
 * 源内去重（`dedupeParsedNodes`）早已按「名称 + 内容」算键，这里与之对齐。
 */
function mergeNodeDedupeKey(node: ParsedNode): string {
  const contentKey = buildNodeContentKey(node);
  const name = typeof node.name === "string" ? node.name.trim() : "";
  return isSubscriptionInfoNodeName(name) ? `${name}\u0000${contentKey}` : contentKey;
}


/**
 * 命名模板用到地区变量时，把「节点名读不出地区的 IPv4」交给线上 GeoIP 兜底。
 *
 * 没有候选 IP 时返回 undefined：不读 KV、不发请求。`deps.env` 缺席（cron / 单测）
 * 也不联网——那种情况下 `{flag}` 只按节点名判断。
 */
async function geoLookupFor(
  deps: PipelineDeps,
  targets: ReadonlyArray<{ nodeNameTemplate?: string }>,
  snapshots: ReadonlyArray<SnapshotRecord | null>
): Promise<GeoIpLookup | undefined> {
  if (!deps.env) return undefined;
  const ips = new Set<string>();
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index];
    if (!snapshot) continue;
    for (const ip of collectGeoLookupIps(snapshot.nodes, targets[index]?.nodeNameTemplate)) {
      ips.add(ip);
    }
  }
  if (ips.size === 0) return undefined;
  return createGeoIpLookup({ ips, kv: deps.env.SUBBOOST_KV });
}
/**
 * 按源顺序合并快照里的节点：去重键相同的只保留首次出现，再套用该源的节点改名。
 * 订阅生成与配置预览共用，保证两边看到的节点集合一致。
 *
 * 同一内容出现在多个源时，除了保留首个节点，还要把后出现的源 id 并进 `_sourceIds`：
 * 链的节点引用是 (源, 指纹)，只在首个源里记名会让「引用第二个源」永远解析不到。
 */
function mergeSnapshotNodes(
  targets: ReadonlyArray<{
    id: string;
    /** 源名称，供模板的 `{sourceName}` 使用 */
    name?: string;
    /** 源类型：只有 `monitor` 源的节点受订阅级监控白名单约束 */
    kind?: string;
    nodeRenames?: NodeRenames;
    nodeNameTemplate?: string;
  }>,
  snapshots: ReadonlyArray<SnapshotRecord | null>,
  options: { monitorNodeIds?: readonly string[]; ipCountry?: GeoIpLookup } = {}
): ParsedNode[] {
  const monitorWanted = new Set(
    (options.monitorNodeIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0)
  );
  // 旧白名单存的是完整展示名（含流量数字），刷新后失配；按名称主体兜底
  const monitorWantedCores = new Set([...monitorWanted].map(monitorNameCore));
  const seen = new Map<string, ParsedNode>();
  const nodes: ParsedNode[] = [];
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index];
    if (!snapshot) continue;
    // 同一份快照的节点数不超过源上限，重命名只影响展示名，不影响去重身份
    const renames = targets[index]?.nodeRenames;
    // 模板按整源求值（去重是源内的），再逐节点套用；手动改名在 resolveNodeNames 里已优先
    const template = targets[index]?.nodeNameTemplate;
    // 源名按源传入：`{sourceName}` 取的是这条源的名字，而不是节点自己的名字
    const resolved = resolveNodeNames(snapshot.nodes, renames, template, targets[index]?.name, options.ipCountry);
    const isMonitor = targets[index]?.kind === "monitor";
    for (const node of snapshot.nodes) {
      const key = mergeNodeDedupeKey(node);
      const existing = seen.get(key);
      if (existing) {
        const sourceIds = getNodeSourceIds(existing);
        const nextId = targets[index].id;
        if (!sourceIds.includes(nextId)) {
          existing[SOURCE_IDS_KEY] = [...sourceIds, nextId];
        }
        continue;
      }
      // 先记源再改名：`_originName` 记的是源里的原始名，展示名随改名走
      const withSource = withNodeSourceId(node, targets[index].id);
      const display = resolved.get(nodeOrderEntry(node));
      const merged = display
        ? ({ ...(withSource as unknown as Record<string, unknown>), name: display.name } as unknown as ParsedNode)
        : withSource;
      /*
       * 订阅级监控白名单按「展示名」匹配：用户在订阅里勾选看到的就是这个名字。
       * 放在合并之后过滤，`seen` 仍按全量登记——否则先被过滤掉的节点会让后续源
       * 里同名的节点插进来，白名单就形同虚设。
       */
      seen.set(key, merged);
      if (isMonitor && monitorWanted.size > 0) {
        const displayName = typeof merged.name === "string" ? merged.name : "";
        // 白名单里可能是展示名（旧数据）、名称主体或服务器 id（改名/刷新都不受影响）。
        // 展示名兜底要同时比「现在的名字」与「源里的原名」：套了命名模板之后主体会变，
        // 只比展示名会让旧白名单静默丢节点。
        const serverId = monitorServerIdOf(merged);
        const matched =
          monitorWanted.has(displayName) ||
          (serverId !== "" && monitorWanted.has(serverId)) ||
          monitorWantedCores.has(monitorNameCore(displayName)) ||
          monitorWantedCores.has(monitorNameCore(getNodeOriginName(merged)));
        if (!matched) continue;
      }
      nodes.push(merged);
    }
  }
  return nodes;
}

/**
 * 订阅勾选的源「一个都不在了」——删掉源的必然结果，不是生成失败。
 *
 * 只要还有源存在（哪怕被停用、或还没抓到快照）就不算这种情况：那种订阅仍按原来的
 * 「无节点」处理，等源恢复。命中这里时输出占位节点，而不是把配置放宽成全部启用源。
 */
function boundSourcesVanished(
  sub: Pick<StoredSubscription, "sourceIds"> & { sourceMode?: SubscriptionSourceMode },
  sources: ReadonlyArray<{ id: string }>
): boolean {
  if (resolveSourceMode(sub) !== "explicit") return false;
  const alive = new Set(sources.map((source) => source.id));
  return sub.sourceIds.every((id) => !alive.has(id));
}

/**
 *
 * 语义见 `@subboost/core/subscription/node-order`：已排好的节点在前，其余按源顺序追加在末尾。
 * 输出顺序同时决定 `proxies:` 段与各组内节点的先后——这正是客户端「排序=默认」看到的东西。
 */
function orderNodes(config: Record<string, unknown>, nodes: ParsedNode[]): ParsedNode[] {
  return applyNodeOrder(nodes, normalizeNodeOrder(config.nodeOrder));
}

function aggregateUserInfo(
  targets: ReadonlyArray<{ kind: string }>,
  snapshots: Array<SnapshotRecord | null>
): SubscriptionResponseInfo | null {
  const remoteSnapshots: SnapshotRecord[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    if (targets[index].kind !== "remote") continue;
    const snapshot = snapshots[index];
    if (!snapshot) return null;
    remoteSnapshots.push(snapshot);
  }
  if (remoteSnapshots.length === 0) return null;

  let upload = 0;
  let download = 0;
  let total = 0;
  let expire: number | undefined;
  for (const snapshot of remoteSnapshots) {
    const info = snapshot.userInfo;
    if (
      !info ||
      typeof info.upload !== "number" ||
      typeof info.download !== "number" ||
      typeof info.total !== "number"
    ) {
      return null;
    }
    upload += info.upload;
    download += info.download;
    total += info.total;
    if (typeof info.expire === "number") {
      expire = expire === undefined ? info.expire : Math.min(expire, info.expire);
    }
  }

  return {
    upload,
    download,
    total,
    ...(expire !== undefined ? { expire } : {}),
  };
}

export async function generateSubscription(
  deps: PipelineDeps,
  sub: StoredSubscription,
  opts: {
    onDemand: boolean;
    /**
     * 调用方已读过的数据直接传入：一轮刷新里 M 条订阅共用同一份配置、源列表与全源快照，
     * 不必每条订阅各读一遍 KV。按需生成不传，仍按 targets 现场读/补快照。
     */
    config?: Record<string, unknown>;
    sources?: SourceDto[];
    /** 按源 id 预读的快照；缺省时按 targets 批量现读 */
    snapshots?: Map<string, SnapshotRecord | null>;
  }
): Promise<GenerateSubscriptionResult> {
  const { store } = deps;
  // 配置要先读：链是订阅级选择，得先知道这个订阅挂了哪些链，才能把它们的源并进目标集合
  const config = opts.config ?? (await store.getConfig()).config;
  const chains = selectSubscriptionChains(config, sub);
  const sources = opts.sources ?? (await store.listSources());
  const targets = targetSources(sub, sources, collectChainSourceIds(chains));
  const deadline = opts.onDemand
    ? deps.now().getTime() + ON_DEMAND_SOFT_DEADLINE_MS
    : Number.POSITIVE_INFINITY;

  // 一次批量读拿到全部快照（N 个源只消耗 ⌈N/100⌉ 次 KV 操作）；刷新路径直接吃预读结果，
  // 避免每条订阅各读一遍。按需路径不预读：缺快照要现场补齐，不能吃旧数据。
  const preloadedSnapshots = opts.snapshots;
  const existing = preloadedSnapshots
    ? targets.map((source) => preloadedSnapshots.get(source.id) ?? null)
    : await store.getSnapshots(targets.map((source) => source.id));

  // 缺快照且允许按需抓取时并发补齐：串行抓取会让客户端一直等到超时。
  // 单个源失败不阻塞整体，用已有快照继续出结果。
  const snapshots = await runWithConcurrency(
    ON_DEMAND_CONCURRENCY,
    targets.map((source, index) => ({ source, index })),
    async ({ source, index }): Promise<SnapshotRecord | null> => {
      const snapshot = existing[index];
      if (snapshot || !opts.onDemand) return snapshot;
      // 剩余预算同时是单次抓取的超时上限：预算耗尽就完全不发起抓取，
      // 否则一个完整的 15s × 3 次尝试会远越过客户端自己的超时，用户只看到「拉取失败」。
      const remainingMs = deadline - deps.now().getTime();
      if (remainingMs <= 0) return null;
      const refreshed = await refreshSource(
        source,
        {
          fetchText: deps.fetchText,
          defaultUserAgent: deps.defaultUserAgent,
          now: deps.now,
        },
        // 重试会成倍消耗预算，按需路径只允许一次尝试：总量上限由剩余预算直接推出
        { timeoutMs: remainingMs, maxRetries: 0 }
      );
      if (!refreshed.ok) return null;
      try {
        await store.putSnapshot(refreshed.snapshot);
      } catch {
        // 写快照失败不影响本次输出，下次拉取会重试
      }
      return refreshed.snapshot;
    }
  );

  const ipCountry = await geoLookupFor(deps, targets, snapshots);
  const mergedNodes = orderNodes(
    config,
    mergeSnapshotNodes(targets, snapshots, { monitorNodeIds: sub.monitorNodeIds ?? [], ipCountry })
  );
  // 绑定的源被删光时输出占位节点：链接仍然可用，客户端节点列表里直接看到原因，
  // 而不是 503 让客户端抱着旧配置不动，也不是放宽成「全部启用源」。
  const nodes =
    mergedNodes.length === 0 && boundSourcesVanished(sub, sources)
      ? [createEmptySubscriptionNode()]
      : mergedNodes;

  if (nodes.length === 0) return { kind: "no-nodes" };

  const options = buildGenerateOptionsFromConfig(normalizeConfigForGeneration(config), {
    nodes,
    proxyChains: chains,
  });
  const yaml = generateClashYaml(options);
  const info = aggregateUserInfo(targets, snapshots);

  const cache: CacheRecord = {
    subscriptionId: sub.id,
    yaml,
    shareLinks: buildBase64Subscription(nodes).body,
    v2raynLinks: buildV2rayNInnerSubscription(nodes).body,
    contentHash: await sha256Hex(yaml),
    nodeCount: nodes.length,
    generatedAt: deps.now().toISOString(),
    // 与命中路径用同一个 digest 口径，否则刚生成的缓存下一次访问就判为不命中，
    // 每次请求都会重算一遍配置
    configHash: await computeSubscriptionCacheHash(
      config,
      sub,
      buildMonitorDigest(targets, snapshots)
    ),
  };
  await store.putCache(cache);
  return { kind: "ok", cache, info };
}


/**
 * 「节点排序」画布的数据源：这条订阅实际会生成的节点，按配置里已保存的顺序排好。
 *
 * 与订阅生成走同一条合并链路（`targetSources` + `mergeSnapshotNodes`），所以画布上的序号
 * 就是输出 YAML 里的先后；两处口径一旦分叉，用户排完保存后会看到「界面没变、配置变了」。
 *
 * 只读：不抓上游、不写快照/缓存，缺快照的源在 `sources[].missingSnapshot` 里标出来。
 * 节点过多时按 `MAX_CANVAS_NODES` 截断（画布全量渲染，虚拟化与跨行拖拽不兼容）。
 */
export async function loadSubscriptionNodes(
  deps: PipelineDeps,
  sub: StoredSubscription,
  options: { order?: "saved" | "source" } = {}
): Promise<SubscriptionCanvasNodes> {
  const { store } = deps;
  const { config } = await store.getConfig();
  const chains = selectSubscriptionChains(config, sub);
  const sources = await store.listSources();
  const targets = targetSources(sub, sources, collectChainSourceIds(chains));
  const snapshots = await store.getSnapshots(targets.map((source) => source.id));

  // order=source：画布要「重置为源顺序」时用，跳过自定义顺序，等价于清空 nodeOrder 之后的输出
  const ipCountry = await geoLookupFor(deps, targets, snapshots);
  const merged = mergeSnapshotNodes(targets, snapshots, { monitorNodeIds: sub.monitorNodeIds ?? [], ipCountry });
  const ordered = options.order === "source" ? merged : orderNodes(config, merged);
  // 画布与真实输出同口径：删光绑定源的订阅在画布上也是那一个占位节点
  const canvasNodes =
    ordered.length === 0 && boundSourcesVanished(sub, sources)
      ? [createEmptySubscriptionNode()]
      : ordered;
  const capped = canvasNodes.slice(0, MAX_CANVAS_NODES);

  const sourceNames = new Map(sources.map((source) => [source.id, source.name]));
  const perSourceCount = new Map<string, number>();
  for (const node of ordered) {
    const sourceId = getNodeSourceIds(node)[0];
    if (!sourceId) continue;
    perSourceCount.set(sourceId, (perSourceCount.get(sourceId) ?? 0) + 1);
  }

  // 链落地节点在组里已被出口组顶替，画布上仍然要能看到它们（输出里它们确实存在于 proxies 段）
  const chainLandingKeys = new Set<string>();
  for (const chain of chains) {
    for (const ref of chain.landingNodes ?? []) {
      const key = (ref as { nodeKey?: unknown } | null)?.nodeKey;
      if (typeof key === "string" && key) chainLandingKeys.add(key);
    }
  }

  return {
    subscription: { id: sub.id, name: sub.name },
    nodeCount: canvasNodes.length,
    truncated: canvasNodes.length > capped.length,
    sources: targets.map((source, index) => ({
      id: source.id,
      name: source.name,
      nodeCount: perSourceCount.get(source.id) ?? 0,
      missingSnapshot: !snapshots[index],
    })),
    nodes: capped.map((node) => toCanvasNodeSummary(node, { sourceNames, chainLandingKeys })),
  };
}

export type ConfigPreview = {
  /** 参与预览的已启用源数量 */
  sourceCount: number;
  /** 其中已有节点快照的源数量：预览不抓上游，缺快照的源不贡献节点 */
  snapshotCount: number;
  nodeCount: number;
  proxyGroupCount: number;
  ruleProviderCount: number;
  /** 链式代理逐条解析结果：界面据此显示匹配数量与「为什么没生成」 */
  chains: Array<{
    id: string;
    name: string;
    exitGroupName: string;
    relayGroupName: string;
    relayCount: number;
    landingCount: number;
    status: ProxyChainStatus;
    active: boolean;
    /** 解析不到（源被删/停用或节点已不存在）的引用数 */
    missingRefs: number;
    error?: string;
  }>;
  /** 最终 rules 段，与订阅输出逐行一致 */
  rules: string[];
};

export type ConfigPreviewResult =
  | { ok: true; preview: ConfigPreview }
  | { ok: false; error: string };

/**
 * 用一份草稿配置试生成，供管理端保存前校验与展示最终规则。
 *
 * 只读：节点取自全部已启用源的现有快照（加上草稿里链所引用的源），不抓上游、不写快照/缓存/状态。
 * 生成失败（例如基础 YAML 写错）作为结果返回；KV 读失败等基础设施错误照常向上抛。
 *
 * 预览口径是「全部启用链」：草稿阶段要看得到每条链的状态，
 * 而实际下发时只生成订阅 `chainIds` 里点名的那几条。
 */
export async function previewConfig(
  deps: PipelineDeps,
  config: Record<string, unknown>
): Promise<ConfigPreviewResult> {
  const draftChains = normalizeProxyChains(config.proxyChains);
  // 链引用的源即使被停用也要读快照：链的节点可能恰好来自这些源
  const summaries = await deps.store.listSourceSummaries();
  // 预览是草稿级视图，没有订阅绑定语义，一律按「全部启用源」看
  const targets = targetSources({ sourceIds: [], sourceMode: "all" }, summaries, collectChainSourceIds(draftChains));
  const snapshots = await deps.store.getSnapshots(targets.map((source) => source.id));
  const ipCountry = await geoLookupFor(deps, targets, snapshots);
  const nodes = orderNodes(config, mergeSnapshotNodes(targets, snapshots, { ipCountry }));

  const generateOptions = buildGenerateOptionsFromConfig(normalizeConfigForGeneration(config), {
    nodes,
    proxyChains: draftChains,
  });

  try {
    // 链解析放在生成流程里：必须与生成看同一批节点（已过滤、协议白名单、名字唯一化），
    // 自己拿原始快照另解析一遍会在节点被过滤时给出"能生成"的假状态。
    const collect: { chains?: ResolvedProxyChain[] } = {};
    const clash = generateClashConfig(generateOptions, collect);
    // 订阅输出还要再序列化一次，这一步失败同样算生成失败
    configToYaml(clash);
    const resolvedChains = collect.chains ?? [];
    return {
      ok: true,
      preview: {
        sourceCount: targets.length,
        snapshotCount: snapshots.filter(Boolean).length,
        nodeCount: nodes.length,
        proxyGroupCount: clash["proxy-groups"]?.length ?? 0,
        ruleProviderCount: Object.keys(clash["rule-providers"] ?? {}).length,
        rules: clash.rules ?? [],
        chains: resolvedChains.map((chain) => ({
          id: chain.id,
          name: chain.name,
          exitGroupName: chain.exitGroupName,
          relayGroupName: chain.relayGroupName,
          relayCount: chain.relayNodes.length,
          landingCount: chain.landingNodes.length,
          status: chain.status,
          missingRefs: chain.missingRefs,
          active: chain.active,
          ...(chain.error ? { error: chain.error } : {}),
        })),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: sanitizeErrorMessage(err instanceof Error ? err.message : String(err), "生成失败"),
    };
  }
}

/**
 * 拿到已解析的订阅后生成或读缓存。
 * `/sub/<token>` 与 `/s/<code>` 两条入口共用这里的逻辑，保证两者输出完全一致。
 */
async function getOrGenerateForStored(
  deps: PipelineDeps,
  sub: StoredSubscription
): Promise<GetOrGenerateResult> {
  const { store } = deps;
  // 订阅拉取的热路径：配置、源摘要、缓存互不依赖，一起发出去，少两轮串行 KV 往返。
  const [{ config }, summaries, cached] = await Promise.all([
    store.getConfig(),
    store.listSourceSummaries(),
    store.getCache(sub.id),
  ]);

  // 监控源的流量不体现在配置里：哈希必须带上快照新鲜度，否则定时刷新拉到新数字后
  // 缓存永远命中，客户端会一直拿到第一次生成的剩余流量。
  //
  // 只有「没有 remote 源、也没有 monitor 源」时才真的不需要快照：纯手动源订阅既不聚合
  // subscription-userinfo，也没有监控摘要，读快照纯属白花 KV 往返。
  const targets = targetSources(sub, summaries, []);
  const needsSnapshots = targets.some(
    (source) => source.kind === "remote" || source.kind === "monitor"
  );
  const snapshots = needsSnapshots
    ? await store.getSnapshots(targets.map((source) => source.id))
    : [];
  const monitorDigest = buildMonitorDigest(targets, snapshots);

  const configHash = await computeSubscriptionCacheHash(config, sub, monitorDigest);
  if (cached && cached.configHash === configHash) {
    return {
      kind: "ok",
      sub,
      cache: cached,
      info: needsSnapshots ? aggregateUserInfo(targets, snapshots) : null,
    };
  }

  try {
    const generated = await generateSubscription(deps, sub, { onDemand: true, config });
    if (generated.kind === "no-nodes") {
      // 可用节点为 0 时按 F6 返回 503，不复用旧缓存
      return { kind: "no-nodes" };
    }
    return { kind: "ok", sub, cache: generated.cache, info: generated.info };
  } catch (err) {
    // 生成抛错（如配置非法）：有旧缓存则回退并记录状态，否则向上抛
    if (cached) {
      await recordGenerationError(deps, sub.id, err);
      return { kind: "ok", sub, cache: cached, info: aggregateUserInfo(targets, snapshots) };
    }
    throw err;
  }
}

/** 按订阅 token 输出（`/sub/<token>`） */
export async function getOrGenerateSubscription(
  deps: PipelineDeps,
  token: string
): Promise<GetOrGenerateResult> {
  const sub = await deps.store.findSubscriptionByToken(token);
  return sub ? getOrGenerateForStored(deps, sub) : { kind: "not-found" };
}

/** 按短链码输出（`/s/<code>`）；未命中或已撤销时与未知 token 一样返回 not-found */
export async function getOrGenerateSubscriptionByShortCode(
  deps: PipelineDeps,
  code: string
): Promise<GetOrGenerateResult> {
  const sub = await deps.store.findSubscriptionByShortCode(code);
  return sub ? getOrGenerateForStored(deps, sub) : { kind: "not-found" };
}


async function recordGenerationError(
  deps: PipelineDeps,
  subscriptionId: string,
  err: unknown
): Promise<void> {
  /*
   * 归到 `generate`：这是本函数唯一的调用点（`getOrGenerateForStored` 里包着
   * `generateSubscription` 的 catch）能给出的最贴近上下文——上游解析失败在 `refreshSource`
   * 里已经转成结果对象、不会抛到这里，而 `putCache` 写失败与生成失败在同一个 try 里、
   * 没有更细的信号可以区分。硬猜 `parse` / `cache` 只会让归因失真，统一记 `generate`。
   */
  recordMetric(deps.env, { name: "generation-error", stage: "generate" });
  try {
    const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    const status = await deps.store.getStatus();
    const now = deps.now().toISOString();
    await deps.store.putStatus({
      lastRunAt: status?.lastRunAt ?? now,
      lastTrigger: status?.lastTrigger ?? "manual",
      durationMs: status?.durationMs ?? 0,
      // 整轮刷新成功与否只由 refreshAll 维护：客户端按需生成失败只记到订阅条目里，
      // 否则一次生成报错会把「上次刷新成功」的结论覆盖成失败，状态页的陈旧度判断失真
      ...(status?.ok !== undefined ? { ok: status.ok } : {}),
      ...(status?.lastSuccessAt ? { lastSuccessAt: status.lastSuccessAt } : {}),
      ...(status?.error ? { error: status.error } : {}),
      sources: status?.sources ?? [],
      subscriptions: [
        ...(status?.subscriptions ?? []),
        { subscriptionId, ok: false, error: message },
      ],
    });
  } catch {
    // 状态写入失败不应影响订阅输出
  }
}

/**
 * 单次抓取的超时上限：即使整轮刷新还剩很多预算，也不让一个慢源吃掉全部时间。
 * 取与按需生成同量级的值，保证「一轮刷新里单个源最多占 20 秒」。
 *
 * 没有这个上限时，剩余预算（最坏 12 分钟）会被原样塞进一次抓取，
 * 第一个慢源就能把整轮拖到软截止之后，后面的源全部拿不到机会。
 */
export const REFRESH_FETCH_TIMEOUT_CEILING_MS = ON_DEMAND_SOFT_DEADLINE_MS;

export async function refreshAll(
  deps: PipelineDeps,
  opts: { trigger: "cron" | "manual" }
): Promise<{ status: StatusRecord } | { skipped: "locked" }> {
  const { store } = deps;
  const owner = `${opts.trigger}-${deps.now().toISOString()}`;
  const acquired = await store.acquireLock(owner);
  if (!acquired) return { skipped: "locked" };

  const startedAt = deps.now();
  const startedMs = startedAt.getTime();
  const deadline = startedMs + REFRESH_SOFT_DEADLINE_MS;
  let previous: StatusRecord | null = null;

  try {
    // 上一轮状态要先拿到：整轮失败时 catch 依赖它的 lastSuccessAt，不能和后续读合并成
    // 一个 Promise.all（任一读失败会让已完成的状态结果一起丢掉）。
    previous = await store.getStatus();
    // 源列表与订阅列表互不依赖：一起读，刷新启动少一轮串行往返
    const [sources, subs] = await Promise.all([
      store.listSources(),
      store.listStoredSubscriptions(),
    ]);
    const enabled = sources.filter((source) => source.enabled);

    const sourceResults = await runWithConcurrency(
      REFRESH_CONCURRENCY,
      enabled,
      async (source): Promise<RefreshSourceResult> => {
        const remainingMs = deadline - deps.now().getTime();
        // 预算耗尽就完全不发起抓取：软截止只能在「开始下一个源」时生效，
        // 放行一次完整抓取等于让这一轮继续穿透预算
        if (remainingMs <= 0) {
          return { ok: false, error: "deadline-exceeded" };
        }
        const result = await refreshSource(
          source,
          {
            fetchText: deps.fetchText,
            defaultUserAgent: deps.defaultUserAgent,
            now: deps.now,
          },
          {
            // 剩余预算与单源上限取小：重试会成倍消耗预算，这里只允许一次尝试
            timeoutMs: Math.min(remainingMs, REFRESH_FETCH_TIMEOUT_CEILING_MS),
            maxRetries: 0,
          }
        );
        if (result.ok) {
          try {
            await store.putSnapshot(result.snapshot);
          } catch (err) {
            return { ok: false, error: sanitizeErrorMessage(err instanceof Error ? err.message : String(err)) };
          }
        }
        return result;
      }
    );

    const sourceStatuses: SourceRefreshStatus[] = enabled.map((source, index) => {
      const result = sourceResults[index];
      if (result.ok) {
        return { sourceId: source.id, ok: true, nodeCount: result.snapshot.nodeCount };
      }
      return { sourceId: source.id, ok: false, error: result.error };
    });

    // 一轮刷新只读一次配置与全源快照，再交给每条订阅：以前 M 条订阅各自 getConfig /
    // listSources / getSnapshots，光重复读 KV 就是 3M 次往返，订阅越多越慢。
    // 读失败降级为 undefined，让各订阅按原路径自己读、自己报错，不把整轮刷新拖成失败。
    let config: Record<string, unknown> | undefined;
    try {
      config = (await store.getConfig()).config;
    } catch {
      config = undefined;
    }
    // 必须在源抓取之后读：这一轮刚写进去的快照才是订阅该用的版本
    let snapshotById: Map<string, SnapshotRecord | null> | undefined;
    try {
      const list = await store.getSnapshots(sources.map((source) => source.id));
      snapshotById = new Map(sources.map((source, index) => [source.id, list[index] ?? null]));
    } catch {
      snapshotById = undefined;
    }

    // 订阅之间没有共享写入（每条写自己的 cache key），并发生成只压缩 wall time；
    // runWithConcurrency 保序，状态列表仍按存储顺序输出。
    const subscriptionStatuses = await runWithConcurrency(
      REFRESH_GENERATE_CONCURRENCY,
      subs,
      async (sub): Promise<SubscriptionRefreshStatus> => {
        try {
          const generated = await generateSubscription(deps, sub, {
            onDemand: false,
            ...(config ? { config } : {}),
            sources,
            ...(snapshotById ? { snapshots: snapshotById } : {}),
          });
          if (generated.kind === "ok") {
            return { subscriptionId: sub.id, ok: true, nodeCount: generated.cache.nodeCount };
          }
          return { subscriptionId: sub.id, ok: false, error: "no-nodes" };
        } catch (err) {
          return {
            subscriptionId: sub.id,
            ok: false,
            error: sanitizeErrorMessage(err instanceof Error ? err.message : String(err)),
          };
        }
      }
    );

    const allOk =
      sourceStatuses.every((item) => item.ok) && subscriptionStatuses.every((item) => item.ok);
    const durationMs = Math.max(0, deps.now().getTime() - startedMs);
    const status: StatusRecord = {
      lastRunAt: startedAt.toISOString(),
      lastTrigger: opts.trigger,
      durationMs,
      ok: allOk,
      ...(allOk
        ? { lastSuccessAt: startedAt.toISOString() }
        : previous?.lastSuccessAt
          ? { lastSuccessAt: previous.lastSuccessAt }
          : {}),
      sources: sourceStatuses,
      subscriptions: subscriptionStatuses,
    };
    await store.putStatus(status);
    // 收尾才记：只有完整跑完的一轮才有「成功率」含义，中途 skipped（锁被占）不记
    recordMetric(deps.env, { name: "refresh", trigger: opts.trigger, ok: allOk, durationMs });
    return { status };
  } catch (err) {
    const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    const durationMs = Math.max(0, deps.now().getTime() - startedMs);
    try {
      await store.putStatus({
        lastRunAt: startedAt.toISOString(),
        lastTrigger: opts.trigger,
        durationMs,
        ok: false,
        error: message,
        ...(previous?.lastSuccessAt ? { lastSuccessAt: previous.lastSuccessAt } : {}),
        sources: previous?.sources ?? [],
        subscriptions: previous?.subscriptions ?? [],
      });
    } catch {
      // 状态写入失败不应掩盖原始错误
    }
    // 失败路径同样落一个点：刷新「静默不再更新」只能靠失败率曲线发现
    recordMetric(deps.env, { name: "refresh", trigger: opts.trigger, ok: false, durationMs });
    throw err;
  } finally {
    await store.releaseLock(owner);
  }
}

/**
 * 缓存内容的 ETag。首段是 YAML 内容的 sha256 摘要，只有内容真的变了 ETag 才变。
 *
 * 不要退回「配置哈希 + 节点数 + YAML 长度」：那不是内容身份。源刷新后节点内容变了、
 * 但节点数与 YAML 字节长度恰好相同（例如只换了等长的服务器名/密码）时它算出的 ETag 一模一样，
 * 客户端带 If-None-Match 会拿到 304 并继续沿用旧配置，表现为「订阅链接不自动更新，要重新绑定源」。
 * 内容摘要还保留了原有的省流量收益：快照重抓但节点没变时 YAML 字节相同 → 摘要相同 → 仍然 304。
 *
 * 升级前写入的旧缓存记录没有 contentHash，这里按需补算一次，避免留下假命中。
 */
export async function buildCacheETag(cache: CacheRecord): Promise<string> {
  const digest = cache.contentHash ?? (await sha256Hex(cache.yaml));
  return `"${digest.slice(0, 16)}-${cache.nodeCount}-${cache.yaml.length}"`;
}
