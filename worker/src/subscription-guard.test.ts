import { describe, expect, it } from "vitest";
import {
  NEGATIVE_CACHE_ORIGIN,
  SUBSCRIPTION_CREDENTIAL_POLICY,
  SUBSCRIPTION_IP_POLICY,
  consumeSubscriptionRateLimit,
  guardSubscriptionLookup,
  negativeCacheKey,
  readNegativeCache,
  resolveNegativeCache,
  writeNegativeCache,
  type NegativeCache,
} from "./subscription-guard";
import type { RateLimitBinding } from "./rate-limit";

const NOW = new Date("2026-10-12T00:00:00.000Z");

/**
 * 内存版负缓存：模拟 Cache API 的 match/put。
 * 真实 Cache API 的 put 会消费 body，所以这里存正文文本，读的时候再拼回 Response。
 */
function createMemoryNegativeCache(): NegativeCache & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    match: async (key) => {
      const body = entries.get(key);
      return body === undefined ? undefined : new Response(body, { status: 200 });
    },
    put: async (key, response) => {
      const cacheControl = response.headers.get("cache-control");
      expect(cacheControl).toContain("max-age=");
      entries.set(key, await response.text());
    },
  };
}

describe("negativeCacheKey", () => {
  it("按入口类型与凭据区分，凭据里的特殊字符被转义", () => {
    const tokenKey = negativeCacheKey("token", "abc/def");
    const shortKey = negativeCacheKey("short-code", "abc/def");

    expect(tokenKey.startsWith(NEGATIVE_CACHE_ORIGIN)).toBe(true);
    expect(tokenKey).toContain("/negative/v1/token/");
    expect(tokenKey).toContain("abc%2Fdef");
    expect(shortKey).toContain("/negative/v1/short-code/");
    expect(tokenKey).not.toBe(shortKey);
    expect(negativeCacheKey("token", "a")).not.toBe(negativeCacheKey("token", "b"));
  });
});

describe("readNegativeCache / writeNegativeCache", () => {
  it("写入后能读回同样的 kind", async () => {
    const cache = createMemoryNegativeCache();
    const key = negativeCacheKey("token", "<token>");

    expect(await readNegativeCache(cache, key)).toBeNull();
    await writeNegativeCache(cache, key, "not-found");
    expect(await readNegativeCache(cache, key)).toBe("not-found");

    await writeNegativeCache(cache, key, "no-nodes");
    expect(await readNegativeCache(cache, key)).toBe("no-nodes");
  });

  it("没有缓存实现、正文不认识或缓存抛错时都当作未命中", async () => {
    expect(await readNegativeCache(null, "key")).toBeNull();
    expect(await readNegativeCache(undefined, "key")).toBeNull();
    await expect(writeNegativeCache(null, "key", "not-found")).resolves.toBeUndefined();

    const poisoned = createMemoryNegativeCache();
    poisoned.entries.set("key", "500 Internal Error");
    expect(await readNegativeCache(poisoned, "key")).toBeNull();

    const broken: NegativeCache = {
      match: async () => {
        throw new Error("cache down");
      },
      put: async () => {
        throw new Error("cache down");
      },
    };
    expect(await readNegativeCache(broken, "key")).toBeNull();
    await expect(writeNegativeCache(broken, "key", "not-found")).resolves.toBeUndefined();
  });
});

describe("resolveNegativeCache", () => {
  it("运行时没有 Cache API 时返回 null（测试与浏览器演示后端）", () => {
    expect(Object.getOwnPropertyDescriptor(globalThis, "caches")).toBeUndefined();
    expect(resolveNegativeCache()).toBeNull();
  });
});

describe("guardSubscriptionLookup", () => {
  it("未命中的查询会被缓存，第二次不再真正查订阅", async () => {
    const cache = createMemoryNegativeCache();
    const key = negativeCacheKey("token", "<unknown-token>");
    let loads = 0;
    const load = async () => {
      loads += 1;
      return { kind: "not-found" as const };
    };

    expect(await guardSubscriptionLookup({ load, key, cache })).toEqual({ kind: "not-found" });
    expect(loads).toBe(1);
    expect(await guardSubscriptionLookup({ load, key, cache })).toEqual({ kind: "not-found" });
    expect(loads).toBe(1);
  });

  it("no-nodes 同样进负缓存", async () => {
    const cache = createMemoryNegativeCache();
    const key = negativeCacheKey("short-code", "<short-code>");
    let loads = 0;
    const load = async () => {
      loads += 1;
      return { kind: "no-nodes" as const };
    };

    await guardSubscriptionLookup({ load, key, cache });
    expect(await guardSubscriptionLookup({ load, key, cache })).toEqual({ kind: "no-nodes" });
    expect(loads).toBe(1);
  });

  it("成功结果不进负缓存，每次都走真实读取", async () => {
    const cache = createMemoryNegativeCache();
    const key = negativeCacheKey("token", "<known-token>");
    let loads = 0;
    const load = async () => {
      loads += 1;
      return { kind: "ok" as const, value: loads };
    };

    await guardSubscriptionLookup({ load, key, cache });
    await guardSubscriptionLookup({ load, key, cache });
    expect(loads).toBe(2);
    expect(cache.entries.has(key)).toBe(false);
  });

  it("没有缓存时直接透传（本地 wrangler dev 与浏览器演示后端）", async () => {
    const key = negativeCacheKey("token", "<unknown-token>");
    let loads = 0;
    const load = async () => {
      loads += 1;
      return { kind: "not-found" as const };
    };

    await guardSubscriptionLookup({ load, key, cache: null });
    await guardSubscriptionLookup({ load, key, cache: null });
    expect(loads).toBe(2);
  });
});

describe("consumeSubscriptionRateLimit", () => {
  it("同一凭据超过阈值后拒绝，429 需要的重试秒数不小于 1", async () => {
    const credential = "credential-limit";
    for (let index = 0; index < SUBSCRIPTION_CREDENTIAL_POLICY.limit; index += 1) {
      expect((await consumeSubscriptionRateLimit({ ip: null, credential, now: NOW })).allowed).toBe(true);
    }

    const blocked = await consumeSubscriptionRateLimit({ ip: null, credential, now: NOW });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("同一 IP 换着凭据刷也会被 IP 维度挡住", async () => {
    const ip = "203.0.113.40";
    for (let index = 0; index < SUBSCRIPTION_IP_POLICY.limit; index += 1) {
      const outcome = await consumeSubscriptionRateLimit({ ip, credential: `cred-${index}`, now: NOW });
      expect(outcome.allowed).toBe(true);
    }

    const blocked = await consumeSubscriptionRateLimit({ ip, credential: "cred-final", now: NOW });
    expect(blocked.allowed).toBe(false);
  });

  it("没有可信 IP 时只按凭据计数，本地预览不会被误锁", async () => {
    const ip = "198.51.100.60";
    for (let index = 0; index < SUBSCRIPTION_IP_POLICY.limit; index += 1) {
      await consumeSubscriptionRateLimit({ ip, credential: `no-ip-cred-${index}`, now: NOW });
    }

    // 换到一个没有可信 IP 的请求上：IP 维度不参与，凭据维度是新的，于是放行
    expect((await consumeSubscriptionRateLimit({ ip: null, credential: "no-ip-cred-final", now: NOW })).allowed).toBe(
      true
    );
  });

  it("有 binding 时 IP 维度交给 binding（分布式），凭据维度仍走内存", async () => {
    const keys: string[] = [];
    const binding: RateLimitBinding = {
      limit: async (options) => {
        keys.push(options.key);
        return { success: false };
      },
    };

    const outcome = await consumeSubscriptionRateLimit({
      ip: "203.0.113.41",
      credential: "binding-credential",
      binding,
      now: NOW,
    });

    expect(outcome.allowed).toBe(false);
    expect(keys).toEqual(["sub-ip:203.0.113.41"]);
  });
});
