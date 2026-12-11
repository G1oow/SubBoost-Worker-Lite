# P1 加固施工单（1.13.3）

> 配套 [`p1-hardening-plan.md`](p1-hardening-plan.md)。只按本文件的文件清单与契约改。
> 基线：`dev` 分支，HEAD `475eb5d`，版本 `1.13.2`。

---

## 0. 通用约束

- 中文注释与文案；沿用现有代码风格（注释解释「为什么」）。
- 只改自己批次的文件；需要改别人的文件时停下报告，不要越界、不要自行改契约。
- 不改 `package.json` 版本、不改 `worker/ui/src/lib/changelog.ts`（主会话统一处理）。
- 不新增运行时依赖；不执行 `git commit` / `push` / `tag`；不执行任何回退别人改动的 git 命令。
- 测试数据只用 `example.com` / RFC 5737 / RFC 3849 / 占位符。

| 批次 | 独占写作用域 | 负责项 |
| --- | --- | --- |
| D | `worker/src/store.ts`、`worker/src/store.test.ts`、`worker/src/router.ts`、`worker/src/router.test.ts`、`worker/src/test-utils/memory-kv.ts` | P1-1、P1-2 服务端、P1-3 |
| E | `worker/ui/src/app.tsx`、`worker/ui/src/app.test.tsx`、`worker/ui/src/lib/api-client.ts`、`worker/ui/src/lib/api-client.test.ts` | P1-2 客户端 |
| F（D 完成后） | `worker/src/metrics.ts`、`worker/src/metrics.test.ts`、`worker/src/router.ts`、`worker/src/pipeline.ts`、`worker/src/env.d.ts` | P1-4 |

---

## 1. P1-1 token 索引内联（批次 D）

### 契约

```
tokidx:<sha256(token)>  ->  JSON.stringify(StoredSubscription)
```

### `worker/src/store.ts`

1. 新增内部辅助（放在 `tokenIndexKey` 附近）：

```ts
/**
 * 把订阅记录整条写进 token 索引。
 *
 * 索引以前只存 id，查找要再读整张 `meta:subs` 才能确认 tokenHash 没被轮换——
 * 订阅拉取的热路径因此固定多一次全表读。记录本身很小（无节点数据），
 * 直接内联就够；`meta:subs` 仍是唯一真相，索引只是快路径。
 */
async function writeTokenIndex(sub: StoredSubscription): Promise<void> {
  await kv.put(tokenIndexKey(sub.tokenHash), JSON.stringify(sub));
}

async function deleteTokenIndex(tokenHash: string): Promise<void> {
  await kv.delete(tokenIndexKey(tokenHash));
}
```

2. `findSubscriptionByToken` 改为：

```ts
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
    // 索引可能指向已被轮换/删除的旧记录，tokenHash 必须自洽
    if (record && record.tokenHash === tokenHash && typeof record.id === "string") return record;
  } catch {
    // 索引损坏按未命中处理，下一次写入会重建成新格式
  }
  return null;
}
```

3. 同步索引的写入点（**每个都别漏**）：
   - `createSubscription`：把 `kv.put(tokenIndexKey(tokenHash), stored.id)` 换成 `writeTokenIndex(stored)`。
   - `updateSubscription`：写完 `meta:subs` 后 `await writeTokenIndex(updated)`。
   - `rotateSubscriptionToken`：删旧索引用 `deleteTokenIndex(previous.tokenHash)`，写新用 `writeTokenIndex(rotated)`。
   - `deleteSubscription`：改成 `deleteTokenIndex(target.tokenHash)`。
   - `createShortLink` / `revokeShortLink` / `rotateShortLink`：记录里 `shortCode` 变了，写完 `meta:subs`
     后补一次 `writeTokenIndex(updated)`。
   - `reorderSubscriptions`：不改记录内容，**不要**重写索引。

---

## 2. P1-2 写接口乐观并发（批次 D 服务端 / 批次 E 客户端）

### 契约

```jsonc
// PUT /api/sources
{ "sources": [...], "baseUpdatedAt": "2026-12-11T00:00:00.000Z" }  // 可选

// PATCH /api/subscriptions/:id
{ "name": "...", "baseUpdatedAt": "2026-12-11T00:00:00.000Z" }      // 可选
```

不一致 → `409` + `{ error: "数据已被其他标签页修改，请刷新后重试", code: "CONFLICT" }`。
字段缺省 → 不校验，保持旧行为。

### `worker/src/store.ts`

```ts
/** 一组记录里最新的 updatedAt；空集合返回空串（没有可比较的版本） */
export function latestUpdatedAt(items: ReadonlyArray<{ updatedAt?: string }>): string {
  let latest = "";
  for (const item of items) {
    const value = typeof item.updatedAt === "string" ? item.updatedAt : "";
    if (value > latest) latest = value;
  }
  return latest;
}
```

- `saveSources(inputs, options?: { baseUpdatedAt?: string })`：读出现有列表后先比对
  `latestUpdatedAt(existing)`；`options.baseUpdatedAt` 存在且不相等 → 抛
  `new ApiError(409, "CONFLICT", "数据已被其他标签页修改，请刷新后重试")`，**在写入之前**抛。
- `updateSubscription(id, patch, origin, options?: { baseUpdatedAt?: string })`：
  在 `previous` 上比对 `previous.updatedAt`；不一致同样 409，**在写 `meta:subs` 之前**抛。

### `worker/src/router.ts`

- `PUT /api/sources`：从 body 读可选 `baseUpdatedAt`（存在时必须是非空字符串，否则 400
  `VALIDATION_ERROR`「baseUpdatedAt 必须是字符串」），传给 `store.saveSources`。
- `PATCH /api/subscriptions/:id`：同样校验后传给 `store.updateSubscription`。
- 其它写接口（DELETE、rotate、short-link）本轮不加，保持原样。

### 批次 E（`worker/ui/src/lib/api-client.ts`）

- 非 2xx 时把状态码与错误码挂到抛出的错误上，调用方能稳定判断冲突：

```ts
export type ApiHttpError = Error & { status: number; code?: string };
export function getApiErrorStatus(error: unknown): number | null;   // 非 ApiHttpError 返回 null
```

  在 `!response.ok` 分支里 `Object.assign(new Error(message), { status: response.status, code })`，
  `code` 从响应体 `__code` 或 `body.code` 取（拿不到就不设）。

### 批次 E（`worker/ui/src/app.tsx`）

- `handleSaveSources`：请求体加 `baseUpdatedAt: latestUpdatedAt(state.sources)`（空列表时不传）。
  `latestUpdatedAt` 由 `packages/server-core/src/records/latest-updated-at.ts` 提供，Worker 与前端共用同一份实现，避免两端口径漂移。
- `handleUpdateSubscription`：请求体加目标订阅的 `updatedAt`。
- 两处 `catch`：`getApiErrorStatus(err) === 409` → toast
  `{ variant: "warning", title: "数据已变化", description: "其他标签页刚刚修改过，已为你重新加载最新数据。" }`，
  并 `void loadState()` 重拉；**不要**清空用户正在编辑的表单（弹窗自己决定关不关）。
  其余错误保持现有提示。

---

## 3. P1-3 锁回读校验 + MemoryKV 约束（批次 D）

### `worker/src/store.ts`

```ts
/** 写入与回读之间的等待：KV 没有条件写，只能靠「写后回读」把竞争窗口压小 */
export const LOCK_SETTLE_MS = 150;

export function createStore(env: Env, deps: { sleep?: (ms: number) => Promise<void> } = {}) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  ...
  async function acquireLock(owner: string): Promise<boolean> {
    const existing = await kv.get(KEY_LOCK, "text");
    if (existing) return false;
    await kv.put(KEY_LOCK, owner, { expirationTtl: TTL_LOCK });
    // 两个实例可能同时通过上面的判空检查，谁最后写谁生效：
    // 等一下再回读，值不是自己就说明被别人覆盖了，此时不删对方的值
    await sleep(LOCK_SETTLE_MS);
    return (await kv.get(KEY_LOCK, "text")) === owner;
  }
```

`createStore` 的返回对象不变（`deps` 只是内部依赖）。

### `worker/src/test-utils/memory-kv.ts`

`put` 增加三条与线上一致的约束，超出即抛 `Error`（消息写清上限）：

- value 的 UTF-8 字节数 > 25 MiB；
- `expirationTtl` 存在且 < 60 秒；
- key 的 UTF-8 字节数 > 512。

导出常量 `MEMORY_KV_MAX_VALUE_BYTES` / `MEMORY_KV_MIN_TTL_SECONDS` / `MEMORY_KV_MAX_KEY_BYTES` 便于断言。
既有限流、快照、缓存、锁的 TTL 都在合法区间，不需要改任何现有断言。

---

## 4. 测试清单（批次 D）

`worker/src/store.test.ts`：
- token 索引内联：`findSubscriptionByToken` 命中时 `kv.operationCount` 增量为 1。
- 裸 id 旧索引：手动 `kv.put(tokenIndexKey(hash), id)` 后仍能查到；`tokenHash` 不匹配时返回 `null`。
- 索引同步：`updateSubscription` / `rotateSubscriptionToken` / `createShortLink` /
  `revokeShortLink` / `rotateShortLink` 之后，索引里的记录与 `meta:subs` 一致；
  `reorderSubscriptions` 之后索引内容不变（用 `operationCount` 或原值比对）。
- `deleteSubscription` 后旧 token 查不到。
- `latestUpdatedAt`：空集合空串、多值取最大。
- `saveSources` / `updateSubscription`：`baseUpdatedAt` 过期 → 409 且**未写入**（列表与索引都不变）；
  相等 → 成功；不传 → 成功。
- `acquireLock`：无竞争返回 `true` 且值为 owner；注入 `sleep` 期间模拟他人写入 → 返回 `false`
  且不删除对方的值。

`worker/src/router.test.ts`：
- `PUT /api/sources` 带过期 `baseUpdatedAt` → 409 `CONFLICT`；不带 → 200。
- `PATCH /api/subscriptions/:id` 带过期 `baseUpdatedAt` → 409；带当前值 → 200。
- `baseUpdatedAt` 不是字符串 → 400 `VALIDATION_ERROR`。

`worker/src/test-utils/memory-kv.test.ts`（新建）：三条限制各一条用例 + 边界值（恰好 60 秒通过）。

## 5. 验收命令

```powershell
npx vitest run worker/src/store.test.ts worker/src/router.test.ts worker/src/test-utils/memory-kv.test.ts
npm run worker:typecheck
```

批次 E：

```powershell
npx vitest run worker/ui/src/app.test.tsx worker/ui/src/lib/api-client.test.ts
npm run worker:typecheck
npm run check:ui-consistency
```

测试要求（批次 E）：
- `api-client.test.ts`：409 响应抛出的错误带 `status === 409` 与 `code === "CONFLICT"`；
  `getApiErrorStatus` 对普通 `Error` 返回 `null`。
- `app.test.tsx`：保存源带 `baseUpdatedAt`（断言请求体）；409 时提示「数据已变化」并触发一次
  `/api/state` 重拉；其余错误提示不变。

---

## 6. P1-4 指标（批次 F，等 D 结束）

### `worker/src/metrics.ts`（新建）

```ts
export type MetricEvent =
  | { name: "refresh"; trigger: "cron" | "manual"; ok: boolean; durationMs: number }
  | { name: "subscription"; result: "ok" | "not-found" | "no-nodes" }
  | { name: "auth"; result: "unauthenticated" | "invalid" | "locked" }
  | { name: "generation-error"; stage: "generate" };

export function recordMetric(env: Env, event: MetricEvent): void;
```

- `env.ANALYTICS?: AnalyticsEngineDataset`，缺失时直接返回（no-op，不抛错）。
- 写入用固定 blobs/indexes 布局，**不含** URL、token、订阅 id、节点名、错误原文。
- `durationMs` 折算成档位字符串（`<1s` / `1-10s` / `10-60s` / `>=60s`）再写入，避免高基数。
- `env.d.ts` 增加可选 binding 的类型声明；**不要**改 `wrangler.jsonc`。

### 埋点位置

- `worker/src/router.ts`：
  - `/api/state` 鉴权失败处按 `result`（无 Authorization → `unauthenticated`；带了但不对 → `invalid`；
    被锁定 → `locked`），由 `recordUnauthorizedAttempt` 的返回值区分。
  - `/sub/*`、`/s/*` 解析结果出来后记 `subscription`（`ok` / `not-found` / `no-nodes`）。
    **不要**在限流提前返回的分支里记录（避免噪声）。
- `worker/src/pipeline.ts`：`refreshAll` 结束（成功与失败两条路径）记 `refresh`；
  `recordGenerationError` 里记 `generation-error`。

### 测试

`worker/src/metrics.test.ts`：
- 无 binding → 不抛错、不写。
- 注入假 dataset → 事件名与 blobs 符合契约；`durationMs` 档位正确。
- 断言写入内容不含 `token`、`http`、`/sub/`、`example.com` 等敏感/路径片段。

---

## 7. 主会话收口

1. 审查三批 diff；2. `npm run version:set -- 1.13.3` + changelog 条目；
3. 四项必跑校验；4. 重启预览并探活；5. 本地 `dev` 提交（不 push）。
