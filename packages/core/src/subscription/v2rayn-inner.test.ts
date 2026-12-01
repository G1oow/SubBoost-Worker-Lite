import { describe, expect, it } from "vitest";
import { parseNodeLink } from "../parser/parse-node-link";
import type { ParsedNode } from "@subboost/core/types/node";
import { buildV2rayNInnerLink, buildV2rayNInnerSubscription } from "./v2rayn-inner";

function decodePayload(link: string): Record<string, unknown> {
  const payload = link.slice(link.indexOf("/", "v2rayn://".length) + 1);
  const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as Record<string, unknown>;
}

const PIN = "ab".repeat(32);

function fullNode(): ParsedNode {
  return {
    name: "演示 hy2 全字段",
    type: "hysteria2",
    server: "203.0.113.50",
    port: 8443,
    password: "demo-password",
    sni: "hy2.example.com",
    fingerprint: PIN,
    obfs: "salamander",
    "obfs-password": "demo-obfs-password",
    ports: "50000-51000",
    "hop-interval": 30,
    up: "50 mbps",
    down: "200 mbps",
    alpn: ["h3"],
  } as ParsedNode;
}

describe("buildV2rayNInnerLink", () => {
  it("writes every field v2rayN keeps per-profile", () => {
    const link = buildV2rayNInnerLink(fullNode());
    expect(link).not.toBeNull();

    const dto = decodePayload(String(link));
    expect(dto).toMatchObject({
      ConfigType: 7,
      ConfigVersion: 4,
      Remarks: "演示 hy2 全字段",
      Address: "203.0.113.50",
      Port: 8443,
      Password: "demo-password",
      Sni: "hy2.example.com",
      StreamSecurity: "tls",
      AllowInsecure: "false",
      CertSha: PIN,
      ProtoExtraObj: {
        SalamanderPass: "demo-obfs-password",
        Ports: "50000-51000",
        HopInterval: "30",
        UpMbps: 50,
        DownMbps: 200,
      },
    });
    // v2rayN 导入 Hysteria2 时会把 Fingerprint / Alpn 清空，写进去只是噪声
    expect(dto).not.toHaveProperty("Fingerprint");
    expect(dto).not.toHaveProperty("Alpn");
  });

  it("keeps the round trip consistent with our own parser", () => {
    const link = buildV2rayNInnerLink(fullNode());
    expect(parseNodeLink(String(link))).toMatchObject({
      name: "演示 hy2 全字段",
      type: "hysteria2",
      server: "203.0.113.50",
      port: 8443,
      password: "demo-password",
      sni: "hy2.example.com",
      fingerprint: PIN,
      obfs: "salamander",
      "obfs-password": "demo-obfs-password",
      ports: "50000-51000",
      "hop-interval": 30,
      up: "50 mbps",
      down: "200 mbps",
    });
  });

  it("does not turn a uTLS alias into a certificate pin", () => {
    const link = buildV2rayNInnerLink({ ...fullNode(), fingerprint: "chrome" });
    const dto = decodePayload(String(link));
    expect(dto).not.toHaveProperty("CertSha");
  });

  it("accepts a hop-interval range and skips bandwidth units it cannot express", () => {
    const link = buildV2rayNInnerLink({
      ...fullNode(),
      "hop-interval": "15-30",
      up: "100 kbps",
      down: undefined,
    });
    const dto = decodePayload(String(link)) as { ProtoExtraObj: Record<string, unknown> };
    expect(dto.ProtoExtraObj.HopInterval).toBe("15-30");
    expect(dto.ProtoExtraObj).not.toHaveProperty("UpMbps");
    expect(dto.ProtoExtraObj).not.toHaveProperty("DownMbps");
  });

  it("returns null for protocols it cannot express losslessly", () => {
    expect(buildV2rayNInnerLink({ ...fullNode(), type: "vmess" })).toBeNull();
    expect(buildV2rayNInnerLink({ ...fullNode(), server: "" })).toBeNull();
    expect(buildV2rayNInnerLink({ ...fullNode(), password: "" })).toBeNull();
  });

  it("normalises numeric bandwidth and hop-interval values", () => {
    const dto = decodePayload(
      String(buildV2rayNInnerLink({ ...fullNode(), up: 50, down: 0, "hop-interval": 12.9 }))
    ) as { ProtoExtraObj: Record<string, unknown> };
    expect(dto.ProtoExtraObj.UpMbps).toBe(50);
    expect(dto.ProtoExtraObj).not.toHaveProperty("DownMbps");
    expect(dto.ProtoExtraObj.HopInterval).toBe("12");
  });

  it("drops values it cannot express instead of guessing", () => {
    const dto = decodePayload(
      String(
        buildV2rayNInnerLink({
          ...fullNode(),
          up: 1.5,
          down: "100 kbps",
          "hop-interval": 0,
          obfs: "salamander",
          "obfs-password": "",
          ports: "",
        })
      )
    ) as { ProtoExtraObj?: Record<string, unknown> };
    expect(dto).not.toHaveProperty("ProtoExtraObj");

    const nonNumeric = decodePayload(
      String(buildV2rayNInnerLink({ ...fullNode(), up: "abc", down: undefined, "hop-interval": "abc" }))
    ) as { ProtoExtraObj?: Record<string, unknown> };
    expect(nonNumeric.ProtoExtraObj).not.toHaveProperty("UpMbps");
    expect(nonNumeric.ProtoExtraObj).not.toHaveProperty("DownMbps");
    expect(nonNumeric.ProtoExtraObj).not.toHaveProperty("HopInterval");
  });

  it("falls back to the server name and survives an unserialisable node", () => {
    const unnamed = buildV2rayNInnerLink({ ...fullNode(), name: "" });
    expect(decodePayload(String(unnamed)).Remarks).toBe("203.0.113.50");
    // 字段读取抛错时不要冒泡到整条订阅的解析流程
    const explosive = {
      ...fullNode(),
      get server(): string {
        throw new Error("boom");
      },
    } as unknown as Record<string, unknown>;
    expect(buildV2rayNInnerLink(explosive)).toBeNull();

    // type 不是字符串：不猜协议，交给调用方回落
    expect(buildV2rayNInnerLink({ ...fullNode(), type: 7 })).toBeNull();
  });
});

describe("buildV2rayNInnerSubscription", () => {
  it("mixes inner links with standard links and base64-encodes the body", () => {
    const nodes = [
      fullNode(),
      // socks5 没有 v2rayN 内部格式：回落标准链接，但必须留在原来的位置
      { name: "演示 socks5", type: "socks5", server: "198.51.100.12", port: 1080, username: "demo-user", password: "demo-socks-secret" },
      { name: "演示 vmess", type: "vmess", server: "198.51.100.10", port: 443, uuid: "demo-uuid", cipher: "auto" },
      { name: "演示 wireguard", type: "wireguard", server: "198.51.100.11", port: 51820 },
    ] as unknown as ParsedNode[];

    const result = buildV2rayNInnerSubscription(nodes);
    expect(result.links).toHaveLength(3);
    expect(result.links[0].startsWith("v2rayn://hysteria2/")).toBe(true);
    expect(result.links[1].startsWith("socks://")).toBe(true);
    expect(result.links[2].startsWith("vmess://")).toBe(true);
    expect(result.skipped).toBe(1);

    const body = Buffer.from(result.body, "base64").toString("utf8");
    expect(body.split("\n")).toEqual(result.links);
  });
});
