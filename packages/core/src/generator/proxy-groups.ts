/**
 * 分流代理组生成器
 * 合并代理组和分流规则为统一的"分流代理组"概念
 */

import type { ParsedNode } from "@subboost/core/types/node";
import { DEFAULT_LOAD_BALANCE_STRATEGY } from "@subboost/core/types/config";
import type {
  BuiltinRuleEdits,
  CustomProxyGroup,
  CustomRuleSet,
  LoadBalanceStrategy,
  ProxyGroup,
  ProxyGroupAdvancedConfig,
  ProxyGroupGroupType,
  RuleMode,
  RuleProvider,
} from "@subboost/core/types/config";
import { resolveProxyGroupMembers } from "@subboost/core/proxy-group-advanced";
import { isSubscriptionInfoNodeName } from "@subboost/core/subscription/info-node-name";
import type { ChainGroupRef } from "@subboost/core/proxy-group-targets";

import {
  BUILTIN_RULE_KEYS,
  BUILTIN_RULE_PROVIDER_ID,
  BUILTIN_RULE_PROVIDER_URL,
  PROXY_GROUP_MODULES,
  type ProxyGroupModule,
  type ProxyGroupModuleMember,
  type ProxyGroupRule,
} from "./proxy-group-modules";
import { generateRules, resolveModuleName, resolveModuleNameFromModule } from "./rules";
import { buildRuleSetUrlFromPath } from "@subboost/core/rules/rule-model";
import { buildTypedProxyGroup } from "./proxy-group-type";

export { BUILTIN_RULE_KEYS, PROXY_GROUP_MODULES };
export type { ProxyGroupModule, ProxyGroupRule };
export { generateRules };

/**
 * 分类信息
 */
export const CATEGORY_INFO: Record<string, { name: string; order: number }> = {
  core: { name: "核心组", order: 0 },
  service: { name: "常用服务", order: 1 },
  social: { name: "社交通讯", order: 2 },
  media: { name: "流媒体", order: 3 },
  game: { name: "游戏平台", order: 4 },
  tech: { name: "技术服务", order: 5 },
  finance: { name: "金融服务", order: 6 },
  other: { name: "其他", order: 7 },
  custom: { name: "自定义分组", order: 8 },
};

export interface ProxyGroupGenerateOptions {
  nodes: ParsedNode[];
  proxyProviderNames?: string[];
  enabledModules: string[];
  ruleProviderBaseUrl: string;
  testUrl: string;
  testInterval: number;
  customProxyGroups?: CustomProxyGroup[];
  customRuleSets?: CustomRuleSet[];
  proxyGroupAdvanced?: Record<string, ProxyGroupAdvancedConfig>;
  builtinRuleEdits?: BuiltinRuleEdits;
  proxyGroupNameOverrides?: Record<string, string>;
  ruleOrder?: string[];
  /** 链式代理：出口组名与其落地节点（成员收敛用） */
  chainMemberPlan?: ChainMemberPlan;
  /** 启用的链：成员引用时把 chain:<id> 认成出口组名 */
  chainGroups?: ChainGroupRef[];
  /** 生成模式：通用模式不输出 rule-providers（RULE-SET 只有 mihomo 支持） */
  ruleMode?: RuleMode;
}

/** @deprecated Use `ProxyGroupGenerateOptions`; retained for 2.x source compatibility. */
export type GenerateOptions = ProxyGroupGenerateOptions;

/** 链式代理的成员收敛计划：落地节点退出各组的成员列表，出口组顶替它的坑位 */
export type ChainMemberPlan = {
  exitGroups: Array<{ id: string; name: string; landingNodes: string[] }>;
};

export { isSubscriptionInfoNodeName };

function getEnabledCustomProxyGroups(customProxyGroups: CustomProxyGroup[]): CustomProxyGroup[] {
  return customProxyGroups.filter((group) => group && group.enabled !== false);
}

function usesFilteredNodeMembers(group: CustomProxyGroup): boolean {
  return group.memberSource === "filtered-nodes";
}

function isIncludedInGroupMembers(group: CustomProxyGroup): boolean {
  return group.includeInGroupMembers === true;
}

function customTargetIsDisabled(
  target: CustomRuleSet["target"],
  customProxyGroups: CustomProxyGroup[]
): boolean {
  const disabled = customProxyGroups.filter((group) => group && group.enabled === false);
  if (disabled.length === 0) return false;
  if (typeof target === "object" && target?.kind === "custom") {
    return disabled.some((group) => group.id === target.id);
  }
  if (typeof target === "string") {
    const name = target.trim();
    return Boolean(name) && disabled.some((group) => group.name.trim() === name);
  }
  return false;
}

/**
 * 代理组显示顺序（在 Clash 客户端中的排列顺序），与脚本里的分组顺序一致：
 * 节点选择 → 默认分流 → 国内直连 → 广告拦截 → Steam 代理
 */
const PROXY_GROUP_ORDER: string[] = ["auto", "select", "cn", "ad", "steam"];

/**
 * 生成代理组配置
 */
export function generateProxyGroups(options: ProxyGroupGenerateOptions): ProxyGroup[] {
  const {
    nodes,
    proxyProviderNames = [],
    enabledModules,
    testUrl,
    testInterval,
    customProxyGroups = [],
    proxyGroupAdvanced = {},
    proxyGroupNameOverrides,
  } = options;
  const activeCustomProxyGroups = getEnabledCustomProxyGroups(customProxyGroups);
  const providerUse = proxyProviderNames.length > 0 ? { use: proxyProviderNames } : {};
  const nodeNames = nodes.map((n) => n.name);
  // 业务组/测速组需要过滤掉“信息节点”，仅在 🚀 节点选择 中保留显示
  const filteredNodeNames = nodeNames.filter((n) => !isSubscriptionInfoNodeName(n));

  // 链式代理：落地节点退出所有组的成员列表，出口组顶替它原来的坑位（解析见 subscription/chain-nodes）
  const chainMemberPlan = options.chainMemberPlan ?? { exitGroups: [] };
  const chainLandingToExit = new Map<string, string>();
  for (const group of chainMemberPlan.exitGroups) {
    for (const nodeName of group.landingNodes) {
      if (!chainLandingToExit.has(nodeName)) chainLandingToExit.set(nodeName, group.name);
    }
  }
  const chainAwareNames = (names: string[]): string[] => {
    if (chainLandingToExit.size === 0) return names;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      const next = chainLandingToExit.get(name) ?? name;
      if (seen.has(next)) continue;
      seen.add(next);
      out.push(next);
    }
    return out;
  };
  /** 只含节点：⚡ 节点选择这类测速组不能把出口组当成员，否则「自动」变成手选 */
  const nodeOnlyNames = filteredNodeNames.filter((name) => !chainLandingToExit.has(name));
  /** 链感知的成员列表：落地节点被原地替换成出口组名。信息节点已在上面的 filteredNodeNames 里被剔除 */
  const memberNames = chainAwareNames(filteredNodeNames);
  /**
   * 🚀 节点选择 用的全量列表（含信息节点）。
   *
   * 信息节点是 `direct` 类型、只承载文本（「剩余流量：…」/「当前订阅暂无绑定源」），
   * 不能让它们参与测速与业务分流，但**必须**出现在某个组里：mihomo 只把组内成员
   * 暴露给用户，不在任何组里的 proxies 条目只在 API 的 GLOBAL 里可见，客户端节点
   * 列表看不到。所以业务组用 filteredNodeNames，这个组用全量。
   */
  const allMemberNames = chainAwareNames(nodeNames);
  const groups: ProxyGroup[] = [];
  const processedModules = new Set<string>();
  const leadingCustomProxyGroups = activeCustomProxyGroups.filter(usesFilteredNodeMembers);
  const inlineCustomProxyGroups = activeCustomProxyGroups.filter((group) => !usesFilteredNodeMembers(group));

  const enabledSet = new Set(enabledModules);
  // 默认顺序（影响 Clash 初始选中项）：默认分流 → 节点选择 → DIRECT → REJECT → 其它节点
  // - 大多数业务组默认指向“🚀 节点选择”，便于用户只改一次全局生效
  // - “默认分流”组本身会默认选择“节点选择”（见下方）
  const enabledModuleTarget = (moduleId: string) =>
    enabledSet.has(moduleId) ? resolveModuleName(moduleId, proxyGroupNameOverrides) : null;

  const moduleNames = Object.fromEntries(
    PROXY_GROUP_MODULES.map((module) => [
      module.id,
      resolveModuleNameFromModule(module, proxyGroupNameOverrides),
    ])
  );
  const customGroupNames = activeCustomProxyGroups
    .filter(isIncludedInGroupMembers)
    .map((group) => (typeof group.name === "string" ? group.name.trim() : ""))
    .filter(Boolean);
  const policyTargets = (...targets: unknown[]) => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const target of targets) {
      if (typeof target !== "string" || !target || seen.has(target)) continue;
      seen.add(target);
      out.push(target);
    }
    return out;
  };
  const fallbackTargets = (...targets: unknown[]) => policyTargets(...targets, "DIRECT", "REJECT");
  /**
   * 内置分组的固定成员表 → 组名列表（节点全集按链感知替换）。
   *
   * `{ nodes: true }` 展开成节点全集时按模块分流：只有 `auto`（🚀 节点选择）用含信息
   * 节点的全量列表，其它组（测速组、业务组）继续用过滤后的列表。
   */
  const resolveModuleMemberNames = (
    members: ProxyGroupModuleMember[],
    moduleId: string
  ): string[] => {
    const nodeMemberNames = moduleId === "auto" ? allMemberNames : memberNames;
    const out: string[] = [];
    for (const member of members) {
      if (typeof member === "string") {
        out.push(member);
      } else if ("nodes" in member && member.nodes) {
        out.push(...nodeMemberNames);
      } else if ("module" in member) {
        const name = moduleNames[member.module];
        if (name) out.push(name);
      }
    }
    return policyTargets(...out);
  };
  const selectTarget = enabledModuleTarget("select");
  const autoTarget = enabledModuleTarget("auto");
  const moduleBaseProxies = selectTarget
    ? fallbackTargets(
        selectTarget,
        autoTarget,
        "DIRECT",
        "REJECT",
        ...customGroupNames,
        ...memberNames
      )
    : fallbackTargets(
        autoTarget,
        ...customGroupNames,
        ...memberNames,
        "DIRECT",
        "REJECT"
      );
  const customBaseProxies = fallbackTargets("DIRECT", "REJECT", ...memberNames);
  const availableMemberProxyNames = fallbackTargets(
    "DIRECT",
    "REJECT",
    autoTarget,
    selectTarget,
    ...memberNames,
    ...PROXY_GROUP_MODULES.filter((module) => enabledSet.has(module.id)).map((module) => moduleNames[module.id]),
    ...customGroupNames,
  );

  const resolveGroupProxyNames = (
    defaultProxyNames: string[],
    advanced: ProxyGroupAdvancedConfig | undefined,
    self: { kind: "module" | "custom"; id: string; name: string }
  ) =>
    resolveProxyGroupMembers({
      defaultProxyNames,
      availableProxyNames: availableMemberProxyNames,
      nodes,
      moduleNames,
      customProxyGroups: activeCustomProxyGroups,
      chainGroups: options.chainGroups ?? [],
      advanced,
      self,
    }).proxyNames;
  const createGeneratedProxyGroup = (
    name: string,
    groupType: ProxyGroupGroupType,
    proxies: string[],
    strategy?: LoadBalanceStrategy,
    extraFields: Record<string, unknown> = providerUse,
    groupTestUrl?: string,
  ): ProxyGroup =>
    buildTypedProxyGroup({
      name,
      groupType,
      proxies,
      testUrl: groupType === "url-test" ? groupTestUrl || testUrl : testUrl,
      testInterval,
      strategy,
      extraFields,
      urlTestLazy: false,
    });

  // 辅助函数：生成单个代理组
  const generateGroup = (module: ProxyGroupModule) => {
    const moduleName = resolveModuleNameFromModule(module, proxyGroupNameOverrides);
    const advanced = proxyGroupAdvanced[module.id];
    // 内置分组默认用固定成员表；高级设置里显式改成测速/负载均衡类型时仍按类型生成
    if (module.members && (!advanced?.groupType || advanced.groupType === "select")) {
      groups.push({
        name: moduleName,
        type: "select",
        proxies: resolveGroupProxyNames(
          resolveModuleMemberNames(module.members, module.id).filter((target) => target !== moduleName),
          advanced,
          { kind: "module", id: module.id, name: moduleName }
        ),
        ...providerUse,
      });
      return;
    }
    const groupType: ProxyGroupGroupType = advanced?.groupType ?? module.groupType;
    switch (groupType) {
      // select 类型已在上面按固定成员表处理（members），这里只处理高级设置改成的测速/负载均衡类型
      case "url-test":
          groups.push(createGeneratedProxyGroup(
            moduleName,
            groupType,
            resolveGroupProxyNames(nodeOnlyNames, advanced, {
              kind: "module",
              id: module.id,
              name: moduleName,
            }),
            undefined, providerUse, advanced?.testUrl,
          ));
        break;

      case "fallback":
        groups.push(createGeneratedProxyGroup(
          moduleName,
          groupType,
          resolveGroupProxyNames(nodeOnlyNames, advanced, {
            kind: "module",
            id: module.id,
            name: moduleName,
          }),
        ));
        break;

      case "load-balance":
        groups.push(createGeneratedProxyGroup(
          moduleName,
          groupType,
          resolveGroupProxyNames(nodeOnlyNames, advanced, {
            kind: "module",
            id: module.id,
            name: moduleName,
          }),
          advanced?.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY,
        ));
        break;

      case "reject-first":
        {
          const defaultProxies = fallbackTargets("REJECT", "DIRECT", selectTarget).filter((target) => target !== moduleName);
          groups.push({
            name: moduleName,
            type: "select",
            proxies: resolveGroupProxyNames(defaultProxies, advanced, {
              kind: "module",
              id: module.id,
              name: moduleName,
            }),
            ...providerUse,
          });
        }
        break;

      case "direct-first":
        {
          const defaultProxies = fallbackTargets(
            "DIRECT",
            "REJECT",
            ...customGroupNames,
            selectTarget,
            autoTarget,
            ...memberNames
          ).filter((target) => target !== moduleName);
          groups.push({
            name: moduleName,
            type: "select",
            // 私有网络/国内服务：默认 DIRECT，但也提供自动选择
            proxies: resolveGroupProxyNames(defaultProxies, advanced, {
              kind: "module",
              id: module.id,
              name: moduleName,
            }),
            ...providerUse,
          });
        }
        break;
    }
  };

  const createCustomProxyGroup = (customGroup: CustomProxyGroup): ProxyGroup => {
    const resolveCustom = (defaultProxyNames: string[]) =>
      resolveGroupProxyNames(defaultProxyNames, customGroup.advanced, {
        kind: "custom",
        id: customGroup.id,
        name: customGroup.name,
      });

    if (usesFilteredNodeMembers(customGroup)) {
      if (customGroup.groupType === "url-test" || customGroup.groupType === "fallback") {
        return createGeneratedProxyGroup(customGroup.name, customGroup.groupType, resolveCustom(nodeOnlyNames), undefined, {}, customGroup.advanced?.testUrl);
      }
      if (customGroup.groupType === "load-balance") {
        return createGeneratedProxyGroup(
          customGroup.name,
          customGroup.groupType,
          resolveCustom(nodeOnlyNames),
          customGroup.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY,
          {}
        );
      }
      return {
        name: customGroup.name,
        type: "select",
        proxies: customGroup.groupType === "reject-first"
          ? resolveCustom(["REJECT", "DIRECT", ...memberNames])
          : resolveCustom(["DIRECT", "REJECT", ...memberNames]),
      };
    }
    if (customGroup.groupType === "url-test") {
      return createGeneratedProxyGroup(customGroup.name, customGroup.groupType, resolveCustom(nodeOnlyNames), undefined, providerUse, customGroup.advanced?.testUrl);
    }
    if (customGroup.groupType === "fallback") {
      return createGeneratedProxyGroup(customGroup.name, customGroup.groupType, resolveCustom(nodeOnlyNames));
    }
    if (customGroup.groupType === "load-balance") {
      return createGeneratedProxyGroup(
        customGroup.name,
        customGroup.groupType,
        resolveCustom(nodeOnlyNames),
        customGroup.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY
      );
    }
    if (customGroup.groupType === "direct-first") {
      return {
        name: customGroup.name,
        type: "select",
        proxies: resolveCustom(
          fallbackTargets("DIRECT", "REJECT", ...memberNames).filter(
            (target) => target !== customGroup.name
          )
        ),
        ...providerUse,
      };
    }
    if (customGroup.groupType === "reject-first") {
      return {
        name: customGroup.name,
        type: "select",
        proxies: resolveCustom(
          fallbackTargets("REJECT", "DIRECT", ...memberNames).filter(
            (target) => target !== customGroup.name
          )
        ),
        ...providerUse,
      };
    }
    return {
      name: customGroup.name,
      type: "select",
      proxies: resolveCustom(customBaseProxies.filter((target) => target !== customGroup.name)),
      ...providerUse,
    };
  };

  for (const customGroup of leadingCustomProxyGroups) {
    groups.push(createCustomProxyGroup(customGroup));
  }

  // 按 PROXY_GROUP_ORDER 顺序生成内置分组
  for (const moduleId of PROXY_GROUP_ORDER) {
    if (!enabledSet.has(moduleId)) continue;
    const proxyModule = PROXY_GROUP_MODULES.find((m) => m.id === moduleId);
    if (!proxyModule) continue;
    generateGroup(proxyModule);
  }

  // 其余分组（不在固定顺序里的自定义组）追加在末尾
  for (const customGroup of inlineCustomProxyGroups) {
    groups.push(createCustomProxyGroup(customGroup));
  }

  return groups;
}

/**
 * 生成规则提供者配置
 *
 * `rule-providers` 只在 Clash 专用模式输出：它服务的 RULE-SET 规则本身就是 mihomo 扩展语法，
 * 通用模式既不生成这些规则，也就不该留下没人引用的规则集配置。
 *
 * 省略 `ruleMode` 时按 `clash-meta` 处理：这个函数在 1.9.0 之前只有 Clash 一种形态，
 * 保留旧默认值能让直接调用它的测试与工具不必逐个补参数。
 */
export function generateRuleProviders(options: ProxyGroupGenerateOptions): Record<string, RuleProvider> {
  const {
    enabledModules,
    ruleProviderBaseUrl,
    customRuleSets = [],
    customProxyGroups = [],
    ruleMode = "clash-meta",
  } = options;
  const providers: Record<string, RuleProvider> = {};
  if (ruleMode !== "clash-meta") return providers;
  const enabledSet = new Set(enabledModules);

  // 内置规则集：只有广告域名集合一个（blackmatrix7 的纯域名列表，behavior: domain）
  if (enabledSet.has("ad")) {
    providers[BUILTIN_RULE_PROVIDER_ID] = {
      type: "http",
      behavior: "domain",
      url: BUILTIN_RULE_PROVIDER_URL,
      path: `./ruleset/${BUILTIN_RULE_PROVIDER_ID}.list`,
      interval: 86400,
    };
  }

  // 用户新增规则集统一由 customRuleSets 提供，不再挂在某个分流组对象上。
  for (const ruleSet of customRuleSets) {
    if (customTargetIsDisabled(ruleSet.target, customProxyGroups)) continue;
    if (!ruleSet?.id || !ruleSet.path || providers[ruleSet.id]) continue;
    providers[ruleSet.id] = {
      type: "http",
      behavior: ruleSet.behavior,
      url: buildRuleSetUrlFromPath(ruleSet.path, ruleProviderBaseUrl),
      path: `./ruleset/${ruleSet.id}.mrs`,
      interval: 86400,
      format: "mrs",
    };
  }

  return providers;
}

/**
 * 根据模板获取启用的模块列表
 */
export function getModulesForTemplate(_template: "minimal" | "standard" | "full"): string[] {
  // 内置分组固定为 5 个，模板差异只体现在其它默认值上
  return PROXY_GROUP_MODULES.map((module) => module.id);
}

export function getGroupTarget(groupId: string): string {
  const proxyModule = PROXY_GROUP_MODULES.find((m) => m.id === groupId);
  return proxyModule?.name || "默认分流";
}

/**
 * 获取所有可用的代理组名称（用于规则目标选择）
 */
export function getAllGroupNames(enabledModules: string[], customProxyGroups: CustomProxyGroup[] = []): string[] {
  const names = PROXY_GROUP_MODULES
    .filter(m => enabledModules.includes(m.id))
    .map(m => m.name);
  
  // 添加自定义代理组
  for (const group of getEnabledCustomProxyGroups(customProxyGroups)) {
    names.push(group.name);
  }
  
  return names;
}
