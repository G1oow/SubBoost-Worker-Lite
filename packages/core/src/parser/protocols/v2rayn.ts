/**
 * v2rayN 内部分享链接解析器
 *
 * 格式：v2rayn://<协议标签>/<url-safe base64(ProfileItemDto JSON)>
 * 协议以 JSON 里的 ConfigType 为准，路径段的标签只是给人看的。
 * 见 https://github.com/2dust/v2rayN/wiki/Description-of-subscription
 *
 * 这里先把 ProfileItemDto 还原成标准分享链接，再交给对应协议解析器，
 * 让内部分享链接与标准链接共用同一套字段语义与校验。
 */

import type { ParsedNode } from "@subboost/core/types/node";
import { decodeBase64 } from "../base64";
import { parseJsonObject } from "../json-utils";
import { leafCertificateSha256Hex } from "../pem-certificate";
import { parseHysteria2 } from "./hysteria2";

const SCHEME = "v2rayn://";
const INVALID_LINK = "无效的 v2rayN 内部分享链接";

/** EConfigType（v2rayN ServiceLib/Enums/EConfigType.cs），仅用于错误信息里的协议名 */
const CONFIG_TYPE_LABELS: Record<number, string> = {
  1: "vmess",
  2: "custom",
  3: "shadowsocks",
  4: "socks",
  5: "vless",
  6: "trojan",
  7: "hysteria2",
  8: "tuic",
  9: "wireguard",
  10: "http",
  11: "anytls",
  12: "naive",
  13: "outbound",
  14: "masque",
  101: "policygroup",
  102: "proxychain",
};

const HYSTERIA2_CONFIG_TYPE = 7;

function pickString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function pickPort(value: unknown): number | null {
  const port =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/** AllowInsecure 在 v2rayN 里是字符串 "true"/"false"，老数据也可能是布尔值 */
function isTrueFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

/**
 * 协议额外参数：新版序列化成 ProtoExtra 字符串，wiki 示例里写成 ProtoExtraObj 对象，
 * 两种形态都接受。
 */
function readProtocolExtra(item: Record<string, unknown>): Record<string, unknown> {
  const raw = item.ProtoExtra ?? item.ProtoExtraObj;
  if (typeof raw === "string") return parseJsonObject(raw) ?? {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

function formatAuthorityHost(server: string): string {
  if (!server.includes(":") || server.startsWith("[")) return server;
  return `[${server}]`;
}

function buildHysteria2Link(item: Record<string, unknown>): string {
  const extra = readProtocolExtra(item);
  const params = new URLSearchParams();

  const sni = pickString(item.Sni);
  if (sni) params.set("sni", sni);
  if (isTrueFlag(item.AllowInsecure)) params.set("insecure", "1");

  const alpn = pickString(item.Alpn);
  if (alpn) params.set("alpn", alpn);

  // `CertSha` 是证书 pin（pinSHA256），`Fingerprint` 是客户端 TLS 指纹。
  // `Cert` 是完整的 PEM 证书（v2rayN 从服务端取到后存库的形态），分享链接没有承载整段
  // PEM 的字段，只能折算成叶子证书的 SHA-256 指纹 —— v2rayN 自己导出链接时也是这么做的
  // （`CertPemManager.GetLeafCertSha256Thumbprint`）。不折算就会掉证书，客户端只能勾
  // 「允许不安全」才连得上。
  const certSha = pickString(item.CertSha) || leafCertificateSha256Hex(pickString(item.Cert)) || "";
  const fingerprint = pickString(item.Fingerprint);
  if (certSha) params.set("pinSHA256", certSha);
  else if (fingerprint) params.set("fp", fingerprint);

  // v2rayN 的 Hysteria2 只有 salamander 混淆，密码非空即表示启用
  const obfsPassword = pickString(extra.SalamanderPass);
  if (obfsPassword) {
    params.set("obfs", "salamander");
    params.set("obfs-password", obfsPassword);
  }

  const ports = pickString(extra.Ports) || pickString(item.Ports);
  if (ports) params.set("mport", ports);

  const hopInterval = pickString(extra.HopInterval);
  if (hopInterval) params.set("hop-interval", hopInterval);

  const up = pickString(extra.UpMbps);
  if (up) params.set("up", up);
  const down = pickString(extra.DownMbps);
  if (down) params.set("down", down);

  const server = pickString(item.Address);
  const port = pickPort(item.Port);
  const password = pickString(item.Password);
  const name = pickString(item.Remarks);

  const authority = `${encodeURIComponent(password)}@${formatAuthorityHost(server)}${
    port === null ? "" : `:${port}`
  }`;
  const query = params.toString();
  const remark = name ? `#${encodeURIComponent(name)}` : "";
  return `hysteria2://${authority}${query ? `?${query}` : ""}${remark}`;
}

export function parseV2rayNShareLink(uri: string): ParsedNode {
  const trimmed = uri.trim();
  if (trimmed.slice(0, SCHEME.length).toLowerCase() !== SCHEME) {
    throw new Error(INVALID_LINK);
  }

  const rest = trimmed.slice(SCHEME.length);
  const separator = rest.indexOf("/");
  if (separator <= 0) throw new Error(INVALID_LINK);

  const typeLabel = rest.slice(0, separator).trim();
  const payload = rest.slice(separator + 1).trim();
  if (!payload) throw new Error(INVALID_LINK);

  let decoded: string;
  try {
    decoded = decodeBase64(payload);
  } catch {
    throw new Error(`${INVALID_LINK}（payload 不是有效的 Base64）`);
  }

  const item = parseJsonObject(decoded);
  if (!item) throw new Error(`${INVALID_LINK}（payload 不是有效的 JSON）`);

  const configTypeRaw = item.ConfigType;
  const configType =
    typeof configTypeRaw === "number" && Number.isInteger(configTypeRaw)
      ? configTypeRaw
      : typeof configTypeRaw === "string" && /^\d+$/.test(configTypeRaw.trim())
        ? Number.parseInt(configTypeRaw.trim(), 10)
        : null;
  if (configType === null) throw new Error(`${INVALID_LINK}（缺少 ConfigType）`);

  if (configType === HYSTERIA2_CONFIG_TYPE) {
    return parseHysteria2(buildHysteria2Link(item));
  }

  throw new Error(`不支持的协议: v2rayn/${CONFIG_TYPE_LABELS[configType] ?? (typeLabel || configType)}`);
}
