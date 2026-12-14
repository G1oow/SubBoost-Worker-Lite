/**
 * 带 SSRF 防护与体积上限的文本抓取。
 *
 * `timeoutMs` 是**整次调用的总预算**：重试与退避都从同一个预算里扣。早期语义是
 * 「每次尝试各拿一份」，最坏耗时因此放大成 `(maxRetries + 1) × timeoutMs`，
 * cron 路径正是被这个放大效应穿透了整轮刷新的软截止。
 */
import { validatePublicHttpUrl } from "./ssrf";

export class FetchBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FetchBlockedError";
  }
}

export class TooManyRedirectsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TooManyRedirectsError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponseTooLargeError";
  }
}

export type SafeFetchDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

export type SafeFetchOptions = {
  userAgent: string;
  /** 整次调用的总预算（含重试与退避），不是每次尝试的超时 */
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  maxRetries?: number;
  /**
   * 额外请求头。用于需要凭据的上游（例如监控实例的 `X-App-Password`）。
   * 不允许覆盖 `User-Agent` / `Accept`：那两个由本模块统一决定，避免调用方改坏导入语义。
   */
  headers?: Record<string, string>;
};

export type SafeFetchResult = {
  status: number;
  headers: Record<string, string>;
  text: string;
  finalUrl: string;
};

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_RETRIES = 2;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504, 429]);

const ACCEPT_HEADER = "text/plain, application/yaml, application/x-yaml, */*;q=0.8";

function isAbortError(err: unknown): boolean {
  return Boolean(err) && typeof err === "object" && (err as { name?: string }).name === "AbortError";
}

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

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
}

type ByteBudget = {
  remainingBytes: number;
};

async function readBodyWithLimit(response: Response, budget: ByteBudget): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > budget.remainingBytes) {
      await reader.cancel("response too large").catch(() => undefined);
      throw new ResponseTooLargeError("响应超过大小上限");
    }
    chunks.push(value);
  }
  // 预算按整条重定向链共享；重定向响应的 body 是直接 cancel 的（不读），不占预算
  budget.remainingBytes -= totalBytes;
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * 保留头的值由本模块决定：调用方传 `user-agent` / `accept`（大小写变体）时不能与模块值共存，
 * 否则 `Headers` 会把两份值用逗号拼成一个重复头，上游看到的 UA 就变了。
 */
const RESERVED_REQUEST_HEADERS = new Set(["user-agent", "accept"]);

function buildRequestHeaders(
  customHeaders: Record<string, string> | undefined,
  userAgent: string
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(customHeaders ?? {})) {
    if (RESERVED_REQUEST_HEADERS.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  headers["User-Agent"] = userAgent;
  headers.Accept = ACCEPT_HEADER;
  return headers;
}

async function performRequest(
  url: string,
  options: Required<Pick<SafeFetchOptions, "userAgent" | "maxRedirects" | "maxBytes">> & {
    headers?: Record<string, string>;
  },
  deps: SafeFetchDeps,
  // 本次尝试可用的超时：由调用方按剩余总预算算好，这里不自己取默认值
  attemptTimeoutMs: number
): Promise<SafeFetchResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let currentUrl = url;
  let redirects = 0;
  // 自定义头只认调用方指定的那个主机：`X-App-Password` 这类凭据一旦跟着 302 走到第三方域，
  // 就等于允许上游用一个重定向把口令收走。首跳通过 SSRF 校验后再取它的 host。
  let credentialHost: string | null = null;
  // 整条重定向链共用一个超时信号：每跳各自 timeout 会让最坏耗时变成 (maxRedirects + 1) × 超时
  const signal = AbortSignal.timeout(attemptTimeoutMs);
  // 字节预算同样整链共享，避免「每跳各读一份上限」
  const budget: ByteBudget = { remainingBytes: options.maxBytes };

  while (true) {
    const validation = validatePublicHttpUrl(currentUrl);
    if (!validation.ok) throw new FetchBlockedError(validation.reason);
    // 首跳是调用方自己指定的地址（已通过 SSRF 校验），它的 host 才是允许收自定义头的那一个
    credentialHost ??= new URL(currentUrl).host;

    // 不再包 try/catch：原来两个分支都是 `throw err`，包一层只增加阅读成本
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      // 自定义头只在本主机带（跨主机跳转后 UA / Accept 照发，它们不含凭据）
      headers: buildRequestHeaders(
        new URL(currentUrl).host === credentialHost ? options.headers : undefined,
        options.userAgent
      ),
      redirect: "manual",
      signal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        return {
          status: response.status,
          headers: headersToRecord(response.headers),
          text: "",
          finalUrl: currentUrl,
        };
      }
      if (redirects >= options.maxRedirects) {
        throw new TooManyRedirectsError("重定向次数超过上限");
      }
      redirects += 1;
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new FetchBlockedError("重定向地址无法解析");
      }
      const nextValidation = validatePublicHttpUrl(nextUrl.toString());
      if (!nextValidation.ok) throw new FetchBlockedError(nextValidation.reason);
      currentUrl = nextUrl.toString();
      continue;
    }

    const text = await readBodyWithLimit(response, budget);
    return {
      status: response.status,
      headers: headersToRecord(response.headers),
      text,
      finalUrl: currentUrl,
    };
  }
}

export async function fetchText(
  url: string,
  options: SafeFetchOptions,
  deps: SafeFetchDeps = {}
): Promise<SafeFetchResult> {
  const resolved: Required<Pick<SafeFetchOptions, "userAgent" | "timeoutMs" | "maxRedirects" | "maxBytes" | "maxRetries">> & {
    headers?: Record<string, string>;
  } = {
    userAgent: options.userAgent,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
    ...(options.headers ? { headers: options.headers } : {}),
  };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // 总预算只在这里算一次：重试与退避都从同一个截止时间往前推
  const deadlineMs = Date.now() + resolved.timeoutMs;

  async function waitBackoff(currentAttempt: number): Promise<boolean> {
    const backoffMs = 1000 * 2 ** (currentAttempt - 1);
    // 退避本身也要花时间：预算装不下这次退避就立刻放弃继续重试
    if (resolveAttemptTimeoutMs(deadlineMs, Date.now() + backoffMs) === null) return false;
    await sleep(backoffMs);
    return true;
  }

  let attempt = 0;
  // 预算耗尽且从未发起过尝试时要抛可读错误，所以最后一次失败必须记在循环外
  let lastError: unknown;
  while (true) {
    const attemptTimeoutMs = resolveAttemptTimeoutMs(deadlineMs, Date.now());
    if (attemptTimeoutMs === null) {
      throw lastError ?? new Error("请求超时（总预算已耗尽）");
    }
    try {
      const result = await performRequest(url, resolved, deps, attemptTimeoutMs);
      if (RETRYABLE_STATUS.has(result.status) && attempt < resolved.maxRetries) {
        attempt += 1;
        // 预算装不下这次退避就把上游响应原样交回去，空等一轮再抛超时没有额外信息
        if (!(await waitBackoff(attempt))) return result;
        continue;
      }
      return result;
    } catch (err) {
      if (
        err instanceof FetchBlockedError ||
        err instanceof TooManyRedirectsError ||
        err instanceof ResponseTooLargeError ||
        isAbortError(err)
      ) {
        throw err;
      }
      lastError = err;
      if (attempt >= resolved.maxRetries) throw err;
      attempt += 1;
      // 重试前先确认剩余预算装得下退避，装不下就如实抛出这次失败
      if (!(await waitBackoff(attempt))) throw err;
    }
  }
}

