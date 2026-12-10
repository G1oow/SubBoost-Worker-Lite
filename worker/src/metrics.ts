/**
 * 可选的 Analytics Engine 指标（P1-4）。
 *
 * 只有 `console` 日志时（`log.ts` 的 `request-failed` / `request-slow`），
 * 「刷新成功率、订阅 404 率、鉴权失败量、生成失败分布」都没有可聚合的口径：
 * 日志要人工翻，翻完还得自己数。这里把**最少量的低基数事实**写进 Analytics Engine，
 * 由运维按需绑定 `ANALYTICS`。
 *
 * 刻意不在 `wrangler.jsonc` 里声明这个 binding：Analytics Engine 数据集要求账号先建好，
 * 写进配置会把「没配也能跑」变成「没配就部署失败」，而部署脚本会校验配置。
 *
 * 三条硬约束：
 *
 * 1. **纯旁路**：`recordMetric` 自己不抛错、不返回 Promise，调用方不需要 await，
 *    也不允许因指标失败改变任何控制流与返回值；
 * 2. **无敏感数据**：只写下面这几个固定枚举，绝不写 URL、token、短码、订阅 id、节点名、错误原文
 *    （Analytics Engine 的查询结果同样是对外可见的观测面，和日志同级对待）；
 * 3. **低基数**：真实耗时折算成档位字符串再写，blobs 里不出现任何随时间或用户变化的取值，
 *    否则序列基数会随请求数一起涨，聚合出来也没法看。
 */

/** 订阅/刷新的耗时档位：写真实毫秒数会变成高基数序列，聚合没有意义 */
export type DurationBucket = "<1s" | "1-10s" | "10-60s" | ">=60s";

/**
 * 指标事件全集。
 *
 * 每个成员只带「能直接进 blobs 的枚举值」：这里多一个数字字段就会破坏低基数约定，
 * 需要新维度先想清楚它在查询侧怎么聚合。
 */
export type MetricEvent =
  | { name: "refresh"; trigger: "cron" | "manual"; ok: boolean; durationMs: number }
  | { name: "subscription"; result: "ok" | "not-found" | "no-nodes" }
  | { name: "auth"; result: "unauthenticated" | "invalid" | "locked" }
  /*
   * 只有 `generate` 一档：`recordGenerationError` 唯一的调用点包着整个
   * `generateSubscription`（含末尾的 `putCache`），从那里分不出「生成抛错」与
   * 「缓存写失败」；上游解析失败在 `refreshSource` 里已转成结果对象，不会走到这里。
   * 曾经声明过 `parse` / `cache` 两档，但没有任何生产点，留着只会让人以为能按阶段聚合。
   * 真要分阶段，得先给 `putCache` 单独包一层 try 再扩这个联合类型。
   */
  | { name: "generation-error"; stage: "generate" };

/**
 * 指标写入需要的最小环境面。
 *
 * 单独定义而不是直接用 `Env`：`recordMetric` 只关心这一个可选 binding，
 * 调用方在有 `Env` 时结构上就满足（`Env.ANALYTICS` 同样是可选的同名类型），
 * 测试也能只造一个假 dataset。
 */
export type MetricsEnv = { ANALYTICS?: AnalyticsEngineDataset };

/**
 * doubles 占位值。
 *
 * Analytics Engine 的查询按 `count()` / `sum(_sample_interval)` 聚合，计数由采样权重给出，
 * 这里写常量 1 只是为了让数据点带上 doubles 段；把真实耗时放这里会立刻变成高基数数值序列。
 */
const DATA_POINT_COUNT = 1;

/**
 * 毫秒 → 档位字符串。档位边界取 1s / 10s / 60s：
 * 前者区分「缓存命中」与「真去生成」，后两档区分「一次生成」与「按需抓上游的超时边缘」。
 */
export function durationBucket(durationMs: number): DurationBucket {
  if (!Number.isFinite(durationMs)) {
    // Infinity 只会来自被预算钳制掉的超时；NaN 归到最小档位。两者都不该让指标丢点
    return durationMs > 0 ? ">=60s" : "<1s";
  }
  if (durationMs < 1_000) return "<1s";
  if (durationMs < 10_000) return "1-10s";
  if (durationMs < 60_000) return "10-60s";
  return ">=60s";
}

/**
 * 把事件折成固定 blobs 布局（**契约**，改这里必须同步 `metrics.test.ts`）：
 *
 * - `blobs[0]`：事件名，与 `indexes[0]` 相同，便于按事件过滤；
 * - `blobs[1..]`：该事件的低基数码，取值集合由 `MetricEvent` 的联合类型限定；
 * - `doubles`：`[1]`，见 `DATA_POINT_COUNT`；
 * - `indexes`：`[事件名]`，Analytics Engine 按索引采样，同事件落同一个索引不会互相挤掉。
 */
function layoutOf(event: MetricEvent): string[] {
  switch (event.name) {
    case "refresh":
      return ["refresh", event.trigger, event.ok ? "ok" : "fail", durationBucket(event.durationMs)];
    case "subscription":
      return ["subscription", event.result];
    case "auth":
      return ["auth", event.result];
    case "generation-error":
      return ["generation-error", event.stage];
  }
}

/**
 * 记一个指标点。
 *
 * `env.ANALYTICS` 缺失时**静默 no-op**：本地 `wrangler dev`、浏览器内演示后端、
 * 以及还没建数据集的部署都必须照常跑，缺指标既不能报错也不值得刷日志。
 *
 * 故意做成同步 `void`：调用点全部在请求/刷新的热路径上，
 * 不需要也不允许为了埋点引入 await（绑定写入本身由运行时异步投递）。
 */
export function recordMetric(env: MetricsEnv | null | undefined, event: MetricEvent): void {
  const dataset = env?.ANALYTICS;
  if (!dataset) return;
  try {
    const blobs = layoutOf(event);
    dataset.writeDataPoint({ blobs, doubles: [DATA_POINT_COUNT], indexes: [blobs[0]] });
  } catch {
    // 指标是旁路：写入失败（配额耗尽、被运行时拒绝）不许冒泡到请求或刷新链路
  }
}
