/**
 * v2rayN 内部分享链接（`v2rayn://`）输出
 *
 * 为什么需要它：`hysteria2://` 这类标准分享链接里**没有**端口跳跃间隔、上下行带宽、
 * 完整证书这些字段，v2rayN 的 `Hysteria2Fmt.ResolveHy2UriQuery` 也只认
 * `insecure` / `pinSHA256` / `ech` / `mport` / `obfs` / `obfs-password`。
 * 所以走标准链接时这些字段必然丢失（用户侧表现：导入后「端口跳跃间隔」「上行/下行带宽」是空的）。
 *
 * v2rayN 自己有一套无损的内部格式（`Global.InnerUriProtocol` = `v2rayn://`）：
 * 一行一个 `v2rayn://<协议>/<url-safe base64(ProfileItem JSON)>`，导入走
 * `ConfigDbHandler.AddBatchServers4InnerUri` → `InnerFmt.Resolve`，字段原样进库。
 * `AddBatchServers` 明确支持「标准链接 + 内部链接混排」，因此这里对能无损表达的协议
 * 用内部格式，其余仍回落到标准分享链接。
 */

import type { ParsedNode } from "@subboost/core/types/node";
import { normalizeCertificateFingerprint } from "@subboost/core/mihomo/certificate-fingerprint";
import { encodeBase64 } from "../parser/base64";
import { buildNodeShareLink } from "./share-links";

/** v2rayN 的 EConfigType.Hysteria2 */
const HYSTERIA2_CONFIG_TYPE = 7;
/** `InnerFmt.ResolveSingle` 只接受 ConfigVersion === 4 的载荷 */
const PROFILE_CONFIG_VERSION = 4;

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 与 v2rayN `InnerFmt.ToUriSingle` 一致：标准 base64 转 url-safe 并去掉填充 */
function toUrlSafeBase64(text: string): string {
  return encodeBase64(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * `up` / `down` 在节点上是 `"50 mbps"` 这类字符串，v2rayN 的 `UpMbps` / `DownMbps` 是整数 Mbps。
 * 只接受 `mbps` 与无单位数字：kbps / gbps 换算成整数会引入误差，宁可不写。
 */
function readMbps(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : undefined;
  }
  const raw = readString(value);
  const match = /^(\d+)\s*(?:mbps)?$/i.exec(raw);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return parsed > 0 ? parsed : undefined;
}

/** `hop-interval` 在节点上是秒数或 `15-30` 区间；v2rayN 存字符串，两种形态都认 */
function readHopInterval(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? String(Math.trunc(value)) : undefined;
  }
  const raw = readString(value);
  return /^\d+(-\d+)?$/.test(raw) ? raw : undefined;
}

function buildHysteria2InnerLink(node: Record<string, unknown>, name: string): string | null {
  const server = readString(node.server);
  const port = Number(node.port);
  const password = readString(node.password);
  if (!server || !password || !Number.isFinite(port) || port <= 0) return null;

  const dto: Record<string, unknown> = {
    ConfigType: HYSTERIA2_CONFIG_TYPE,
    ConfigVersion: PROFILE_CONFIG_VERSION,
    Remarks: name,
    Address: server,
    Port: port,
    Password: password,
    Sni: readString(node.sni) || server,
    StreamSecurity: "tls",
    // v2rayN 里是字符串 "true" / "false"
    AllowInsecure: node["skip-cert-verify"] === true ? "true" : "false",
  };

  const certPin = normalizeCertificateFingerprint(node.fingerprint);
  if (certPin) dto.CertSha = certPin;

  const extra: Record<string, unknown> = {};
  if (readString(node.obfs) === "salamander") {
    const obfsPassword = readString(node["obfs-password"]);
    if (obfsPassword) extra.SalamanderPass = obfsPassword;
  }
  const ports = readString(node.ports);
  if (ports) extra.Ports = ports;
  const hopInterval = readHopInterval(node["hop-interval"]);
  if (hopInterval) extra.HopInterval = hopInterval;
  const up = readMbps(node.up);
  if (up !== undefined) extra.UpMbps = up;
  const down = readMbps(node.down);
  if (down !== undefined) extra.DownMbps = down;
  if (Object.keys(extra).length > 0) dto.ProtoExtraObj = extra;

  return `v2rayn://hysteria2/${toUrlSafeBase64(JSON.stringify(dto))}`;
}

/**
 * 把一个节点序列化成 v2rayN 内部链接。
 *
 * 返回 `null` 表示该协议还只能用标准分享链接（调用方负责回落），不是「节点无效」。
 */
export function buildV2rayNInnerLink(node: ParsedNode | Record<string, unknown>): string | null {
  const record = node as Record<string, unknown>;
  const type = readString(record.type).toLowerCase();
  const name = readString(record.name) || readString(record.server) || "节点";
  try {
    if (type === "hysteria2") return buildHysteria2InnerLink(record, name);
    return null;
  } catch {
    return null;
  }
}

export type V2rayNInnerBuildResult = {
  /** 一行一条：能无损表达的用 `v2rayn://`，其余回落标准分享链接 */
  links: string[];
  /** 两种形态都表达不了、被跳过的节点数 */
  skipped: number;
  /** 整段 Base64（v2rayN 的 `AddBatchServers` 第一步就是 IsBase64String） */
  body: string;
};

/**
 * 生成 v2rayN 内部格式订阅正文。
 *
 * 混合排布是 v2rayN 支持的（`AddBatchServers` 注释即「May be standard uri mixed with internal uri」），
 * 所以这里不需要为了格式统一而丢掉其它协议的节点。
 */
export function buildV2rayNInnerSubscription(nodes: readonly ParsedNode[]): V2rayNInnerBuildResult {
  const links: string[] = [];
  let skipped = 0;

  for (const node of nodes) {
    const inner = buildV2rayNInnerLink(node);
    if (inner) {
      links.push(inner);
      continue;
    }
    const fallback = buildNodeShareLink(node);
    if (fallback) links.push(fallback);
    else skipped += 1;
  }

  return { links, skipped, body: encodeBase64(links.join("\n")) };
}
