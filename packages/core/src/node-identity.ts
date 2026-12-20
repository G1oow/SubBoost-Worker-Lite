import type { ParsedNode } from "@subboost/core/types/node";

export interface NodeContentKeyOptions {
  ignoreServer?: boolean;
  ignorePort?: boolean;
  ignoreSni?: boolean;
  ignoreServername?: boolean;
  /**
   * 把 Reality 会轮换的字段算进指纹（默认关闭）。
   *
   * 关闭时是「稳定口径」：机场定期轮换 `servername` / `sni` / `short-id` / `spider-x`，
   * 这些字段不代表节点身份，算进指纹会让每次刷新都变成「旧节点消失 + 新节点出现」，
   * 已保存的别名与排序全部失效（Issue #120）。
   * 打开时是升级前的旧口径，只用于给旧键做兼容回退。
   */
  includeRealityRotation?: boolean;
}

/**
 * Reality 里会被机场轮换、但不代表节点身份的 `reality-opts` 字段。
 * `public-key` 不在其中：公钥变了就是另一台机器。
 */
export const REALITY_VOLATILE_OPTS_KEYS = new Set(["short-id", "spider-x", "spiderX", "spider_x"]);

/**
 * 这个对象是不是 Reality 身份：`reality-opts` 是对象，且带非空 `public-key` 或 `short-id`。
 *
 * 只认公钥会漏掉一类真实形态：`security=reality&sid=…` 但没给 `pbk` 的节点（见
 * `parser/protocols/vless.ts`），它的 `reality-opts` 只有 `short-id` / `spider-x`，
 * 这些字段同样会被机场轮换，算进指纹就还是 Issue #120。
 */
export function isRealityIdentity(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const isNonEmptyString = (input: unknown): boolean =>
    typeof input === "string" && input.trim().length > 0;
  return isNonEmptyString(record["public-key"]) || isNonEmptyString(record["short-id"]);
}

function serializeStableJson(
  value: unknown,
  options: { skipUnderscoreKeys: boolean; stripRealityRotation: boolean }
): string {
  const seen = new WeakSet<object>();

  const normalize = (input: unknown, skipKeys?: ReadonlySet<string>): unknown => {
    if (!input || typeof input !== "object") return input;
    if (seen.has(input as object)) return null;
    seen.add(input as object);

    if (Array.isArray(input)) return input.map((item) => normalize(item));

    const obj = input as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    // 任意嵌套层都可能是 Reality 身份：顶层 VLESS+Reality，
    // 或 xhttp-opts["download-settings"] 这种自带公钥的子对象
    const stripReality = options.stripRealityRotation && isRealityIdentity(obj["reality-opts"]);
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (options.skipUnderscoreKeys && key.startsWith("_")) continue;
      if (skipKeys?.has(key)) continue;
      if (stripReality && (key === "servername" || key === "sni")) continue;
      out[key] =
        stripReality && key === "reality-opts"
          ? normalize(obj[key], REALITY_VOLATILE_OPTS_KEYS)
          : normalize(obj[key]);
    }
    return out;
  };

  return JSON.stringify(normalize(value));
}

export function stableJsonStringify(value: unknown): string {
  return serializeStableJson(value, { skipUnderscoreKeys: false, stripRealityRotation: false });
}

export function buildNodeContentKey(
  node: ParsedNode,
  opts?: NodeContentKeyOptions
): string {
  const record = node as unknown as Record<string, unknown>;
  const filtered = Object.fromEntries(
    Object.entries(record).filter(([key]) => {
      if (key === "name" || key === "_meta" || key.startsWith("_")) return false;
      if (opts?.ignoreServer && key === "server") return false;
      if (opts?.ignorePort && key === "port") return false;
      if (opts?.ignoreSni && key === "sni") return false;
      if (opts?.ignoreServername && key === "servername") return false;
      return true;
    })
  );

  // 节点内部字段（如 reality-opts._spider-x）与 Reality 轮换握手参数
  // （servername / sni / reality-opts.short-id / spider-x）不属于节点稳定身份。
  return serializeStableJson(filtered, {
    skipUnderscoreKeys: true,
    stripRealityRotation: opts?.includeRealityRotation !== true,
  });
}

export function buildScopedNodeIdentityKey(scope: string, node: ParsedNode): string {
  return `${scope.trim()}\u0000${buildNodeContentKey(node)}`;
}
