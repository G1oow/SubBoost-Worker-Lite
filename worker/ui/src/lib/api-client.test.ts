import { describe, expect, it, vi } from "vitest";
import {
  createApiClient,
  getApiErrorStatus,
  isAbortError,
  isRefreshInProgressError,
  isTimeoutError,
  type ApiHttpError,
} from "./api-client";

describe("createApiClient", () => {
  it("attaches the Bearer token and parses JSON", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer abc");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const client = createApiClient({
      getToken: () => "abc",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.get<{ ok: boolean }>("/api/state")).resolves.toEqual({ ok: true });
  });

  it("omits the Authorization header when there is no token", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)["Authorization"]).toBeUndefined();
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const client = createApiClient({
      getToken: () => null,
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await client.get("/api/health");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("calls onUnauthorized and throws on 401", async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "Unauthorized", code: "UNAUTHORIZED" }), { status: 401 })
    );
    const client = createApiClient({
      getToken: () => "bad",
      onUnauthorized,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.get("/api/state")).rejects.toThrow("Unauthorized");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("surfaces the server error message for other failures", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "第 1 个源：目标地址不允许", code: "VALIDATION_ERROR" }), {
          status: 400,
        })
    );
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(
      client.send("PUT", "/api/sources", { sources: [] })
    ).rejects.toThrow("第 1 个源：目标地址不允许");
  });

  it("sends a JSON body with content-type for write requests", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe("PUT");
      expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
      expect(init?.body).toBe(JSON.stringify({ sources: [] }));
      return new Response(JSON.stringify({ sources: [] }), { status: 200 });
    });
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await client.send("PUT", "/api/sources", { sources: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns undefined for 204 responses", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.send("DELETE", "/api/subscriptions/1")).resolves.toBeUndefined();
  });
  it("throws a readable Chinese error when the request times out", async () => {
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 10,
    });

    await expect(client.get("/api/state")).rejects.toThrow("请求超时");
  });

  it("rejects with AbortError when the per-request signal aborts", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 5_000,
    });

    const pending = client.get("/api/state", { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("aborts every request when the client-level signal fires", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 5_000,
      signal: controller.signal,
    });

    const pending = client.get("/api/state");
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("wraps malformed success JSON in a readable error", async () => {
    const fetchImpl = vi.fn(async () => new Response("not-json", { status: 200 }));
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(client.get("/api/state")).rejects.toThrow("服务器返回了无法解析的数据");
  });
  it("times out even when the fetch implementation ignores the abort signal", async () => {
    // 有些自定义 fetch（演示后端、测试桩）不响应 signal：Promise.race 仍要按时给出可读错误
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 10,
    });

    await expect(client.get("/api/state")).rejects.toThrow("请求超时");
  });
});

describe("超时错误类型", () => {
  /** 永不 resolve 的 fetch：只能靠计时器兜底 */
  const hangingFetch = vi.fn(() => new Promise<Response>(() => {}));

  it("超时抛 TimeoutError：isTimeoutError 为 true、isAbortError 为 false", async () => {
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: hangingFetch as unknown as typeof fetch,
      timeoutMs: 10,
    });

    const error = await client.get("/api/state").catch((err: unknown) => err);
    expect(isTimeoutError(error)).toBe(true);
    expect(isAbortError(error)).toBe(false);
    expect((error as Error).name).toBe("TimeoutError");
  });

  it("单次请求的 timeoutMs 覆盖客户端默认值", async () => {
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: hangingFetch as unknown as typeof fetch,
      // 默认值给得很长：如果计时器用了它，这条用例会一直挂到超时
      timeoutMs: 60_000,
    });

    const startedAt = Date.now();
    const error = await client
      .send("POST", "/api/refresh", undefined, { timeoutMs: 10 })
      .catch((err: unknown) => err);

    expect(isTimeoutError(error)).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("普通失败不带 TimeoutError 标记", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "刷新失败" }), { status: 500 }));
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const error = await client.send("POST", "/api/refresh").catch((err: unknown) => err);
    expect(isTimeoutError(error)).toBe(false);
    expect(isAbortError(error)).toBe(false);
  });
});

/**
 * P1-2：写接口的乐观并发冲突用 409 表达。调用方（`app.tsx`）必须能稳定识别它，
 * 所以状态码与错误码要挂在抛出的错误上——靠匹配中文文案会在文案调整时静默失效。
 */
describe("HTTP 错误上的状态码", () => {
  it("409 冲突：错误带 status 与 code，消息保持服务端原文", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: "数据已被其他标签页修改，请刷新后重试", code: "CONFLICT" }),
          { status: 409, headers: { "content-type": "application/json" } }
        )
    );
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const error = await client
      .send("PUT", "/api/sources", { sources: [] })
      .catch((err: unknown) => err);

    expect(getApiErrorStatus(error)).toBe(409);
    expect((error as ApiHttpError).code).toBe("CONFLICT");
    expect((error as Error).message).toBe("数据已被其他标签页修改，请刷新后重试");
  });

  it("响应体里没有 code 时只带状态码", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: "服务暂时不可用" }), { status: 503 })
    );
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const error = await client.get("/api/state").catch((err: unknown) => err);

    expect(getApiErrorStatus(error)).toBe(503);
    expect((error as ApiHttpError).code).toBeUndefined();
  });

  it("getApiErrorStatus 对普通错误与非对象返回 null", () => {
    expect(getApiErrorStatus(new Error("网络错误"))).toBeNull();
    expect(getApiErrorStatus(null)).toBeNull();
    expect(getApiErrorStatus(undefined)).toBeNull();
    expect(getApiErrorStatus("409")).toBeNull();
  });

  it("超时仍是 TimeoutError 且没有状态码", async () => {
    const client = createApiClient({
      getToken: () => "t",
      onUnauthorized: () => {},
      fetchImpl: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
      timeoutMs: 10,
    });

    const error = await client.get("/api/state").catch((err: unknown) => err);

    expect(isTimeoutError(error)).toBe(true);
    expect(getApiErrorStatus(error)).toBeNull();
  });
});

describe("isRefreshInProgressError", () => {
  const httpError = (status: number, code?: string): ApiHttpError =>
    Object.assign(new Error("冲突"), { status, ...(code ? { code } : {}) });

  it("只认 409 + REFRESH_IN_PROGRESS 的组合", () => {
    expect(isRefreshInProgressError(httpError(409, "REFRESH_IN_PROGRESS"))).toBe(true);
    expect(isRefreshInProgressError(httpError(409, "CONFLICT"))).toBe(false);
    expect(isRefreshInProgressError(httpError(500, "REFRESH_IN_PROGRESS"))).toBe(false);
    expect(isRefreshInProgressError(new Error("REFRESH_IN_PROGRESS"))).toBe(false);
    expect(isRefreshInProgressError(null)).toBe(false);
  });
});
