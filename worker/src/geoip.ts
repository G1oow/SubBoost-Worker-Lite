import {
  extractNodeIp,
  extractNodeRegionCode,
  type NodeIpCountryLookup,
} from "@subboost/core/node-name-template";

/*
 * 节点名里读不出地区时的线上兜底：拿节点的 IPv4 去问公开 GeoIP 接口。
 *
 * 只有命名模板里真的出现 `{flag}` / `{region}` / `{regionCode}`，且节点名给不出地区时
 * 才会发起查询；结果先进 isolate 内存，再进 KV（成功 30 天 / 失败 1 小时）：
 * - 生成订阅是高频路径，没有缓存的话每个 isolate 冷启动都要把同一批 IP 重查一遍；
 * - 接口挂了、超时或限速只让「这次拿不到国旗」：`{flag}` 为空，订阅照常生成。
 */

/** 模板里出现这些变量之一才值得查 IP；变量名大小写不敏感，与 core 的解析保持一致 */
const REGION_VARIABLE_PATTERN = /\{(flag|region|regionCode)\}/i;

/** 免 key 的公开接口；主接口失败才换第二个 */
const GEOIP_PROVIDERS: ReadonlyArray<(ip: string) => string> = [
  (ip) => `https://api.country.is/${ip}`,
  (ip) => `https://ipwho.is/${ip}?fields=country_code`,
];

const REGION_CODE_ONLY_PATTERN = /^[A-Z]{2}$/;
/** KV 里失败也留痕的值：空串会与「没写过」混淆 */
const FAILURE_MARKER = "-";

export const GEOIP_CACHE_KEY_PREFIX = "geoip:v1:";
/** 成功结果缓存 30 天：IP 归属地不是天天变的数据 */
export const GEOIP_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
/** 失败也缓存 1 小时，避免接口挂掉期间每个请求都重打一遍 */
export const GEOIP_FAILURE_TTL_SECONDS = 60 * 60;
/** 单次查询超时：订阅生成不能被第三方接口拖住 */
const GEOIP_TIMEOUT_MS = 2500;
/**
 * 整个调用的总预算。并发是 4，单 IP 最坏要串行试两个接口（2 × 2.5s），
 * 没有总预算时 40 个 IP 最坏能拖住一次订阅生成几十秒；超预算的 IP 本次按查不到处理，
 * 也不写缓存，下次请求再试。
 */
export const GEOIP_DEADLINE_MS = 3500;
/** 一次调用最多查多少个 IP：Workers 免费版每请求 50 个子请求，余量留给上游抓取与 KV */
export const GEOIP_MAX_LOOKUPS = 40;
const GEOIP_CONCURRENCY = 4;
/** KV 的 expirationTtl 下限是 60 秒 */
const KV_MIN_TTL_SECONDS = 60;

export type GeoIpLookup = NodeIpCountryLookup;

type MemoryEntry = { code: string; expiresAt: number };

/** isolate 内缓存：同一个 IP 在本 isolate 里只问一次接口，连 KV 读都省掉 */
const memory = new Map<string, MemoryEntry>();

/** 只给单测用：不同用例共享同一份 isolate 内存缓存，需要时清掉 */
export function resetGeoIpMemoryForTests(): void {
  memory.clear();
}

/**
 * 需要线上查询的 IPv4 列表。
 *
 * 模板里没有地区变量、节点名已经读得出地区、或 server 不是 IPv4 字面量时都跳过：
 * 不是每条源都值得这场网络往返，域名与 IPv6 节点也查不了。
 */
export function collectGeoLookupIps(nodes: readonly unknown[], template?: string): string[] {
  if (typeof template !== "string" || !REGION_VARIABLE_PATTERN.test(template)) return [];
  const ips = new Set<string>();
  for (const node of nodes) {
    const record = (node ?? {}) as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "";
    if (extractNodeRegionCode(name)) continue;
    const server = typeof record.server === "string" ? record.server : "";
    const ip = extractNodeIp(server);
    if (ip && !ip.includes(":")) ips.add(ip);
  }
  return [...ips];
}

async function fetchCountryCode(ip: string, fetchImpl: typeof fetch): Promise<string> {
  for (const buildUrl of GEOIP_PROVIDERS) {
    try {
      const response = await fetchImpl(buildUrl(ip), {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(GEOIP_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { country?: unknown; country_code?: unknown };
      const code = String(body.country_code ?? body.country ?? "").trim().toUpperCase();
      if (REGION_CODE_ONLY_PATTERN.test(code)) return code;
    } catch {
      // 超时 / 网络错误 / 非 JSON：换下一个接口，全失败就当作查不到
    }
  }
  return "";
}

export type GeoIpLookupOptions = {
  ips: Iterable<string>;
  kv?: KVNamespace;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 单测可缩短；线上用默认值 */
  cacheTtlSeconds?: number;
  failureTtlSeconds?: number;
  deadlineMs?: number;
};

/**
 * 用给定的 IP 列表建一个同步查表函数；没查到（或查失败）的 IP 返回空串。
 *
 * 三级来源：isolate 内存 → KV → 线上接口。KV 读写与接口请求都不抛错：调用方拿到的
 * 是一张「查不到就空」的表，命名模板照常渲染，订阅照常生成。
 */
export async function createGeoIpLookup(options: GeoIpLookupOptions): Promise<GeoIpLookup> {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const successTtl = options.cacheTtlSeconds ?? GEOIP_CACHE_TTL_SECONDS;
  const failureTtl = options.failureTtlSeconds ?? GEOIP_FAILURE_TTL_SECONDS;
  const deadlineMs = options.deadlineMs ?? GEOIP_DEADLINE_MS;
  const startedAt = now();
  const result = new Map<string, string>();
  const pending: string[] = [];

  for (const ip of new Set(options.ips)) {
    if (!ip) continue;
    const cached = memory.get(ip);
    if (cached && cached.expiresAt > now()) {
      result.set(ip, cached.code);
      continue;
    }
    if (pending.length < GEOIP_MAX_LOOKUPS) pending.push(ip);
  }

  const kv = options.kv;
  if (kv && pending.length > 0) {
    try {
      // 批量读：一次 KV 操作取回全部 key，未命中的值为 null
      const stored = await kv.get(
        pending.map((ip) => GEOIP_CACHE_KEY_PREFIX + ip),
        "text"
      );
      for (const ip of [...pending]) {
        const value = stored.get(GEOIP_CACHE_KEY_PREFIX + ip);
        if (typeof value !== "string") continue;
        result.set(ip, value === FAILURE_MARKER ? "" : value);
        pending.splice(pending.indexOf(ip), 1);
      }
    } catch {
      // KV 读失败就当没缓存，继续问线上接口
    }
  }

  const queue = [...pending];
  const runners = Array.from({ length: Math.min(GEOIP_CONCURRENCY, queue.length) }, async () => {
    for (let ip = queue.shift(); ip !== undefined; ip = queue.shift()) {
      // 超总预算就不再发起新查询：本次按查不到处理，也不写缓存，下次请求再试
      if (now() - startedAt > deadlineMs) {
        result.set(ip, "");
        continue;
      }
      const code = await fetchCountryCode(ip, fetchImpl);
      result.set(ip, code);
      const ttl = code ? successTtl : failureTtl;
      memory.set(ip, { code, expiresAt: now() + ttl * 1000 });
      if (!kv) continue;
      try {
        await kv.put(GEOIP_CACHE_KEY_PREFIX + ip, code || FAILURE_MARKER, {
          expirationTtl: Math.max(KV_MIN_TTL_SECONDS, ttl),
        });
      } catch {
        // 写缓存失败不影响本次结果
      }
    }
  });
  await Promise.all(runners);

  return (ip: string) => result.get(ip) ?? "";
}
