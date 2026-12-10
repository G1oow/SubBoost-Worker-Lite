# P0 硬化计划（1.13.2）

> 来源：1.13.1 之后的一次「实现策略 / 交互策略」复审。复审结论是**不换架构**——
> 单 Worker + KV 全量快照、纯函数生成、写操作回实体做局部 patch，在「≤50 源、≤20 订阅、
> 单管理员」的定位下成立。需要修的是四处**策略与实现不匹配**的确定性缺陷。
>
> 本文件是**计划**（做什么、为什么、怎么算完成）；逐文件改动与验收命令见
> [`p0-hardening-build.md`](p0-hardening-build.md)。两者配套评审，缺一不可。

---

## 0. 范围

| 编号 | 主题 | 一句话问题 |
| --- | --- | --- |
| P0-1 | 刷新语义与完成轮询 | 服务端预算 12 分钟、前端单请求超时 20 秒，稍大的刷新必定在 UI 上报失败 |
| P0-2 | 缓存版本并入 `pkg.version` | 生成器版本靠手工常量维护，漏 bump 就「代码改了、客户端还拿旧 YAML」 |
| P0-3 | 错误边界与失败重试 | 任何渲染异常直接白屏；`/api/state` 失败后页面是死胡同 |
| P0-4 | 抓取预算贯通 cron 路径 | 软截止只在「开始每个源之前」检查，单源最坏 48 秒可穿透 12 分钟预算 |

**非目标（本轮明确不做）**

- 不引入 Durable Object / Queues / 数据库；不改 KV 存储模型（`docs/review-todo.md` 的 P1-2）。
- 不改 `POST /api/refresh` 的响应状态码语义（仍是 200 + `status`），不引入 202 + 任务表。
- 不做 `/api/state` 摘要化、不做写接口 `baseUpdatedAt` 冲突检测（属 P1）。
- 不做状态页的常驻轮询、不做面板懒加载（属 P1/P2）。

**为什么 P0-1 不改 202**

Workers 里「响应已返回、任务继续跑」必须靠 `ctx.waitUntil`，而当前 `worker.fetch(request, env)`
没有 `ExecutionContext` 入参。改 202 等于同时改入口签名、加任务状态表、改前端全部刷新调用点，
风险面远大于收益。本轮改为「同步刷新 + 可观测的运行标记 + 前端超时后转轮询」：
用户看到的不再是假失败，服务端行为一个字没变。

---

## 1. 全局约束

- 版本号：本轮升 **patch**（`1.13.1 → 1.13.2`），由主会话在**审查通过后**统一执行
  `npm run version:set -- 1.13.2`，并在 `worker/ui/src/lib/changelog.ts` 顶部补 1.13.2 条目。
  子代理**不得**改版本号与 changelog（避免多写者冲突）。
- 校验：交付前必须跑完 `npm run lint`、`npm run test:unit`、`npm run worker:typecheck`、
  `npm run worker:build`，四项全绿才算完成。子代理只跑自己相关的目标用例，全量由主会话跑。
- 脱敏：文档、注释、测试数据只用 `example.com` / RFC 5737 / RFC 3849 与占位符；
  不写真实域名、IP、token。
- 分支：只在本地 `dev` 提交，不 push、不打 tag、不建 Release。
- 文件所有权：并行实现时**同一路径只允许一个写者**，分配见 §6。

---

## 2. P0-1 刷新语义与完成轮询

### 现状与证据

- `worker/src/router.ts:963` `POST /api/refresh` 同步 `await refreshAll(...)`。
- `worker/src/pipeline.ts:742` `refreshAll` 的预算是 `REFRESH_SOFT_DEADLINE_MS = 12 * 60 * 1000`。
- `worker/ui/src/lib/api-client.ts:30` 单请求默认超时 `20_000`。
- `worker/src/router.ts:966` 锁被占用时抛 409 `REFRESH_IN_PROGRESS`。

### 问题

刷新耗时超过 20 秒时，前端拿到的是「请求超时（20 秒）」并 toast「刷新失败」，
但服务端仍在跑。用户据此重试，只会拿到 409「刷新进行中」——两个提示互相矛盾，
且没有任何入口能知道「到底什么时候结束」。定时刷新在跑时同理。

### 方案

1. **服务端只加一个只读观测点**：`GET /api/state` 增加 `refreshInProgress: boolean`，
   取值来自刷新锁（`store.getLockOwner() !== null`）。锁 TTL 900 秒 > 刷新预算 720 秒，
   所以「锁存在」等价于「有一轮刷新在跑」，不需要新表、不需要改 `refreshAll` 语义。
2. **前端把刷新拆成两段**：
   - 刷新请求单独用 120 秒超时（`REFRESH_REQUEST_TIMEOUT_MS`），覆盖绝大多数真实刷新；
   - 超时或收到 409 时**不报失败**，转为轮询 `/api/state`（3 秒一次，最多 10 分钟），
     直到 `refreshInProgress === false`，再按最终 `status.ok` 给出结论。
3. **`api-client` 增加超时错误类型**：`TimeoutError`（`name = "TimeoutError"`）+ `isTimeoutError()`，
   让调用方能区分「超时」与「真的失败」，而不是靠匹配中文文案。
4. 轮询逻辑抽成 `worker/ui/src/lib/refresh-watch.ts` 的纯函数（注入 `poll` / `sleep` / `now`），
   不依赖 DOM，可直接单测。

### 接口契约

```
GET /api/state
→ { ..., refreshInProgress: boolean }        // 新增字段；老客户端忽略即可
```

```
POST /api/refresh
→ 200 { status: StatusRecord }               // 语义不变
→ 409 { error, code: "REFRESH_IN_PROGRESS" } // 语义不变
```

```ts
// worker/ui/src/lib/api-client.ts
type ApiRequestOptions = { signal?: AbortSignal; timeoutMs?: number };
export function isTimeoutError(error: unknown): boolean;
```

```ts
// worker/ui/src/lib/refresh-watch.ts
export const REFRESH_POLL_INTERVAL_MS = 3_000;
export const REFRESH_POLL_MAX_MS = 10 * 60 * 1000;
export type RefreshWatchResult = {
  /** 最后一次轮询拿到的状态；一次都没拿到时为 null */
  state: AppState | null;
  /** 到达 maxWaitMs 仍在跑 */
  timedOut: boolean;
  /** 实际轮询次数 */
  polls: number;
};
export function watchRefreshCompletion(options: {
  poll: () => Promise<AppState>;
  isRunning: (state: AppState) => boolean;
  onState?: (state: AppState) => void;
  intervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<RefreshWatchResult>;
```

### 验收

- 刷新请求超时后，界面出现「刷新仍在后台进行」类提示，且随后自动收敛到最终结果，
  不再出现「刷新失败」+「刷新进行中」互相打脸。
- 定时刷新期间点刷新 → 进入轮询而不是报错。
- `watchRefreshCompletion` 有单测：`isRunning` 转 false 即停、`maxWaitMs` 到期即停、
  每次轮询都回调 `onState`。
- `api-client` 有单测：超时抛 `TimeoutError`、`isTimeoutError` 判定正确、非超时错误不受影响。
- 现有 `app.test.tsx` 的「保存后自动刷新」用例**保持通过**（happy path 仍走 200 分支）。

---

## 3. P0-2 缓存版本并入 `pkg.version`

### 现状与证据

- `worker/src/pipeline.ts:86` `export const GENERATOR_CACHE_VERSION = 7`（手工常量）。
- `worker/src/pipeline.ts:89` / `:111` 把它写进哈希载荷。
- 注释已经承认风险：「生成逻辑本身变化时不会自动失效：升级部署后客户端仍会拿到旧 YAML」。

### 问题

生成器输出变了但忘记 bump 常量，缓存继续命中旧 YAML。这类事故的表现是「改了没效果」，
排查成本极高，而仓库规范本来就要求**每次改动都升版本号**——这个强约束可以直接复用。

### 方案

- 哈希载荷从 `{ generator: GENERATOR_CACHE_VERSION, config, ... }` 改为
  `{ generator: GENERATOR_CACHE_VERSION, generatorVersion: <worker/package.json 的 version>, ... }`。
- `GENERATOR_CACHE_VERSION` 保留：它表达「缓存记录结构/语义变化」，与部署版本是两件事，
  继续作为人工兜底（例如同版本内重写生成逻辑的补丁）。
- 版本通过模块常量 `GENERATOR_VERSION` 从 `worker/package.json` 读取（`router.ts` 已有同样写法，
  证明该 import 形态在构建与测试下都可用）。
- 为可测性，两个哈希函数接受可选的版本覆盖参数，默认取 `GENERATOR_VERSION`。

### 接口契约

```ts
// worker/src/pipeline.ts
export const GENERATOR_VERSION: string;                     // = worker/package.json 的 version
export async function computeConfigHash(
  config: Record<string, unknown>,
  generatorVersion?: string
): Promise<string>;
export async function computeSubscriptionCacheHash(
  config: Record<string, unknown>,
  sub: Pick<StoredSubscription, "sourceIds" | "chainIds"> & { sourceMode?: SubscriptionSourceMode },
  monitorDigest?: string,
  generatorVersion?: string
): Promise<string>;
```

### 验收

- 同一份配置、不同 `generatorVersion` 得到不同哈希（单测直接断言）。
- `GENERATOR_VERSION` 与 `worker/package.json` 的 `version` 相等（单测断言，防止有人改成硬编码字面量）。
- 现有缓存命中/失效相关用例全部保持通过。

---

## 4. P0-3 错误边界与失败重试

### 现状与证据

- 全仓库无 `ErrorBoundary`（`grep componentDidCatch` 零命中）。
- `worker/ui/src/main.tsx:9` 直接 `createRoot(...).render(<App />)`，渲染异常即白屏。
- `worker/ui/src/app.tsx:678` `/api/state` 失败后的分支只有一行文案，没有重试入口。

### 问题

任何一个面板的渲染异常都会让整个管理端变成空白页，用户只能自己想到去刷新；
`/api/state` 偶发失败（网络抖动、冷启动）同样把用户留在死胡同，而 `loadState()` 本身是幂等的。

### 方案

1. 新增 `worker/ui/src/components/app-error-boundary.tsx`：类组件错误边界，
   兜底界面提供「重试」（重置边界状态并重新渲染子树）与「刷新页面」两个动作，
   并把错误名写进一行小字便于反馈（**不打印堆栈、不回显 token 与接口原文**）。
2. `main.tsx` 用它包住 `<App />`（`<Toaster />` 单独保留，保证兜底界面仍能弹提示）。
3. `app.tsx` 的「加载失败」分支加「重试」按钮，调用已有的 `loadState()`。

### 验收

- 子组件抛错时显示兜底界面，而不是白屏；点「重试」后子树重新渲染（单测用「第一次抛错、
  重试后正常」的受控组件验证）。
- `/api/state` 首次失败 → 显示重试按钮 → 点击后成功 → 正常渲染（`app.test.tsx` 补用例）。
- 兜底界面不含堆栈、不含 token；`npm run lint`（含 jsx-a11y）通过。

---

## 5. P0-4 抓取预算贯通 cron 路径

### 现状与证据

- `worker/src/pipeline.ts:766` cron 路径只在**发起抓取前**检查 `deadline`，
  调用 `refreshSource` 时**不传** `timeoutMs` / `maxRetries`。
- `worker/src/safe-fetch.ts:110` 每次尝试新建 `AbortSignal.timeout(options.timeoutMs)`。
- 默认值：`timeoutMs 15000` × `maxRetries 2`（即 3 次尝试）+ 退避 1s/2s ≈ 48 秒/源。
- `worker/src/pipeline.ts:429` 按需路径已经传了剩余预算（`maxRetries: 0`），cron 路径没有。
- `worker/src/safe-fetch.ts:131` 的 `catch` 两个分支都是 `throw err`，是无用代码。

### 问题

- 50 个源、并发 4、单源 48 秒 → 最坏远超 12 分钟软截止；软截止只在「开始下一个源」时生效，
  正在跑的抓取照样穿透。
- `timeoutMs` 语义现在是「每次尝试的超时」，重试会把总耗时放大到 `(retries + 1) × timeoutMs`，
  与函数注释里「整条重定向链共用一个超时」的口径也不一致。

### 方案

1. `fetchText` 把 `timeoutMs` 改成**总预算**：进入时算一次 `deadlineMs = now + timeoutMs`，
   每次尝试（含重试与退避后的等待）用 `deadlineMs - now` 作为本次 `AbortSignal.timeout`；
   预算耗尽直接抛超时，不再发起新尝试。抽成纯函数便于单测。
2. `refreshAll` 按剩余预算调用 `refreshSource`：
   `remainingMs <= 0` → 该源记 `deadline-exceeded` 且不发起抓取；否则传
   `{ timeoutMs: min(remainingMs, FETCH_TIMEOUT_CEILING_MS), maxRetries: 0 }`。
   `FETCH_TIMEOUT_CEILING_MS` 取 `ON_DEMAND_SOFT_DEADLINE_MS`（20 秒）量级，
   避免单个慢源吃掉整轮预算。
3. 删掉 `safe-fetch.ts` 里的无用 `catch` 分支（保留行为）。

### 接口契约

```ts
// worker/src/safe-fetch.ts
/** 剩余预算换算成本次尝试的超时；<= 0 返回 null 表示预算已耗尽、不应再发起尝试 */
export function resolveAttemptTimeoutMs(deadlineMs: number, nowMs: number): number | null;
```

```ts
// worker/src/pipeline.ts（内部行为，导出常量便于断言）
export const REFRESH_FETCH_TIMEOUT_CEILING_MS: number;
```

### 验收

- `resolveAttemptTimeoutMs` 有单测：正常剩余、恰好为 0、负数、被上限截断。
- `safe-fetch.test.ts` 补「重试共享总预算」：`timeoutMs` 较小、上游持续 5xx 时，
  总耗时不超过预算量级，而不是 `(retries+1) × timeoutMs`。
- `pipeline.test.ts` 补「预算耗尽后不再发起抓取」：用假时钟推进到超过软截止，
  断言剩余源的 `fetchText` 调用次数为 0、状态里记 `deadline-exceeded`。
- 现有 `safe-fetch.test.ts:152`「整链共享一个总超时」保持通过。

---

## 6. 分工与文件所有权

并行实现，**同一路径只有一个写者**；跨文件的契约在本文件与 build 文档里定死。

| 批次 | 角色 | 独占路径 | 负责项 |
| --- | --- | --- | --- |
| A | 后端管线代理 | `worker/src/pipeline.ts`、`worker/src/pipeline.test.ts`、`worker/src/safe-fetch.ts`、`worker/src/safe-fetch.test.ts`、`worker/src/sources.ts` | P0-2、P0-4 |
| B | 后端接口代理 | `worker/src/router.ts`、`worker/src/router.test.ts`、`worker/src/store.ts`、`worker/src/store.test.ts` | P0-1（服务端） |
| C | 管理端代理 | `worker/ui/src/app.tsx`、`worker/ui/src/main.tsx`、`worker/ui/src/lib/api-client.ts`、`worker/ui/src/lib/api-client.test.ts`、`worker/ui/src/lib/refresh-watch.ts`、`worker/ui/src/lib/types.ts`、`worker/ui/src/app.test.tsx`、`worker/ui/src/components/app-error-boundary.tsx`、`worker/ui/src/components/app-error-boundary.test.tsx` | P0-1（前端）、P0-3 |
| 主会话 | 文档 / 审查 / 收口 | `docs/**`、`package.json` 版本、`worker/ui/src/lib/changelog.ts` | plan + build 文档、代码审查、版本与 changelog、四项校验、本地预览 |

三批互不写同一文件，可并行。主会话在合并后统一跑校验，不参与实现期编辑。

---

## 7. 风险与回滚

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| `refreshInProgress` 误报「一直在刷新」 | 前端一直轮询 | 锁有 900 秒 TTL，最坏 15 分钟后自愈；轮询有 10 分钟上限，到期如实提示「仍在后台」 |
| 版本并入哈希导致部署后全量缓存失效 | 部署后首次拉取重算（≤20 条订阅） | 可接受，且是期望行为；不需要回滚 |
| 错误边界吞掉真实异常 | 排障困难 | 兜底界面显示错误名，并 `console.error` 记录（不含凭据）；不进日志平台 |
| `timeoutMs` 语义从「每次」改成「总预算」 | 依赖旧语义的调用点行为变化 | 调用点只有 `sources.ts` 与 `pipeline.ts`；按需路径本来就按剩余预算传，语义更一致 |
| 三批并行改同文件 | 互相覆盖 | 文件所有权表 + 各代理的写作用域限制 |

回滚单位是单个提交：四项各一个提交（按批次），需要时可单独 `git revert`。

---

## 8. 完成判据

1. 四项的验收条款全部满足，且都有对应回归测试。
2. `npm run lint`、`npm run test:unit`、`npm run worker:typecheck`、`npm run worker:build` 全绿。
3. 版本号 1.13.2 已在全部位置同步，`changelog.ts` 顶部有条目。
4. 管理端改动已重启本地预览并交回可访问信息（地址 / token / localStorage 键 / 路由）。
5. 只在本地 `dev` 提交，未 push。
