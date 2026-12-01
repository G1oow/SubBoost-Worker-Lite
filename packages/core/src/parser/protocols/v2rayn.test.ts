import { describe, expect, it } from "vitest";
import { parseNodeLink } from "../parse-node-link";
import { formatParseSegmentError, parseSubscriptionContentByRegistry } from "../content-parsers";
import { parseV2rayNShareLink } from "./v2rayn";

function toUrlSafeBase64(value: string): string {
  return Buffer.from(value, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function buildShareLink(typeSegment: string, payload: Record<string, unknown>): string {
  return `v2rayn://${typeSegment}/${toUrlSafeBase64(JSON.stringify(payload))}`;
}

describe("parseV2rayNShareLink", () => {
  it("parses a v2rayn Hysteria2 share link with TLS and ProtoExtra fields", () => {
    const link = buildShareLink("hysteria2", {
      IndexId: "Ab3dEf",
      ConfigType: 7,
      CoreType: 24,
      ConfigVersion: 4,
      Remarks: "演示 hy2 节点",
      Address: "192.0.2.10",
      Port: 8443,
      Password: "demo-password",
      Sni: "hy2.example.com",
      AllowInsecure: "true",
      Fingerprint: "chrome",
      Alpn: "h3,h2",
      ProtoExtra: JSON.stringify({
        SalamanderPass: "demo-obfs-password",
        Ports: "20000-30000",
        HopInterval: "30",
        UpMbps: 50,
        DownMbps: 200,
      }),
    });

    expect(parseNodeLink(link)).toMatchObject({
      name: "演示 hy2 节点",
      type: "hysteria2",
      server: "192.0.2.10",
      port: 8443,
      password: "demo-password",
      sni: "hy2.example.com",
      "skip-cert-verify": true,
      fingerprint: "chrome",
      alpn: ["h3", "h2"],
      obfs: "salamander",
      "obfs-password": "demo-obfs-password",
      ports: "20000-30000",
      "hop-interval": 30,
      up: "50 mbps",
      down: "200 mbps",
    });
  });

  it("accepts ProtoExtraObj objects and legacy top-level Ports", () => {
    const withObject = buildShareLink("hysteria2", {
      ConfigType: 7,
      Remarks: "obj",
      Address: "198.51.100.7",
      Port: 443,
      Password: "demo-password",
      ProtoExtraObj: { SalamanderPass: "demo-obfs-password" },
    });
    expect(parseV2rayNShareLink(withObject)).toMatchObject({
      name: "obj",
      obfs: "salamander",
      "obfs-password": "demo-obfs-password",
    });

    const legacy = buildShareLink("hysteria2", {
      ConfigType: 7,
      Remarks: "legacy",
      Address: "198.51.100.8",
      Port: 443,
      Password: "demo-password",
      Ports: "30000-31000",
    });
    expect(parseV2rayNShareLink(legacy)).toMatchObject({
      name: "legacy",
      ports: "30000-31000",
    });
  });

  it("keeps IPv6 authority and defaults the port when it is missing", () => {
    const link = buildShareLink("hysteria2", {
      ConfigType: 7,
      Remarks: "v6",
      Address: "2001:db8::1",
      Password: "demo-password",
      CertSha: "demo-cert-sha",
    });

    expect(parseV2rayNShareLink(link)).toMatchObject({
      name: "v6",
      server: "2001:db8::1",
      port: 443,
      sni: "2001:db8::1",
      fingerprint: "demo-cert-sha",
    });
  });

  it("rejects payloads without the required Hysteria2 fields", () => {
    expect(() =>
      parseV2rayNShareLink(buildShareLink("hysteria2", { ConfigType: 7, Address: "192.0.2.10", Port: 443 }))
    ).toThrow("Hysteria2 配置缺少必要字段");
  });

  it("reports unsupported v2rayN config types instead of the whole scheme", () => {
    expect(() =>
      parseV2rayNShareLink(buildShareLink("vless", { ConfigType: 5, Address: "192.0.2.10", Port: 443 }))
    ).toThrow("不支持的协议: v2rayn/vless");
    expect(() =>
      parseV2rayNShareLink(buildShareLink("policygroup", { ConfigType: 101, Remarks: "group" }))
    ).toThrow("不支持的协议: v2rayn/policygroup");
  });

  it("rejects malformed share links", () => {
    expect(() => parseV2rayNShareLink("hysteria2://demo-password@192.0.2.10:443")).toThrow(
      "无效的 v2rayN 内部分享链接"
    );
    expect(() => parseV2rayNShareLink("v2rayn://hysteria2/")).toThrow("无效的 v2rayN 内部分享链接");
    expect(() => parseV2rayNShareLink("v2rayn://hysteria2/!!!not-base64!!!")).toThrow(
      "无效的 v2rayN 内部分享链接"
    );
    expect(() => parseV2rayNShareLink(buildShareLink("hysteria2", { Address: "192.0.2.10" }))).toThrow(
      "无效的 v2rayN 内部分享链接"
    );
  });

  it("parses a subscription body that mixes a v2rayn Hysteria2 line with standard links", () => {
    const hy2 = buildShareLink("hysteria2", {
      ConfigType: 7,
      Remarks: "演示 hy2 节点",
      Address: "203.0.113.9",
      Port: 443,
      Password: "demo-password",
    });
    const result = parseSubscriptionContentByRegistry(
      `${hy2}\ntrojan://demo-password@trojan.example.com:443#T`
    );

    expect(result.totalFailed).toBe(0);
    expect(result.nodes.map((node) => [node.type, node.name])).toEqual([
      ["hysteria2", "演示 hy2 节点"],
      ["trojan", "T"],
    ]);
  });

  it("redacts the share payload when the line is reported as a parse error", () => {
    const link = buildShareLink("vless", { ConfigType: 5, Remarks: "demo" });
    const message = formatParseSegmentError(link, new Error("不支持的协议: v2rayn/vless"));

    expect(message).toBe("解析失败: v2rayn://vless/***... - 不支持的协议: v2rayn/vless");
    expect(message).not.toContain(link.slice("v2rayn://vless/".length, "v2rayn://vless/".length + 12));
  });
});
