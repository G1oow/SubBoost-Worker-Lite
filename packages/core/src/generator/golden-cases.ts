/**
 * 黄金输出用例的输入定义。
 *
 * 这些输入只用于 `golden-output.test.ts` 的逐字对比：输出文本存放在 `__fixtures__/` 下，
 * 由重构前的实现生成。改动生成逻辑时先看这里覆盖了哪些开关，新增开关就往富配置场景里加，
 * 不要把 fixture 当成"随手一改"的快照——它守的是"重构不改行为"。
 */

import type { GenerateOptions } from "./index";
import type { ChainNodeRef, CustomProxyGroup } from "@subboost/core/types/config";
import { nodeRenameKey } from "@subboost/core/node-rename-key";
import type { ParsedNode } from "@subboost/core/types/node";

const SOURCE_ID = "src-1";

function ss(name: string, server: string, patch: Partial<ParsedNode> = {}): ParsedNode {
  return {
    name,
    type: "ss",
    server,
    port: 8388,
    cipher: "aes-128-gcm",
    password: "secret",
    _sourceIds: [SOURCE_ID],
    ...patch,
  } as ParsedNode;
}

/** 按名字取链引用：测试里写名字，落成真实的内容指纹（改名后键不变） */
function chainRef(nodes: ParsedNode[], name: string): ChainNodeRef {
  const node = nodes.find((item) => item.name === name);
  if (!node) throw new Error(`黄金用例的节点不存在：${name}`);
  return { sourceId: SOURCE_ID, nodeKey: nodeRenameKey(node) };
}

/**
 * 场景一：标准模板 + 3 个 ss 节点，其中两个重名。
 *
 * 覆盖：默认基础段补丁、节点去重改名（`X (2)`）、内置分组与内置规则、默认规则模式。
 */
export function standardScenario(): GenerateOptions {
  const nodes: ParsedNode[] = [
    ss("香港节点", "hk1.example.com"),
    ss("香港节点", "hk2.example.com"),
    ss("日本节点", "jp.example.com"),
  ];
  return {
    template: "standard",
    nodes,
  };
}

/**
 * 场景二：富配置。
 *
 * 覆盖：自定义分组（含停用组）、中转组、链式代理、自定义规则集、内置规则编辑、
 * 分组级高级配置、分组改名、分组排序、分组监听、用户自有基础 YAML（顶层
 * nameserver-policy 下沉到 dns 段）与 `global-client-fingerprint` 下发到 TLS 节点。
 */
export function richScenario(): GenerateOptions {
  const nodes: ParsedNode[] = [
    ss("日本中转", "relay.example.com"),
    ss("美国落地-1", "us1.example.com"),
    ss("美国落地-2", "us2.example.com"),
    ss("香港节点", "hk.example.com"),
    {
      name: "🤖 演示 Trojan",
      type: "trojan",
      server: "trojan.example.com",
      port: 443,
      password: "secret",
      tls: true,
      _sourceIds: [SOURCE_ID],
    } as ParsedNode,
  ];

  const customProxyGroups: CustomProxyGroup[] = [
    {
      id: "custom-1",
      name: "流媒体",
      emoji: "🎬",
      groupType: "url-test",
      advanced: {
        testUrl: "https://probe.example.com/stream",
        includeRegex: "香港|美国",
      },
    },
    { id: "custom-2", name: "备用出口", emoji: "🅱", groupType: "select" },
    { id: "custom-off", name: "停用分组", emoji: "🚫", groupType: "select", enabled: false },
  ];

  return {
    template: "standard",
    nodes,
    proxyProviders: {
      remote: {
        type: "http",
        url: "https://example.com/provider.yaml",
        path: "./remote.yaml",
      },
    },
    userConfig: {
      ruleMode: "clash-meta",
      testUrl: "https://probe.example.com/204",
      testInterval: 300,
      ruleProviderBaseUrl: "https://rules.example.com",
      steamViaProxy: true,
      steamDownloadViaProxy: false,
      listenerPorts: { 香港节点: 12001, "🤖 演示 Trojan": 12002 },
      customRules: [
        { id: "rule-1", type: "DOMAIN-SUFFIX", value: "example.org", target: "流媒体", noResolve: false },
        { id: "rule-2", type: "GEOSITE", value: "example", target: "DIRECT", noResolve: false },
      ],
      manualDomains: {
        direct: ["example.com", "*.example.net", "192.0.2.10"],
        proxy: ["198.51.100.0/24", "proxy.example.com"],
        reject: ["ads.example.com"],
      },
      manualProcessRules: ["example-process.exe"],
      ruleOrder: ["module:select", "custom-rule:rule-1", "module:cn"],
      dnsYaml: [
        "mixed-port: 7890",
        "allow-lan: true",
        "global-client-fingerprint: chrome",
        "unified-delay: true",
        "nameserver-policy:",
        "  '+.example.com': https://dns.example.com/dns-query",
        "  'geosite:cn': 223.5.5.5",
        "dns:",
        "  enable: true",
        "  ipv6: false",
        "  nameserver:",
        "    - https://dns.example.com/dns-query",
        "    - 1.1.1.1",
      ].join("\n"),
    },
    dialerProxyGroups: [
      {
        id: "dialer-1",
        name: "旧中转组",
        type: "select",
        relayNodes: ["日本中转", "不存在的节点"],
        targetNodes: ["香港节点", "美国落地-1"],
      },
    ],
    proxyChains: [
      {
        id: "chain-us",
        name: "🇺🇸 美国链",
        relayNodes: [chainRef(nodes, "日本中转")],
        landingNodes: [chainRef(nodes, "美国落地-1"), chainRef(nodes, "美国落地-2")],
        testUrl: "https://probe.example.com/chain",
      },
    ],
    customProxyGroups,
    customRuleSets: [
      {
        id: "ruleset-1",
        name: "流媒体规则",
        behavior: "domain",
        path: "https://rules.example.com/stream.mrs",
        target: "流媒体",
        noResolve: false,
      },
      {
        id: "ruleset-off",
        name: "停用组规则",
        behavior: "domain",
        path: "https://rules.example.com/off.mrs",
        target: "停用分组",
        noResolve: false,
      },
    ],
    proxyGroupAdvanced: {
      auto: { testUrl: "https://probe.example.com/auto", includeRegex: "香港|美国" },
      "custom-1": { excludeRegex: "中转" },
    },
    builtinRuleEdits: {
      "module:cn:geoip-cn": { enabled: false },
      "module:ad:ad-set": { target: "流媒体" },
    },
    proxyGroupNameOverrides: {
      select: "🚦 节点选择",
      auto: "🚀 自动选择",
      cn: "🇨🇳 国内直连",
    },
    proxyGroupOrder: ["module:select", "chain:chain-us", "custom:custom-1", "dialer:dialer-1"],
    groupListeners: [
      { id: "gl-1", target: { kind: "module", id: "auto" }, port: 7891 },
      { id: "gl-2", target: { kind: "custom", id: "custom-1" }, port: 7892, allowLan: true },
      { id: "gl-3", target: { kind: "dialer", id: "dialer-1" }, port: 7893 },
      { id: "gl-4", target: { kind: "custom", id: "custom-off" }, port: 7894 },
    ],
  };
}

/** fixture 文件名 → 输入 */
export const GOLDEN_CASES: ReadonlyArray<{ fixture: string; options: () => GenerateOptions }> = [
  { fixture: "standard-template.yaml", options: standardScenario },
  { fixture: "rich-config.yaml", options: richScenario },
];
