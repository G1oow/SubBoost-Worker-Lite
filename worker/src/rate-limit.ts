/**
 * 限流：三层实现，按代价从低到高。
 *
 * 1. Workers 原生 Rate Limiting binding（`env.RATE_LIMITER` / `env.RATE_LIMITER_AUTH`）：
 *    分布式计数、不产生任何 KV 写入，是线上唯一真正生效的额度来源；
 * 2. isolate 内内存计数：零 IO，但每个 isolate 各算一份，只能挡住单点高频请求；
 * 3. KV 计数：**只**用于「鉴权失败锁定」，因为要跨 isolate 记住正在猜 token 的 IP，
 *    只在没有任何 binding 的运行时（本地 `wrangler dev`、浏览器内演示后端）才走到。
 *
 * 为什么除了鉴权失败以外一律不写 KV：KV 免费额度是每天 1000 次写。
 * 未授权请求也能触发写入时，任何人发约 1000 次不带 `Authorization` 的 `GET /api/state`
 * 就能把当天写入配额打空，连带打死「保存源」「写快照」这些路径。
 *
 * 所有实现都 fail-open：限流组件自身出问题不能把管理端锁死。
 */

export type RateLimitPolicy = {
  /** 一个窗口内允许的请求数 */
  limit: number;
  /** 窗口长度（秒） */
  windowSeconds: number;
};

/**
 * 默认业务策略：60 秒 60 次。
 *
 * 与 wrangler.jsonc 的 `RATE_LIMITER`（limit 60 / period 60）必须一致：有 binding 时
 * 平台额度才是实际生效值，这里的 policy 只负责算 retry-after。守护测试见
 * worker/src/rate-limit-config.test.ts。
 */
export const API_RATE_LIMIT_POLICY: RateLimitPolicy = { limit: 60, windowSeconds: 60 };

/**
 * 鉴权失败策略：60 秒 5 次。
 *
 * 与 wrangler.jsonc 的 `RATE_LIMITER_AUTH`（limit 5 / period 60）必须一致，理由同上。
 * 这里曾经写的是「5 分钟 10 次」，但 binding 的额度只由配置决定，线上实际按 60 次/分钟放行——
 * 这次对齐后，代码、配置与锁定行为说的才是同一件事。
 */
export const API_AUTH_FAILURE_POLICY: RateLimitPolicy = { limit: 5, windowSeconds: 60 };

/**
 * 鉴权失败计数在 KV 里的键前缀。
 * 故意与 `ratelimit:v1:` 分开：这样「正常请求与未授权请求都不写 ratelimit:*」可以被断言，
 * 同时保留爆破锁定能力。
 */
export const AUTH_FAILURE_KEY_PREFIX = "authfail:v1";

export type RateLimitOutcome = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Workers 原生 Rate Limiting binding 的最小结构（见 wrangler.jsonc 的 ratelimits） */
export type RateLimitBinding = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

/** 限流所需的 env 结构：binding 与 KV 都可选，避免限流模块依赖全局 Env */
export type RateLimiterEnv = {
  RATE_LIMITER?: RateLimitBinding;
  /** 独立的鉴权失败限流（5 次/分钟）；缺失时退回 RATE_LIMITER，再退回 KV */
  RATE_LIMITER_AUTH?: RateLimitBinding;
  SUBBOOST_KV?: KVNamespace;
};

/**
 * 取客户端 IP。
 *
 * Cloudflare 边缘一定会带 `cf-connecting-ip`，它不能被客户端伪造；
 * 本地 `wrangler dev` 与浏览器内演示后端都不带这个头，此时返回 null 由调用方放行。
 */
export function resolveClientIp(request: Request): string | null {
  const forwardedByCf = request.headers.get("cf-connecting-ip")?.trim();
  if (forwardedByCf) return forwardedByCf;

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) return first;
  }

  const realIp = request.headers.get("x-real-ip")?.trim();
  return realIp || null;
}

function prefixKey(prefix: string, bucket: string, subject: string, windowIndex: number): string {
  return `${prefix}:${bucket}:${subject}:${windowIndex}`;
}

/** 计数键：窗口序号进 key，窗口切换后旧计数自然过期，不需要清理任务 */
export function rateLimitKey(bucket: string, ip: string, windowIndex: number): string {
  return prefixKey("ratelimit:v1", bucket, ip, windowIndex);
}

export function rateLimitWindow(policy: RateLimitPolicy, now: Date): { index: number; retryAfterSeconds: number } {
  const windowMs = Math.max(1, Math.floor(policy.windowSeconds)) * 1000;
  const nowMs = now.getTime();
  const index = Math.floor(nowMs / windowMs);
  const remainingMs = (index + 1) * windowMs - nowMs;
  return { index, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
}

export async function consumeRateLimit(
  kv: KVNamespace,
  options: { bucket: string; ip: string; policy: RateLimitPolicy; now: Date; keyPrefix?: string }
): Promise<RateLimitOutcome> {
  const { bucket, ip, policy, now } = options;
  const limit = Math.max(1, Math.floor(policy.limit));
  const { index, retryAfterSeconds } = rateLimitWindow(policy, now);
  const key = options.keyPrefix
    ? prefixKey(options.keyPrefix, bucket, ip, index)
    : rateLimitKey(bucket, ip, index);

  let current = 0;
  try {
    const raw = await kv.get(key, "text");
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed > 0) current = parsed;
    }
  } catch {
    return { allowed: true };
  }

  if (current >= limit) return { allowed: false, retryAfterSeconds };

  try {
    // KV 的 expirationTtl 下限是 60 秒，取窗口两倍即可避免跨窗口读到上一窗的余数
    await kv.put(key, String(current + 1), {
      expirationTtl: Math.max(60, Math.floor(policy.windowSeconds) * 2),
    });
  } catch {
    // 写失败不惩罚请求：宁可少限流，也不让管理端不可用
  }

  return { allowed: true };
}

/** binding 结构不对（旧配置 / 本地模拟）时返回 null，由调用方降级 */
function asRateLimiterBinding(binding: RateLimitBinding | undefined): RateLimitBinding | null {
  return binding && typeof binding.limit === "function" ? binding : null;
}

export function resolveRateLimiterBinding(env: RateLimiterEnv | null | undefined): RateLimitBinding | null {
  return asRateLimiterBinding(env?.RATE_LIMITER);
}

/**
 * 用原生 binding 计数。
 *
 * binding 自己的 limit/period 写在 wrangler.jsonc 里（period 只允许 10 或 60 秒），
 * 与传入的 policy 不是同一个来源；`retryAfterSeconds` 按 policy 的窗口估算，
 * 两者窗口长度应保持一致，否则重试提示会偏长或偏短。
 * binding 调用抛错时放行：边缘限流故障不能演变成管理端不可用。
 */
export async function consumeBindingRateLimit(
  binding: RateLimitBinding,
  key: string,
  now: Date,
  policy: RateLimitPolicy
): Promise<RateLimitOutcome> {
  let success: boolean;
  try {
    const result = await binding.limit({ key });
    success = result?.success !== false;
  } catch {
    return { allowed: true };
  }
  if (success) return { allowed: true };
  return { allowed: false, retryAfterSeconds: rateLimitWindow(policy, now).retryAfterSeconds };
}

type MemoryCounter = { count: number; expiresAt: number };

/**
 * isolate 内的固定窗口计数。
 *
 * 只在没有 binding、又不该写 KV 的路径上使用。上限是为了挡住
 * 「不断换 key（换 token / 换 IP）把 Map 撑大」这种内存耗尽手法。
 */
const memoryCounters = new Map<string, MemoryCounter>();
const MEMORY_COUNTER_CAPACITY = 1024;

function pruneMemoryCounters(nowMs: number): void {
  for (const [key, entry] of memoryCounters) {
    if (entry.expiresAt <= nowMs) memoryCounters.delete(key);
  }
  while (memoryCounters.size > MEMORY_COUNTER_CAPACITY) {
    const oldest = memoryCounters.keys().next();
    if (oldest.done) break;
    memoryCounters.delete(oldest.value);
  }
}

export function consumeInMemoryRateLimit(options: {
  bucket: string;
  /** 计数对象：客户端 IP 或订阅凭据 */
  subject: string;
  policy: RateLimitPolicy;
  now: Date;
}): RateLimitOutcome {
  const { bucket, subject, policy, now } = options;
  const limit = Math.max(1, Math.floor(policy.limit));
  const { index, retryAfterSeconds } = rateLimitWindow(policy, now);
  const nowMs = now.getTime();
  const key = prefixKey("mem", bucket, subject, index);

  const entry = memoryCounters.get(key);
  if (entry && entry.expiresAt > nowMs) {
    if (entry.count >= limit) return { allowed: false, retryAfterSeconds };
    entry.count += 1;
    return { allowed: true };
  }

  const windowMs = Math.max(1, Math.floor(policy.windowSeconds)) * 1000;
  memoryCounters.set(key, { count: 1, expiresAt: (index + 1) * windowMs });
  if (memoryCounters.size > MEMORY_COUNTER_CAPACITY) pruneMemoryCounters(nowMs);
  return { allowed: true };
}

/**
 * 通过鉴权之后的业务限流：绝不写 KV。
 *
 * binding 可用时用它（分布式、按 IP 计），否则退回 isolate 内存计数。
 * 内存计数的精度是「每个 isolate 一份」，对单点高频够用；跨 isolate 的硬上限
 * 需要靠 binding 或 Cloudflare 侧的速率限制规则。
 */
export async function consumeApiRateLimit(
  env: RateLimiterEnv | null | undefined,
  options: { bucket: string; ip: string; policy: RateLimitPolicy; now: Date }
): Promise<RateLimitOutcome> {
  const binding = resolveRateLimiterBinding(env);
  if (binding) return consumeBindingRateLimit(binding, `${options.bucket}:${options.ip}`, options.now, options.policy);
  return consumeInMemoryRateLimit({
    bucket: options.bucket,
    subject: options.ip,
    policy: options.policy,
    now: options.now,
  });
}

/**
 * 记一次鉴权失败，并回报「是否已达锁定阈值」。
 *
 * **计数以 KV 为准**，这是线上实测倒逼的结论：`RATE_LIMITER_AUTH`（5 次/60 秒）在部署里
 * 绑定存在、namespace 也已创建，但干净窗口连打 8 次错误 token 全是 401——5 次/分钟的额度
 * 没有生效，只有 `RATE_LIMITER` 的 60 次/分钟业务桶拦得住。锁定不能再依赖 binding 的返回值，
 * 否则「爆破锁定」等于没有。
 *
 * - `RATE_LIMITER_AUTH` 只当**提前拒绝**用：它明确说超限就直接 429，省一次 KV 读写；
 *   抛错时记一次降级日志（每个 binding 对象一次）后继续走 KV，绝不静默放行。
 * - KV 写入次数被 policy.limit 卡住（每个 IP 每个窗口 ≤ limit 次，超限后只读不写）。
 *   代价是「不断换 IP 刷失败」会消耗 KV 写配额——比「完全不锁」可接受，见 CHANGELOG 1.11.3。
 */
export async function recordAuthFailure(
  env: RateLimiterEnv,
  options: { ip: string; policy?: RateLimitPolicy; now: Date }
): Promise<RateLimitOutcome> {
  const policy = options.policy ?? API_AUTH_FAILURE_POLICY;
  const key = `authfail:${options.ip}`;

  const binding = asRateLimiterBinding(env.RATE_LIMITER_AUTH);
  if (binding) {
    const early = await consumeAuthBinding(binding, key, options.now, policy);
    // binding 明确拒绝时直接返回；放行或降级都继续让 KV 计数，KV 才是权威
    if (early && !early.allowed) return early;
  }

  if (!env.SUBBOOST_KV) return { allowed: true };
  return consumeRateLimit(env.SUBBOOST_KV, {
    bucket: "api",
    ip: options.ip,
    policy,
    now: options.now,
    keyPrefix: AUTH_FAILURE_KEY_PREFIX,
  });
}

/** 已经报过降级的 binding：用对象身份去重，生产里每个 isolate 只会打一条 */
const reportedBindingFailures = new WeakSet<RateLimitBinding>();

/**
 * 用鉴权 binding 做一次提前拒绝。
 *
 * 返回 null 表示「binding 不可用，交给 KV 兜底」。抛错时只记一条降级日志，
 * 字段固定且不含 IP / 请求内容，避免把观测面板再刷满。
 */
async function consumeAuthBinding(
  binding: RateLimitBinding,
  key: string,
  now: Date,
  policy: RateLimitPolicy
): Promise<RateLimitOutcome | null> {
  let success: boolean;
  try {
    const result = await binding.limit({ key });
    success = result?.success !== false;
  } catch (err) {
    if (!reportedBindingFailures.has(binding)) {
      reportedBindingFailures.add(binding);
      console.warn(
        JSON.stringify({
          event: "rate-limit-degraded",
          binding: "RATE_LIMITER_AUTH",
          error: err instanceof Error ? err.name : "Error",
        })
      );
    }
    return null;
  }
  if (success) return { allowed: true };
  return { allowed: false, retryAfterSeconds: rateLimitWindow(policy, now).retryAfterSeconds };
}
