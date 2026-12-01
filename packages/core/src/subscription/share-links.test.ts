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

describe("buildNodeShareLink / socks5", () => {
  /** 测试侧独立实现的 url-safe 无填充 base64 解码，不复用生产代码 */
  function decodeUserInfo(value: string): string {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    return atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  }

  it("v2rayN 形态：userinfo 是 base64(user:pass)，名称走 fragment", () => {
    const link = expectRoundTrip(
      `socks://demo-user:demo-socks-secret@192.0.2.90:1080#${encodeURIComponent("演示 SOCKS")}`
    );

    expect(link.startsWith("socks://")).toBe(true);
    expect(link).toContain(":1080#");
    const userInfo = link.slice("socks://".length, link.indexOf("@"));
    expect(decodeUserInfo(userInfo)).toBe("demo-user:demo-socks-secret");
    // 客户端会把 base64 里的 `/` 当路径分隔，`+`/`=` 也各有实现差异
    expect(userInfo).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(link).toContain("@192.0.2.90:1080");
    expect(link.endsWith(encodeURIComponent("演示 SOCKS"))).toBe(true);
  });

  it("无认证时写 base64(\":\")，与 v2rayN 导出的 socks://Og@… 一致", () => {
    const link = expectRoundTrip(`socks://Og@192.0.2.91:6666#${encodeURIComponent("电脑")}`);
    expect(link).toBe(`socks://Og@192.0.2.91:6666#${encodeURIComponent("电脑")}`);
  });

  it("凭据里出现会让标准 base64 带 `+` 的字符时仍只输出 url-safe 字符", () => {
    // 六个 "~" 的密码会让标准 base64 出现 `+`，直接写进 authority 会被客户端截断
    const password = "~".repeat(6);
    const link = expectRoundTrip(`socks://user:${password}@192.0.2.92:1080#demo`);
    const userInfo = link.slice("socks://".length, link.indexOf("@"));
    expect(userInfo).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeUserInfo(userInfo)).toBe(`user:${password}`);
  });

  it("IPv6 字面量加方括号", () => {
    const link = expectRoundTrip(`socks://demo-user:demo-socks-secret@[2001:db8::2]:1080#demo-v6`);
    expect(link).toContain("@[2001:db8::2]:1080");
  });

  it("socks4 与 socks5+TLS 不输出：客户端没有对应语义，写出去会「导入成功但连不上」", () => {
    expect(
      buildNodeShareLink({ type: "socks4", name: "演示 SOCKS4", server: "192.0.2.93", port: 1080 })
    ).toBeNull();
    expect(
      buildNodeShareLink({
        type: "socks5",
        name: "演示 SOCKS5-TLS",
        server: "192.0.2.94",
        port: 1080,
        tls: true,
      })
    ).toBeNull();
  });
});

describe("buildNodeShareLink / http 与 https", () => {
  it("标准 URL 形态：用户名密码走 userinfo，名称走 fragment", () => {
    const link = expectRoundTrip(
      `http://demo-user:demo-socks-secret@192.0.2.96:8080#${encodeURIComponent("演示 HTTP")}`
    );

    expect(link.startsWith("http://")).toBe(true);
    expect(link).toContain("demo-user:demo-socks-secret@192.0.2.96:8080");
    expect(link.endsWith(encodeURIComponent("演示 HTTP"))).toBe(true);
  });

  it("https 的 TLS 语义由 scheme 承载", () => {
    const link = expectRoundTrip(`https://demo-user:demo-socks-secret@192.0.2.97:8443#%E6%BC%94%E7%A4%BA%20HTTPS`);
    expect(link.startsWith("https://")).toBe(true);
  });

  it("无认证时不写 userinfo", () => {
    const link = expectRoundTrip("http://192.0.2.98:3128#demo-http-proxy");
    expect(link).toBe(`http://192.0.2.98:3128#${encodeURIComponent("demo-http-proxy")}`);
  });

  it("sni / 跳过证书校验 / headers 用查询串带走并在解析时读回", () => {
    const link = expectRoundTrip(
      `https://192.0.2.99:8443?sni=proxy.example.com&allowInsecure=1&headers=${encodeURIComponent(
        JSON.stringify({ "User-Agent": "demo-agent" })
      )}#demo-http-tls`
    );

    expect(link).toContain("sni=proxy.example.com");
    expect(link).toContain("allowInsecure=1");
    expect(link).toContain(encodeURIComponent(JSON.stringify({ "User-Agent": "demo-agent" })));
  });

  it("IPv6 字面量加方括号", () => {
    const link = expectRoundTrip("http://demo-user:demo-socks-secret@[2001:db8::3]:8080#demo-v6");
    expect(link).toContain("@[2001:db8::3]:8080");
  });

  it("mihomo 的 type: http + tls: true 输出成 https", () => {
    const link = buildNodeShareLink({
      type: "http",
      name: "演示 HTTP-TLS",
      server: "192.0.2.100",
      port: 8443,
      tls: true,
    });
    expect(link?.startsWith("https://")).toBe(true);
  });
});

describe("无法表达的节点", () => {
  const unsupported = [
    { name: "演示-WG", type: "wireguard", server: "192.0.2.70", port: 51820 },
    { name: "演示-Snell", type: "snell", server: "192.0.2.71", port: 8388 },
    { name: "演示-Mieru", type: "mieru", server: "192.0.2.72", port: 8964 },
    { name: "演示-Direct", type: "direct" },
    { name: "演示-Relay", type: "relay", server: "192.0.2.73", port: 1, proxies: ["a", "b"] },
    { name: "演示-SOCKS4", type: "socks4", server: "192.0.2.74", port: 1080 },
    { name: "演示-SOCKS5-TLS", type: "socks5", server: "192.0.2.75", port: 1080, tls: true },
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

describe("传输层与插件的分支", () => {
  function vmessPayload(link: string): Record<string, unknown> {
    // base64 解出来的是字节，要按 UTF-8 解码才能读中文备注
    const bytes = Uint8Array.from(atob(link.slice("vmess://".length)), (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  }

  function queryOf(link: string): URLSearchParams {
    const withoutHash = link.slice(0, link.indexOf("#"));
    const index = withoutHash.indexOf("?");
    return new URLSearchParams(index === -1 ? "" : withoutHash.slice(index + 1));
  }

  it("vmess 的 h2 传输写出 host 与 path", () => {
    const link = buildNodeShareLink({
      type: "vmess",
      name: "演示 VMess-H2",
      server: "192.0.2.21",
      port: 443,
      uuid: UUID,
      network: "h2",
      "h2-opts": { host: ["example.com"], path: "/h2" },
    }) as string;

    expect(vmessPayload(link)).toMatchObject({ net: "h2", host: "example.com", path: "/h2" });
  });

  it("vmess 的 http 伪装带上 method", () => {
    const link = buildNodeShareLink({
      type: "vmess",
      name: "演示 VMess-HTTP",
      server: "192.0.2.22",
      port: 80,
      uuid: UUID,
      network: "http",
      "http-opts": { method: "PUT", path: ["/a", "/b"], headers: { Host: ["example.com"] } },
    }) as string;

    expect(vmessPayload(link)).toMatchObject({
      net: "tcp",
      type: "http",
      method: "PUT",
      host: "example.com",
      path: "/a,/b",
    });
  });

  it("vmess 未声明传输层时按 tcp 输出", () => {
    const link = buildNodeShareLink({
      type: "vmess",
      name: "演示 VMess-TCP",
      server: "192.0.2.23",
      port: 443,
      uuid: UUID,
    }) as string;

    expect(vmessPayload(link)).toMatchObject({ net: "tcp" });
  });

  it("vmess 的 tls 附带 sni / alpn / 指纹 / 跳过校验 / 流量整形", () => {
    const link = buildNodeShareLink({
      type: "vmess",
      name: "演示 VMess-TLS",
      server: "192.0.2.24",
      port: 443,
      uuid: UUID,
      tls: true,
      servername: "example.com",
      alpn: ["h2", "http/1.1"],
      "client-fingerprint": "chrome",
      "skip-cert-verify": true,
      "packet-encoding": "xudp",
      "authenticated-length": true,
      "global-padding": true,
    }) as string;

    expect(vmessPayload(link)).toMatchObject({
      tls: "tls",
      sni: "example.com",
      alpn: "h2,http/1.1",
      fp: "chrome",
      allowInsecure: "1",
      packetEncoding: "xudp",
      authenticatedLength: "1",
      globalPadding: "1",
    });
  });

  it("vmess 的 ws 开启 v2ray-http-upgrade 时写成 httpupgrade", () => {
    const link = buildNodeShareLink({
      type: "vmess",
      name: "演示 VMess-HU",
      server: "192.0.2.25",
      port: 443,
      uuid: UUID,
      network: "ws",
      "ws-opts": { path: "/up", headers: { Host: "example.com" }, "v2ray-http-upgrade": true },
    }) as string;

    expect(vmessPayload(link)).toMatchObject({ net: "httpupgrade", path: "/up", host: "example.com" });
  });

  it("vless 的 h2 / grpc / http / xhttp 传输", () => {
    const h2 = buildNodeShareLink({
      type: "vless",
      name: "演示 VLESS-H2",
      server: "192.0.2.32",
      port: 443,
      uuid: UUID,
      tls: true,
      network: "h2",
      "h2-opts": { host: ["example.com"], path: "/h2" },
    }) as string;
    expect(queryOf(h2).get("type")).toBe("h2");
    expect(queryOf(h2).get("host")).toBe("example.com");
    expect(queryOf(h2).get("path")).toBe("/h2");

    const grpc = buildNodeShareLink({
      type: "vless",
      name: "演示 VLESS-gRPC",
      server: "192.0.2.33",
      port: 443,
      uuid: UUID,
      network: "grpc",
      "grpc-opts": { "grpc-service-name": "svc", _grpcType: "multi", _grpcAuthority: "grpc.example.com" },
    }) as string;
    expect(queryOf(grpc).get("serviceName")).toBe("svc");
    expect(queryOf(grpc).get("mode")).toBe("multi");
    expect(queryOf(grpc).get("authority")).toBe("grpc.example.com");

    const http = buildNodeShareLink({
      type: "vless",
      name: "演示 VLESS-HTTP",
      server: "192.0.2.34",
      port: 80,
      uuid: UUID,
      network: "http",
      "http-opts": { method: "POST", path: ["/x"], headers: { Host: ["example.com"] } },
    }) as string;
    expect(queryOf(http).get("type")).toBe("http");
    expect(queryOf(http).get("path")).toBe("/x");

    const xhttp = buildNodeShareLink({
      type: "vless",
      name: "演示 VLESS-XHTTP",
      server: "192.0.2.35",
      port: 443,
      uuid: UUID,
      network: "xhttp",
      "xhttp-opts": { path: "/x", host: "example.com", mode: "packet-up" },
    }) as string;
    expect(queryOf(xhttp).get("type")).toBe("xhttp");
    expect(queryOf(xhttp).get("mode")).toBe("packet-up");
  });

  it("vless 的 reality 带 spx，且按 insecure / tfo 输出", () => {
    const link = buildNodeShareLink({
      type: "vless",
      name: "演示 VLESS-REALITY",
      server: "192.0.2.36",
      port: 443,
      uuid: UUID,
      tls: true,
      servername: "example.com",
      "reality-opts": { "public-key": "demo-pbk", "short-id": "ab12", _spiderX: "/spx" },
      "skip-cert-verify": true,
      tfo: true,
    }) as string;

    const query = queryOf(link);
    expect(query.get("security")).toBe("reality");
    expect(query.get("spx")).toBe("/spx");
    expect(query.get("allowInsecure")).toBe("1");
    expect(query.get("tfo")).toBe("1");
  });

  it("trojan 的 grpc 传输", () => {
    const link = buildNodeShareLink({
      type: "trojan",
      name: "演示 Trojan-gRPC",
      server: "192.0.2.41",
      port: 443,
      password: "demo-password",
      network: "grpc",
      "grpc-opts": { "grpc-service-name": "svc", _grpcType: "gun" },
    }) as string;

    const query = queryOf(link);
    expect(query.get("type")).toBe("grpc");
    expect(query.get("serviceName")).toBe("svc");
    expect(query.get("mode")).toBe("gun");
  });

  it("trojan 的 ws 开启 v2ray-http-upgrade 时写成 httpupgrade", () => {
    const link = buildNodeShareLink({
      type: "trojan",
      name: "演示 Trojan-HU",
      server: "192.0.2.42",
      port: 443,
      password: "demo-password",
      network: "ws",
      "ws-opts": { path: "/up", headers: { Host: "example.com" }, "v2ray-http-upgrade": true },
      "skip-cert-verify": true,
    }) as string;

    expect(queryOf(link).get("type")).toBe("httpupgrade");
    expect(queryOf(link).get("allowInsecure")).toBe("1");
  });

  it("ss 的 uot / tfo 与插件布尔参数", () => {
    const link = buildNodeShareLink({
      type: "ss",
      name: "演示 SS-PLUGIN",
      server: "192.0.2.13",
      port: 8388,
      cipher: "aes-256-gcm",
      password: "demo-password",
      "udp-over-tcp": true,
      tfo: true,
      plugin: "v2ray-plugin",
      "plugin-opts": { mode: "websocket", host: "example.com", path: "/ws", tls: true, mux: false },
    }) as string;

    expect(queryOf(link).get("uot")).toBe("1");
    expect(queryOf(link).get("tfo")).toBe("1");
    expect(queryOf(link).get("plugin")).toBe(
      "v2ray-plugin;mode=websocket;host=example.com;path=/ws;tls"
    );
  });

  it("hysteria2 没有任何可选参数时不带查询串", () => {
    const link = buildNodeShareLink({
      type: "hysteria2",
      name: "演示 HY2-BARE",
      server: "192.0.2.51",
      port: 443,
      password: "demo-password",
    }) as string;

    expect(link.startsWith("hysteria2://")).toBe(true);
    expect(link).not.toContain("?");
  });

  it("hysteria2 的带宽 / 端口跳跃 / obfs", () => {
    const link = buildNodeShareLink({
      type: "hysteria2",
      name: "演示 HY2-FULL",
      server: "192.0.2.52",
      port: 443,
      password: "demo-password",
      sni: "example.com",
      obfs: "salamander",
      "obfs-password": "demo-obfs",
      up: "100 mbps",
      down: "200 mbps",
      ports: "20000-30000",
      "hop-interval": 30,
      alpn: ["h3"],
    }) as string;

    const query = queryOf(link);
    expect(query.get("obfs")).toBe("salamander");
    expect(query.get("obfs-password")).toBe("demo-obfs");
    expect(query.get("mport")).toBe("20000-30000");
    expect(query.get("ports")).toBeNull();
    expect(query.get("hop-interval")).toBe("30");
  });

  it("hysteria2 的证书指纹写 pinSHA256，只认合法 sha256", () => {
    const pin = "ab".repeat(32);
    const roundTrip = expectRoundTrip(
      `hysteria2://demo-hy2@192.0.2.53:443?pinSHA256=${pin}#${encodeURIComponent("演示 HY2-PIN")}`
    );
    expect(queryOf(roundTrip).get("pinSHA256")).toBe(pin);

    // 带前缀、带冒号的大写写法归一成紧凑小写十六进制
    const normalized = buildNodeShareLink({
      type: "hysteria2",
      name: "演示 HY2-PIN-COLON",
      server: "192.0.2.54",
      port: 443,
      password: "demo-password",
      fingerprint: `SHA256=${(pin.toUpperCase().match(/.{2}/gu) ?? []).join(":")}`,
    }) as string;
    expect(queryOf(normalized).get("pinSHA256")).toBe(pin);

    // uTLS 别名（chrome）不是证书 pin：写进 fp，不能写进证书指纹
    const alias = buildNodeShareLink({
      type: "hysteria2",
      name: "演示 HY2-FP",
      server: "192.0.2.55",
      port: 443,
      password: "demo-password",
      fingerprint: "chrome",
    }) as string;
    expect(queryOf(alias).has("pinSHA256")).toBe(false);
    expect(queryOf(alias).get("fp")).toBe("chrome");
  });

  it("tuic 的 token 形态不拼 uuid 与口令", () => {
    const link = buildNodeShareLink({
      type: "tuic",
      name: "演示 TUIC-TOKEN",
      server: "192.0.2.62",
      port: 443,
      token: "demo-token",
      "congestion-controller": "bbr",
      "udp-relay-mode": "native",
      "skip-cert-verify": true,
      "disable-sni": true,
      "reduce-rtt": true,
      tfo: true,
    }) as string;

    expect(link).toContain("tuic://demo-token@192.0.2.62:443");
    const query = queryOf(link);
    expect(query.get("allow_insecure")).toBe("1");
    expect(query.get("disable_sni")).toBe("1");
    expect(query.get("reduce_rtt")).toBe("1");
    expect(query.get("fast_open")).toBe("1");
  });

  it("缺少必填字段时返回 null，不编造链接", () => {
    const broken: Array<Record<string, unknown>> = [
      { type: "ss", name: "缺 cipher", server: "192.0.2.80", port: 8388, password: "p" },
      { type: "ss", name: "缺端口", server: "192.0.2.81", port: 0, cipher: "aes-256-gcm", password: "p" },
      { type: "trojan", name: "缺口令", server: "192.0.2.82", port: 443 },
      { type: "hysteria2", name: "缺口令", server: "192.0.2.83", port: 443 },
      { type: "tuic", name: "缺凭据", server: "192.0.2.84", port: 443 },
    ];

    for (const node of broken) {
      expect(buildNodeShareLink(node)).toBeNull();
    }
  });

  it("IPv6 已带方括号时不再重复包裹", () => {
    const link = buildNodeShareLink({
      type: "ss",
      name: "演示 SS-V6",
      server: "[2001:db8::2]",
      port: 8388,
      cipher: "aes-256-gcm",
      password: "demo-password",
    }) as string;

    expect(link).toContain("@[2001:db8::2]:8388");
    expect(link).not.toContain("[[");
  });

  it("运行时没有 Buffer 时回退到 btoa", () => {
    const holder = globalThis as { Buffer?: unknown };
    const original = holder.Buffer;
    try {
      holder.Buffer = undefined;
      const link = buildNodeShareLink({
        type: "ss",
        name: "演示 SS-NOBUF",
        server: "192.0.2.15",
        port: 8388,
        cipher: "aes-256-gcm",
        password: "demo-password",
      }) as string;

      expect(atob(link.slice("ss://".length, link.indexOf("@")))).toBe("aes-256-gcm:demo-password");
    } finally {
      holder.Buffer = original;
    }
  });
});

describe("稀疏字段与回退分支", () => {
  function queryOf(link: string): URLSearchParams {
    const withoutHash = link.slice(0, link.indexOf("#"));
    const index = withoutHash.indexOf("?");
    return new URLSearchParams(index === -1 ? "" : withoutHash.slice(index + 1));
  }

  function vmessPayload(link: string): Record<string, unknown> {
    // base64 解出来的是字节，要按 UTF-8 解码才能读中文备注
    const bytes = Uint8Array.from(atob(link.slice("vmess://".length)), (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  }

  it("ss 的 obfs 插件接受 obfs / obfs-host 备选键", () => {
    const link = buildNodeShareLink({
      type: "ss",
      name: "演示 SS-OBFS2",
      server: "192.0.2.16",
      port: 8388,
      cipher: "aes-256-gcm",
      password: "demo-password",
      plugin: "simple-obfs",
      "plugin-opts": { obfs: "http", "obfs-host": "example.com" },
    }) as string;

    expect(queryOf(link).get("plugin")).toBe("obfs-local;obfs=http;obfs-host=example.com");
  });

  it("ss 的 obfs 插件没有任何参数时只留插件名", () => {
    const link = buildNodeShareLink({
      type: "ss",
      name: "演示 SS-OBFS3",
      server: "192.0.2.17",
      port: 8388,
      cipher: "aes-256-gcm",
      password: "demo-password",
      plugin: "obfs",
    }) as string;

    expect(queryOf(link).get("plugin")).toBe("obfs-local");
  });

  it("ss 插件跳过空键与空值，保留布尔开关", () => {
    const link = buildNodeShareLink({
      type: "ss",
      name: "演示 SS-PLUGIN2",
      server: "192.0.2.18",
      port: 8388,
      cipher: "aes-256-gcm",
      password: "demo-password",
      plugin: "gost-plugin",
      "plugin-opts": { " ": "ignored", blank: "", enable: true, host: "example.com" },
    }) as string;

    expect(queryOf(link).get("plugin")).toBe("gost-plugin;enable;host=example.com");
  });

  it("vmess 的 ws 用小写 host 头且没有 path 时不写 path", () => {
    const link = buildNodeShareLink({
      type: "vmess",
      name: "演示 VMess-WS2",
      server: "192.0.2.26",
      port: 443,
      uuid: UUID,
      network: "ws",
      "ws-opts": { headers: { host: "example.com" } },
    }) as string;

    const payload = vmessPayload(link);
    expect(payload).toMatchObject({ net: "ws", host: "example.com" });
    expect(payload).not.toHaveProperty("path");
  });

  it("vmess 的 h2 没有 host / path 时只写 net", () => {
    const payload = vmessPayload(
      buildNodeShareLink({
        type: "vmess",
        name: "演示 VMess-H2-2",
        server: "192.0.2.27",
        port: 443,
        uuid: UUID,
        network: "h2",
      }) as string
    );

    expect(payload).toEqual({ v: "2", ps: "演示 VMess-H2-2", add: "192.0.2.27", port: "443", id: UUID, aid: "0", scy: "auto", net: "h2" });
  });

  it("vmess 的 grpc 没有选项时不写 path / mode / authority", () => {
    const payload = vmessPayload(
      buildNodeShareLink({
        type: "vmess",
        name: "演示 VMess-gRPC2",
        server: "192.0.2.28",
        port: 443,
        uuid: UUID,
        network: "grpc",
      }) as string
    );

    expect(payload.net).toBe("grpc");
    expect(payload).not.toHaveProperty("path");
    expect(payload).not.toHaveProperty("mode");
    expect(payload).not.toHaveProperty("authority");
  });

  it("vmess 的 http 用小写 host 头且没有 path / method", () => {
    const payload = vmessPayload(
      buildNodeShareLink({
        type: "vmess",
        name: "演示 VMess-HTTP2",
        server: "192.0.2.29",
        port: 80,
        uuid: UUID,
        network: "http",
        "http-opts": { headers: { host: ["example.com"] } },
      }) as string
    );

    expect(payload).toMatchObject({ net: "tcp", type: "http", host: "example.com" });
    expect(payload).not.toHaveProperty("path");
    expect(payload).not.toHaveProperty("method");
  });

  it("vless 缺 uuid 时返回 null", () => {
    expect(
      buildNodeShareLink({ type: "vless", name: "缺 uuid", server: "192.0.2.37", port: 443 })
    ).toBeNull();
  });

  it("vless 的 ws 用小写 host 头且启用 http-upgrade", () => {
    const link = buildNodeShareLink({
      type: "vless",
      name: "演示 VLESS-WS2",
      server: "192.0.2.38",
      port: 443,
      uuid: UUID,
      network: "ws",
      "ws-opts": { path: "/up", headers: { host: "example.com" }, "v2ray-http-upgrade": true },
    }) as string;

    const query = queryOf(link);
    expect(query.get("type")).toBe("httpupgrade");
    expect(query.get("host")).toBe("example.com");
  });

  it("vless 的 http 用小写 host 头", () => {
    const link = buildNodeShareLink({
      type: "vless",
      name: "演示 VLESS-HTTP2",
      server: "192.0.2.39",
      port: 80,
      uuid: UUID,
      network: "http",
      "http-opts": { path: ["/x"], headers: { host: ["example.com"] } },
    }) as string;

    expect(queryOf(link).get("host")).toBe("example.com");
  });

  it("trojan 没有 network 时按 tcp 输出", () => {
    const link = buildNodeShareLink({
      type: "trojan",
      name: "演示 Trojan-TCP",
      server: "192.0.2.43",
      port: 443,
      password: "demo-password",
    }) as string;

    expect(queryOf(link).get("type")).toBe("tcp");
    expect(queryOf(link).get("security")).toBe("tls");
  });

  it("trojan 的 ws 用小写 host 头", () => {
    const link = buildNodeShareLink({
      type: "trojan",
      name: "演示 Trojan-WS2",
      server: "192.0.2.44",
      port: 443,
      password: "demo-password",
      network: "ws",
      "ws-opts": { path: "/ws", headers: { host: "example.com" } },
    }) as string;

    expect(queryOf(link).get("host")).toBe("example.com");
  });

  it("tuic 端口非法时返回 null", () => {
    expect(
      buildNodeShareLink({ type: "tuic", name: "端口非法", server: "192.0.2.85", port: 0, token: "t" })
    ).toBeNull();
  });

  it("名称缺失时回退到服务器地址", () => {
    const link = buildNodeShareLink({
      type: "ss",
      server: "192.0.2.19",
      port: 8388,
      cipher: "aes-256-gcm",
      password: "demo-password",
    }) as string;

    expect(link.endsWith("#192.0.2.19")).toBe(true);
  });

  it("名称与服务器都缺失时仍返回 null（缺 server 无法成链接）", () => {
    expect(
      buildNodeShareLink({ type: "ss", port: 8388, cipher: "aes-256-gcm", password: "p" })
    ).toBeNull();
  });

  it("运行时不支持 btoa 时返回 null，而不是抛错", () => {
    const holder = globalThis as { Buffer?: unknown; btoa?: unknown };
    const buffer = holder.Buffer;
    const btoaFn = holder.btoa;
    try {
      holder.Buffer = undefined;
      holder.btoa = undefined;
      expect(
        buildNodeShareLink({
          type: "ss",
          name: "演示 SS-NOBTOA",
          server: "192.0.2.20",
          port: 8388,
          cipher: "aes-256-gcm",
          password: "demo-password",
        })
      ).toBeNull();
    } finally {
      holder.Buffer = buffer;
      holder.btoa = btoaFn;
    }
  });
});
