import type { ManualDomains } from "@subboost/core/rules/manual-domains";
import type {
  BuiltinRuleEdits,
  CustomProxyGroup,
  CustomRule,
  CustomRuleSet,
  LoadBalanceStrategy,
  ProxyChain,
  ProxyGroupAdvancedConfig,
  ProxyGroupGroupType,
  TemplateType,
  DnsMode,
  RuleMode,
} from "./config";

// 中转代理组（使用 dialer-proxy 语法）
export interface DialerProxyGroup {
  id: string;
  enabled?: boolean; // 默认启用；停用后不会写入配置
  name: string; // 组名，如 "美国中转"
  relayNodes: string[]; // 用于中转的节点名称列表
  type: ProxyGroupGroupType; // 组类型
  strategy?: LoadBalanceStrategy; // 负载均衡策略，仅 type=load-balance 时生效
  testUrl?: string;
  targetNodes: string[]; // 使用此中转的落地节点名称列表
}

export type SubBoostTemplateConfig = {
  schema?: "subboost-template-config/v1";
  template: TemplateType;
  enabledProxyGroups: string[];
  hiddenProxyGroups?: string[];
  customProxyGroups: CustomProxyGroup[];
  proxyGroupAdvanced?: Record<string, ProxyGroupAdvancedConfig>;
  proxyGroupAdvancedModeEnabled?: boolean;
  customRuleSets: CustomRuleSet[];
  builtinRuleEdits?: BuiltinRuleEdits;
  customRules: CustomRule[];
  manualDomains?: ManualDomains;
  manualProcessRules?: string[];
  steamViaProxy?: boolean;
  steamDownloadViaProxy?: boolean;
  ruleOrder?: string[];
  cnIpNoResolve?: boolean;
  /** 规则与 DNS 整体模式，缺省按 generic（跨内核通用） */
  ruleMode?: RuleMode;
  dnsMode?: DnsMode;
  experimentalCnUseCnRuleSet?: boolean;
  dialerProxyGroups: DialerProxyGroup[];
  /** 链式代理（严格两跳）：旧 dialerProxyGroups 继续生效，这里只描述新写法 */
  proxyChains?: ProxyChain[];
  proxyGroupNameOverrides?: Record<string, string>;
  dnsYaml: string;
  mixedPort: number;
  allowLan: boolean;
  testUrl: string;
  testInterval: number;
  ruleProviderBaseUrl: string;
};
