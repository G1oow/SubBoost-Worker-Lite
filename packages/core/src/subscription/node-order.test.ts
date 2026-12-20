import { describe, expect, it } from "vitest";
import { legacyNodeRenameKey, nodeRenameKey } from "../node-rename-key";
import type { ParsedNode } from "../types/node";
import { MAX_NODE_ORDER_ENTRIES, applyNodeOrder, normalizeNodeOrder, nodeOrderEntry, isNodeOrderEntry, NODE_ORDER_ENTRY_SEPARATOR } from "./node-order";

function node(name: string, patch: Record<string, unknown> = {}): ParsedNode {
  return {
    name,
    type: "ss",
    server: "ss.example.com",
    port: 8388,
    cipher: "aes-128-gcm",
    password: "secret",
    ...patch,
  } as ParsedNode;
}

const KEY_A = "0".repeat(16);
const KEY_B = "f".repeat(16);

describe("normalizeNodeOrder", () => {
  it("keeps only rename keys, drops duplicates and non-string noise", () => {
    expect(
      normalizeNodeOrder([KEY_A, ` ${KEY_A} `, KEY_B, KEY_B, "not-a-key", 42, null, "", "ABCDEF0123456789"])
    ).toEqual([KEY_A, KEY_B]);
  });

  it("returns an empty list for non-array input", () => {
    expect(normalizeNodeOrder(undefined)).toEqual([]);
    expect(normalizeNodeOrder("abc")).toEqual([]);
    expect(normalizeNodeOrder({ 0: KEY_A })).toEqual([]);
  });

  it("caps the entry count", () => {
    const many = Array.from({ length: MAX_NODE_ORDER_ENTRIES + 10 }, (_, index) =>
      index.toString(16).padStart(16, "0")
    );
    expect(normalizeNodeOrder(many)).toHaveLength(MAX_NODE_ORDER_ENTRIES);
  });

  it("keeps information-node entries and rejects malformed ones", () => {
    const sg = `🇸🇬 SG 演示 01 ｜ 67.7G/250G${NODE_ORDER_ENTRY_SEPARATOR}${KEY_A}`;
    expect(normalizeNodeOrder([sg, sg, `${NODE_ORDER_ENTRY_SEPARATOR}${KEY_A}`, `name${NODE_ORDER_ENTRY_SEPARATOR}bad`, KEY_B]))
      .toEqual([sg, KEY_B]);
  });
});

describe("isNodeOrderEntry", () => {
  it("accepts rename keys and information-node entries", () => {
    expect(isNodeOrderEntry(KEY_A)).toBe(true);
    expect(isNodeOrderEntry(`🇸🇬 SG 演示 ｜ 1G/2G${NODE_ORDER_ENTRY_SEPARATOR}${KEY_A}`)).toBe(true);
    expect(isNodeOrderEntry(`${NODE_ORDER_ENTRY_SEPARATOR}${KEY_A}`)).toBe(false);
    expect(isNodeOrderEntry(`name${NODE_ORDER_ENTRY_SEPARATOR}not-a-key`)).toBe(false);
    expect(isNodeOrderEntry("")).toBe(false);
    expect(isNodeOrderEntry(42)).toBe(false);
  });
});

describe("nodeOrderEntry", () => {
  it("uses the content key for proxy nodes and name core + key for information nodes", () => {
    expect(nodeOrderEntry(node("香港 01"))).toBe(nodeRenameKey(node("香港 01")));
    const info = { name: "🇸🇬 SG 演示 ｜ 67.7G/250G", type: "direct" } as ParsedNode;
    expect(nodeOrderEntry(info)).toBe(
      `🇸🇬 SG 演示${NODE_ORDER_ENTRY_SEPARATOR}${nodeRenameKey(info)}`
    );
  });

  it("keeps the entry stable after a rename by using the origin name", () => {
    const renamed = {
      name: "🇸🇬 新加坡 01 ｜ 67.7G/250G",
      type: "direct",
      _originName: "🇸🇬 SG 演示 ｜ 67.7G/250G",
    } as unknown as ParsedNode;
    expect(nodeOrderEntry(renamed)).toBe(
      `🇸🇬 SG 演示${NODE_ORDER_ENTRY_SEPARATOR}${nodeRenameKey(renamed)}`
    );
  });

  it("ignores traffic and remaining-day numbers so refresh keeps the same entry", () => {
    const first = {
      name: "GreenCloud-日本软银-300G-年付 | 📊111.52GB|⏳343D",
      type: "direct",
    } as unknown as ParsedNode;
    const refreshed = {
      name: "GreenCloud-日本软银-300G-年付 | 📊113.02GB|⏳342D",
      type: "direct",
    } as unknown as ParsedNode;
    expect(nodeOrderEntry(refreshed)).toBe(nodeOrderEntry(first));

    const sg = { name: "🇸🇬 SG 演示 01 ｜ 67.7G/250G", type: "direct" } as ParsedNode;
    const hk = { name: "🇭🇰 HK 演示 02 ｜ 9.4G/1T", type: "direct" } as ParsedNode;
    expect(nodeOrderEntry(sg)).not.toBe(nodeOrderEntry(hk));
  });

  it("prefers the monitor server id, which survives traffic refreshes", () => {
    const first = {
      name: "🇸🇬 SG 演示 ｜ 67.7G/250G",
      type: "direct",
      _monitorServerId: "srv-1",
    } as unknown as ParsedNode;
    const refreshed = {
      name: "🇸🇬 SG 演示 ｜ 70.1G/250G",
      type: "direct",
      _monitorServerId: "srv-1",
    } as unknown as ParsedNode;
    expect(nodeOrderEntry(first)).toBe("monitor:srv-1");
    expect(nodeOrderEntry(refreshed)).toBe(nodeOrderEntry(first));
    expect(isNodeOrderEntry("monitor:srv-1")).toBe(true);
    expect(isNodeOrderEntry("monitor:")).toBe(false);
  });
});

describe("applyNodeOrder", () => {
  const a = node("A");
  const b = node("B", { port: 8389 });
  const c = node("C", { port: 8390 });
  const nodes = [a, b, c];

  it("puts ordered nodes first and appends the rest in their original order", () => {
    const next = applyNodeOrder(nodes, [nodeRenameKey(c), nodeRenameKey(a)]);
    expect(next.map((item) => item.name)).toEqual(["C", "A", "B"]);
  });

  it("keeps entries for missing nodes without disturbing anything", () => {
    const next = applyNodeOrder(nodes, [KEY_A, nodeRenameKey(b)]);
    expect(next.map((item) => item.name)).toEqual(["B", "A", "C"]);
  });

  it("returns the input untouched when no entry matches", () => {
    expect(applyNodeOrder(nodes, [KEY_A, KEY_B])).toBe(nodes);
    expect(applyNodeOrder(nodes, [])).toBe(nodes);
    expect(applyNodeOrder([], [KEY_A])).toEqual([]);
  });

  it("survives renamed nodes because the key ignores the display name", () => {
    const renamed = node("B 改名后", { port: 8389 });
    const next = applyNodeOrder([a, renamed, c], [nodeRenameKey(renamed)]);
    expect(next.map((item) => item.name)).toEqual(["B 改名后", "A", "C"]);
  });

  it("drops duplicated nodes sharing one key", () => {
    const twin = node("A2");
    const next = applyNodeOrder([a, twin, b], [nodeRenameKey(b), nodeRenameKey(a)]);
    expect(next.map((item) => item.name)).toEqual(["B", "A"]);
  });

  it("keeps every information node sharing one key, grouped where the order points", () => {
    // 监控源产出的流量节点节点体都是 {type:"direct"}，内容指纹完全一致
    const info = (name: string) => ({ name, type: "direct" }) as ParsedNode;
    const sg = info("🇸🇬 SG 演示 01 ｜ 67.7G/250G");
    const hk = info("🇭🇰 HK 演示 02 ｜ 9.4G/1T");
    const next = applyNodeOrder([a, sg, hk, b], [nodeRenameKey(b), nodeRenameKey(sg)]);
    expect(next.map((item) => item.name)).toEqual([
      "B",
      "🇸🇬 SG 演示 01 ｜ 67.7G/250G",
      "🇭🇰 HK 演示 02 ｜ 9.4G/1T",
      "A",
    ]);
  });

  it("sorts information nodes one card at a time", () => {
    // 画布逐卡拖动的结果：带服务器 id 的三台服务器可以任意换位，不再整组绑在一起
    const info = (name: string, id: string) =>
      ({ name, type: "direct", _monitorServerId: id }) as unknown as ParsedNode;
    const sg = info("🇸🇬 SG 演示 01 ｜ 67.7G/250G", "sg");
    const hk = info("🇭🇰 HK 演示 02 ｜ 9.4G/1T", "hk");
    const us = info("🇺🇸 US 演示 03 ｜ 1.5G/500G", "us");
    const next = applyNodeOrder([a, sg, hk, us, b], [nodeOrderEntry(us), nodeOrderEntry(sg)]);
    expect(next.map((item) => item.name)).toEqual([us.name, sg.name, "A", hk.name, "B"]);
  });

  it("falls back to the fingerprint for legacy name+key entries", () => {
    // 1.12.9~1.12.10 存的是「名称 + NUL + 指纹」：升级后不能整段失效
    const info = (name: string) => ({ name, type: "direct" }) as ParsedNode;
    const sg = info("🇸🇬 SG 演示 01 ｜ 67.7G/250G");
    const hk = info("🇭🇰 HK 演示 02 ｜ 9.4G/1T");
    const legacy = `旧名字${NODE_ORDER_ENTRY_SEPARATOR}${nodeRenameKey(sg)}`;
    const next = applyNodeOrder([a, sg, hk, b], [legacy]);
    expect(next.map((item) => item.name)).toEqual([sg.name, hk.name, "A", "B"]);
  });

  it("keeps information nodes the order table does not mention", () => {
    const info = (name: string) => ({ name, type: "direct" }) as ParsedNode;
    const sg = info("🇸🇬 SG 演示 01 ｜ 67.7G/250G");
    const hk = info("🇭🇰 HK 演示 02 ｜ 9.4G/1T");
    const next = applyNodeOrder([a, sg, hk, b], [nodeRenameKey(b)]);
    expect(next.map((item) => item.name)).toEqual([
      "B",
      "A",
      "🇸🇬 SG 演示 01 ｜ 67.7G/250G",
      "🇭🇰 HK 演示 02 ｜ 9.4G/1T",
    ]);
  });
});

describe("applyNodeOrder / Reality 轮换（Issue #120）", () => {
  /** 2S-UI 风格 VLESS + Reality 节点：servername 与 short-id 每次刷新都轮换 */
  const reality = (name: string, shortId: string, port = 443): ParsedNode =>
    ({
      name,
      type: "vless",
      server: "203.0.113.40",
      port,
      uuid: "11111111-1111-1111-1111-111111111111",
      tls: true,
      servername: `sni-${shortId}.example.com`,
      sni: `sni-${shortId}.example.com`,
      "client-fingerprint": "chrome",
      flow: "xtls-rprx-vision",
      network: "tcp",
      "reality-opts": {
        "public-key": "FAKE_PUBLIC_KEY_AAAAAAAAAAAAAAAA",
        "short-id": shortId,
        "_spider-x": `/spider-${shortId}`,
      },
    }) as unknown as ParsedNode;

  it("keeps the order after servername and short-id rotate", () => {
    const stored = reality("Reality 演示 01", "0a1b");
    const other = reality("Reality 演示 02", "ccdd", 8443);
    const rotated = reality("Reality 演示 01", "ffee");
    // 升级时保存的是轮换前的指纹，刷新后节点已经换了 servername / short-id
    const next = applyNodeOrder([other, rotated], [nodeRenameKey(stored), nodeRenameKey(other)]);
    expect(next.map((item) => item.name)).toEqual(["Reality 演示 01", "Reality 演示 02"]);
  });

  it("keeps pre-upgrade fingerprints in the saved order working", () => {
    const rotated = reality("Reality 演示 01", "ffee");
    const other = reality("Reality 演示 02", "ccdd", 8443);
    const legacyKey = legacyNodeRenameKey(rotated);
    expect(legacyKey).not.toBeNull();
    expect(legacyKey).not.toBe(nodeRenameKey(rotated));

    // 旧条目命中时节点只输出一次（不会被「按旧键命中」和「未命中追加」算两遍）
    const next = applyNodeOrder([other, rotated], [legacyKey ?? ""]);
    expect(next.map((item) => item.name)).toEqual(["Reality 演示 01", "Reality 演示 02"]);
  });

  it("still treats a non-Reality node whose servername changed as a different node", () => {
    const tls = (servername: string, name: string): ParsedNode =>
      ({
        name,
        type: "vless",
        server: "tls.example.com",
        port: 443,
        uuid: "11111111-1111-1111-1111-111111111111",
        tls: true,
        servername,
        network: "ws",
      }) as unknown as ParsedNode;
    const before = tls("a.example.com", "TLS 演示 01");
    const after = tls("b.example.com", "TLS 演示 01");
    // 普通 TLS 节点的 servername 是真实身份字段：指纹不同，也没有旧口径可回退
    expect(nodeRenameKey(after)).not.toBe(nodeRenameKey(before));
    expect(legacyNodeRenameKey(after)).toBeNull();
    const nodes = [after];
    // 旧条目指向的是另一台机器，命中不了，节点顺序原样返回
    expect(applyNodeOrder(nodes, [nodeRenameKey(before)])).toBe(nodes);
  });

  it("keeps a pre-upgrade fingerprint for a node whose Reality block lives under xhttp-opts", () => {
    // 只有 xhttp-opts["download-settings"].reality-opts、没有顶层 reality-opts 的形态：
    // legacyNodeRenameKey 的快速路径必须把 xhttp-opts 算进去，否则这类节点的旧条目会静默失配。
    const xhttp = (shortId: string): ParsedNode =>
      ({
        name: "XHTTP 演示 01",
        type: "vless",
        server: "203.0.113.40",
        port: 443,
        uuid: "11111111-1111-1111-1111-111111111111",
        tls: true,
        network: "xhttp",
        "xhttp-opts": {
          path: "/demo",
          "download-settings": {
            servername: "dl-a.example.com",
            "reality-opts": { "public-key": "FAKE_DOWNLOAD_PUBLIC_KEY", "short-id": shortId },
          },
        },
      }) as unknown as ParsedNode;

    // 未轮换的快照上：旧口径键与稳定键不同，且能命中同一张卡（只输出一次）
    const node = xhttp("ffee");
    const legacyKey = legacyNodeRenameKey(node);
    expect(legacyKey).not.toBeNull();
    expect(legacyKey).not.toBe(nodeRenameKey(node));
    const next = applyNodeOrder([node], [legacyKey ?? ""]);
    expect(next.map((item) => item.name)).toEqual(["XHTTP 演示 01"]);

    // 旧口径键同样跟着当前字段算：再轮换一次后它与稳定键一起变化，旧条目只能靠
    // 「刷新前的那一次」命中——这正是改名需要重新保存一次的原因（见 changelog）。
    const rotated = xhttp("0a1b");
    expect(legacyNodeRenameKey(rotated)).not.toBe(legacyKey);
    // 但稳定键始终不变，轮换不影响节点身份
    expect(nodeRenameKey(rotated)).toBe(nodeRenameKey(node));
  });
});
