import { readApiErrorMessage } from "@subboost/ui/lib/utils";

export type ApiMethod = "GET" | "PUT" | "POST" | "PATCH" | "DELETE";

/** 单次请求的可选项：`signal` 用于组件卸载/切换请求时取消，`timeoutMs` 覆盖本次请求的超时 */
export type ApiRequestOptions = {
  signal?: AbortSignal;
  /** 本次请求的超时（毫秒）；不传则用客户端的默认值 */
  timeoutMs?: number;
};

export type ApiClient = {
  get<T>(path: string, options?: ApiRequestOptions): Promise<T>;
  send<T>(
    method: Exclude<ApiMethod, "GET">,
    path: string,
    body?: unknown,
    options?: ApiRequestOptions
  ): Promise<T>;
};

export type ApiClientOptions = {
  getToken: () => string | null;
  onUnauthorized: () => void;
  fetchImpl?: typeof fetch;
  /** 单次请求超时（毫秒），默认 20 秒；超时抛可读中文错误 */
  timeoutMs?: number;
  /** 客户端生命周期信号：abort 后所有在途请求一起取消 */
  signal?: AbortSignal;
};

export const DEFAULT_API_TIMEOUT_MS = 20_000;

/** 判断是否为取消类错误：调用方据此静默退出，不弹错误提示 */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

/**
 * 判断是否为超时错误。
 *
 * 超时与「真的失败」在处理上完全不同：刷新请求超时说明服务端那一轮还在跑（锁还在），
 * 应该转成轮询而不是报失败。以前调用方只能靠匹配中文文案区分，这里给一个稳定判据。
 */
export function isTimeoutError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "TimeoutError"
  );
}

function createAbortError(): Error {
  const error = new Error("请求已取消");
  error.name = "AbortError";
  return error;
}

/** 超时文案按秒向上取整，20s 显示「20 秒」，短测试值也不会出现 0 秒 */
function createTimeoutError(timeoutMs: number): Error {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const error = new Error(`请求超时（${seconds} 秒），请检查网络后重试`);
  error.name = "TimeoutError";
  return error;
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;

  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    requestOptions?: ApiRequestOptions
  ): Promise<T> {
    const headers: Record<string, string> = {};
    const token = options.getToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    // 客户端生命周期信号与单次请求信号合并到同一个 controller：
    // 这样超时、卸载、切页三类取消都只对 fetch 暴露一个 signal。
    const controller = new AbortController();
    const externalSignals = [options.signal, requestOptions?.signal].filter(
      (signal): signal is AbortSignal => Boolean(signal)
    );
    const abortFromExternal = () => controller.abort();
    for (const signal of externalSignals) {
      if (signal.aborted) {
        controller.abort();
        break;
      }
      signal.addEventListener("abort", abortFromExternal, { once: true });
    }

    if (controller.signal.aborted) {
      for (const signal of externalSignals) signal.removeEventListener("abort", abortFromExternal);
      throw createAbortError();
    }

    // 超时按「本次请求」取值：刷新请求单独放宽到 120 秒，其余请求仍走默认值。
    // 计时器必须用这个值，用闭包外的默认值会让 requestOptions.timeoutMs 形同虚设。
    const requestTimeoutMs = requestOptions?.timeoutMs ?? defaultTimeoutMs;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 超时用 Promise.race 兜底：即使某个 fetch 实现不响应 abort，也能按时给出可读错误
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(createTimeoutError(requestTimeoutMs));
      }, requestTimeoutMs);
    });

    try {
      const response = await Promise.race([
        fetchImpl(path, {
          method,
          headers,
          cache: "no-store",
          signal: controller.signal,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        timeoutPromise,
      ]);
      if (controller.signal.aborted) throw createAbortError();

      if (!response.ok) {
        if (response.status === 401) options.onUnauthorized();
        throw new Error(await readApiErrorMessage(response, "请求失败"));
      }

      if (response.status === 204) return undefined as T;
      const text = await response.text();
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        // 上游返回了非 JSON（例如代理页/错误页）：不要把 JSON.parse 原文抛给用户
        throw new Error("服务器返回了无法解析的数据，请稍后重试");
      }
    } catch (error) {
      // 先判超时再判取消：超时那一下也会 abort controller，顺序颠倒会把 TimeoutError 吞成 AbortError
      if (timedOut) throw createTimeoutError(requestTimeoutMs);
      if (controller.signal.aborted) throw createAbortError();
      throw error;
    } finally {
      clearTimeout(timer);
      for (const signal of externalSignals) signal.removeEventListener("abort", abortFromExternal);
    }
  }

  return {
    get<T>(path: string, requestOptions?: ApiRequestOptions) {
      return request<T>("GET", path, undefined, requestOptions);
    },
    send<T>(method: Exclude<ApiMethod, "GET">, path: string, body?: unknown, requestOptions?: ApiRequestOptions) {
      return request<T>(method, path, body, requestOptions);
    },
  };
}
