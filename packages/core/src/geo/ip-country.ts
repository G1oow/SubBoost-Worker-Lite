import { IP_COUNTRY_CODES, IP_COUNTRY_RUNS_GZIP } from "./ip-country-data";

/*
 * IPv4 → 国家/地区（ISO 3166-1 alpha-2）离线查表。
 *
 * 为什么放在 core 却不被 core 的其它模块引用：`ip-country-data.ts` 有 1MB 以上，
 * 而管理端 SPA 也打包 core。命名模板只接收一个可选的查表函数，由 Worker 注入，
 * 这样数据只进 Worker 产物，管理端产物不受影响。
 *
 * 数据格式见 `ip-country-data.ts` 的头注释：段与段首尾相接，只需要「每段起点 + 国家码索引」。
 */

export type IpCountryLookup = (ip: string) => string;

export type IpCountryTable = {
  /** 两位国家/地区码按字母序拼接；索引 i 对应码位 [i*2, i*2+1] */
  codes: string;
  /**
   * **未压缩** base64 的「起点差值 varint + 国家码索引」串。
   *
   * 仓库内置数据在构建期就 gzip 了（见 `IP_COUNTRY_RUNS_GZIP`），这里保留未压缩形式是给
   * 单测与合成数据用的：解压是异步的，而查表算法本身值得用同步小数据验。
   */
  runs: string;
};

type DecodedTable = {
  /** 每段的起始地址，升序 */
  starts: Uint32Array;
  /** 每段的国家码索引，0 表示未知 */
  countryIndexes: Uint8Array;
  codes: string;
};

const IPV4_MAX = 0xffffffff;

/**
 * 点分十进制转无符号整数。
 *
 * 只认最朴素的写法：`192.0.2.1`。域名、IPv6、带端口/方括号的输入一律返回 null，
 * 由调用方回退到「从名字推断」——不解析域名是刻意的取舍，生成订阅时做 DNS 查询会让
 * 耗时与失败面失控。
 *
 * 与 `ipv4.ts` 的 `looksLikeIpv4` 不要互相替换：那边只判形态（不校验 0-255），
 * 这边是带范围校验的数值转换；且本模块带 1MB 地址表，反向依赖会把数据带进管理端产物。
 */
export function parseIpv4ToNumber(value: string): number | null {
  const parts = value.trim().split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return null;
    let octet = 0;
    for (const char of part) {
      const digit = char.charCodeAt(0) - 48;
      if (digit < 0 || digit > 9) return null;
      octet = octet * 10 + digit;
    }
    if (octet > 255) return null;
    result = result * 256 + octet;
  }
  return result;
}

/** base64 → 字节；用 atob 而不是 Buffer，Worker 与浏览器里都没有 Buffer */
function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * 解码段表字节流。
 *
 * 一次性把 31 万段展开成两个定型数组（约 1.5MB 内存），之后每次查表都是纯二分，
 * 每个 isolate 只做一次；如果按次解析字符串，光是拆分就会超过 Worker 的 CPU 限制。
 */
function decodeRunsBytes(bytes: Uint8Array, codes: string): DecodedTable {
  const starts: number[] = [];
  const countryIndexes: number[] = [];
  let position = 0;
  let cursor = 0;
  while (position < bytes.length) {
    let shift = 1;
    let delta = 0;
    let byte = 0;
    do {
      byte = bytes[position];
      position += 1;
      delta += (byte & 0x7f) * shift;
      shift *= 128;
    } while (byte & 0x80 && position < bytes.length);
    cursor += delta;
    if (cursor > IPV4_MAX) break;
    starts.push(cursor);
    countryIndexes.push(bytes[position] ?? 0);
    position += 1;
  }
  return {
    starts: Uint32Array.from(starts),
    countryIndexes: Uint8Array.from(countryIndexes),
    codes,
  };
}

/** 未压缩 base64 → 段表；单测与合成数据走这条 */
export function decodeIpCountryTable(table: IpCountryTable): DecodedTable {
  return decodeRunsBytes(decodeBase64(table.runs), table.codes);
}

/**
 * gzip 解压。
 *
 * Worker、Node 18+ 与浏览器都有 `DecompressionStream`；没有就抛，由调用方降级成空表。
 * 不用第三方解压库：只为这一个字面量引入依赖不值得。
 */
async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("当前运行时没有 DecompressionStream，无法解开内置 IP 库");
  }
  // 走 Blob → ReadableStream → pipeThrough：不经过 `new Response(bytes)`，
  // 那里的 BodyInit 类型不收 `Uint8Array<ArrayBufferLike>`，硬转会盖住真实的类型问题。
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** gzip + base64 → 段表；仓库内置数据走这条（构建期 gzip，见 scripts/lib/ip-country-data.cjs） */
export async function decodeGzipIpCountryTable(gzipBase64: string, codes: string): Promise<DecodedTable> {
  return decodeRunsBytes(await gunzip(decodeBase64(gzipBase64)), codes);
}

/** 二分查找最后一个起点不晚于 ip 的段；段是连续分区，所以命中即为该段 */
function findRun(starts: Uint32Array, ip: number): number {
  let low = 0;
  let high = starts.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= ip) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

function lookupFromDecoded(decoded: DecodedTable, ip: string): string {
  const value = parseIpv4ToNumber(ip);
  if (value === null || decoded.starts.length === 0) return "";
  const index = findRun(decoded.starts, value);
  if (index < 0) return "";
  const countryIndex = decoded.countryIndexes[index];
  if (countryIndex === 0) return "";
  const offset = (countryIndex - 1) * 2;
  return decoded.codes.slice(offset, offset + 2);
}

function createLookupFromDecoded(decoded: DecodedTable): IpCountryLookup {
  return (ip: string) => lookupFromDecoded(decoded, ip);
}

/**
 * 用给定数据建一个查表函数，编码后第一次查表才解码。
 *
 * 单测用小型伪造数据走这里，避免把真实公网 IP 写进测试文件；生产代码用下面的
 * `lookupIpCountry`。
 */
export function createIpCountryLookup(table: IpCountryTable): IpCountryLookup {
  let inner: IpCountryLookup | null = null;
  return (ip: string) => {
    inner ??= createLookupFromDecoded(decodeIpCountryTable(table));
    return inner(ip);
  };
}

let defaultLookup: IpCountryLookup | null = null;
let readyPromise: Promise<void> | null = null;

/**
 * 用 gzip+base64 数据建查表函数。
 *
 * 解压失败（运行时没有 `DecompressionStream`、字面量损坏）**不抛**，直接返回「永远查不到」的
 * 实现：`{flag}` / `{region}` 退回「查不到」的默认表现，订阅照常生成。
 * 生产路径与单测共用这一处失败语义，避免两边各写一份 catch。
 */
export async function createGzipIpCountryLookup(
  gzipBase64: string,
  codes: string
): Promise<IpCountryLookup> {
  try {
    return createLookupFromDecoded(await decodeGzipIpCountryTable(gzipBase64, codes));
  } catch {
    return () => "";
  }
}

/**
 * 解开内置表（幂等，每个 isolate 只做一次）。
 *
 * 同步查表 `lookupIpCountry` 依赖它：Worker 在生成 / 预览入口先 `await` 一次，
 * 主流程里就还是同步查表，不必把 `IpCountryLookup` 一路改成 Promise。
 */
export function ensureIpCountryReady(): Promise<void> {
  readyPromise ??= createGzipIpCountryLookup(IP_COUNTRY_RUNS_GZIP, IP_COUNTRY_CODES).then((lookup) => {
    defaultLookup = lookup;
  });
  return readyPromise;
}

/**
 * 按仓库内置的国家/地区库判断 IPv4 归属地。
 *
 * 返回大写两位码，查不到（未分配、保留地址、域名、IPv6）返回空串，由调用方决定回退。
 * 表还没解开时同样返回空串，所以入口处要先 `await ensureIpCountryReady()`。
 */
export function lookupIpCountry(ip: string): string {
  return defaultLookup ? defaultLookup(ip) : "";
}
