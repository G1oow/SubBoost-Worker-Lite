import { latestUpdatedAt } from "@subboost/server-core/records/latest-updated-at";
import { buildDefaultUserConfig } from "@subboost/core/config/defaults";
import {
  decryptString,
  encryptString,
  generateShortCode,
  generateToken,
  parseSecretList,
  sha256Hex,
} from "./crypto";
import { ApiError } from "./errors";
import {
  KEY_CONFIG,
  KEY_LOCK,
  KEY_SOURCES,
  KEY_STATUS,
  KEY_SUBS,
  KEY_UPDATE_CHECK,
  SHORT_CODE_PATTERN,
  TTL_CACHE,
  TTL_LOCK,
  TTL_SNAPSHOT,
  TTL_UPDATE_CHECK,
  type CacheRecord,
  type SnapshotRecord,
  type SourceDto,
  type SourceInput,
  type SourceSummary,
  type StatusRecord,
  type StoredSource,
  type StoredSubscription,
  type SubscriptionDto,
  type SubscriptionSourceMode,
  resolveSourceMode,
  type UpdateCheckRecord,
} from "./types";

/**
 * token 索引：`tokidx:<sha256(token)>` -> 整条 `StoredSubscription` 的 JSON。
 *
 * 以前索引值只存订阅 id，命中后还要再读整张 `meta:subs` 确认 tokenHash 没被轮换，
 * 订阅拉取的热路径因此固定多一次全表读。记录本身很小（不含节点数据），内联即可；
 * `meta:subs` 仍是唯一真相，索引只是快路径。
 */
export function tokenIndexKey(tokenHash: string): string {
  return `tokidx:${tokenHash}`;
}

/** 写入与回读之间的等待：KV 没有条件写，只能靠「写后回读」把竞争窗口压小 */
export const LOCK_SETTLE_MS = 150;

/*
 * `latestUpdatedAt` 从 `@subboost/server-core/records/latest-updated-at` 重新导出：
 * 管理端算 `baseUpdatedAt` 用的是同一个函数，口径不能各写一份。
 */
export { latestUpdatedAt };

/**
 * 短链索引：`short:{code}` -> subscriptionId。
 * 命中后再回订阅记录按 shortCode 双条件校验，避免残留索引指向已撤销的短链。
 */
export function shortCodeKey(code: string): string {
  return `short:${code}`;
}

export function snapshotKey(sourceId: string): string {
  return `nodes:${sourceId}`;
}

export function cacheKey(subscriptionId: string): string {
  return `cache:${subscriptionId}`;
}

function randomId(): string {
  return generateToken().slice(0, 22);
}

/**
 * ENCRYPTION_KEY 支持多值（逗号/空白分隔），第一把用于加密、全部用于解密。
 *
 * 轮换做法：把新密钥写在最前、旧密钥留在后面，新写入自动用新密钥，
 * 存量密文靠密文里的 key id 选回旧密钥，无需重新录入源或重建订阅。
 */
function requireEncryptionKeys(env: Env): string[] {
  const keys = parseSecretList(env.ENCRYPTION_KEY);
  if (keys.length === 0) throw new ApiError(503, "CONFIGURATION_ERROR", "ENCRYPTION_KEY 未配置");
  return keys;
}

/**
 * 解密失败的 KV key 只记一次日志。
 *
 * 失败的成因只有两类：升级前写入的明文记录，或 ENCRYPTION_KEY 变更。
 * 两种情况都按「未命中」处理（宁可重新抓一次 / 重新生成一次，也不让订阅输出 500），
 * 但热路径上每个请求都刷一行日志没有意义，所以同一条记录只记一次。
 */
const DECRYPT_FAILURE_LOGGED = new Set<string>();

function noteDecryptFailure(kvKey: string, reason: string): void {
  if (DECRYPT_FAILURE_LOGGED.has(kvKey)) return;
  DECRYPT_FAILURE_LOGGED.add(kvKey);
  // 带上原因：密钥标识未知（缺旧密钥）与格式不对（升级前的明文记录）处置方式完全不同
  console.warn(`[subboost] KV 记录解密失败，按未命中处理：${kvKey}（${reason}）`);
}

/** KV 里的结构化记录整体加密：写入前 JSON + encryptString，读出后 decryptString + JSON.parse */
async function encryptJson(value: unknown, keys: string[]): Promise<string> {
  return encryptString(JSON.stringify(value), keys[0]);
}

async function decryptJson<T>(
  kvKey: string,
  raw: string | null | undefined,
  keys: string[]
): Promise<T | null> {
  if (!raw) return null;
  try {
    return JSON.parse(await decryptString(raw, keys)) as T;
  } catch (err) {
    noteDecryptFailure(kvKey, err instanceof Error ? err.message : String(err));
    return null;
  }
}

async function readJsonArray<T>(kv: KVNamespace, key: string): Promise<T[]> {
  const value = await kv.get(key, "json");
  return Array.isArray(value) ? (value as T[]) : [];
}

async function readJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const value = await kv.get(key, "json");
  return value === null || value === undefined ? null : (value as T);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 只允许当前集合的精确排列；不让过期页面覆盖新增或删除的条目。 */
export function reorderByIds<T extends { id: string }>(items: T[], ids: string[]): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  if (ids.length !== items.length || new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) {
    throw new ApiError(409, "VALIDATION_ERROR", "列表已变化，请刷新后重试排序");
  }
  return ids.map((id) => byId.get(id)!);
}

/**
 * `deps.sleep` 只给测试注入瞬时实现用：锁回读前的等待在单测里没有实际意义。
 */
export function createStore(env: Env, deps: { sleep?: (ms: number) => Promise<void> } = {}) {
  const kv = env.SUBBOOST_KV;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  /*
   * token 索引的写入顺序不变量：**索引里的记录永远不能比 `meta:subs` 更宽松**。
   *
   * 索引是快路径，`meta:subs` 才是真相；两者只能靠「两次 KV 写中间失败」短暂不一致，
   * 那就必须让不一致的方向安全。原先的顺序是「先写 `meta:subs`、再写/删索引」，
   * 索引写失败会留下一条 `meta:subs` 里已经没有、索引里却完整的记录——`/sub/<token>`
   * 仍然出内容，等于删除订阅或轮换 token 没真正撤销。索引只存裸 id 时靠回表校验天然
   * 免疫，内联整条记录之后，这条顺序就是唯一的防线。
   *
   * 因此：撤销与收紧类（删除、轮换、更新绑定）先改索引再写 `meta:subs`，失败方向是
   * 「索引已失效」即 404；新增类（`createSubscription`）反过来先写 `meta:subs` 再写
   * 索引，失败方向是「凭据查不到」。两侧都只会少给权限，不会多给。
   */
  /** 把订阅记录整条写进 token 索引（覆盖旧格式的裸 id），详见 `tokenIndexKey` */
  async function writeTokenIndex(sub: StoredSubscription): Promise<void> {
    await kv.put(tokenIndexKey(sub.tokenHash), JSON.stringify(sub));
  }

  async function deleteTokenIndex(tokenHash: string): Promise<void> {
    await kv.delete(tokenIndexKey(tokenHash));
  }

  async function listStoredSources(): Promise<StoredSource[]> {
    return readJsonArray<StoredSource>(kv, KEY_SOURCES);
  }

  /**
   * 轻量源列表：不做 payload 解密，只保留生成订阅所需的路由信息。
   * 订阅缓存命中路径只需要 kind / enabled / nodeRenames，
   * 走 listSources() 会把每个手动源的整段节点文本都解一遍，纯属浪费。
   */
  async function listSourceSummaries(): Promise<SourceSummary[]> {
    // 与 listSources 一致：未配置密钥时 fail closed
    requireEncryptionKeys(env);
    const stored = await listStoredSources();
    return stored.map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      enabled: item.enabled,
      ...(item.nodeRenames && Object.keys(item.nodeRenames).length > 0
        ? { nodeRenames: item.nodeRenames }
        : {}),
      ...(item.nodeNameTemplate && item.nodeNameTemplate.length > 0
        ? { nodeNameTemplate: item.nodeNameTemplate }
        : {}),
    }));
  }

  /**
   * 源的 payload 三路编码。
   *
   * `remote` 存 URL、`manual` 存节点文本、`monitor` 存监控配置的 JSON。三者共用
   * `payloadEnc` 一个加密字段，所以读写必须成对：只改一边会让另一类源读出乱码。
   */
  function encodeSourcePayload(input: SourceInput): string {
    if (input.kind === "remote") return input.url ?? "";
    if (input.kind === "monitor") return JSON.stringify(input.monitorConfig ?? { baseUrl: "" });
    return input.manualText ?? "";
  }

  function decodeSourcePayload(
    stored: StoredSource,
    payload: string
  ): Pick<SourceDto, "url" | "manualText" | "monitorConfig"> {
    if (stored.kind === "remote") return { url: payload };
    if (stored.kind === "monitor") {
      try {
        const parsed = JSON.parse(payload) as unknown;
        if (parsed && typeof parsed === "object") {
          const record = parsed as Record<string, unknown>;
          const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl : "";
          const appPassword = typeof record.appPassword === "string" ? record.appPassword : "";
          const serverIds = Array.isArray(record.serverIds)
            ? record.serverIds.filter((id): id is string => typeof id === "string" && id.length > 0)
            : [];
          return {
            monitorConfig: {
              baseUrl,
              ...(appPassword ? { appPassword } : {}),
              ...(serverIds.length > 0 ? { serverIds } : {}),
            },
          };
        }
      } catch {
        // 落盘内容损坏时退回空配置：让界面能打开并重新填写，而不是整个源列表 500
      }
      return { monitorConfig: { baseUrl: "" } };
    }
    return { manualText: payload };
  }

  async function toSourceDto(stored: StoredSource): Promise<SourceDto> {
    const keys = requireEncryptionKeys(env);
    let payload: string;
    try {
      payload = await decryptString(stored.payloadEnc, keys);
    } catch {
      throw new ApiError(
        500,
        "INTERNAL_ERROR",
        "源数据解密失败，请重新录入源（ENCRYPTION_KEY 可能已更换）"
      );
    }
    return {
      id: stored.id,
      name: stored.name,
      kind: stored.kind,
      ...decodeSourcePayload(stored, payload),
      enabled: stored.enabled,
      ...(stored.userAgent ? { userAgent: stored.userAgent } : {}),
      ...(stored.nodeRenames && Object.keys(stored.nodeRenames).length > 0
        ? { nodeRenames: stored.nodeRenames }
        : {}),
      ...(stored.nodeNameTemplate && stored.nodeNameTemplate.length > 0
        ? { nodeNameTemplate: stored.nodeNameTemplate }
        : {}),
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }

  async function listSources(): Promise<SourceDto[]> {
    // 即使当前没有源也校验密钥，保证未配置密钥时 fail closed
    requireEncryptionKeys(env);
    const stored = await listStoredSources();
    return Promise.all(stored.map((item) => toSourceDto(item)));
  }

  /**
   * 整表替换。`options.baseUpdatedAt` 是客户端手里那份列表的版本（最大的 updatedAt）：
   * 与存储里当前的最大值对不上，说明别的标签页已经改过，直接 409 让前端重拉。
   *
   * 比对放在任何写入之前：拒绝时不能留下「保存了一半」的中间状态。
   */
  async function saveSources(
    inputs: SourceInput[],
    options: { baseUpdatedAt?: string } = {}
  ): Promise<SourceDto[]> {
    const keys = requireEncryptionKeys(env);
    const existing = await listStoredSources();
    if (options.baseUpdatedAt !== undefined && options.baseUpdatedAt !== latestUpdatedAt(existing)) {
      throw new ApiError(409, "CONFLICT", "数据已被其他标签页修改，请刷新后重试");
    }
    const existingById = new Map(existing.map((item) => [item.id, item]));
    const now = new Date().toISOString();
    const nextIds = new Set<string>();

    const stored: StoredSource[] = [];
    for (const input of inputs) {
      const previous = existingById.get(input.id ?? "");
      const id = previous?.id ?? randomId();
      nextIds.add(id);
      const payload = encodeSourcePayload(input);
      const nodeRenames =
        input.nodeRenames && Object.keys(input.nodeRenames).length > 0 ? input.nodeRenames : undefined;
      const nodeNameTemplate =
        input.nodeNameTemplate && input.nodeNameTemplate.length > 0 ? input.nodeNameTemplate : undefined;
      stored.push({
        id,
        name: input.name,
        kind: input.kind,
        payloadEnc: await encryptString(payload, keys[0]),
        enabled: input.enabled ?? true,
        ...(input.userAgent ? { userAgent: input.userAgent } : {}),
        ...(nodeRenames ? { nodeRenames } : {}),
        ...(nodeNameTemplate ? { nodeNameTemplate } : {}),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      });
    }

    await kv.put(KEY_SOURCES, JSON.stringify(stored));

    // 删除已移除源的快照（尽力而为，失败不影响保存结果）。互不依赖，并行清理：
    // 串行时耗时会随被删源数量叠加 KV 往返；单条失败不影响保存结果（下面已逐条吞掉错误）。
    await Promise.all(
      existing
        .filter((item) => !nextIds.has(item.id))
        .map((item) => kv.delete(snapshotKey(item.id)).catch(() => {}))
    );

    // 源集合或节点改名都会影响已生成的 YAML：清掉订阅缓存，下次访问重新生成。
    // 顺带把「指向已删除源」的绑定剔掉：删掉一个源不需要逐条重存订阅，刷新后自然
    // 只聚合仍然存在的源。剔空也保持 explicit——绝不退回「全部启用源」，否则用户没
    // 勾选过的源会悄悄进订阅（详见 `SubscriptionSourceMode`）。
    const subs = await listStoredSubscriptions();
    const pruned: StoredSubscription[] = [];
    const nextSubs = subs.map((sub) => {
      if (resolveSourceMode(sub) !== "explicit") return sub;
      const sourceIds = sub.sourceIds.filter((id) => nextIds.has(id));
      if (sourceIds.length === sub.sourceIds.length) return sub;
      // 剔除失效绑定改变了订阅记录：推进 updatedAt，避免另一标签页持旧 baseUpdatedAt 写覆盖
      const next = {
        ...sub,
        sourceIds,
        sourceMode: "explicit" as SubscriptionSourceMode,
        updatedAt: now,
      };
      pruned.push(next);
      return next;
    });
    if (pruned.length > 0) {
      // 记录内容变了（失效绑定被剔除），内联索引里那份副本要先重写：
      // 不变量：索引先收紧再写 meta:subs；不同 token 的索引 key 互不相干，可以并行
      await Promise.all(pruned.map((sub) => writeTokenIndex(sub)));
      await writeSubscriptions(nextSubs);
    }
    // 源集合变化会让所有订阅缓存失效，这里一次性清掉。并行是必须的：串行 N 次 KV delete
    // 会把「删一个源」的 PUT 拖到 N 倍往返，订阅越多用户越觉得点了删除没反应。
    await Promise.all(nextSubs.map((sub) => kv.delete(cacheKey(sub.id)).catch(() => {})));

    return Promise.all(stored.map((item) => toSourceDto(item)));
  }

  /** 仅调整存储顺序，不改密文、更新时间、节点快照或订阅缓存。 */
  async function reorderSources(ids: string[]): Promise<SourceDto[]> {
    requireEncryptionKeys(env);
    const stored = reorderByIds(await listStoredSources(), ids);
    await kv.put(KEY_SOURCES, JSON.stringify(stored));
    return Promise.all(stored.map(toSourceDto));
  }

  async function listStoredSubscriptions(): Promise<StoredSubscription[]> {
    return readJsonArray<StoredSubscription>(kv, KEY_SUBS);
  }

  async function toSubscriptionDto(
    stored: StoredSubscription,
    origin: string
  ): Promise<SubscriptionDto> {
    const keys = requireEncryptionKeys(env);
    let token: string;
    try {
      token = await decryptString(stored.tokenEnc, keys);
    } catch {
      throw new ApiError(
        500,
        "INTERNAL_ERROR",
        "订阅数据解密失败，请重新创建订阅（ENCRYPTION_KEY 可能已更换）"
      );
    }
    return {
      id: stored.id,
      name: stored.name,
      sourceIds: stored.sourceIds,
      sourceMode: resolveSourceMode(stored),
      chainIds: stored.chainIds ?? [],
      monitorNodeIds: stored.monitorNodeIds ?? [],
      link: `${origin}/sub/${token}`,
      // 创建订阅时 origin 为空，此时不产出半截短链
      ...(stored.shortCode && origin ? { shortLink: `${origin}/s/${stored.shortCode}` } : {}),
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }

  async function listSubscriptions(origin: string): Promise<SubscriptionDto[]> {
    requireEncryptionKeys(env);
    const stored = await listStoredSubscriptions();
    return Promise.all(stored.map((item) => toSubscriptionDto(item, origin)));
  }

  /** 仅调整订阅数组顺序，不改 token、更新时间与缓存。 */
  async function reorderSubscriptions(ids: string[], origin: string): Promise<SubscriptionDto[]> {
    requireEncryptionKeys(env);
    const stored = reorderByIds(await listStoredSubscriptions(), ids);
    await writeSubscriptions(stored);
    return Promise.all(stored.map((item) => toSubscriptionDto(item, origin)));
  }

  async function writeSubscriptions(subs: StoredSubscription[]): Promise<void> {
    await kv.put(KEY_SUBS, JSON.stringify(subs));
  }

  /**
   * 订阅集合的乐观并发校验。
   *
   * `meta:subs` 是一张整表单键：两个并发「读整表 → 改 → 写整表」会互相覆盖，输的那一次
   * 表现为订阅凭空少一条、或者已经签发出去的 token / 短链指向一条界面里再也看不到的记录。
   * 客户端把 `latestUpdatedAt(subs)` 一起带上来，与存储里的当前值对不上就 409，
   * 与 `saveSources` 用同一个口径、同一条文案。校验必须发生在任何写入之前：
   * 拒绝时不能留下「索引已删、记录还在」这类中间状态。
   *
   * 字段缺省时不校验：老客户端与脚本保持旧行为。
   *
   * 残余窗口：KV 没有条件写，读与写之间仍可能被另一次写插入（P1-2「单记录 + 索引」
   * 才是结构性解法）。这里把「完全无保护」变成「只在极窄窗口内可能覆盖」，
   * 且冲突方向固定为 409，不再是静默丢数据。
   */
  function assertSubsVersion(current: StoredSubscription[], baseUpdatedAt?: string): void {
    if (baseUpdatedAt === undefined) return;
    if (baseUpdatedAt !== latestUpdatedAt(current)) {
      throw new ApiError(409, "CONFLICT", "数据已被其他标签页修改，请刷新后重试");
    }
  }

  async function createSubscription(input: {
    name: string;
    sourceIds: string[];
    sourceMode?: SubscriptionSourceMode;
    chainIds?: string[];
    monitorNodeIds?: string[];
  },
  options: { baseUpdatedAt?: string } = {}
): Promise<{ dto: SubscriptionDto; token: string }> {
    const keys = requireEncryptionKeys(env);
    const subs = await listStoredSubscriptions();
    assertSubsVersion(subs, options.baseUpdatedAt);
    const token = generateToken();
    const tokenHash = await sha256Hex(token);
    const now = new Date().toISOString();
    const stored: StoredSubscription = {
      id: randomId(),
      name: input.name,
      tokenHash,
      tokenEnc: await encryptString(token, keys[0]),
      sourceIds: resolveSourceMode(input) === "all" ? [] : input.sourceIds,
      sourceMode: resolveSourceMode(input),
      chainIds: input.chainIds ?? [],
      monitorNodeIds: input.monitorNodeIds ?? [],
      createdAt: now,
      updatedAt: now,
    };
    subs.push(stored);
    await writeSubscriptions(subs);
    await writeTokenIndex(stored);
    return { dto: await toSubscriptionDto(stored, ""), token };
  }

  async function deleteSubscription(
    id: string,
    options: { baseUpdatedAt?: string } = {}
  ): Promise<boolean> {
    const subs = await listStoredSubscriptions();
    // 版本校验必须在「记录还在不在」之前：另一个标签页已经删掉这条时，
    // 老客户端拿到 404 只会原地失效，而管理端只对 409 重拉整表，
    // 于是已删除的卡片会一直留在界面上。交由 409 让它刷新即可。
    assertSubsVersion(subs, options.baseUpdatedAt);
    const target = subs.find((item) => item.id === id);
    if (!target) return false;
    await deleteTokenIndex(target.tokenHash);
    await writeSubscriptions(subs.filter((item) => item.id !== id));
    await kv.delete(cacheKey(id));
    if (target.shortCode) await kv.delete(shortCodeKey(target.shortCode));
    return true;
  }

  /**
   * 轮换 token。短链同样是一条访问凭据，轮换时一并撤销，
   * 否则「旧链接立即失效」对已经泄露的短链不成立。
   */
  async function rotateSubscriptionToken(
    id: string,
    origin: string,
    options: { baseUpdatedAt?: string } = {}
  ): Promise<SubscriptionDto | null> {
    const keys = requireEncryptionKeys(env);
    const subs = await listStoredSubscriptions();
    const index = subs.findIndex((item) => item.id === id);
    if (index < 0) return null;
    assertSubsVersion(subs, options.baseUpdatedAt);

    const previous = subs[index];
    const { shortCode } = previous;
    const token = generateToken();
    const tokenHash = await sha256Hex(token);
    const rotated: StoredSubscription = {
      ...previous,
      tokenHash,
      tokenEnc: await encryptString(token, keys[0]),
      updatedAt: new Date().toISOString(),
    };
    delete rotated.shortCode;
    subs[index] = rotated;
    await deleteTokenIndex(previous.tokenHash);
    await writeSubscriptions(subs);
    await writeTokenIndex(rotated);
    if (shortCode) await kv.delete(shortCodeKey(shortCode));
    return toSubscriptionDto(rotated, origin);
  }

  /**
   * 更新订阅的名称、所含源与所含链。链接与 token 保持不变，
   * 但源/链集合变化会改变生成的 YAML，因此必须清掉该订阅的缓存。
   *
   * `options.baseUpdatedAt` 是客户端手里那份**订阅列表**的版本（`latestUpdatedAt`）：
   * 写的是整张表，比较的就必须是整张表。原先比对的是这一条记录的 updatedAt，
   * 挡不住「A 改订阅 1、B 改订阅 2」这种互相整表覆盖。
   */
  async function updateSubscription(
    id: string,
    patch: {
      name?: string;
      sourceIds?: string[];
      sourceMode?: SubscriptionSourceMode;
      chainIds?: string[];
      monitorNodeIds?: string[];
    },
    origin: string,
    options: { baseUpdatedAt?: string } = {}
  ): Promise<SubscriptionDto | null> {
    const subs = await listStoredSubscriptions();
    const index = subs.findIndex((item) => item.id === id);
    if (index < 0) return null;

    const previous = subs[index];
    assertSubsVersion(subs, options.baseUpdatedAt);

    // 只传 sourceIds 的老客户端没有模式概念：沿用当前模式，别把 explicit 的空绑定
    // 解释成「全部启用源」——那等于悄悄扩大订阅范围
    const sourceMode = patch.sourceMode ?? resolveSourceMode(previous);
    const updated: StoredSubscription = {
      ...previous,
      sourceMode,
      sourceIds: sourceMode === "all" ? [] : patch.sourceIds ?? previous.sourceIds,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.chainIds !== undefined ? { chainIds: patch.chainIds } : {}),
      ...(patch.monitorNodeIds !== undefined ? { monitorNodeIds: patch.monitorNodeIds } : {}),
      updatedAt: new Date().toISOString(),
    };
    subs[index] = updated;
    await writeTokenIndex(updated);
    await writeSubscriptions(subs);
    await kv.delete(cacheKey(id));
    return toSubscriptionDto(updated, origin);
  }

  /**
   * 按 token 找订阅（订阅拉取热路径）。
   *
   * 索引里内联了整条记录，命中时只读 1 次 KV；升级前写入的索引值是裸 id，
   * 退回全表查找，不做数据迁移。索引可能指向已轮换/删除的旧记录，
   * 所以 `tokenHash` 必须自洽，校验不过一律按未命中处理（`meta:subs` 才是真相）。
   */
  async function findSubscriptionByToken(token: string): Promise<StoredSubscription | null> {
    const tokenHash = await sha256Hex(token);
    const raw = await kv.get(tokenIndexKey(tokenHash), "text");
    if (!raw) return null;

    // 升级前写入的索引值是裸 id：退回全表查找，不做数据迁移
    if (!raw.startsWith("{")) {
      const subs = await listStoredSubscriptions();
      return subs.find((item) => item.id === raw && item.tokenHash === tokenHash) ?? null;
    }

    try {
      const record = JSON.parse(raw) as StoredSubscription;
      if (record && record.tokenHash === tokenHash && typeof record.id === "string") return record;
    } catch {
      // 索引损坏按未命中处理，下一次写入会重建成新格式
    }
    return null;
  }

  /**
   * 为订阅生成短链。同一订阅最多保留一条，重复调用幂等返回现有短码。
   * 短码是 16 字符 base64url（96 bit 熵），索引 `short:{code}` -> subscriptionId。
   */
  async function createShortLink(
    id: string,
    origin: string,
    options: { baseUpdatedAt?: string } = {}
  ): Promise<SubscriptionDto | null> {
    requireEncryptionKeys(env);
    const subs = await listStoredSubscriptions();
    const index = subs.findIndex((item) => item.id === id);
    if (index < 0) return null;
    assertSubsVersion(subs, options.baseUpdatedAt);

    const previous = subs[index];
    if (previous.shortCode) return toSubscriptionDto(previous, origin);

    let code = "";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateShortCode();
      if (await kv.get(shortCodeKey(candidate), "text")) continue;
      code = candidate;
      break;
    }
    if (!code) throw new ApiError(500, "INTERNAL_ERROR", "短链生成失败，请重试");

    // 先占索引再写订阅记录：中途失败最多留下一条指向不存在订阅的索引，
    // findSubscriptionByShortCode 的双条件校验会把它当成未命中。
    await kv.put(shortCodeKey(code), previous.id);
    const updated: StoredSubscription = {
      ...previous,
      shortCode: code,
      updatedAt: new Date().toISOString(),
    };
    subs[index] = updated;
    await writeTokenIndex(updated);
    await writeSubscriptions(subs);
    return toSubscriptionDto(updated, origin);
  }

  /** 撤销短链：清订阅记录里的短码并删索引。本来没有短链时幂等返回当前状态。 */
  async function revokeShortLink(
    id: string,
    origin: string,
    options: { baseUpdatedAt?: string } = {}
  ): Promise<SubscriptionDto | null> {
    const subs = await listStoredSubscriptions();
    const index = subs.findIndex((item) => item.id === id);
    if (index < 0) return null;
    assertSubsVersion(subs, options.baseUpdatedAt);

    const previous = subs[index];
    if (!previous.shortCode) return toSubscriptionDto(previous, origin);

    const { shortCode } = previous;
    const updated: StoredSubscription = {
      ...previous,
      updatedAt: new Date().toISOString(),
    };
    delete updated.shortCode;
    subs[index] = updated;
    await writeTokenIndex(updated);
    await writeSubscriptions(subs);
    await kv.delete(shortCodeKey(shortCode));
    return toSubscriptionDto(updated, origin);
  }

  /**
   * 轮换短链：作废旧短码并签发新短码，token 链接保持不变。
   *
   * 与 createShortLink 的幂等语义不同，每次调用都换新码——短链外泄后只需要换分享入口，
   * 已导入的客户端仍可继续用原 token 链接。
   */
  async function rotateShortLink(
    id: string,
    origin: string,
    options: { baseUpdatedAt?: string } = {}
  ): Promise<SubscriptionDto | null> {
    requireEncryptionKeys(env);
    const subs = await listStoredSubscriptions();
    const index = subs.findIndex((item) => item.id === id);
    if (index < 0) return null;
    assertSubsVersion(subs, options.baseUpdatedAt);

    const previous = subs[index];
    const previousCode = previous.shortCode;

    let code = "";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateShortCode();
      if (await kv.get(shortCodeKey(candidate), "text")) continue;
      code = candidate;
      break;
    }
    if (!code) throw new ApiError(500, "INTERNAL_ERROR", "短链生成失败，请重试");

    // 先占新索引再写订阅记录：中途失败时记录里仍是旧短码，旧短链继续可用。
    await kv.put(shortCodeKey(code), previous.id);
    const updated: StoredSubscription = {
      ...previous,
      shortCode: code,
      updatedAt: new Date().toISOString(),
    };
    subs[index] = updated;
    await writeTokenIndex(updated);
    await writeSubscriptions(subs);
    if (previousCode && previousCode !== code) await kv.delete(shortCodeKey(previousCode));
    return toSubscriptionDto(updated, origin);
  }

  /**
   * 按短码解析订阅。索引命中后还要与订阅记录里的 shortCode 对齐，
   * 这样残留索引（例如撤销时的写失败）不会把已经撤销的短链复活。
   */
  async function findSubscriptionByShortCode(code: string): Promise<StoredSubscription | null> {
    if (!SHORT_CODE_PATTERN.test(code)) return null;
    const id = await kv.get(shortCodeKey(code), "text");
    if (!id) return null;
    const subs = await listStoredSubscriptions();
    return subs.find((item) => item.id === id && item.shortCode === code) ?? null;
  }

  async function getConfig(): Promise<{ config: Record<string, unknown>; isDefault: boolean }> {
    const stored = await readJson<Record<string, unknown>>(kv, KEY_CONFIG);
    if (!isPlainObject(stored)) {
      return { config: buildDefaultUserConfig("standard") as unknown as Record<string, unknown>, isDefault: true };
    }
    return { config: stored, isDefault: false };
  }

  async function putConfig(config: Record<string, unknown>): Promise<void> {
    await kv.put(KEY_CONFIG, JSON.stringify(config));
  }

  async function resetConfig(): Promise<void> {
    await kv.delete(KEY_CONFIG);
  }

  /**
   * 快照与缓存和源 payload 用同一套加密：KV 里不得留明文 server / port / 密码。
   * 读不出来（升级前的明文记录、ENCRYPTION_KEY 变更）按未命中处理，由调用方重新抓取/生成。
   */
  async function getSnapshot(sourceId: string): Promise<SnapshotRecord | null> {
    const keys = requireEncryptionKeys(env);
    const raw = await kv.get(snapshotKey(sourceId), "text");
    return decryptJson<SnapshotRecord>(snapshotKey(sourceId), raw, keys);
  }

  // Workers 批量读上限是 100 个 key，超过就分片并发读（每片仍只算 1 次操作）
  const KV_BULK_READ_LIMIT = 100;

  /**
   * 批量读取多个源的快照，返回与 sourceIds 等长的数组（缺失为 null）。
   * 走 KV 批量读：N 个源只消耗 ⌈N/100⌉ 次外部操作，而不是 N 次串行往返。
   *
   * 记录是密文，所以批量读取 `text`、解密在本地做（每片仍只算 1 次操作）。
   * 不要为了「拿到对象」退回逐 key 的 `kv.get(key, "json")`——那会变成 N 次往返。
   */
  async function getSnapshots(sourceIds: string[]): Promise<Array<SnapshotRecord | null>> {
    if (sourceIds.length === 0) return [];
    const keys = requireEncryptionKeys(env);

    const chunks: string[][] = [];
    for (let index = 0; index < sourceIds.length; index += KV_BULK_READ_LIMIT) {
      chunks.push(sourceIds.slice(index, index + KV_BULK_READ_LIMIT));
    }

    const maps = await Promise.all(
      chunks.map((chunk) => kv.get(chunk.map((key) => snapshotKey(key)), "text"))
    );

    const values = new Map<string, string | null>();
    for (const map of maps) {
      for (const [key, value] of map) values.set(key, value);
    }

    return Promise.all(
      sourceIds.map((id) => decryptJson<SnapshotRecord>(snapshotKey(id), values.get(snapshotKey(id)), keys))
    );
  }

  async function putSnapshot(record: SnapshotRecord): Promise<void> {
    const keys = requireEncryptionKeys(env);
    await kv.put(snapshotKey(record.sourceId), await encryptJson(record, keys), {
      expirationTtl: TTL_SNAPSHOT,
    });
  }

  async function deleteSnapshot(sourceId: string): Promise<void> {
    await kv.delete(snapshotKey(sourceId));
  }

  async function getCache(subId: string): Promise<CacheRecord | null> {
    const keys = requireEncryptionKeys(env);
    const raw = await kv.get(cacheKey(subId), "text");
    return decryptJson<CacheRecord>(cacheKey(subId), raw, keys);
  }

  async function putCache(record: CacheRecord): Promise<void> {
    const keys = requireEncryptionKeys(env);
    await kv.put(cacheKey(record.subscriptionId), await encryptJson(record, keys), {
      expirationTtl: TTL_CACHE,
    });
  }

  async function deleteCache(subId: string): Promise<void> {
    await kv.delete(cacheKey(subId));
  }

  async function getStatus(): Promise<StatusRecord | null> {
    return readJson<StatusRecord>(kv, KEY_STATUS);
  }

  async function putStatus(status: StatusRecord): Promise<void> {
    await kv.put(KEY_STATUS, JSON.stringify(status));
  }

  /**
   * 新版本检测缓存（`meta:update-check`）。
   * 只缓存版本号本身，TTL 6 小时；过期或缺失都按未命中处理，由调用方决定是否重新抓。
   */
  async function getUpdateCheck(): Promise<UpdateCheckRecord | null> {
    return readJson<UpdateCheckRecord>(kv, KEY_UPDATE_CHECK);
  }

  async function putUpdateCheck(record: UpdateCheckRecord): Promise<void> {
    await kv.put(KEY_UPDATE_CHECK, JSON.stringify(record), { expirationTtl: TTL_UPDATE_CHECK });
  }

  /**
   * 抢刷新锁。KV 没有条件写，所以这里是「判空 → 写 → 回读」：
   * 两个实例可能同时通过判空检查，谁最后写谁生效；等一个短延迟再回读，
   * 值不是自己就说明被别人覆盖了，按竞争失败返回 false。
   *
   * 失败时**不删**锁：那可能是对方刚写进去的合法持有者。
   * 这是把窗口压小，不是彻底互斥——真正的原子互斥要 Durable Object。
   */
  async function acquireLock(owner: string): Promise<boolean> {
    const existing = await kv.get(KEY_LOCK, "text");
    if (existing) return false;
    await kv.put(KEY_LOCK, owner, { expirationTtl: TTL_LOCK });
    await sleep(LOCK_SETTLE_MS);
    return (await kv.get(KEY_LOCK, "text")) === owner;
  }

  async function releaseLock(owner: string): Promise<void> {
    const existing = await kv.get(KEY_LOCK, "text");
    if (existing === owner) await kv.delete(KEY_LOCK);
  }

  /**
   * 当前刷新锁的持有者；没有锁时返回 null。
   *
   * 锁 TTL（900 秒）长于刷新预算（720 秒），所以「锁存在」等价于「有一轮刷新在跑」，
   * 管理端据此判断要不要转轮询，不需要额外的任务表。
   */
  async function getLockOwner(): Promise<string | null> {
    return (await kv.get(KEY_LOCK, "text")) || null;
  }

  return {
    listSources,
    listSourceSummaries,
    listStoredSources,
    listStoredSubscriptions,
    saveSources,
    reorderSources,
    listSubscriptions,
    reorderSubscriptions,
    createSubscription,
    deleteSubscription,
    updateSubscription,
    rotateSubscriptionToken,
    findSubscriptionByToken,
    createShortLink,
    revokeShortLink,
    rotateShortLink,
    findSubscriptionByShortCode,
    getConfig,
    putConfig,
    resetConfig,
    getSnapshot,
    getSnapshots,
    putSnapshot,
    deleteSnapshot,
    getCache,
    putCache,
    deleteCache,
    getStatus,
    putStatus,
    acquireLock,
    releaseLock,
    getLockOwner,
    getUpdateCheck,
    putUpdateCheck,
  };
}

export type Store = ReturnType<typeof createStore>;


