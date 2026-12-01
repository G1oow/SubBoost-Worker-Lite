import { describe, expect, it } from "vitest";
import { buildDefaultUserConfig } from "@subboost/core/config/defaults";
import {
  CONFIG_FIELD_SPECS,
  MAX_DNS_YAML_LENGTH,
  validateConfigInput,
} from "@subboost/core/config/validate";

/** 覆盖 UserConfig 之外的扩展键：模板、链、节点顺序、监听绑定都不在 UserConfig 里 */
function extendedConfig(): Record<string, unknown> {
  return {
    ...(buildDefaultUserConfig("standard") as unknown as Record<string, unknown>),
    template: "standard",
    proxyChains: [{ id: "chain-us", name: "美国链" }],
    customProxyGroups: [{ id: "cg", name: "自定义" }],
    customRuleSets: [],
    builtinRuleEdits: {},
    proxyGroupAdvanced: {},
    proxyGroupAdvancedModeEnabled: false,
    proxyGroupNameOverrides: { auto: "自动" },
    proxyGroupOrder: ["module:auto"],
    groupListeners: [],
    dialerProxyGroups: [],
    nodeOrder: ["key-1"],
    nodeNameFilter: { include: [] },
  };
}

describe("validateConfigInput", () => {
  it("接受默认配置", () => {
    const result = validateConfigInput(buildDefaultUserConfig("standard"));
    expect(result.ok).toBe(true);
  });

  it("接受带扩展键的完整配置", () => {
    const config = extendedConfig();
    const result = validateConfigInput(config);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toBe(config);
  });

  it("接受只写了一部分字段的配置", () => {
    const result = validateConfigInput({ mixedPort: 7897 });
    expect(result.ok).toBe(true);
  });

  it("保留未知键，不因前向兼容字段报错", () => {
    const result = validateConfigInput({ mixedPort: 7897, futureField: { anything: true } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.futureField).toEqual({ anything: true });
  });

  it("拒绝非对象 body", () => {
    for (const input of [null, undefined, 1, "config", ["config"]]) {
      const result = validateConfigInput(input);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.issues[0]).toEqual({ path: "", message: "配置必须是 JSON 对象" });
    }
  });

  it("指出类型不对的字段", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ mixedPort: "7897" }, "mixedPort 必须是数字"],
      [{ mixedPort: 70000 }, "mixedPort 不能大于 65535"],
      [{ mixedPort: 7897.5 }, "mixedPort 必须是整数"],
      [{ testInterval: 0 }, "testInterval 不能小于 1"],
      [{ enabledGroups: ["auto", 1] }, "enabledGroups 必须是字符串数组"],
      [{ allowLan: "false" }, "allowLan 必须是布尔值"],
      [{ ruleMode: "meta" }, "ruleMode 必须是 generic / clash-meta 之一"],
      [{ template: "big" }, "template 必须是 minimal / standard / full 之一"],
      [{ customRules: {} }, "customRules 必须是数组"],
      [{ manualDomains: [] }, "manualDomains 必须是对象"],
      [{ listenerPorts: { a: "7897" } }, "listenerPorts 必须是「字符串 → 数字」的对象"],
      [{ proxyGroupNameOverrides: { auto: 1 } }, "proxyGroupNameOverrides 必须是「字符串 → 字符串」的对象"],
      [{ dnsYaml: "x".repeat(MAX_DNS_YAML_LENGTH + 1) }, "dnsYaml 长度不能超过 262144 个字符"],
    ];
    for (const [input, expected] of cases) {
      const result = validateConfigInput(input);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.issues.map((item) => `${item.path} ${item.message}`)).toContain(expected);
    }
  });

  it("最多报 6 条问题", () => {
    const result = validateConfigInput({
      mixedPort: "x",
      allowLan: "x",
      testUrl: 1,
      testInterval: "x",
      ruleMode: "x",
      dnsMode: "x",
      dnsYaml: 1,
      template: "x",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(6);
  });

  it("已登记的字段覆盖默认配置里的每一个键", () => {
    const defaults = buildDefaultUserConfig("standard") as unknown as Record<string, unknown>;
    const missing = Object.keys(defaults).filter((key) => !(key in CONFIG_FIELD_SPECS));
    expect(missing).toEqual([]);
  });
});
