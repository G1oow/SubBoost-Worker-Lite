import type { CustomProxyGroup, CustomRule, CustomRuleSet, ProxyGroupRuleTarget } from "@subboost/core/types/config";

export const CUSTOM_RULE_TYPES = [
  "DOMAIN",
  "DOMAIN-SUFFIX",
  "DOMAIN-KEYWORD",
  "IP-CIDR",
  "IP-CIDR6",
  "GEOIP",
  "GEOSITE",
  "PROCESS-NAME",
  "DST-PORT",
  "SRC-PORT",
] as const satisfies readonly CustomRule["type"][];

const customRuleTypeSet = new Set<string>(CUSTOM_RULE_TYPES);

export function isCustomRuleType(value: string): value is CustomRule["type"] {
  return customRuleTypeSet.has(value);
}

/**
 * 字符串归一化：非字符串一律当空串，字符串去掉首尾空白。
 *
 * 规则模型、订阅配置归一化与生成器都需要这一步，统一在这里一份，避免三处实现漂移。
 */
export function toTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 启用（未被停用）的自定义分组；`enabled` 缺省即启用 */
export function getEnabledCustomProxyGroups(customProxyGroups: CustomProxyGroup[]): CustomProxyGroup[] {
  return customProxyGroups.filter((group) => group && group.enabled !== false);
}

/**
 * 规则目标是否指向一个被停用的自定义分组。
 *
 * 停用分组不会写进配置，指向它的自定义规则/规则集也必须一起跳过，否则会生成悬空目标。
 */
export function customTargetIsDisabled(
  target: ProxyGroupRuleTarget,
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

function toSlug(value: string): string {
  const parts: string[] = [];
  let pendingDash = false;
  for (const char of value.toLowerCase()) {
    const isAsciiLetterOrDigit = (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
    if (isAsciiLetterOrDigit) {
      if (pendingDash && parts.length > 0) parts.push("-");
      parts.push(char);
      pendingDash = false;
    } else {
      pendingDash = true;
    }
  }
  return parts.length > 0 ? parts.join("") : "item";
}

function customRuleTargetToString(target: CustomRule["target"]): string {
  if (typeof target === "string") return target;
  return `${target.kind}:${target.id}`;
}

function buildDeterministicCustomRuleId(rule: Pick<CustomRule, "type" | "value" | "target">, index: number): string {
  return [
    "custom-rule",
    toSlug(rule.type),
    toSlug(rule.value).slice(0, 24),
    toSlug(customRuleTargetToString(rule.target)).slice(0, 24),
    String(index + 1),
  ].join("-");
}

export function createCustomRuleId(): string {
  return `custom-rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function ensureCustomRuleId(
  rule: Omit<CustomRule, "id"> & Partial<Pick<CustomRule, "id">>,
  index = 0
): CustomRule {
  const id = toTrimmedString(rule.id) || buildDeterministicCustomRuleId(rule, index);
  return {
    ...rule,
    id,
  };
}

export function ensureCustomRulesHaveIds(rules: CustomRule[] | Array<Omit<CustomRule, "id"> & Partial<Pick<CustomRule, "id">>>): CustomRule[] {
  return Array.isArray(rules) ? rules.map((rule, index) => ensureCustomRuleId(rule, index)) : [];
}

export function getCustomRuleOrderKey(ruleId: string): string {
  return `custom-rule:${ruleId}`;
}

export function getCustomRuleSetOrderKey(ruleSetId: string): string {
  return `custom-rule-set:${ruleSetId}`;
}

export function listEditableRuleOrderKeys(customRules: CustomRule[], customRuleSets: CustomRuleSet[] = []): string[] {
  const keys: string[] = [];
  for (const rule of ensureCustomRulesHaveIds(customRules)) {
    keys.push(getCustomRuleOrderKey(rule.id));
  }
  for (const ruleSet of customRuleSets) {
    const ruleSetId = toTrimmedString(ruleSet?.id);
    if (!ruleSetId) continue;
    keys.push(getCustomRuleSetOrderKey(ruleSetId));
  }
  return keys;
}
