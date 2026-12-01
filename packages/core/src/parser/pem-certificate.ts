/**
 * PEM 证书工具
 *
 * v2rayN 的 Hysteria2 节点在 `Cert` / `CertSha` 两个字段里存放证书信息：
 * - `CertSha`：叶子证书的 SHA-256 指纹（对应分享链接的 `pinSHA256`、mihomo 的 `fingerprint`）
 * - `Cert`：完整的 PEM 证书，可能是一整条链
 *
 * 分享链接与 Clash YAML 都没有承载整段 PEM 的通用写法，客户端只认指纹，所以这里把
 * `Cert` 折算成与 v2rayN `CertPemManager.GetLeafCertSha256Thumbprint` 一致的指纹，
 * 否则中转后客户端只剩 `insufficient` 的裸 TLS，只能勾「允许不安全」。
 */

import { sha256Hex } from "../hash/sha256";
import { decodeBase64Bytes } from "./base64";

const PEM_BLOCK_PATTERN = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;
const BASE64_BODY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * 取 PEM 证书（链）中叶子证书的 SHA-256 指纹，返回小写十六进制；
 * 没有可解析的证书时返回 null。
 *
 * 叶子证书取**第一个可解析的块**：服务端与 v2rayN 下发证书链时都按叶子在前的顺序排列。
 */
export function leafCertificateSha256Hex(pem: string): string | null {
  if (typeof pem !== "string" || !pem.includes("-----BEGIN CERTIFICATE-----")) return null;

  for (const match of pem.matchAll(PEM_BLOCK_PATTERN)) {
    const body = match[1].replace(/\s+/g, "");
    if (!body || !BASE64_BODY_PATTERN.test(body)) continue;

    let der: Uint8Array;
    try {
      der = decodeBase64Bytes(body);
    } catch {
      continue;
    }
    // 一个合法证书的 DER 不会这么短，太短的按损坏数据跳过
    if (der.length < 64) continue;

    return sha256Hex(der);
  }

  return null;
}
