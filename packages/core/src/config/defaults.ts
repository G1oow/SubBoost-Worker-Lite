import { buildDnsSection, DEFAULT_DNS_MODE, normalizeDnsMode, type DnsMode } from "@subboost/core/generator/dns";
import { DEFAULT_RULE_PROVIDER_BASE_URL } from "@subboost/core/rules/metadata";
import { TEMPLATES } from "@subboost/core/templates";
import { SUBBOOST_TEMPLATE_CONFIG_SCHEMA } from "@subboost/core/templates/config-template";
import type { ClashConfig, TemplateType, UserConfig } from "@subboost/core/types/config";
import type { SubBoostTemplateConfig } from "@subboost/core/types/template-config";

export const DEFAULT_SUBBOOST_CONFIG = {
  autoSelectStrategy: "url-test",
  testUrl: "https://www.gstatic.com/generate_204",
  testInterval: 300,
  ruleProviderBaseUrl: DEFAULT_RULE_PROVIDER_BASE_URL,
  customRules: [],
  manualDomains: { direct: [], proxy: [], reject: [] } as const,
  manualProcessRules: [],
  steamViaProxy: true,
  steamDownloadViaProxy: false,
  ruleOrder: [],
  cnIpNoResolve: true,
  dnsMode: DEFAULT_DNS_MODE,
  ruleMode: DEFAULT_DNS_MODE,
  experimentalCnUseCnRuleSet: true,
  dnsYaml: "",
  mixedPort: 7897,
  allowLan: true,
} as const satisfies Omit<UserConfig, "enabledGroups" | "enabledRules">;

export function buildDefaultUserConfig(template: TemplateType): UserConfig {
  const templateConfig = TEMPLATES[template];
  return {
    enabledGroups: templateConfig.groups,
    enabledRules: templateConfig.rules,
    autoSelectStrategy: DEFAULT_SUBBOOST_CONFIG.autoSelectStrategy,
    testUrl: DEFAULT_SUBBOOST_CONFIG.testUrl,
    testInterval: DEFAULT_SUBBOOST_CONFIG.testInterval,
    ruleProviderBaseUrl: DEFAULT_SUBBOOST_CONFIG.ruleProviderBaseUrl,
    customRules: [...DEFAULT_SUBBOOST_CONFIG.customRules],
    manualDomains: {
      direct: [...DEFAULT_SUBBOOST_CONFIG.manualDomains.direct],
      proxy: [...DEFAULT_SUBBOOST_CONFIG.manualDomains.proxy],
      reject: [...DEFAULT_SUBBOOST_CONFIG.manualDomains.reject],
    },
    manualProcessRules: [...DEFAULT_SUBBOOST_CONFIG.manualProcessRules],
    steamViaProxy: DEFAULT_SUBBOOST_CONFIG.steamViaProxy,
    steamDownloadViaProxy: DEFAULT_SUBBOOST_CONFIG.steamDownloadViaProxy,
    ruleOrder: [...DEFAULT_SUBBOOST_CONFIG.ruleOrder],
    cnIpNoResolve: DEFAULT_SUBBOOST_CONFIG.cnIpNoResolve,
    dnsMode: DEFAULT_SUBBOOST_CONFIG.dnsMode,
    ruleMode: DEFAULT_SUBBOOST_CONFIG.ruleMode,
    experimentalCnUseCnRuleSet: DEFAULT_SUBBOOST_CONFIG.experimentalCnUseCnRuleSet,
    dnsYaml: DEFAULT_SUBBOOST_CONFIG.dnsYaml,
    mixedPort: DEFAULT_SUBBOOST_CONFIG.mixedPort,
    allowLan: DEFAULT_SUBBOOST_CONFIG.allowLan,
  };
}

export function buildDefaultBaseConfigPatch(options: {
  mixedPort?: number;
  allowLan?: boolean;
  /** 默认 generic：不输出 dns 段与 mihomo 专属基础段 */
  dnsMode?: DnsMode;
} = {}): ClashConfig {
  const ruleMode = normalizeDnsMode(options.dnsMode);
  const dnsSection = buildDnsSection(ruleMode);
  const clashMetaOnly = ruleMode === "clash-meta";
  return {
    "mixed-port": options.mixedPort ?? DEFAULT_SUBBOOST_CONFIG.mixedPort,
    "allow-lan": options.allowLan ?? DEFAULT_SUBBOOST_CONFIG.allowLan,
    mode: "rule",
    "log-level": "info",
    "unified-delay": true,
    "tcp-concurrent": true,
    // find-process-mode 与 geodata-* / geox-url 都是 mihomo 扩展字段，
    // 非 mihomo 内核会直接拒绝整份配置，所以只在 Clash 专用模式下输出
    ...(clashMetaOnly ? { "find-process-mode": "strict" } : {}),
    ...(dnsSection ? { dns: dnsSection } : {}),
    profile: {
      "store-selected": true,
      "store-fake-ip": false,
    },
    sniffer: {
      enable: true,
      "parse-pure-ip": true,
      sniff: {
        TLS: { ports: [443, 8443] },
        HTTP: { ports: [80, "8080-8880"], "override-destination": true },
        QUIC: { ports: [443, 8443] },
      },
    },
    ...(clashMetaOnly
      ? {
          "geodata-mode": true,
          "geo-auto-update": true,
          "geodata-loader": "standard",
          "geo-update-interval": 24,
          // 与内置规则同源：GEOSITE/GEOIP 走 meta-rules-dat 的 latest 数据
          "geox-url": {
            geoip: "https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip-lite.dat",
            geosite: "https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat",
            mmdb: "https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/country-lite.mmdb",
          },
        }
      : {}),
  };
}

export function buildDefaultSubBoostTemplateConfig(type: TemplateType): SubBoostTemplateConfig {
  const template = TEMPLATES[type];
  return {
    schema: SUBBOOST_TEMPLATE_CONFIG_SCHEMA,
    template: type,
    enabledProxyGroups: template.groups,
    hiddenProxyGroups: [],
    customProxyGroups: [],
    proxyGroupAdvanced: {},
    proxyGroupAdvancedModeEnabled: false,
    customRuleSets: [],
    builtinRuleEdits: {},
    customRules: [],
    manualDomains: { direct: [], proxy: [], reject: [] },
    manualProcessRules: [],
    steamViaProxy: true,
    steamDownloadViaProxy: false,
    ruleOrder: [],
    cnIpNoResolve: DEFAULT_SUBBOOST_CONFIG.cnIpNoResolve,
    dnsMode: DEFAULT_SUBBOOST_CONFIG.dnsMode,
    experimentalCnUseCnRuleSet: DEFAULT_SUBBOOST_CONFIG.experimentalCnUseCnRuleSet,
    dialerProxyGroups: [],
    proxyGroupNameOverrides: {},
    dnsYaml: DEFAULT_SUBBOOST_CONFIG.dnsYaml,
    mixedPort: DEFAULT_SUBBOOST_CONFIG.mixedPort,
    allowLan: DEFAULT_SUBBOOST_CONFIG.allowLan,
    testUrl: DEFAULT_SUBBOOST_CONFIG.testUrl,
    testInterval: DEFAULT_SUBBOOST_CONFIG.testInterval,
    ruleProviderBaseUrl: DEFAULT_SUBBOOST_CONFIG.ruleProviderBaseUrl,
  };
}

/**
 * 「高级 JSON」里展示的基础配置示例。
 *
 * 默认规则模式是 `generic`，示例也按通用内核能接受的最小集合写；
 * mihomo 专属段（find-process-mode、geodata-*、geox-url、dns）以注释形式给出，
 * 需要时把规则模式切到「Clash 专用」，或者自己取消注释。
 */
export const DEFAULT_BASE_CONFIG_YAML = `# 基础配置（通用规则模式）
mixed-port: ${DEFAULT_SUBBOOST_CONFIG.mixedPort}
allow-lan: ${DEFAULT_SUBBOOST_CONFIG.allowLan}
mode: rule
log-level: info
unified-delay: true
tcp-concurrent: true

# 配置文件管理
profile:
  store-selected: true
  store-fake-ip: false

# 域名/流量嗅探
sniffer:
  enable: true
  parse-pure-ip: true
  sniff:
    TLS: {ports: [443, 8443]}
    HTTP: {ports: [80, 8080-8880], override-destination: true}
    QUIC: {ports: [443, 8443]}

# 以下字段只有 Clash Meta / mihomo 系内核认识。规则模式选「Clash 专用」时会自动输出，
# 通用模式下留空以免其他内核拒绝整份配置。
# find-process-mode: strict
# geodata-mode: true
# geo-auto-update: true
# geodata-loader: standard
# geo-update-interval: 24
# geox-url:
#   geoip: https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip-lite.dat
#   geosite: https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat
#   mmdb: https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/country-lite.mmdb
# dns:
#   enable: true
#   enhanced-mode: fake-ip
#   respect-rules: true`;
