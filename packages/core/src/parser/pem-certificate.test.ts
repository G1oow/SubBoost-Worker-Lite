import { describe, expect, it } from "vitest";
import { leafCertificateSha256Hex } from "./pem-certificate";

/** 演示用自签证书（CN/SAN = example.com），对应的叶子证书指纹见下面的常量 */
const DEMO_PEM_BODY = [
  "MIIBSDCB8KADAgECAggIfRW77dVleDAKBggqhkjOPQQDAjAWMRQwEgYDVQQDEwtl",
  "eGFtcGxlLmNvbTAeFw0yNjExMzAwOTIxMzhaFw0zMTEyMDEwOTIxMzhaMBYxFDAS",
  "BgNVBAMTC2V4YW1wbGUuY29tMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEk0b1",
  "wm5BxJ7cTYph0XY6UMSGMwt79FpgdTE5ITJs/Dfrd0qNv61tcU6tAs9vQHd17XPY",
  "bJbfSvacnUmNaRwE7qMoMCYwFgYDVR0RBA8wDYILZXhhbXBsZS5jb20wDAYDVR0T",
  "AQH/BAIwADAKBggqhkjOPQQDAgNHADBEAiBy/Qlqt2jxmF6TwPI7t8GyCnXkt9/W",
  "1fn32Lsgk90KqgIgZvdGgyfPmznUnr93tTB6/O0IRUnSKjM4ZFJwmReq7Rw=",
];

const DEMO_PEM = `-----BEGIN CERTIFICATE-----\n${DEMO_PEM_BODY.join(
  "\n"
)}\n-----END CERTIFICATE-----\n`;

const DEMO_SHA256 = "fc5caed6c14c58d5bf3836f8828e2ee96a18de2617d9368de7bd9ce0167f835c";

describe("leafCertificateSha256Hex", () => {
  it("computes the leaf certificate thumbprint for LF and CRLF PEM", () => {
    expect(leafCertificateSha256Hex(DEMO_PEM)).toBe(DEMO_SHA256);
    expect(leafCertificateSha256Hex(DEMO_PEM.replace(/\n/g, "\r\n"))).toBe(DEMO_SHA256);
    // v2rayN 存库时会把整个 PEM 拼成一行之外还可能去掉换行
    expect(leafCertificateSha256Hex(DEMO_PEM_BODY.join(""))).toBeNull();
    expect(
      leafCertificateSha256Hex(`-----BEGIN CERTIFICATE-----${DEMO_PEM_BODY.join("")}-----END CERTIFICATE-----`)
    ).toBe(DEMO_SHA256);
  });

  it("takes the first (leaf) certificate from a chain", () => {
    const otherPem = DEMO_PEM.replace(DEMO_PEM_BODY[0], "MIIBSDCB8KADAgECAggIfRW77dVleTAK");
    const chain = `${DEMO_PEM}${otherPem}`;
    expect(leafCertificateSha256Hex(chain)).toBe(DEMO_SHA256);
  });

  it("ignores payloads without a usable certificate", () => {
    expect(leafCertificateSha256Hex("")).toBeNull();
    expect(leafCertificateSha256Hex("not a certificate")).toBeNull();
    expect(
      leafCertificateSha256Hex("-----BEGIN CERTIFICATE-----\nnot+base64!!\n-----END CERTIFICATE-----")
    ).toBeNull();
    expect(leafCertificateSha256Hex("-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----")).toBeNull();
  });
});
