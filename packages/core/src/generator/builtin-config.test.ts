import { describe, expect, it } from "vitest";
import type { ParsedNode } from "@subboost/core/types/node";
import { generateClashConfig, generateClashYaml } from "./index";
import { DEFAULT_DNS_CONFIG } from "./dns";
import { isBuiltinRuleKey } from "./rules";

function ssNode(name: string): ParsedNode {
  return {
    name,
    type: "ss",
    server: "ss.example.com",
    port: 8388,
    cipher: "aes-128-gcm",
    password: "secret",
  } as ParsedNode;
}

function buildConfig() {
  return generateClashConfig({
    nodes: [ssNode("Node A"), ssNode("Node B")],
    userConfig: {
      enabledGroups: ["auto", "select", "cn", "ad", "steam"],
      customRules: [],
    },
  });
}

describe("内置配置：分组与规则", () => {
  it("只生成脚本里的 5 个分组，成员表写死", () => {
    const config = buildConfig();
    const groups = (config["proxy-groups"] ?? []) as Array<{ name: string; type: string; proxies: string[] }>;

    expect(groups.map((group) => group.name)).toEqual([
      "节点选择",
      "默认分流",
      "国内直连",
      "广告拦截",
      "Steam 代理",
    ]);
    expect(groups.every((group) => group.type === "select")).toBe(true);
    expect(groups[0].proxies).toEqual(["Node A", "Node B"]);
    expect(groups[1].proxies).toEqual(["节点选择", "DIRECT"]);
    expect(groups[2].proxies).toEqual(["DIRECT"]);
    expect(groups[3].proxies).toEqual(["REJECT"]);
    expect(groups[4].proxies).toEqual(["节点选择", "默认分流", "DIRECT"]);
  });

  it("规则集只剩广告域名集合一个 provider（Clash 专用模式）", () => {
    // rule-providers 只在 Clash 专用模式输出，通用模式整段为空
    const config = generateClashConfig({
      nodes: [ssNode("Node A"), ssNode("Node B")],
      userConfig: {
        enabledGroups: ["auto", "select", "cn", "ad", "steam"],
        customRules: [],
        ruleMode: "clash-meta",
      },
    });
    const providers = (config["rule-providers"] ?? {}) as Record<string, Record<string, unknown>>;

    expect(providers["广告集合_rules"]).toMatchObject({
      type: "http",
      behavior: "domain",
      url: expect.stringContaining("AdvertisingLite_Domain_For_Clash.txt"),
    });
    expect(providers["广告集合_rules"]).not.toHaveProperty("format");
  });

  it("默认通用模式：不输出 mihomo 专属规则与 dns 段", () => {
    const yaml = generateClashYaml({
      nodes: [ssNode("Node A")],
      userConfig: { customRules: [] },
    });

    // 通用规则：本地回环与域名规则保留
    expect(yaml).toContain("- IP-CIDR,127.0.0.0/8,DIRECT,no-resolve");
    expect(yaml).toContain("- DOMAIN-SUFFIX,steamcommunity.com,Steam 代理");
    expect(yaml).toContain("- MATCH,默认分流");
    expect(yaml).toContain("tcp-concurrent: true");
    // 进程 / GEOSITE / RULE-SET 是 mihomo 扩展，通用模式下整段跳过
    expect(yaml).not.toContain("PROCESS-NAME");
    expect(yaml).not.toContain("PROCESS-PATH-REGEX");
    expect(yaml).not.toContain("GEOSITE");
    expect(yaml).not.toContain("GEOIP");
    expect(yaml).not.toContain("RULE-SET");
    // 整段 dns 不输出，交给内核自己的默认 DNS
    expect(yaml).not.toMatch(/^dns:/mu);
    expect(yaml).not.toContain("respect-rules");
    expect(yaml).not.toContain("198.18.0.1/16");
  });

  it("clash-meta 模式输出完整 mihomo 规则与防泄露 DNS", () => {
    const yaml = generateClashYaml({
      nodes: [ssNode("Node A")],
      userConfig: { customRules: [], ruleMode: "clash-meta" },
    });

    expect(yaml).toContain("- PROCESS-NAME,steam.exe,Steam 代理");
    expect(yaml).toContain("- RULE-SET,广告集合_rules,广告拦截");
    expect(yaml).toContain("- GEOSITE,geolocation-!cn,节点选择");
    expect(yaml).toMatch(/^dns:/mu);
    expect(yaml).toContain("respect-rules: true");
    expect(yaml).toContain("198.18.0.1/16");
    expect(yaml).toContain("enhanced-mode: fake-ip");
    // mihomo 专属基础段与规则集 provider 只在专用模式出现
    expect(yaml).toContain("find-process-mode: strict");
    expect(yaml).toContain("geodata-mode: true");
    expect(yaml).toContain("rule-providers:");
  });

  it("通用模式不输出 rule-providers 与 mihomo 专属基础段", () => {
    const config = generateClashConfig({
      nodes: [ssNode("Node A")],
      userConfig: {
        customRules: [],
        customRuleSets: [
          {
            id: "example-set",
            name: "示例规则集",
            behavior: "domain",
            path: "geosite/example.mrs",
            target: "DIRECT",
          },
        ],
      },
    });

    expect(Object.keys((config["rule-providers"] ?? {}) as Record<string, unknown>)).toEqual([]);
    expect((config.rules ?? []) as string[]).not.toContain("RULE-SET,example-set,DIRECT");
    expect(config["find-process-mode"]).toBeUndefined();
    expect(config["geodata-mode"]).toBeUndefined();
    expect(config["geox-url"]).toBeUndefined();
    expect(config.dns).toBeUndefined();
  });

  it("通用模式跳过只有 mihomo 认识的自定义规则，配置本身保留", () => {
    const userConfig = {
      customRules: [
        { id: "keep", type: "DOMAIN-SUFFIX", value: "keep.example.com", target: "DIRECT" },
        { id: "geo", type: "GEOSITE", value: "cn", target: "DIRECT" },
        { id: "geoip", type: "GEOIP", value: "CN", target: "DIRECT" },
        { id: "proc", type: "PROCESS-NAME", value: "curl", target: "DIRECT" },
      ],
    };
    const genericRules = (generateClashConfig({
      nodes: [ssNode("Node A")],
      userConfig,
    }).rules ?? []) as string[];
    expect(genericRules).toContain("DOMAIN-SUFFIX,keep.example.com,DIRECT");
    expect(genericRules.some((rule) => rule.startsWith("GEOSITE,"))).toBe(false);
    expect(genericRules.some((rule) => rule.startsWith("GEOIP,"))).toBe(false);
    expect(genericRules.some((rule) => rule.startsWith("PROCESS-NAME,"))).toBe(false);

    // 切到 Clash 专用后同一条配置完整恢复
    const clashRules = (generateClashConfig({
      nodes: [ssNode("Node A")],
      userConfig: { ...userConfig, ruleMode: "clash-meta" },
    }).rules ?? []) as string[];
    expect(clashRules).toContain("GEOSITE,cn,DIRECT");
    expect(clashRules).toContain("GEOIP,CN,DIRECT");
    expect(clashRules).toContain("PROCESS-NAME,curl,DIRECT");
  });

  it("只写旧 dnsMode 的历史配置仍按 clash-meta 生成", () => {
    const yaml = generateClashYaml({
      nodes: [ssNode("Node A")],
      userConfig: { customRules: [], dnsMode: "clash-meta" },
    });

    expect(yaml).toMatch(/^dns:/mu);
    expect(yaml).toContain("- PROCESS-NAME,steam.exe,Steam 代理");
  });

  it("默认 DNS 常量本身仍是内置防泄露配置", () => {
    expect(DEFAULT_DNS_CONFIG["default-nameserver"]).toEqual(["223.5.5.5", "119.29.29.29"]);
    expect(DEFAULT_DNS_CONFIG.nameserver).toEqual([
      "https://1.1.1.1/dns-query#disable-ipv6=true",
      "https://8.8.8.8/dns-query#disable-ipv6=true",
    ]);
    expect(DEFAULT_DNS_CONFIG["nameserver-policy"]).toHaveProperty("geosite:private,cn,geolocation-cn");
    expect(DEFAULT_DNS_CONFIG["respect-rules"]).toBe(true);
    expect(DEFAULT_DNS_CONFIG["fake-ip-filter"]).toContain("+.msftconnecttest.com");
    expect(DEFAULT_DNS_CONFIG).not.toHaveProperty("fallback");
  });
});

/** 默认按 clash-meta 生成：这一组用例断言的是 mihomo 完整规则（含进程与 RULE-SET） */
function rulesOf(userConfig: Record<string, unknown>): string[] {
  const config = generateClashConfig({
    nodes: [ssNode("Node A")],
    userConfig: { customRules: [], ruleMode: "clash-meta", ...userConfig },
  });
  return (config.rules ?? []) as string[];
}

describe("手动域名 / 进程规则 / Steam 开关", () => {
  it("三份手动域名清单生成在广告规则集之前，目标各自对应", () => {
    const rules = rulesOf({
      manualDomains: {
        direct: ["*.cdn.example.com", "https://example.net/path", "192.0.2.10"],
        proxy: ["api.example.org"],
        reject: ["ads.example.net"],
      },
    });
    const adIndex = rules.indexOf("RULE-SET,广告集合_rules,广告拦截");
    expect(rules.slice(adIndex - 5, adIndex)).toEqual([
      "DOMAIN-SUFFIX,cdn.example.com,国内直连",
      "DOMAIN-SUFFIX,api.example.org,节点选择",
      "DOMAIN-SUFFIX,ads.example.net,广告拦截",
      "DOMAIN-SUFFIX,example.net,国内直连",
      "IP-CIDR,192.0.2.10/32,国内直连,no-resolve",
    ]);
  });

  it("手动进程规则排在域名规则之前，目标固定 DIRECT", () => {
    const rules = rulesOf({
      manualProcessRules: ["curl", "PROCESS-PATH-REGEX,(?i)leigod,DIRECT"],
      manualDomains: { direct: ["example.net"], proxy: [], reject: [] },
    });
    const processIndex = rules.indexOf("PROCESS-NAME,curl,DIRECT");
    const domainIndex = rules.indexOf("DOMAIN-SUFFIX,example.net,国内直连");
    expect(processIndex).toBeGreaterThanOrEqual(0);
    expect(processIndex).toBeLessThan(domainIndex);
    expect(rules).toContain("PROCESS-PATH-REGEX,(?i)leigod,DIRECT");
  });

  it("关掉 Steam 走代理后，Steam 规则全部回到 DIRECT", () => {
    const rules = rulesOf({ steamViaProxy: false });
    expect(rules).toContain("PROCESS-NAME,steam.exe,DIRECT");
    expect(rules).toContain("DOMAIN-SUFFIX,steamcommunity.com,DIRECT");
    expect(rules).toContain("GEOSITE,steam,DIRECT");
    expect(rules).not.toContain("DOMAIN-SUFFIX,steamcommunity.com,Steam 代理");
  });

  it("打开下载 CDN 走代理后，只有 CDN 规则改到 Steam 代理", () => {
    const rules = rulesOf({ steamDownloadViaProxy: true });
    expect(rules).toContain("DOMAIN,steamcdn-a.akamaihd.net,Steam 代理");
    expect(rules).toContain("DOMAIN-SUFFIX,st.dl.bscstorage.net,Steam 代理");
    expect(rules).toContain("DOMAIN-SUFFIX,steamcommunity.com,Steam 代理");
  });

  it("默认仍是 Steam 走代理、CDN 直连", () => {
    const rules = rulesOf({});
    expect(rules).toContain("PROCESS-NAME,steam.exe,Steam 代理");
    expect(rules).toContain("DOMAIN,steamcdn-a.akamaihd.net,DIRECT");
  });
});


describe("高级设置与内置规则键的边界分支", () => {
  it("只改类型不给策略时，负载均衡走默认策略", () => {
    const config = generateClashConfig({
      nodes: [ssNode("Node A"), ssNode("Node B")],
      userConfig: { customRules: [] },
      proxyGroupAdvanced: { cn: { groupType: "load-balance" } },
    });
    const groups = (config["proxy-groups"] ?? []) as Array<{ name: string; type?: string; strategy?: string }>;

    expect(groups.find((group) => group.name === "国内直连")).toMatchObject({
      type: "load-balance",
      strategy: "consistent-hashing",
    });
  });

  it("内置规则键判断覆盖普通键、GEO 兜底键与未知键", () => {
    expect(isBuiltinRuleKey("module:cn:geo-cn")).toBe(true);
    expect(isBuiltinRuleKey("module:auto:geo-non-cn")).toBe(true);
    expect(isBuiltinRuleKey("module:cn:missing")).toBe(false);
  });
});
