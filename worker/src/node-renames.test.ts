import { describe, expect, it } from "vitest";
import type { ParsedNode } from "@subboost/core/types/node";
import { nodeOrderEntry, NODE_ORDER_ENTRY_SEPARATOR } from "@subboost/core/subscription/node-order";
import {
  applyNodeRenames,
  canonicalizeNodeRenames,
  collectNodeSummaries,
  countRenamedNodes,
  hashNodeKey,
  isRenameKey,
  legacyNodeRenameKey,
  nodeRenameKey,
  toCanvasNodeSummary,
  protocolBreakdown,
  sanitizeNodeRenames,
  toNodeSummary,
  resolveNodeNames,
} from "./node-renames";
import { MAX_NODE_RENAMES } from "./types";

function ssNode(name: string, overrides: Record<string, unknown> = {}): ParsedNode {
  return {
    name,
    type: "ss",
    server: "example.com",
    port: 8388,
    cipher: "aes-256-gcm",
    password: "secret",
    ...overrides,
  } as unknown as ParsedNode;
}

describe("node rename keys", () => {
  it("produces a stable 16-char hex key", () => {
    const key = hashNodeKey("hello");
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(hashNodeKey("hello")).toBe(key);
    expect(hashNodeKey("hellp")).not.toBe(key);
    expect(isRenameKey(key)).toBe(true);
    expect(isRenameKey("not-a-key")).toBe(false);
  });

  it("ignores the node name but tracks identity fields", () => {
    const a = nodeRenameKey(ssNode("香港 01"));
    const b = nodeRenameKey(ssNode("香港 01 改名"));
    expect(b).toBe(a);

    expect(nodeRenameKey(ssNode("香港 01", { server: "other.example.com" }))).not.toBe(a);
    expect(nodeRenameKey(ssNode("香港 01", { port: 443 }))).not.toBe(a);
  });
});

describe("applyNodeRenames", () => {
  it("returns the original node when nothing is mapped", () => {
    const node = ssNode("原名");
    expect(applyNodeRenames(node)).toBe(node);
    expect(applyNodeRenames(node, {})).toBe(node);
    expect(applyNodeRenames(node, { "0000000000000000": "别的名字" })).toBe(node);
  });

  it("overrides the display name without touching other fields", () => {
    const node = ssNode("原名");
    const renames = { [nodeRenameKey(node)]: "🇭🇰 香港 IPLC" };
    const renamed = applyNodeRenames(node, renames);
    expect(renamed).not.toBe(node);
    expect(renamed.name).toBe("🇭🇰 香港 IPLC");
    expect(renamed.server).toBe(node.server);
    expect(renamed.port).toBe(node.port);
    expect(renamed.type).toBe("ss");
  });

  it("ignores a rename that equals the current name", () => {
    const node = ssNode("同名");
    expect(applyNodeRenames(node, { [nodeRenameKey(node)]: "同名" })).toBe(node);
  });
});

describe("node summaries", () => {
  it("reports origin name, protocol and rename state", () => {
    const node = ssNode("香港 01");
    const summary = toNodeSummary(node, { [nodeRenameKey(node)]: "HK-01" });
    expect(summary).toMatchObject({
      key: nodeRenameKey(node),
      name: "HK-01",
      originName: "香港 01",
      type: "ss",
      server: "example.com",
      port: 8388,
      renamed: true,
    });
  });

  it("keeps summaries unchanged when no rename applies", () => {
    const [summary] = collectNodeSummaries([ssNode("东京 02")]);
    expect(summary).toMatchObject({ name: "东京 02", originName: "东京 02", renamed: false });
    expect(summary.renamed).toBe(false);
  });

  it("limits the number of returned summaries", () => {
    const nodes = Array.from({ length: 5 }, (_, index) => ssNode(`n${index}`, { port: 8000 + index }));
    expect(collectNodeSummaries(nodes, undefined, undefined, undefined, 2)).toHaveLength(2);
  });

  it("counts renamed nodes and ignores identity mismatches", () => {
    const a = ssNode("A");
    const b = ssNode("B", { port: 9000 });
    const renames = { [nodeRenameKey(a)]: "A2", [nodeRenameKey(b)]: "B" };
    expect(countRenamedNodes([a, b], renames)).toBe(1);
    expect(countRenamedNodes([a, b])).toBe(0);
  });
});

describe("sanitizeNodeRenames", () => {
  it("drops invalid keys, empty names and over-long names", () => {
    const key = nodeRenameKey(ssNode("A"));
    const other = nodeRenameKey(ssNode("B", { port: 9000 }));
    const result = sanitizeNodeRenames({
      [key]: "  新名字  ",
      [other]: "   ",
      "not-a-key": "x",
      [nodeRenameKey(ssNode("C", { port: 9100 }))]: "x".repeat(121),
    });
    expect(result).toEqual({ [key]: "新名字" });
  });

  it("returns undefined for non-object input and empty results", () => {
    expect(sanitizeNodeRenames(null)).toBeUndefined();
    expect(sanitizeNodeRenames([])).toBeUndefined();
    expect(sanitizeNodeRenames({})).toBeUndefined();
    expect(sanitizeNodeRenames({ "not-a-key": "x" })).toBeUndefined();
  });

  it("caps the number of stored renames", () => {
    const input: Record<string, string> = {};
    for (let index = 0; index < MAX_NODE_RENAMES + 10; index += 1) {
      input[index.toString(16).padStart(16, "0")] = `node-${index}`;
    }
    expect(Object.keys(sanitizeNodeRenames(input) ?? {})).toHaveLength(MAX_NODE_RENAMES);
  });
});

describe("监控信息节点的逐台改名", () => {
  const info = (name: string) => ({ name, type: "direct" }) as unknown as ParsedNode;

  it("为每台服务器生成独立的改名键", () => {
    const sg = info("🇸🇬 SG 演示 01 ｜ 67.7G/250G");
    const hk = info("🇭🇰 HK 演示 02 ｜ 9.4G/1T");
    expect(nodeOrderEntry(sg)).not.toBe(nodeOrderEntry(hk));

    const renames = { [nodeOrderEntry(sg)]: "🇸🇬 新加坡 01 ｜ 67.7G/250G" };
    expect(applyNodeRenames(sg, renames).name).toBe("🇸🇬 新加坡 01 ｜ 67.7G/250G");
    // 同一指纹的另一台服务器不受影响
    expect(applyNodeRenames(hk, renames)).toBe(hk);
  });

  it("改名后键保持不变，第二次改名是覆盖而不是新增", () => {
    const node = info("🇸🇬 SG 演示 01 ｜ 67.7G/250G");
    const first = applyNodeRenames(node, {
      [nodeOrderEntry(node)]: "🇸🇬 新加坡 01 ｜ 67.7G/250G",
    });
    expect(nodeOrderEntry(first)).toBe(nodeOrderEntry(node));

    const second = applyNodeRenames(first, {
      [nodeOrderEntry(first)]: "🇸🇬 新加坡一号 ｜ 67.7G/250G",
    });
    expect(second.name).toBe("🇸🇬 新加坡一号 ｜ 67.7G/250G");
  });

  it("节点摘要带出逐台的改名键", () => {
    const nodes = [info("🇸🇬 SG 演示 01 ｜ 67.7G/250G"), info("🇭🇰 HK 演示 02 ｜ 9.4G/1T")];
    expect(collectNodeSummaries(nodes).map((item) => item.renameKey)).toEqual([
      nodeOrderEntry(nodes[0]),
      nodeOrderEntry(nodes[1]),
    ]);
  });

  it("保存校验保留逐台键", () => {
    const key = nodeOrderEntry(info("🇸🇬 SG 演示 01 ｜ 67.7G/250G"));
    expect(sanitizeNodeRenames({ [key]: "新加坡 01" })).toEqual({ [key]: "新加坡 01" });
  });

  it("falls back to the legacy name+key entry so upgrades keep the old rename", () => {
    const node = info("🇸🇬 SG 演示 01 ｜ 67.7G/250G");
    const legacy = `${node.name}${NODE_ORDER_ENTRY_SEPARATOR}${nodeRenameKey(node)}`;
    expect(applyNodeRenames(node, { [legacy]: "旧键改名" }).name).toBe("旧键改名");
  });

  it("keeps renames across traffic and remaining-day changes", () => {
    const first = info("GreenCloud-日本软银-300G-年付 | 📊111.52GB|⏳343D");
    const refreshed = info("GreenCloud-日本软银-300G-年付 | 📊113.02GB|⏳342D");
    const renames = { [nodeOrderEntry(first)]: "软银" };
    expect(nodeOrderEntry(refreshed)).toBe(nodeOrderEntry(first));
    expect(applyNodeRenames(refreshed, renames).name).toBe("软银");

    const prefixFirst = info("剩余流量：111.52GB");
    const prefixRefreshed = info("剩余流量：113.02GB");
    expect(nodeOrderEntry(prefixRefreshed)).toBe(nodeOrderEntry(prefixFirst));
    expect(
      applyNodeRenames(prefixRefreshed, { [nodeOrderEntry(prefixFirst)]: "软银" }).name
    ).toBe("软银");
  });

  it("recovers renames saved under old full-name keys after traffic refresh", () => {
    const old = info("剩余流量：111.52GB");
    const fresh = info("剩余流量：113.02GB");
    const oldKey = `${old.name}${NODE_ORDER_ENTRY_SEPARATOR}${nodeRenameKey(old)}`;
    const renames = { [oldKey]: "软银" };

    expect(applyNodeRenames(fresh, renames).name).toBe("软银");
    expect(countRenamedNodes([fresh], renames)).toBe(1);
    expect(collectNodeSummaries([fresh], renames)[0]).toMatchObject({
      name: "软银",
      originName: "剩余流量：113.02GB",
      renamed: true,
      renameSource: "manual",
    });

    const migrated = canonicalizeNodeRenames([fresh], renames);
    expect(migrated).toEqual({ [nodeOrderEntry(fresh)]: "软银" });
    expect(applyNodeRenames(fresh, migrated).name).toBe("软银");

    // 不同指纹的节点不能靠名称主体误认
    const other = { name: "剩余流量：113.02GB", type: "direct", port: 8443 } as unknown as ParsedNode;
    expect(applyNodeRenames(other, renames)).toBe(other);
    // 不相关的旧键原样保留，不匹配任何条目时返回 undefined
    const orphan = { [`旧节点${NODE_ORDER_ENTRY_SEPARATOR}${"0".repeat(16)}`]: "旧名" };
    expect(canonicalizeNodeRenames([fresh], orphan)).toEqual(orphan);
    expect(canonicalizeNodeRenames([fresh], undefined)).toBeUndefined();
  });

  it("prefers the canonical key when both canonical and legacy entries exist", () => {
    const fresh = info("剩余流量：113.02GB");
    const old = info("剩余流量：111.52GB");
    const canonical = nodeOrderEntry(fresh);
    const legacy = `${old.name}${NODE_ORDER_ENTRY_SEPARATOR}${nodeRenameKey(old)}`;
    const renames = { [canonical]: "新名", [legacy]: "旧名" };
    expect(applyNodeRenames(fresh, renames).name).toBe("新名");
    expect(canonicalizeNodeRenames([fresh], renames)).toEqual({ [canonical]: "新名" });
  });
});

describe("protocolBreakdown", () => {
  it("counts protocols and sorts by count then name", () => {
    const nodes = [
      ssNode("a"),
      ssNode("b", { port: 9001 }),
      { ...ssNode("c"), type: "vless" } as unknown as ParsedNode,
      { ...ssNode("d", { port: 9002 }), type: "vless" } as unknown as ParsedNode,
      { ...ssNode("e"), type: "trojan" } as unknown as ParsedNode,
    ];
    expect(protocolBreakdown(nodes)).toEqual([
      { type: "ss", count: 2 },
      { type: "vless", count: 2 },
      { type: "trojan", count: 1 },
    ]);
  });

  it("returns an empty list for no nodes", () => {
    expect(protocolBreakdown([])).toEqual([]);
  });
});

describe("resolveNodeNames / 命名模板", () => {
  const template = "{protocol}-{port} {name}";

  it("applies the template when there are no manual renames", () => {
    const node = { ...ssNode("香港 01"), type: "vless" } as unknown as ParsedNode;
    const resolved = resolveNodeNames([node], undefined, template);
    expect(resolved.get(nodeRenameKey(node))).toEqual({
      name: "vless-8388 香港 01",
      source: "template",
    });
  });

  it("lets a manual rename win over the template", () => {
    const node = { ...ssNode("香港 01"), type: "vless" } as unknown as ParsedNode;
    const resolved = resolveNodeNames([node], { [nodeRenameKey(node)]: "我起的名" }, template);
    expect(resolved.get(nodeRenameKey(node))).toEqual({ name: "我起的名", source: "manual" });
  });

  it("keeps template output from colliding with a manual name", () => {
    const a = { ...ssNode("A"), type: "vless" } as unknown as ParsedNode;
    const b = { ...ssNode("B", { port: 9001 }), type: "vless" } as unknown as ParsedNode;
    const resolved = resolveNodeNames([a, b], { [nodeRenameKey(a)]: "vless" }, "{protocol}");
    expect(resolved.get(nodeRenameKey(a))).toEqual({ name: "vless", source: "manual" });
    expect(resolved.get(nodeRenameKey(b))).toEqual({ name: "vless (2)", source: "template" });
  });

  it("ignores a template that renders the original name", () => {
    const node = ssNode("香港 01");
    // `{name}` 只回填原名，结果与原名相同，不该算作已改名
    expect(resolveNodeNames([node], undefined, "{name}").size).toBe(0);
  });

  it("exposes the rename source in node summaries", () => {
    const node = { ...ssNode("香港 01"), type: "vless" } as unknown as ParsedNode;
    const summary = toNodeSummary(node, undefined, template);
    expect(summary).toMatchObject({
      name: "vless-8388 香港 01",
      originName: "香港 01",
      renamed: true,
      renameSource: "template",
    });
  });

  it("counts template renames in countRenamedNodes", () => {
    const node = { ...ssNode("香港 01"), type: "vless" } as unknown as ParsedNode;
    expect(countRenamedNodes([node], undefined, template)).toBe(1);
  });
});

describe("命名模板的 {flag}", () => {
  // 伪造 IP 库：只认保留地址段，用例里不出现真实公网 IP
  const ipCountry = (ip: string) => (ip === "198.51.100.10" ? "JP" : ip === "10.0.0.1" ? "HK" : "");

  it("uses the injected IP country for {flag}", () => {
    const node = {
      ...ssNode("东京 01", { server: "198.51.100.10" }),
      type: "vless",
    } as unknown as ParsedNode;
    const resolved = resolveNodeNames([node], undefined, "{flag}{name}", undefined, ipCountry);
    expect(resolved.get(nodeRenameKey(node))).toEqual({ name: "🇯🇵东京 01", source: "template" });
  });

  it("falls back to the node name when the IP has no country", () => {
    const node = {
      ...ssNode("HK 香港 01", { server: "example.com" }),
    } as unknown as ParsedNode;
    const resolved = resolveNodeNames([node], undefined, "{flag}{name}", undefined, ipCountry);
    expect(resolved.get(nodeRenameKey(node))).toEqual({ name: "🇭🇰HK 香港 01", source: "template" });
  });

  it("renders the Chinese region name through the same lookup", () => {
    const node = {
      ...ssNode("东京 01", { server: "198.51.100.10" }),
    } as unknown as ParsedNode;
    const resolved = resolveNodeNames([node], undefined, "{region}", undefined, ipCountry);
    expect(resolved.get(nodeRenameKey(node))).toEqual({ name: "日本", source: "template" });
  });

  it("carries the country on node summaries so the UI preview matches", () => {
    const node = {
      ...ssNode("东京 01", { server: "198.51.100.10" }),
    } as unknown as ParsedNode;
    const [summary] = collectNodeSummaries([node], undefined, undefined, undefined, 5, ipCountry);
    expect(summary.country).toBe("JP");

    const [unknown] = collectNodeSummaries(
      [{ ...ssNode("东京 01", { server: "example.com" }) } as unknown as ParsedNode],
      undefined,
      undefined,
      undefined,
      5,
      ipCountry
    );
    expect(unknown.country).toBeUndefined();
  });
});

describe("命名模板的 {index}", () => {
  it("numbers by the position in the whole source, even when a sibling is renamed by hand", () => {
    // 三个节点的身份字段各不相同，否则指纹相同会被当成同一个节点
    const first = ssNode("甲", { port: 8388 });
    const second = ssNode("乙", { port: 8389 });
    const third = ssNode("丙", { port: 8390 });
    const resolved = resolveNodeNames(
      [first, second, third],
      { [nodeRenameKey(second)]: "我起的名" },
      "{index}"
    );

    expect(resolved.get(nodeRenameKey(first))).toEqual({ name: "1", source: "template" });
    expect(resolved.get(nodeRenameKey(third))).toEqual({ name: "3", source: "template" });
    expect(resolved.get(nodeRenameKey(second))).toEqual({ name: "我起的名", source: "manual" });
  });

  it("keeps {index} out of the missing list for real sources", () => {
    const [summary] = collectNodeSummaries([ssNode("甲")], undefined, "{index}-{protocol}");
    expect(summary).toMatchObject({ name: "1-ss", renamed: true, renameSource: "template" });
  });
});

describe("Issue #120：2S-UI Reality 轮换后的改名", () => {
  /** 2S-UI 每次刷新都会同时改这些：名称里的流量数字、servername/sni、short-id、_spider-x */
  function realityNode(patch: Record<string, unknown> = {}): ParsedNode {
    return {
      name: "Reality 演示节点 | 12.3G",
      type: "vless",
      server: "203.0.113.50",
      port: 443,
      uuid: "11111111-1111-1111-1111-111111111111",
      tls: true,
      servername: "sni-a.example.com",
      sni: "sni-a.example.com",
      "client-fingerprint": "chrome",
      flow: "xtls-rprx-vision",
      network: "tcp",
      "reality-opts": {
        "public-key": "FAKE_PUBLIC_KEY_AAAAAAAAAAAAAAAA",
        "short-id": "0a1b",
        "_spider-x": "/spider-a",
      },
      ...patch,
    } as unknown as ParsedNode;
  }

  const rotated = (): ParsedNode =>
    realityNode({
      name: "Reality 演示节点 | 13.8G",
      servername: "sni-b.example.com",
      sni: "sni-b.example.com",
      "reality-opts": {
        "public-key": "FAKE_PUBLIC_KEY_AAAAAAAAAAAAAAAA",
        "short-id": "ffee",
        "_spider-x": "/spider-b",
      },
    });

  it("keeps the saved alias after every volatile field rotates", () => {
    const before = realityNode();
    const after = rotated();
    const renames = { [nodeRenameKey(before)]: "我的落地机" };

    // 稳定指纹在轮换前后完全一致，改名条目直接命中
    expect(nodeRenameKey(after)).toBe(nodeRenameKey(before));
    expect(applyNodeRenames(after, renames).name).toBe("我的落地机");
    expect(countRenamedNodes([after], renames)).toBe(1);
    expect(collectNodeSummaries([after], renames)[0]).toMatchObject({
      name: "我的落地机",
      originName: "Reality 演示节点 | 13.8G",
      renamed: true,
      renameSource: "manual",
    });
  });

  it("keeps the summary id stable so the dialog keeps working", () => {
    const before = toNodeSummary(realityNode());
    const after = toNodeSummary(rotated());
    expect(after.key).toBe(before.key);
    expect(after.renameKey).toBe(before.renameKey);
    // 旧口径指纹与当前稳定指纹不同，前端靠它认回升级前保存的条目
    expect(after.legacyKey).toBeDefined();
    expect(after.legacyKey).not.toBe(after.key);
  });

  it("falls back to a rename saved under the pre-upgrade fingerprint", () => {
    const after = rotated();
    const legacyKey = legacyNodeRenameKey(after);
    expect(legacyKey).not.toBeNull();
    const renames = { [legacyKey ?? ""]: "旧键改名" };

    expect(applyNodeRenames(after, renames).name).toBe("旧键改名");
    expect(countRenamedNodes([after], renames)).toBe(1);

    // 打开节点弹窗时迁到稳定键，孤儿条目原样保留
    const migrated = canonicalizeNodeRenames([after], {
      ...renames,
      ["0".repeat(16)]: "孤儿",
    });
    expect(migrated).toEqual({ [nodeRenameKey(after)]: "旧键改名", ["0".repeat(16)]: "孤儿" });
    expect(applyNodeRenames(after, migrated).name).toBe("旧键改名");

    // 稳定键已有值时以稳定键为准，旧键删除
    const both = canonicalizeNodeRenames([after], {
      [nodeRenameKey(after)]: "新名",
      [legacyKey ?? ""]: "旧名",
    });
    expect(both).toEqual({ [nodeRenameKey(after)]: "新名" });
  });

  it("leaves a non-Reality VLESS + TLS node untouched", () => {
    const tlsNode = (servername: string): ParsedNode =>
      ({
        name: "TLS 演示节点",
        type: "vless",
        server: "tls.example.com",
        port: 443,
        uuid: "11111111-1111-1111-1111-111111111111",
        tls: true,
        servername,
        network: "ws",
      }) as unknown as ParsedNode;
    const before = tlsNode("a.example.com");
    const after = tlsNode("b.example.com");
    // servername 是普通 TLS 节点的真实身份字段：指纹变了，改名条目不再命中
    expect(nodeRenameKey(after)).not.toBe(nodeRenameKey(before));
    expect(legacyNodeRenameKey(after)).toBeNull();
    expect(applyNodeRenames(after, { [nodeRenameKey(before)]: "旧名" })).toBe(after);
    expect(toNodeSummary(after).legacyKey).toBeUndefined();
  });

  it("flags a chain landing node through its legacy key", () => {
    const node = rotated();
    const legacyKey = legacyNodeRenameKey(node) ?? "";
    const [summary] = [
      toCanvasNodeSummary(node, {
        sourceNames: new Map([["source-a", "演示源"]]),
        chainLandingKeys: new Set([legacyKey]),
      }),
    ];
    expect(summary.chainLanding).toBe(true);
    expect(summary.legacyKey).toBe(legacyKey);
  });
});
