# P0 硬化施工单（1.13.2）

> 配套 [`p0-hardening-plan.md`](p0-hardening-plan.md)。**本文件是子代理的施工依据**：
> 只按这里写的文件与契约改，不扩大范围。计划文档负责「为什么」，本文件负责「改哪个文件、
> 改成什么形状、怎么验」。
>
> 基线：`dev` 分支，HEAD `eafe8bf`，版本 `1.13.1`。

---

## 0. 施工前必读

- 语言：代码注释、提交信息、报错文案一律中文。
- 只改自己批次名下的文件（§1 所有权表）。**发现需要改别人的文件时停下来报告**，
  不要越界编辑，也不要自行改契约。
- 不改 `package.json` 的版本、不改 `worker/ui/src/lib/changelog.ts`（主会话统一处理）。
- 不新增运行时依赖。
- 不执行 `git push` / `git tag` / 建 Release；不执行 `git commit`（由主会话统一提交）。
- 测试数据只用 `example.com` / RFC 5737 / RFC 3849 与占位符。
- 每批次交付时附：改了哪些文件、新增/修改的用例名、跑过的命令与结果。

---

## 1. 文件所有权（硬约束）

| 批次 | 独占写作用域 | 负责项 |
| --- | --- | --- |
| A（管线） | `worker/src/pipeline.ts`、`worker/src/pipeline.test.ts`、`worker/src/safe-fetch.ts`、`worker/src/safe-fetch.test.ts`、`worker/src/sources.ts` | P0-2、P0-4 |
| B（接口） | `worker/src/router.ts`、`worker/src/router.test.ts`、`worker/src/store.ts`、`worker/src/store.test.ts` | P0-1 服务端 |
| C（管理端） | `worker/ui/src/app.tsx`、`worker/ui/src/main.tsx`、`worker/ui/src/lib/api-client.ts`、`worker/ui/src/lib/api-client.test.ts`、`worker/ui/src/lib/refresh-watch.ts`、`worker/ui/src/lib/refresh-watch.test.ts`、`worker/ui/src/lib/types.ts`、`worker/ui/src/app.test.tsx`、`worker/ui/src/components/app-error-boundary.tsx`、`worker/ui/src/components/app-error-boundary.test.tsx` | P0-1 前端、P0-3 |

A 与 B 都涉及「刷新预算」，但分工明确：**A 负责 `fetchText` 的总预算语义与 `refreshAll`
里的预算透传**（`pipeline.ts` 是 A 的文件），**B 只负责把锁状态暴露成 `refreshInProgress`**
（`router.ts` + `store.ts`）。B 不要动 `pipeline.ts`。

---

## 2. P0-2（批次 A）缓存版本并入 `pkg.version`

### 2.1 `worker/src/pipeline.ts`

1. 顶部新增版本导入（与 `router.ts` 现有写法一致）：

```ts
import pkg from "../package.json";
```

2. 在 `GENERATOR_CACHE_VERSION` 附近新增并加注释说明两者区别：

```ts
/**
 * 生成器的部署版本，直接取 `worker/package.json` 的 `version`。
 *
 * `GENERATOR_CACHE_VERSION` 表达「缓存记录结构/语义变了」，需要人工判断；
 * 而「生成逻辑改了」几乎每次改动都会发生，靠人记得 bump 常量不可靠——
 * 仓库规范本来就要求每次改动都升版本号，这里直接复用它，让部署即失效。
 */
export const GENERATOR_VERSION: string = pkg.version;
```

3. `computeConfigHash` 增加可选参数并写进载荷：

```ts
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
```

4. `computeSubscriptionCacheHash` 同样增加第 4 个可选参数 `generatorVersion`，写进同一层载荷：

```ts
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
```

5. `GENERATOR_CACHE_VERSION` 的注释里补一句「它与 `GENERATOR_VERSION` 的分工」，避免后人误删。

**注意**：`generateSubscription` 内部调用 `computeSubscriptionCacheHash` 与
`getOrGenerateForStored` 内部调用必须保持**同一份默认参数**，否则「刚生成就判不命中」的老问题
会复现。两处都不要显式传第 4 个参数（走默认值即天然一致）。

### 2.2 `worker/src/pipeline.test.ts`

新增两条用例：

- `GENERATOR_VERSION 与 worker/package.json 的 version 一致`：
  `expect(GENERATOR_VERSION).toBe(pkg.version)`（`import pkg from "../package.json"`）。
- `generatorVersion 参与哈希`：同一份 `config` 分别用 `"1.0.0"` 与 `"1.0.1"` 调
  `computeConfigHash(config, version)`，断言两个结果不相等；
  再断言「同版本两次调用相等」。
- 订阅级哈希同理：`computeSubscriptionCacheHash(config, sub, "", "1.0.0")` 与
  `... "1.0.1"` 不相等。

### 2.3 验收命令

```powershell
npx vitest run worker/src/pipeline.test.ts
```

---

## 3. P0-4（批次 A）抓取预算贯通 cron 路径

### 3.1 `worker/src/safe-fetch.ts`

**语义变更**：`timeoutMs` 从「每次尝试的超时」改为「整次 `fetchText` 调用的总预算」。

1. 新增纯函数（放在 `isAbortError` 附近）：

```ts
/**
 * 把「总预算截止时间」换算成本次尝试可用的超时。
 *
 * `fetchText` 的 `timeoutMs` 是整次调用的总预算，重试与退避都从同一个预算里扣，
 * 否则最坏耗时会变成 `(maxRetries + 1) × timeoutMs`——cron 路径正是被这个放大效应
 * 穿透了 12 分钟软截止。
 *
 * 返回 `null` 表示预算已耗尽，调用方不应再发起新的尝试。
 */
export function resolveAttemptTimeoutMs(deadlineMs: number, nowMs: number): number | null {
  const remaining = deadlineMs - nowMs;
  return remaining > 0 ? remaining : null;
}
```

2. `performRequest` 的 `options.timeoutMs` 改名为 `options.timeoutMs`（保持不变），
   但把「建信号」这一步改成接受外部传入的本次尝试超时，避免每次尝试各自 15 秒：

建议把 `performRequest` 的签名加一个 `attemptTimeoutMs: number` 参数，
内部 `const signal = AbortSignal.timeout(attemptTimeoutMs);`，
把原来 `options.timeoutMs` 的那一行删掉。重定向链仍然共享这一个 signal（保持现有行为）。

3. `fetchText` 主循环改为按总预算推进：

```ts
const deadlineMs = Date.now() + resolved.timeoutMs;

while (true) {
  const attemptTimeoutMs = resolveAttemptTimeoutMs(deadlineMs, Date.now());
  if (attemptTimeoutMs === null) {
    // 预算已耗尽：把最后一次的错误抛出去，没有错误就抛一个可读的超时错误
    throw lastError ?? new Error("请求超时（总预算已耗尽）");
  }
  try {
    const result = await performRequest(url, { ...resolved, timeoutMs: attemptTimeoutMs }, deps);
    ...
  } catch (err) {
    ...
    lastError = err;
    // 重试前先确认剩余预算装得下退避
    const backoffMs = 1000 * 2 ** attempt;
    if (resolveAttemptTimeoutMs(deadlineMs, Date.now() + backoffMs) === null) throw err;
    await sleep(backoffMs);
  }
}
```

要点：
- 保持 `RETRYABLE_STATUS` 与既有退避策略不变，只把「还能不能再试」的判据换成剩余预算。
- `lastError` 需要在循环外声明（`let lastError: unknown`），并保证「预算耗尽且从未发起过尝试」
  时抛的是可读超时错误而不是 `undefined`。
- 保留 `deps.sleep` 注入点，测试仍可注入假 sleep。

4. 删掉无用的 `catch`：

```ts
// 现在
try {
  response = await fetchImpl(...);
} catch (err) {
  if (isAbortError(err)) throw err;
  throw err;
}

// 改成直接 await，不再包 try/catch
```

5. 更新文件顶部与 `SafeFetchOptions.timeoutMs` 的注释，明确「总预算，含重试与退避」。

### 3.2 `worker/src/pipeline.ts`

1. 新增常量并导出（便于断言）：

```ts
/**
 * 单次抓取的超时上限：即使整轮刷新还剩很多预算，也不让一个慢源吃掉全部时间。
 * 取与按需生成同量级的值，保证「一轮刷新里单个源最多占 20 秒」。
 */
export const REFRESH_FETCH_TIMEOUT_CEILING_MS = ON_DEMAND_SOFT_DEADLINE_MS;
```

2. `refreshAll` 里的 `runWithConcurrency` 回调改为：

```ts
async (source): Promise<RefreshSourceResult> => {
  const remainingMs = deadline - deps.now().getTime();
  if (remainingMs <= 0) {
    return { ok: false, error: "deadline-exceeded" };
  }
  const result = await refreshSource(
    source,
    { fetchText: deps.fetchText, defaultUserAgent: deps.defaultUserAgent, now: deps.now },
    {
      // 剩余预算与单源上限取小：重试会成倍消耗预算，这里只允许一次尝试
      timeoutMs: Math.min(remainingMs, REFRESH_FETCH_TIMEOUT_CEILING_MS),
      maxRetries: 0,
    }
  );
  ...
}
```

3. 保持 `deadline-exceeded` 这个错误字符串不变（状态页与测试已依赖它）。

### 3.3 `worker/src/sources.ts`

`refreshSource` 已经会把 `options.timeoutMs` / `options.maxRetries` 透传给 `fetchText`
（remote 与 monitor 两条分支都有），**正常情况下不需要改**。只在需要时更新注释，
说明 `timeoutMs` 现在是「总预算」。若发现 monitor 分支没透传，补齐。

### 3.4 测试

`worker/src/safe-fetch.test.ts`：

- `resolveAttemptTimeoutMs`：剩余 5000 → 5000；恰好 0 → null；负数 → null。
- 「重试共享总预算」：注入 `fetchImpl` 持续返回 503、`sleep` 立即 resolve、
  `timeoutMs: 120`、`maxRetries: 3`。断言：调用次数小于 4（预算耗尽后不再发起），
  且总耗时不随 `maxRetries` 线性增长。
- 保留现有「整条重定向链共享一个总超时」用例通过。

`worker/src/pipeline.test.ts`：

- 「预算耗尽后不再发起抓取」：用假时钟（`now` 注入）把时间推到超过
  `REFRESH_SOFT_DEADLINE_MS`，断言剩余源的 `fetchText` 调用次数为 0，
  且对应 `sources[]` 条目的 `error === "deadline-exceeded"`。
- 「单源超时被上限截断」：断言 `refreshSource` 收到的 `timeoutMs` ≤
  `REFRESH_FETCH_TIMEOUT_CEILING_MS` 且 `maxRetries === 0`。

### 3.5 验收命令

```powershell
npx vitest run worker/src/safe-fetch.test.ts worker/src/pipeline.test.ts worker/src/sources.test.ts
```

---

## 4. P0-1 服务端（批次 B）

### 4.1 `worker/src/store.ts`

新增一个只读方法，放在 `acquireLock` / `releaseLock` 旁边：

```ts
/**
 * 当前刷新锁的持有者；没有锁时返回 null。
 *
 * 锁 TTL（900 秒）长于刷新预算（720 秒），所以「锁存在」等价于「有一轮刷新在跑」，
 * 管理端据此判断要不要转轮询，不需要额外的任务表。
 */
async function getLockOwner(): Promise<string | null> {
  return (await kv.get(KEY_LOCK, "text")) || null;
}
```

并加入返回对象（`return { ... getLockOwner, ... }`）。

### 4.2 `worker/src/router.ts`

`GET /api/state` 的 `Promise.all` 里加一路读取，并在响应体里加字段：

```ts
const [{ config, isDefault }, sources, subscriptions, status, refreshInProgress] =
  await Promise.all([
    store.getConfig(),
    store.listSources(),
    store.listSubscriptions(url.origin),
    store.getStatus(),
    store.getLockOwner().then((owner) => owner !== null),
  ]);
return json({
  ...,
  status,
  refreshInProgress,
  statusStaleAfterMs: STATUS_STALE_AFTER_MS,
  ...
});
```

**注意**：`getLockOwner` 抛错不应让 `/api/state` 整体 500 —— 用
`.catch(() => false)` 兜底，与「观测点失败不影响主数据」的口径一致。

### 4.3 测试

`worker/src/store.test.ts`：

- `getLockOwner` 无锁 → `null`；`acquireLock` 后 → 持有者字符串；`releaseLock` 后 → `null`。

`worker/src/router.test.ts`：

- `/api/state` 返回 `refreshInProgress: false`（无锁）。
- 预先 `acquireLock` 后 `/api/state` 返回 `refreshInProgress: true`。
- `POST /api/refresh` 在锁被占用时仍返回 409 `REFRESH_IN_PROGRESS`（保持现有用例）。

### 4.4 验收命令

```powershell
npx vitest run worker/src/store.test.ts worker/src/router.test.ts
```

---

## 5. P0-1 前端 + P0-3（批次 C）

### 5.1 `worker/ui/src/lib/api-client.ts`

1. 新增超时错误类型与判定函数（导出）：

```ts
/** 超时错误：`name` 固定为 TimeoutError，调用方据此区分「超时」与「真失败」 */
export function isTimeoutError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "TimeoutError"
  );
}

function createTimeoutError(timeoutMs: number): Error {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const error = new Error(`请求超时（${seconds} 秒），请检查网络后重试`);
  error.name = "TimeoutError";
  return error;
}
```

2. `ApiRequestOptions` 增加 `timeoutMs?: number`；`request()` 内部取
   `requestOptions?.timeoutMs ?? timeoutMs`（默认仍是 `DEFAULT_API_TIMEOUT_MS`）。
   注意：超时计时器要用这个「本次请求的超时」，不是闭包外的默认值。
3. `isAbortError` 行为不变；**`isTimeoutError` 不要被 `isAbortError` 吞掉**：
   现有代码里 `if (timedOut) throw createTimeoutError(...)` 在 `catch` 分支里已经优先判断，
   保持这个顺序即可。

### 5.2 `worker/ui/src/lib/refresh-watch.ts`（新文件）

按 plan §2 的契约实现 `watchRefreshCompletion`：

- 先 `poll()` 一次；若 `isRunning(state)` 为 false 立即返回 `{ state, timedOut: false, polls: 1 }`。
- 否则循环：`await sleep(intervalMs)`，再 `poll()`，每次都调 `onState?.(state)` 并累加 `polls`。
- 用注入的 `now()`（默认 `Date.now`）判断是否超过 `maxWaitMs`；超过则返回
  `{ state, timedOut: true, polls }`。
- `poll()` 抛错不终止：**记录最后一次成功状态并继续**，直到超时或不再 running。
  连续失败不应该让界面卡死（与 `/api/state` 的降级口径一致）。
- 全部依赖可注入，无 DOM、无 `setTimeout` 直接调用（用 `sleep` 注入点，默认实现用 `setTimeout`）。

### 5.3 `worker/ui/src/lib/types.ts`

`AppState` 增加：

```ts
/** 服务端是否有一轮刷新正在跑；老版本 Worker 不返回，按 false 处理 */
refreshInProgress?: boolean;
```

### 5.4 `worker/ui/src/app.tsx`

1. 新增常量：

```ts
/** 刷新请求单独用更长的超时：服务端预算是 12 分钟，20 秒必然假失败 */
const REFRESH_REQUEST_TIMEOUT_MS = 120_000;
```

2. `handleRefresh` 改造（保持「失败也在内部消化」的既有约定）：

- `client.send<StatusResponse>("POST", "/api/refresh", undefined, { timeoutMs: REFRESH_REQUEST_TIMEOUT_MS })`。
- `catch` 里：
  - `isAbortError(err)` → 直接返回（组件卸载）。
  - `isTimeoutError(err)` 或错误文案包含「刷新进行中」/ 错误是 409 语义 → **不报失败**，
    toast `{ variant: "warning", title: "刷新仍在后台进行", description: "完成后会自动更新，可继续其它操作。" }`，
    然后 `await watchRefreshCompletion({ poll: () => client.get<AppState>("/api/state"), isRunning: (s) => s.refreshInProgress === true, onState: (s) => setState(s) })`，
    结束后按最终 `state.status?.ok` 给结论（成功 → `setDataVersion(v => v+1)` + 成功 toast；
    失败 → 如实报失败）。
  - 其它错误 → 保持现有失败 toast。
- 保留 `refreshing` 状态在整段期间为 true，避免用户重复点击。

3. 「加载失败」分支（`state === null` 的兜底）加一个重试按钮：

```tsx
<div className="py-24 text-center text-fg-45">
  <p>{DEMO_MODE ? "演示数据加载失败，请刷新重试。" : "加载失败，请重新输入 token。"}</p>
  <Button variant="secondary" className="mt-4" onClick={() => void loadState().catch(() => {})}>
    重试
  </Button>
</div>
```

（`Button` 从 `@subboost/ui/components/ui/button` 导入；若该文件已导入其它 UI 组件，按现有风格合并。）

### 5.5 `worker/ui/src/components/app-error-boundary.tsx`（新文件）

- 类组件，`static getDerivedStateFromError` + `componentDidCatch`（`console.error` 只打
  `error.name`，不打堆栈、不打 message 原文）。
- 兜底界面：标题「界面出错了」、一行「错误类型：<name>」、两个按钮
  「重试」（`setState({ error: null })`）与「刷新页面」（`window.location.reload()`）。
- 用主题令牌与 `packages/ui` 组件（`Button`），不写死深色值；图标走 `Icon` 组件。
- 通过 `resetKey?: unknown` prop 支持外部变化时自动复位（可选，若不实现要在注释里说明）。

### 5.6 `worker/ui/src/main.tsx`

用 `<AppErrorBoundary>` 包住 `<App />`，`<Toaster />` 留在边界外（兜底界面也能弹提示）。

### 5.7 测试

`worker/ui/src/lib/api-client.test.ts`：
- 超时 → 抛 `TimeoutError`，`isTimeoutError` 为 true、`isAbortError` 为 false。
- 传入 `timeoutMs` 时按该值计时（用短值验证）。

`worker/ui/src/lib/refresh-watch.test.ts`（新文件）：
- `isRunning` 首次即 false → 一次 poll 后返回，`timedOut === false`。
- `isRunning` 第 3 次转 false → `polls === 3`、`onState` 被调用 3 次。
- `poll` 持续抛错 → 到 `maxWaitMs` 返回 `timedOut === true`，不抛出。
- `sleep` / `now` 用注入的假实现，测试不真实等待。

`worker/ui/src/components/app-error-boundary.test.tsx`（新文件）：
- 子组件抛错 → 显示兜底标题；点「重试」后（子组件改为正常）渲染正常内容。

`worker/ui/src/app.test.tsx`：
- 新增「`/api/state` 首次失败 → 显示重试 → 点击后成功渲染」用例（stub 首次 500、之后 200）。
- 保持现有「保存后自动刷新」「刷新失败提示」用例通过。

### 5.8 验收命令

```powershell
npx vitest run worker/ui/src/lib/api-client.test.ts worker/ui/src/lib/refresh-watch.test.ts worker/ui/src/components/app-error-boundary.test.tsx worker/ui/src/app.test.tsx
npm run worker:typecheck
```

---

## 6. 主会话收口（子代理不做）

1. 审查三批 diff：契约一致、无越界改动、无重复实现、注释与代码同语言。
2. `npm run version:set -- 1.13.2`，并在 `worker/ui/src/lib/changelog.ts` 顶部补条目
   （date 取当天，label 用「修复」，正文点出：刷新不再假失败、抓取预算、缓存随版本失效、错误边界）。
3. 四项必跑校验：`npm run lint`、`npm run test:unit`、`npm run worker:typecheck`、`npm run worker:build`。
4. 按 `AGENTS.md` 重启本地预览（端口 8799），探活 `/api/state` 返回 200 且
   `"version":"1.13.2"`、`refreshInProgress` 字段存在。
5. 只在本地 `dev` 提交（按批次拆提交），不 push。

---

## 7. 交付报告模板（子代理回复用）

```
批次：A / B / C
改动文件：<逐个列出>
新增/修改用例：<用例名>
跑过的命令与结果：<命令 → 通过/失败>
契约偏差：<无 / 具体说明为什么不得不偏离>
未覆盖风险：<无 / 具体说明>
```
