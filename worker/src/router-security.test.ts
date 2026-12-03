import { describe, expect, it } from "vitest";
import { HSTS_VALUE, WORKER_DOCUMENT_CSP } from "./http";
import { API_AUTH_FAILURE_POLICY, API_RATE_LIMIT_POLICY, AUTH_FAILURE_KEY_PREFIX, rateLimitWindow } from "./rate-limit";
import { route } from "./router";
import { createStore } from "./store";
import { MemoryKV } from "./test-utils/memory-kv";
import { resolveDefaultUserAgent } from "./sources";
import type { PipelineDeps } from "./pipeline";

const ADMIN_TOKEN = "test-admin-token";
const ENCRYPTION_KEY = "localtest-fixture-encryption";
const NOW = new Date("2026-10-12T00:00:00.000Z");
const SS = "ss://YWVzLTI1Ni1nY206cGFzc3dvcmQ@example.com:8388#NodeA";

type Harness = {
  env: Env;
  kv: MemoryKV;
  store: ReturnType<typeof createStore>;
  deps: { pipeline: PipelineDeps; now: () => Date };
};

function createHarness(): Harness {
  const kv = new MemoryKV();
  const env = {
    SUBBOOST_KV: kv as unknown as KVNamespace,
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    ADMIN_TOKEN,
    ENCRYPTION_KEY,
    APP_NAME: "SubBoost Lite",
  } as unknown as Env;
  const store = createStore(env);
  const pipeline: PipelineDeps = {
    store,
    fetchText: (async () => ({
      status: 200,
      headers: {},
      text: "",
      finalUrl: "",
    })) as unknown as PipelineDeps["fetchText"],
    now: () => NOW,
    defaultUserAgent: resolveDefaultUserAgent(env),
  };
  return { env, kv, store, deps: { pipeline, now: () => NOW } };
}

function apiRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${ADMIN_TOKEN}`);
  return new Request(`https://worker.example.com${path}`, { ...init, headers });
}

describe("router 明文 HTTP 跳转", () => {
  it("边缘标记为 http 时 308 到 https，并保留方法", async () => {
    const h = createHarness();
    const response = await route(
      new Request("http://worker.example.com/api/state?x=1", {
        method: "PUT",
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "x-forwarded-proto": "http" },
      }),
      h.env,
      h.deps
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://worker.example.com/api/state?x=1");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("URL 已是 https 时不再跳转（避免与边缘配置来回重定向）", async () => {
    const h = createHarness();
    const response = await route(
      new Request("https://worker.example.com/sub/unknown", { headers: { "x-forwarded-proto": "http" } }),
      h.env,
      h.deps
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
  });

  it("边缘标记为 https 时正常处理", async () => {
    const h = createHarness();
    const response = await route(
      new Request("https://worker.example.com/api/health", { headers: { "x-forwarded-proto": "https" } }),
      h.env,
      h.deps
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});

describe("router 安全响应头", () => {
  it("Worker 处理的响应都带 HSTS", async () => {
    const h = createHarness();
    const response = await route(new Request("https://worker.example.com/sub/unknown"), h.env, h.deps);

    expect(response.status).toBe(404);
    expect(response.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
  });

  it("落地页用最严格的文档 CSP（不允许任何脚本）", async () => {
    const h = createHarness();
    await h.store.saveSources([{ name: "m", kind: "manual", manualText: SS }]);
    const { token } = await h.store.createSubscription({ name: "landing", sourceIds: [] });

    const response = await route(
      new Request(`https://worker.example.com/sub/${token}?target=clash`, {
        headers: { accept: "text/html" },
      }),
      h.env,
      h.deps
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(WORKER_DOCUMENT_CSP);
    expect(WORKER_DOCUMENT_CSP.startsWith("default-src 'none'")).toBe(true);
    expect(WORKER_DOCUMENT_CSP).not.toContain("script-src");
    expect(response.headers.get("strict-transport-security")).toBe(HSTS_VALUE);
  });
});

describe("router /api/* 限流", () => {
  /**
   * 把某个 IP 的业务配额打满。
   * 打的是一个不存在的接口路径：通过鉴权后立刻 404，既消耗配额又不产生 KV 读写。
   */
  function budgetRequest(address: string, token: string | null = ADMIN_TOKEN): Request {
    const headers = new Headers({ "cf-connecting-ip": address });
    if (token) headers.set("authorization", `Bearer ${token}`);
    return new Request("https://worker.example.com/api/__budget__", { headers });
  }

  async function spendApiBudget(h: Harness, address: string, times: number): Promise<void> {
    for (let index = 0; index < times; index += 1) {
      await route(budgetRequest(address), h.env, h.deps);
    }
  }

  /** 带一个错误 token 的请求：这是唯一该消耗「爆破锁定」配额的形态 */
  function unauthorizedState(address: string): Request {
    return new Request("https://worker.example.com/api/state", {
      headers: { authorization: "Bearer wrong-token", "cf-connecting-ip": address },
    });
  }

  /** 完全没带凭据的请求（管理端未登录、探针、爬虫）：不是猜解，不该被计入锁定 */
  function anonymousState(address: string): Request {
    return new Request("https://worker.example.com/api/state", { headers: { "cf-connecting-ip": address } });
  }

  /** 带了错误 token、但拿不到可信客户端 IP：本地 wrangler dev / 演示后端的形态 */
  function unauthorizedFromUnknownClient(): Request {
    return new Request("https://worker.example.com/api/state", {
      headers: { authorization: "Bearer wrong-token" },
    });
  }

  it("配额用尽后返回 429，即使 token 正确也不泄漏数据", async () => {
    const h = createHarness();
    const address = "203.0.113.21";
    await spendApiBudget(h, address, API_RATE_LIMIT_POLICY.limit);

    const response = await route(
      apiRequest("/api/state", { headers: { "cf-connecting-ip": address } }),
      h.env,
      h.deps
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(
      String(rateLimitWindow(API_RATE_LIMIT_POLICY, NOW).retryAfterSeconds)
    );
    expect(await response.json()).toEqual({ error: "请求过于频繁，请稍后重试", code: "RATE_LIMITED" });
  });

  it("错误的 token 同样消耗配额，猜 token 会把自己挡住", async () => {
    const h = createHarness();
    const address = "203.0.113.22";
    await spendApiBudget(h, address, API_RATE_LIMIT_POLICY.limit - 1);

    const wrong = await route(unauthorizedState(address), h.env, h.deps);
    expect(wrong.status).toBe(401);

    const blocked = await route(unauthorizedState(address), h.env, h.deps);
    expect(blocked.status).toBe(429);
  });

  it("不同 IP 各自计数", async () => {
    const h = createHarness();
    await spendApiBudget(h, "203.0.113.23", API_RATE_LIMIT_POLICY.limit);

    const other = await route(
      apiRequest("/api/state", { headers: { "cf-connecting-ip": "198.51.100.7" } }),
      h.env,
      h.deps
    );

    expect(other.status).toBe(200);
  });

  it("没有可信客户端 IP 时放行（本地 wrangler dev / 演示后端）", async () => {
    const h = createHarness();
    await spendApiBudget(h, "203.0.113.24", API_RATE_LIMIT_POLICY.limit);

    const response = await route(apiRequest("/api/state"), h.env, h.deps);

    expect(response.status).toBe(200);
  });

  it("/api/health 免限流免鉴权", async () => {
    const h = createHarness();
    const address = "203.0.113.25";
    await spendApiBudget(h, address, API_RATE_LIMIT_POLICY.limit);

    const response = await route(
      new Request("https://worker.example.com/api/health", { headers: { "cf-connecting-ip": address } }),
      h.env,
      h.deps
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("没带凭据的 401 不计数：不写 ratelimit:*，也不写 authfail:*，更不会把自己锁死", async () => {
    const h = createHarness();
    const address = "203.0.113.26";

    for (let index = 0; index < API_AUTH_FAILURE_POLICY.limit + 5; index += 1) {
      const response = await route(anonymousState(address), h.env, h.deps);
      expect(response.status).toBe(401);
    }

    expect((await h.kv.list({ prefix: "ratelimit:" })).keys).toHaveLength(0);
    expect((await h.kv.list({ prefix: AUTH_FAILURE_KEY_PREFIX })).keys).toHaveLength(0);
  });

  it("通过鉴权的请求同样不写 ratelimit:*", async () => {
    const h = createHarness();
    const address = "203.0.113.27";

    for (let index = 0; index < 5; index += 1) {
      const response = await route(
        apiRequest("/api/state", { headers: { "cf-connecting-ip": address } }),
        h.env,
        h.deps
      );
      expect(response.status).toBe(200);
    }

    expect((await h.kv.list({ prefix: "ratelimit:" })).keys).toHaveLength(0);
  });

  it("连续 401 超过阈值后按 IP 锁定，429 带 retry-after", async () => {
    const h = createHarness();
    const address = "203.0.113.28";

    for (let index = 0; index < API_AUTH_FAILURE_POLICY.limit; index += 1) {
      const response = await route(unauthorizedState(address), h.env, h.deps);
      expect(response.status).toBe(401);
    }

    const locked = await route(unauthorizedState(address), h.env, h.deps);
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe(
      String(rateLimitWindow(API_AUTH_FAILURE_POLICY, NOW).retryAfterSeconds)
    );
  });

  it("锁定只针对失败的请求：同一个 IP 用正确 token 仍然可用", async () => {
    const h = createHarness();
    const address = "203.0.113.29";

    for (let index = 0; index < API_AUTH_FAILURE_POLICY.limit + 1; index += 1) {
      await route(unauthorizedState(address), h.env, h.deps);
    }

    const ok = await route(apiRequest("/api/state", { headers: { "cf-connecting-ip": address } }), h.env, h.deps);
    expect(ok.status).toBe(200);
  });

  it("拿不到可信客户端 IP 时归入 unknown 共享桶，爆破仍然会被锁", async () => {
    const h = createHarness();

    for (let index = 0; index < API_AUTH_FAILURE_POLICY.limit; index += 1) {
      expect((await route(unauthorizedFromUnknownClient(), h.env, h.deps)).status).toBe(401);
    }

    expect((await route(unauthorizedFromUnknownClient(), h.env, h.deps)).status).toBe(429);
    expect((await h.kv.list({ prefix: `${AUTH_FAILURE_KEY_PREFIX}:api:unknown:` })).keys).toHaveLength(1);
  });
});
