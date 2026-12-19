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
import { customTargetIsDisabled, getEnabledCustomProxyGroups } from "@subboost/core/rules/custom-rule-utils";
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
function usesFilteredNodeMembers(group: CustomProxyGroup): boolean {
  return group.memberSource === "filtered-nodes";
}

function isIncludedInGroupMembers(group: CustomProxyGroup): boolean {
  return group.includeInGroupMembers === true;
}

/**
 * 代理组显示顺序（在 Clash 客户端中的排列顺序），与脚本里的分组顺序一致：
 * 节点选择 → 默认分流 → 国内直连 → 广告拦截 → Steam 代理
 */
const PROXY_GROUP_ORDER: string[] = ["auto", "select", "cn", "ad", "steam"];

/** 生成组时共享的派生状态：成员全集、组名映射与共用的解析器参数 */
interface GroupBuildContext {
  nodes: ParsedNode[];
  chainGroups: ChainGroupRef[];
  enabledSet: Set<string>;
  proxyGroupAdvanced: Record<string, ProxyGroupAdvancedConfig>;
  proxyGroupNameOverrides?: Record<string, string>;
  activeCustomProxyGroups: CustomProxyGroup[];
  providerUse: { use?: string[] };
  testUrl: string;
  testInterval: number;
  moduleNames: Record<string, string>;
  /** 业务组/测速组可用的成员：已剔除信息节点，链落地节点被替换成出口组 */
  memberNames: string[];
  /** 只含节点：⚡ 节点选择这类测速组不能把出口组当成员，否则「自动」变成手选 */
  nodeOnlyNames: string[];
  /** 🚀 节点选择 用的全量列表（含信息节点） */
  allMemberNames: string[];
  customGroupNames: string[];
  selectTarget: string | null;
  autoTarget: string | null;
  /** 高级设置里可选的成员全集 */
  availableMemberNames: string[];
}

/** 去重并丢弃非字符串目标，保留先出现的顺序 */
function policyTargets(...targets: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    if (typeof target !== "string" || !target || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}

/** 手动选点类分组的收尾：DIRECT / REJECT 兜底 */
function fallbackTargets(...targets: unknown[]): string[] {
  return policyTargets(...targets, "DIRECT", "REJECT");
}

/**
 * 预计算生成组需要的一切派生状态。
 *
 * 成员列表有三档，别混用：
 * - `allMemberNames`：含信息节点的全量列表，只有 🚀 节点选择 用；
 * - `memberNames`：剔除信息节点、链落地节点已替换成出口组，业务组与普通自定义组用；
 * - `nodeOnlyNames`：再剔除链落地节点，URL 测速类分组用（出口组本身不可测速）。
 */
function createGroupBuildContext(options: ProxyGroupGenerateOptions): GroupBuildContext {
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
  const selectTarget = enabledModuleTarget("select");
  const autoTarget = enabledModuleTarget("auto");
  const nodeOnlyNames = filteredNodeNames.filter((name) => !chainLandingToExit.has(name));
  /** 链感知的成员列表：落地节点被原地替换成出口组名。信息节点已在上面的 filteredNodeNames 里被剔除 */
  const memberNames = chainAwareNames(filteredNodeNames);
  /**
   * 🚀 节点选择 用的全量列表（含信息节点）。
   *
   * 信息节点只承载文本（「剩余流量：…」/「当前订阅暂无绑定源」），输出时换成通用占位 ss
   * （见 `subscription/info-node-placeholder`），不能让它们参与测速与业务分流，但**必须**
   * 出现在某个组里：mihomo 只把组内成员暴露给用户，不在任何组里的 proxies 条目只在 API
   * 的 GLOBAL 里可见，客户端节点列表看不到。所以业务组用 memberNames，这个组用全量。
   */
  const allMemberNames = chainAwareNames(nodeNames);
  const availableMemberNames = fallbackTargets(
    "DIRECT",
    "REJECT",
    autoTarget,
    selectTarget,
    ...memberNames,
    ...PROXY_GROUP_MODULES.filter((module) => enabledSet.has(module.id)).map((module) => moduleNames[module.id]),
    ...customGroupNames
  );

  return {
    nodes,
    chainGroups: options.chainGroups ?? [],
    enabledSet,
    proxyGroupAdvanced,
    proxyGroupNameOverrides,
    activeCustomProxyGroups,
    providerUse,
    testUrl,
    testInterval,
    moduleNames,
    memberNames,
    nodeOnlyNames,
    allMemberNames,
    customGroupNames,
    selectTarget,
    autoTarget,
    availableMemberNames,
  };
}

/**
 * 内置分组的固定成员表 → 组名列表（节点全集按链感知替换）。
 *
 * `{ nodes: true }` 展开成节点全集时按模块分流：只有 `auto`（🚀 节点选择）用含信息
 * 节点的全量列表，其它组（测速组、业务组）继续用过滤后的列表。
 */
function resolveModuleMemberNames(
  context: GroupBuildContext,
  members: ProxyGroupModuleMember[],
  moduleId: string
): string[] {
  const nodeMemberNames = moduleId === "auto" ? context.allMemberNames : context.memberNames;
  const out: string[] = [];
  for (const member of members) {
    if (typeof member === "string") {
      out.push(member);
    } else if ("nodes" in member && member.nodes) {
      out.push(...nodeMemberNames);
    } else if ("module" in member) {
      const name = context.moduleNames[member.module];
      if (name) out.push(name);
    }
  }
  return policyTargets(...out);
}

/** 高级设置的成员增删改 + 依赖过滤，统一在这一处收口 */
function resolveGroupProxyNames(
  context: GroupBuildContext,
  defaultProxyNames: string[],
  advanced: ProxyGroupAdvancedConfig | undefined,
  self: { kind: "module" | "custom"; id: string; name: string }
): string[] {
  return resolveProxyGroupMembers({
    defaultProxyNames,
    availableProxyNames: context.availableMemberNames,
    nodes: context.nodes,
    moduleNames: context.moduleNames,
    customProxyGroups: context.activeCustomProxyGroups,
    chainGroups: context.chainGroups,
    advanced,
    self,
  }).proxyNames;
}

/**
 * 测速/负载均衡类型的组：类型专属字段交给 buildTypedProxyGroup。
 *
 * `groupTestUrl` 对所有「会输出 url 的类型」都生效（url-test / fallback / load-balance，见
 * `buildTypedProxyGroup`），留空才回落到全局 `testUrl`。此前只认 url-test，
 * 自定义 fallback / load-balance 组填的测速地址会被静默丢掉。
 */
function createGeneratedProxyGroup(
  context: GroupBuildContext,
  name: string,
  groupType: ProxyGroupGroupType,
  proxies: string[],
  options: {
    strategy?: LoadBalanceStrategy;
    extraFields?: Record<string, unknown>;
    groupTestUrl?: string;
  } = {}
): ProxyGroup {
  return buildTypedProxyGroup({
    name,
    groupType,
    proxies,
    testUrl: options.groupTestUrl || context.testUrl,
    testInterval: context.testInterval,
    strategy: options.strategy,
    extraFields: options.extraFields ?? context.providerUse,
    urlTestLazy: false,
  });
}

/** 生成单个内置分组；未命中任何类型时返回 null（调用方跳过） */
function buildModuleGroup(context: GroupBuildContext, module: ProxyGroupModule): ProxyGroup | null {
  const moduleName = resolveModuleNameFromModule(module, context.proxyGroupNameOverrides);
  const advanced = context.proxyGroupAdvanced[module.id];
  // 内置分组默认用固定成员表；高级设置里显式改成测速/负载均衡类型时仍按类型生成
  if (module.members && (!advanced?.groupType || advanced.groupType === "select")) {
    return {
      name: moduleName,
      type: "select",
      proxies: resolveGroupProxyNames(
        context,
        resolveModuleMemberNames(context, module.members, module.id).filter((target) => target !== moduleName),
        advanced,
        { kind: "module", id: module.id, name: moduleName }
      ),
      ...context.providerUse,
    };
  }
  const groupType: ProxyGroupGroupType = advanced?.groupType ?? module.groupType;
  const self = { kind: "module" as const, id: module.id, name: moduleName };
  switch (groupType) {
    // select 类型已在上面按固定成员表处理（members），这里只处理高级设置改成的测速/负载均衡类型
    case "url-test":
      return createGeneratedProxyGroup(
        context,
        moduleName,
        groupType,
        resolveGroupProxyNames(context, context.nodeOnlyNames, advanced, self),
        { groupTestUrl: advanced?.testUrl }
      );

    case "fallback":
      return createGeneratedProxyGroup(
        context,
        moduleName,
        groupType,
        resolveGroupProxyNames(context, context.nodeOnlyNames, advanced, self),
        { groupTestUrl: advanced?.testUrl }
      );

    case "load-balance":
      return createGeneratedProxyGroup(
        context,
        moduleName,
        groupType,
        resolveGroupProxyNames(context, context.nodeOnlyNames, advanced, self),
        {
          strategy: advanced?.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY,
          groupTestUrl: advanced?.testUrl,
        }
      );

    case "reject-first":
      return {
        name: moduleName,
        type: "select",
        proxies: resolveGroupProxyNames(
          context,
          fallbackTargets("REJECT", "DIRECT", context.selectTarget).filter((target) => target !== moduleName),
          advanced,
          self
        ),
        ...context.providerUse,
      };

    case "direct-first":
      return {
        name: moduleName,
        type: "select",
        // 私有网络/国内服务：默认 DIRECT，但也提供自动选择
        proxies: resolveGroupProxyNames(
          context,
          fallbackTargets(
            "DIRECT",
            "REJECT",
            ...context.customGroupNames,
            context.selectTarget,
            context.autoTarget,
            ...context.memberNames
          ).filter((target) => target !== moduleName),
          advanced,
          self
        ),
        ...context.providerUse,
      };
  }
  return null;
}

/** 生成单个自定义分组：成员来源(filtered-nodes/全部) × groupType 决定默认成员 */
function buildCustomGroup(context: GroupBuildContext, customGroup: CustomProxyGroup): ProxyGroup {
  const resolveCustom = (defaultProxyNames: string[]) =>
    resolveGroupProxyNames(context, defaultProxyNames, customGroup.advanced, {
      kind: "custom",
      id: customGroup.id,
      name: customGroup.name,
    });

  if (usesFilteredNodeMembers(customGroup)) {
    if (customGroup.groupType === "url-test" || customGroup.groupType === "fallback") {
      return createGeneratedProxyGroup(
        context,
        customGroup.name,
        customGroup.groupType,
        resolveCustom(context.nodeOnlyNames),
        { extraFields: {}, groupTestUrl: customGroup.advanced?.testUrl }
      );
    }
    if (customGroup.groupType === "load-balance") {
      return createGeneratedProxyGroup(
        context,
        customGroup.name,
        customGroup.groupType,
        resolveCustom(context.nodeOnlyNames),
        {
          strategy: customGroup.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY,
          extraFields: {},
          groupTestUrl: customGroup.advanced?.testUrl,
        }
      );
    }
    return {
      name: customGroup.name,
      type: "select",
      proxies: customGroup.groupType === "reject-first"
        ? resolveCustom(["REJECT", "DIRECT", ...context.memberNames])
        : resolveCustom(["DIRECT", "REJECT", ...context.memberNames]),
    };
  }
  if (customGroup.groupType === "url-test") {
    return createGeneratedProxyGroup(
      context,
      customGroup.name,
      customGroup.groupType,
      resolveCustom(context.nodeOnlyNames),
      { groupTestUrl: customGroup.advanced?.testUrl }
    );
  }
  if (customGroup.groupType === "fallback") {
    return createGeneratedProxyGroup(
      context,
      customGroup.name,
      customGroup.groupType,
      resolveCustom(context.nodeOnlyNames),
      { groupTestUrl: customGroup.advanced?.testUrl }
    );
  }
  if (customGroup.groupType === "load-balance") {
    return createGeneratedProxyGroup(
      context,
      customGroup.name,
      customGroup.groupType,
      resolveCustom(context.nodeOnlyNames),
      {
        strategy: customGroup.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY,
        groupTestUrl: customGroup.advanced?.testUrl,
      }
    );
  }
  if (customGroup.groupType === "direct-first") {
    return {
      name: customGroup.name,
      type: "select",
      proxies: resolveCustom(
        fallbackTargets("DIRECT", "REJECT", ...context.memberNames).filter(
          (target) => target !== customGroup.name
        )
      ),
      ...context.providerUse,
    };
  }
  if (customGroup.groupType === "reject-first") {
    return {
      name: customGroup.name,
      type: "select",
      proxies: resolveCustom(
        fallbackTargets("REJECT", "DIRECT", ...context.memberNames).filter(
          (target) => target !== customGroup.name
        )
      ),
      ...context.providerUse,
    };
  }
  return {
    name: customGroup.name,
    type: "select",
    proxies: resolveCustom(
      fallbackTargets("DIRECT", "REJECT", ...context.memberNames).filter(
        (target) => target !== customGroup.name
      )
    ),
    ...context.providerUse,
  };
}

/**
 * 生成代理组配置
 *
 * 顺序固定：先成员来自筛选节点的自定义组，再按 PROXY_GROUP_ORDER 生成内置分组，
 * 其余自定义组追加在末尾。三段的顺序决定客户端里的默认选中项，不要调换。
 */
export function generateProxyGroups(options: ProxyGroupGenerateOptions): ProxyGroup[] {
  const context = createGroupBuildContext(options);
  const groups: ProxyGroup[] = [];

  for (const customGroup of context.activeCustomProxyGroups.filter(usesFilteredNodeMembers)) {
    groups.push(buildCustomGroup(context, customGroup));
  }

  // 按 PROXY_GROUP_ORDER 顺序生成内置分组
  for (const moduleId of PROXY_GROUP_ORDER) {
    if (!context.enabledSet.has(moduleId)) continue;
    const proxyModule = PROXY_GROUP_MODULES.find((m) => m.id === moduleId);
    if (!proxyModule) continue;
    const group = buildModuleGroup(context, proxyModule);
    if (group) groups.push(group);
  }

  // 其余分组（不在固定顺序里的自定义组）追加在末尾
  for (const customGroup of context.activeCustomProxyGroups.filter((group) => !usesFilteredNodeMembers(group))) {
    groups.push(buildCustomGroup(context, customGroup));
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
