import { describe, expect, it } from "vitest";
import { parseNodeLink } from "../parser";
import { buildBase64Subscription, buildNodeShareLink, buildNodeShareLinks } from "./share-links";

const UUID = "11111111-2222-3333-4444-555555555555";

/**
 * 往返：链接 → 节点 → 链接 → 节点。
 *
 * 两次解析出来的节点必须完全一致——分享链接少一个字段（例如把 sni 写丢），
 * 客户端就变成「导入成功但连不上」，比直接报错难排查得多。
 */
function expectRoundTrip(uri: string): string {
  const first = parseNodeLink(uri);
  const link = buildNodeShareLink(first);
  expect(link).not.toBeNull();
  expect(parseNodeLink(link as string)).toEqual(first);
  return link as string;
}

function ssUri(cipherAndSecret: string, host: string, port: number, name: string, extra = ""): string {
  return `ss://${btoa(`${cipherAndSecret}`)}@${host}:${port}/${extra}#${encodeURIComponent(name)}`;
}

describe("buildNodeShareLink / ss", () => {
  it("SIP002：userinfo 用无填充 base64，名称走 fragment", () => {
    const link = expectRoundTrip(ssUri("aes-256-gcm:demo-ss", "192.0.2.10", 8388, "演示 SS"));

    expect(link.startsWith("ss://")).toBe(true);
    expect(link).toContain("@192.0.2.10:8388#");
    // 填充位客户端会自行补齐，带上反而有客户端解析失败
    expect(link.slice(0, link.indexOf("@"))).not.toContain("=");
    expect(link.endsWith(encodeURIComponent("演示 SS"))).toBe(true);
  });

  it("obfs 插件按 SIP002 展开成 obfs-local;obfs=…;obfs-host=…", () => {
    const plugin = encodeURIComponent("obfs-local;obfs=tls;obfs-host=example.com");
    const link = expectRoundTrip(
      ssUri("chacha20-ietf-poly1305:demo-ss", "192.0.2.11", 8389, "演示 SS-OBFS", `?plugin=${plugin}`)
    );

    // 如实输出 mode=tls：客户端支不支持由客户端决定，不在生成侧改写
    expect(link).toContain(`plugin=${encodeURIComponent("obfs-local;obfs=tls;obfs-host=example.com")}`);
  });

  it("v2ray-plugin 的布尔开关不带 `=true`", () => {
    const plugin = encodeURIComponent("v2ray-plugin;tls;host=example.com");
    const link = expectRoundTrip(
      ssUri("aes-128-gcm:demo-ss", "192.0.2.12", 8390, "演示 SS-PLUGIN", `?plugin=${plugin}`)
    );

    expect(link).toContain(`plugin=${encodeURIComponent("v2ray-plugin;tls;host=example.com")}`);
  });

  it("IPv6 字面量加方括号", () => {
    const link = expectRoundTrip(ssUri("aes-256-gcm:demo-ss", "[2001:db8::1]", 8388, "演示 SS-V6"));
    expect(link).toContain("@[2001:db8::1]:8388");
  });
});

describe("buildNodeShareLink / vmess", () => {
  function vmessUri(payload: Record<string, unknown>): string {
    return `vmess://${btoa(JSON.stringify({ v: "2", ps: "demo-vmess", add: "192.0.2.20", aid: "0", scy: "auto", ...payload }))}`;
  }

  it("ws + tls 保留 host / path / sni / alpn", () => {
    const link = expectRoundTrip(
      vmessUri({
        port: "443",
        id: UUID,
        net: "ws",
        host: "example.com",
        path: "/ws",
        tls: "tls",
        sni: "example.com",
        alpn: "h2,http/1.1",
      })
    );

    expect(link.startsWith("vmess://")).toBe(true);
    expect(JSON.parse(atob(link.slice("vmess://".length)))).toMatchObject({
      net: "ws",
      host: "example.com",
      path: "/ws",
      tls: "tls",
      sni: "example.com",
      alpn: "h2,http/1.1",
      aid: "0",
    });
  });

  it("http 伪装在 JSON 里还原成 net=tcp + type=http", () => {
    const link = expectRoundTrip(
      vmessUri({ port: "80", id: UUID, net: "tcp", type: "http", host: "example.com", path: "/" })
    );

    expect(JSON.parse(atob(link.slice("vmess://".length)))).toMatchObject({
      net: "tcp",
      type: "http",
      host: "example.com",
    });
  });

  it("grpc 的 serviceName / mode / authority 不丢", () => {
    const link = expectRoundTrip(
      vmessUri({
        port: "443",
        id: UUID,
        net: "grpc",
        path: "demo-service",
        mode: "multi",
        authority: "grpc.example.com",
        tls: "tls",
      })
    );

    expect(JSON.parse(atob(link.slice("vmess://".length)))).toMatchObject({
      net: "grpc",
      path: "demo-service",
      mode: "multi",
      authority: "grpc.example.com",
    });
  });
});

describe("buildNodeShareLink / vless", () => {
  it("reality 保留 pbk / sid / flow / fp", () => {
    const link = expectRoundTrip(
      `vless://${UUID}@192.0.2.30:443?encryption=none&security=reality&type=tcp&sni=example.com` +
        `&pbk=ZGVtby1wdWJsaWMta2V5&sid=ab12&fp=chrome&flow=xtls-rprx-vision#${encodeURIComponent("演示 VLESS")}`
    );

    expect(link.startsWith("vless://")).toBe(true);
    expect(link).toContain("security=reality");
    expect(link).toContain("pbk=ZGVtby1wdWJsaWMta2V5");
    expect(link).toContain("sid=ab12");
    expect(link).toContain("flow=xtls-rprx-vision");
  });

  it("ws 保留 path 与 Host 头", () => {
    const link = expectRoundTrip(
      `vless://${UUID}@192.0.2.31:8443?encryption=none&security=tls&type=ws&host=example.com` +
        `&path=%2Fws&sni=example.com#${encodeURIComponent("演示 VLESS-WS")}`
    );

    expect(link).toContain("type=ws");
    expect(link).toContain("host=example.com");
    expect(link).toContain("path=%2Fws");
  });
});

describe("buildNodeShareLink / trojan", () => {
  it("ws + tls 保留 path / host / sni", () => {
    const link = expectRoundTrip(
      `trojan://demo-trojan@192.0.2.40:443?security=tls&type=ws&path=%2Ftr` +
        `&host=example.com&sni=example.com#${encodeURIComponent("演示 Trojan")}`
    );

    expect(link.startsWith("trojan://")).toBe(true);
    expect(link).toContain("type=ws");
    expect(link).toContain("path=%2Ftr");
    expect(link).toContain("sni=example.com");
  });
});

describe("buildNodeShareLink / hysteria2 与 tuic", () => {
  it("hysteria2 保留 sni / insecure / alpn / 带宽", () => {
    const link = expectRoundTrip(
      `hysteria2://demo-hy2@192.0.2.50:443?sni=example.com&insecure=1&alpn=h3&up=100&down=200#${encodeURIComponent("演示 HY2")}`
    );

    expect(link.startsWith("hysteria2://")).toBe(true);
    expect(link).toContain("insecure=1");
    expect(link).toContain("up=100%20mbps");
  });

  it("tuic 的 uuid + 口令形态", () => {
    const link = expectRoundTrip(
      `tuic://${UUID}:demo-secret@192.0.2.61:443?congestion_control=bbr&alpn=h3&sni=example.com#${encodeURIComponent("演示 TUIC")}`
    );

    expect(link.startsWith("tuic://")).toBe(true);
    expect(link).toContain("congestion_control=bbr");
    expect(link).toContain("@192.0.2.61:443");
  });
});

describe("无法表达的节点", () => {
  const unsupported = [
    { name: "演示-WG", type: "wireguard", server: "192.0.2.70", port: 51820 },
    { name: "演示-Snell", type: "snell", server: "192.0.2.71", port: 8388 },
    { name: "演示-Mieru", type: "mieru", server: "192.0.2.72", port: 8964 },
    { name: "演示-Direct", type: "direct" },
    { name: "演示-Relay", type: "relay", server: "192.0.2.73", port: 1, proxies: ["a", "b"] },
  ];

  it("返回 null，不编造链接", () => {
    for (const node of unsupported) {
      expect(buildNodeShareLink(node)).toBeNull();
    }
  });

  it("批量转换时只统计跳过数量，不影响其余节点", () => {
    const nodes = [parseNodeLink(ssUri("aes-256-gcm:demo-ss", "192.0.2.10", 8388, "演示 SS")), ...unsupported];

    // 类型上故意放宽：这些都是上游可能出现的、分享链接表达不了的节点
    const result = buildNodeShareLinks(nodes as never);
    expect(result.links).toHaveLength(1);
    expect(result.skipped).toBe(unsupported.length);
  });

  it("字段不全时同样返回 null", () => {
    expect(buildNodeShareLink({ type: "ss", name: "缺字段", server: "192.0.2.80", port: 8388 })).toBeNull();
    expect(buildNodeShareLink({ type: "vmess", name: "缺 uuid", server: "192.0.2.81", port: 443 })).toBeNull();
  });
});

describe("buildBase64Subscription", () => {
  const ssNode = parseNodeLink(ssUri("aes-256-gcm:demo-ss", "192.0.2.10", 8388, "演示 SS"));
  const vlessNode = parseNodeLink(
    `vless://${UUID}@192.0.2.31:8443?encryption=none&security=tls&type=ws&host=example.com&path=%2Fws#demo`
  );

  it("一行一个链接，整体 Base64", () => {
    const { links, skipped, body } = buildBase64Subscription([ssNode, vlessNode]);

    expect(skipped).toBe(0);
    expect(links).toHaveLength(2);
    expect(links[0].startsWith("ss://")).toBe(true);
    expect(links[1].startsWith("vless://")).toBe(true);
    expect(body).toBe(btoa(links.join("\n")));
    // 客户端按 \n 切行，用空行/CRLF 会解析出空节点
    expect(atob(body).split("\n")).toEqual(links);
  });

  it("空节点列表得到空正文，调用方据此返回 503", () => {
    expect(buildBase64Subscription([])).toEqual({ links: [], skipped: 0, body: "" });
  });
});
