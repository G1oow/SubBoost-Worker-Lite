import { describe, expect, it, vi } from "vitest";
import {
  API_AUTH_FAILURE_POLICY,
  API_RATE_LIMIT_POLICY,
  AUTH_FAILURE_KEY_PREFIX,
  consumeApiRateLimit,
  consumeInMemoryRateLimit,
  consumeRateLimit,
  rateLimitKey,
  rateLimitWindow,
  recordAuthFailure,
  resolveClientIp,
  resolveRateLimiterBinding,
  type RateLimitBinding,
} from "./rate-limit";
import { MemoryKV } from "./test-utils/memory-kv";

const now = new Date("2026-10-12T00:00:00.000Z");
const policy = { limit: 3, windowSeconds: 60 };

function kv(): KVNamespace {
  return new MemoryKV() as unknown as KVNamespace;
}

describe("resolveClientIp", () => {
  it("优先用 Cloudflare 的 CF-Connecting-IP", () => {
    const request = new Request("https://worker.example.com/api/state", {
      headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.7" },
    });
    expect(resolveClientIp(request)).toBe("203.0.113.9");
  });

  it("退回 X-Forwarded-For 的第一跳", () => {
    const request = new Request("https://worker.example.com/api/state", {
      headers: { "x-forwarded-for": "198.51.100.7, 10.0.0.1" },
    });
    expect(resolveClientIp(request)).toBe("198.51.100.7");
  });

  it("都没有时返回 null（本地与演示后端不该被限流）", () => {
    const request = new Request("https://worker.example.com/api/state");
    expect(resolveClientIp(request)).toBeNull();
  });
});

describe("rateLimitWindow", () => {
  it("窗口序号随窗口长度切分，Retry-After 不超过窗口长度", () => {
    const sixty = rateLimitWindow({ limit: 1, windowSeconds: 60 }, now);
    const afterAMinute = rateLimitWindow({ limit: 1, windowSeconds: 60 }, new Date(now.getTime() + 60_000));

    expect(afterAMinute.index).toBe(sixty.index + 1);
    expect(sixty.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(sixty.retryAfterSeconds).toBeLessThanOrEqual(60);
  });
});

describe("consumeRateLimit", () => {
  it("窗口内允许 limit 次，超出后拒绝并给出重试秒数", async () => {
    const namespace = kv();
    const options = { bucket: "api", ip: "203.0.113.9", policy, now };

    for (let index = 0; index < policy.limit; index += 1) {
      expect((await consumeRateLimit(namespace, options)).allowed).toBe(true);
    }

    const blocked = await consumeRateLimit(namespace, options);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("计数键按 IP 隔离", async () => {
    const namespace = kv();
    for (let index = 0; index < policy.limit; index += 1) {
      await consumeRateLimit(namespace, { bucket: "api", ip: "203.0.113.9", policy, now });
    }

    expect((await consumeRateLimit(namespace, { bucket: "api", ip: "198.51.100.7", policy, now })).allowed).toBe(true);
  });

  it("换窗口后重新从零计数", async () => {
    const namespace = kv();
    for (let index = 0; index < policy.limit; index += 1) {
      await consumeRateLimit(namespace, { bucket: "api", ip: "203.0.113.9", policy, now });
    }

    const nextWindow = new Date(now.getTime() + 60_000);
    expect(
      (await consumeRateLimit(namespace, { bucket: "api", ip: "203.0.113.9", policy, now: nextWindow })).allowed
    ).toBe(true);
  });

  it("计数键带版本前缀与窗口序号，TTL 不短于 KV 的 60 秒下限", async () => {
    const namespace = new MemoryKV();
    await consumeRateLimit(namespace as unknown as KVNamespace, {
      bucket: "api",
      ip: "203.0.113.9",
      policy,
      now,
    });

    const key = rateLimitKey("api", "203.0.113.9", rateLimitWindow(policy, now).index);
    expect(key.startsWith("ratelimit:v1:api:")).toBe(true);
    expect(namespace.expirationTtls.get(key)).toBeGreaterThanOrEqual(60);
  });

  it("KV 读失败时放行（fail-open，不能把管理端锁死）", async () => {
    const broken = {
      get: async () => {
        throw new Error("kv down");
      },
      put: async () => undefined,
    } as unknown as KVNamespace;

    expect(
      (await consumeRateLimit(broken, { bucket: "api", ip: "203.0.113.9", policy: API_RATE_LIMIT_POLICY, now })).allowed
    ).toBe(true);
  });

  it("KV 写失败时不计较，请求照常放行", async () => {
    const halfBroken = {
      get: async () => null,
      put: async () => {
        throw new Error("write limit");
      },
    } as unknown as KVNamespace;

    expect(
      (await consumeRateLimit(halfBroken, { bucket: "api", ip: "203.0.113.9", policy: API_RATE_LIMIT_POLICY, now }))
        .allowed
    ).toBe(true);
  });
});

describe("consumeInMemoryRateLimit", () => {
  it("窗口内允许 limit 次，超出后拒绝并给出重试秒数", () => {
    const policy = { limit: 2, windowSeconds: 60 };
    const options = { bucket: "mem-policy", subject: "203.0.113.31", policy, now };

    expect(consumeInMemoryRateLimit(options).allowed).toBe(true);
    expect(consumeInMemoryRateLimit(options).allowed).toBe(true);
    const blocked = consumeInMemoryRateLimit(options);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("不同计数对象各自计数，换窗口后重新计数", () => {
    const policy = { limit: 1, windowSeconds: 60 };
    expect(consumeInMemoryRateLimit({ bucket: "mem-subject", subject: "203.0.113.32", policy, now }).allowed).toBe(true);
    expect(consumeInMemoryRateLimit({ bucket: "mem-subject", subject: "203.0.113.33", policy, now }).allowed).toBe(true);
    expect(consumeInMemoryRateLimit({ bucket: "mem-subject", subject: "203.0.113.32", policy, now }).allowed).toBe(false);

    const nextWindow = new Date(now.getTime() + 60_000);
    expect(
      consumeInMemoryRateLimit({ bucket: "mem-subject", subject: "203.0.113.32", policy, now: nextWindow }).allowed
    ).toBe(true);
  });
});

describe("consumeApiRateLimit", () => {
  function memoryKv(): MemoryKV {
    return new MemoryKV();
  }

  it("有 binding 时用 binding 计数，不读也不写 KV", async () => {
    const kv = memoryKv();
    const keys: string[] = [];
    const binding: RateLimitBinding = {
      limit: async (options) => {
        keys.push(options.key);
        return { success: true };
      },
    };

    const outcome = await consumeApiRateLimit(
      { RATE_LIMITER: binding, SUBBOOST_KV: kv as unknown as KVNamespace },
      { bucket: "api", ip: "203.0.113.34", policy: API_RATE_LIMIT_POLICY, now }
    );

    expect(outcome.allowed).toBe(true);
    expect(keys).toEqual(["api:203.0.113.34"]);
    expect(kv.operationCount).toBe(0);
  });

  it("binding 判定超限时拒绝，并按 policy 窗口给出重试秒数", async () => {
    const binding: RateLimitBinding = { limit: async () => ({ success: false }) };
    const outcome = await consumeApiRateLimit({ RATE_LIMITER: binding }, {
      bucket: "api",
      ip: "203.0.113.35",
      policy: API_RATE_LIMIT_POLICY,
      now,
    });

    expect(outcome.allowed).toBe(false);
    if (!outcome.allowed) {
      expect(outcome.retryAfterSeconds).toBe(rateLimitWindow(API_RATE_LIMIT_POLICY, now).retryAfterSeconds);
    }
  });

  it("binding 抛错时放行（fail-open）", async () => {
    const binding: RateLimitBinding = {
      limit: async () => {
        throw new Error("binding down");
      },
    };
    const outcome = await consumeApiRateLimit({ RATE_LIMITER: binding }, {
      bucket: "api",
      ip: "203.0.113.36",
      policy: API_RATE_LIMIT_POLICY,
      now,
    });
    expect(outcome.allowed).toBe(true);
  });

  it("没有 binding 时退回内存计数，且完全不碰 KV", async () => {
    const kv = memoryKv();
    const env = { SUBBOOST_KV: kv as unknown as KVNamespace };
    const options = { bucket: "api", ip: "203.0.113.37", policy: { limit: 2, windowSeconds: 60 }, now };

    expect((await consumeApiRateLimit(env, options)).allowed).toBe(true);
    expect((await consumeApiRateLimit(env, options)).allowed).toBe(true);
    expect((await consumeApiRateLimit(env, options)).allowed).toBe(false);
    expect(kv.operationCount).toBe(0);
  });
});

describe("resolveRateLimiterBinding", () => {
  it("缺少 binding 或结构不对时返回 null", () => {
    expect(resolveRateLimiterBinding(undefined)).toBeNull();
    expect(resolveRateLimiterBinding({})).toBeNull();
    expect(resolveRateLimiterBinding({ RATE_LIMITER: {} as RateLimitBinding })).toBeNull();
    expect(resolveRateLimiterBinding({ RATE_LIMITER: { limit: async () => ({ success: true }) } })).not.toBeNull();
  });
});

describe("recordAuthFailure", () => {
  const ip = "203.0.113.38";
  it("没有 binding 时把失败计数写在 authfail:* 前缀，绝不写 ratelimit:*", async () => {
    const kv = new MemoryKV();
    const env = { SUBBOOST_KV: kv as unknown as KVNamespace };

    expect((await recordAuthFailure(env, { ip, now })).allowed).toBe(true);
    expect((await recordAuthFailure(env, { ip, now })).allowed).toBe(true);

    const authFailKeys = await kv.list({ prefix: AUTH_FAILURE_KEY_PREFIX });
    expect(authFailKeys.keys).toHaveLength(1);
    expect((await kv.list({ prefix: "ratelimit:" })).keys).toHaveLength(0);
  });

  it("超过阈值后返回 blocked，且不会继续写 KV", async () => {
    const kv = new MemoryKV();
    const env = { SUBBOOST_KV: kv as unknown as KVNamespace };

    for (let index = 0; index < API_AUTH_FAILURE_POLICY.limit; index += 1) {
      expect((await recordAuthFailure(env, { ip, now })).allowed).toBe(true);
    }

    const keys = (await kv.list({ prefix: `${AUTH_FAILURE_KEY_PREFIX}:api:${ip}:` })).keys;
    const key = keys[0].name;
    expect(kv.raw(key)).toBe(String(API_AUTH_FAILURE_POLICY.limit));

    const blocked = await recordAuthFailure(env, { ip, now });
    expect(blocked.allowed).toBe(false);
    // 超限后只读不写：计数停在阈值上，KV 写入次数被 limit 卡住
    expect(kv.raw(key)).toBe(String(API_AUTH_FAILURE_POLICY.limit));
  });

  it("binding 放行也仍然记 KV：锁定以 KV 为准，binding 只做提前拒绝", async () => {
    // 线上实测 RATE_LIMITER_AUTH 的 5 次/分钟没有生效，锁不能再依赖它的返回值
    const kv = new MemoryKV();
    const keys: string[] = [];
    const binding: RateLimitBinding = {
      limit: async (options) => {
        keys.push(options.key);
        return { success: true };
      },
    };

    const outcome = await recordAuthFailure(
      { RATE_LIMITER_AUTH: binding, SUBBOOST_KV: kv as unknown as KVNamespace },
      { ip, now }
    );

    expect(outcome.allowed).toBe(true);
    expect(keys).toEqual([`authfail:${ip}`]);
    const written = (await kv.list({ prefix: `${AUTH_FAILURE_KEY_PREFIX}:api:${ip}:` })).keys;
    expect(written).toHaveLength(1);
    expect(kv.raw(written[0].name)).toBe("1");
  });

  it("binding 明确拒绝时直接 blocked，不读也不写 KV", async () => {
    const kv = new MemoryKV();
    const binding: RateLimitBinding = { limit: async () => ({ success: false }) };

    const outcome = await recordAuthFailure(
      { RATE_LIMITER_AUTH: binding, SUBBOOST_KV: kv as unknown as KVNamespace },
      { ip, now }
    );

    expect(outcome.allowed).toBe(false);
    expect(kv.operationCount).toBe(0);
  });

  it("binding 抛错时记一次降级日志，KV 仍然计数并在阈值上锁定", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kv = new MemoryKV();
    const binding: RateLimitBinding = {
      limit: async () => {
        throw new Error("binding unavailable");
      },
    };
    const env = { RATE_LIMITER_AUTH: binding, SUBBOOST_KV: kv as unknown as KVNamespace };

    for (let index = 0; index < API_AUTH_FAILURE_POLICY.limit; index += 1) {
      expect((await recordAuthFailure(env, { ip, now })).allowed).toBe(true);
    }
    const blocked = await recordAuthFailure(env, { ip, now });
    expect(blocked.allowed).toBe(false);

    // 每个 binding 对象只报一次，避免降级日志变成新的刷屏源
    expect(warn).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(warn.mock.calls[0][0])) as Record<string, unknown>;
    expect(line).toEqual({ event: "rate-limit-degraded", binding: "RATE_LIMITER_AUTH", error: "Error" });
  });

  it("只有 RATE_LIMITER 时不再拿 60 次/分钟的业务桶当锁：鉴权失败仍然记 KV", async () => {
    const kv = new MemoryKV();
    const keys: string[] = [];
    const binding: RateLimitBinding = {
      limit: async (options) => {
        keys.push(options.key);
        return { success: true };
      },
    };

    const outcome = await recordAuthFailure(
      { RATE_LIMITER: binding, SUBBOOST_KV: kv as unknown as KVNamespace },
      { ip, now }
    );

    expect(outcome.allowed).toBe(true);
    expect(keys).toEqual([]);
    expect((await kv.list({ prefix: `${AUTH_FAILURE_KEY_PREFIX}:api:${ip}:` })).keys).toHaveLength(1);
  });
});
