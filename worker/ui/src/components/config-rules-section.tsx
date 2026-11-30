/**
 * 生成配置 → 规则。
 *
 * 页面按「内核兼容性」而不是按数据字段组织，只有两个分区：
 *
 * 1. 通用规则（默认）：所有内核都认的 DOMAIN / IP-CIDR / MATCH 规则。
 * 2. Clash 专用：PROCESS-* 进程规则、GEOSITE/GEOIP 数据源、RULE-SET 规则集、
 *    以及 mihomo 的防 DNS 泄露配置。这些只有 Clash Meta / mihomo 支持。
 *
 * 两个分区互斥：`ruleMode` 只能取 `generic` 或 `clash-meta`。
 * 切到通用模式时专属分区的配置**保留不删**，只是不生成，切回来即恢复。
 */
import * as React from "react";
import { ListOrdered } from "lucide-react";
import { Badge } from "@subboost/ui/components/ui/badge";
import { Button } from "@subboost/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";
import { Icon } from "@subboost/ui/components/ui/icon";
import { InlineNote } from "@subboost/ui/components/ui/inline-note";
import { SwitchField } from "@subboost/ui/components/ui/switch-field";
import { cn } from "@subboost/ui/lib/utils";
import { DisclosureChevron } from "@subboost/ui/motion/disclosure-chevron";
import { MotionReveal } from "@subboost/ui/motion/motion-list";
import { SegmentedControl } from "@subboost/ui/motion/segmented-control";
import { PROXY_GROUP_MODULES } from "@subboost/core/generator/proxy-group-modules";
import { resolveModuleName } from "@subboost/core/generator/rules";
import { resolveRuleMode, type RuleMode } from "@subboost/core/generator/dns";
import { normalizeManualProcessList } from "@subboost/core/rules/manual-domains";
import {
  buildRuleEditorView,
  deleteCustomRule,
  deleteCustomRuleSet,
  getEnabledModuleIds,
  importCustomEntries,
  readCustomRules,
  readManualDomains,
  readNameOverrides,
  type ConfigRecord,
  type CustomRuleInput,
} from "../lib/rule-editor";
import {
  DomainOverrideCard,
  ProcessOverrideCard,
  type DomainGroupView,
  type ManualDomainGroupId,
} from "./config-rules-domains";
import { CustomRulesCard, RuleSetsCard } from "./config-rules-custom";

export type ConfigRulesSectionProps = {
  config: ConfigRecord;
  onChange: (next: ConfigRecord) => void;
};

/** Steam 内置清单的规模：直接读 core 的模块数据，不在这里抄一份数字 */
const STEAM_MODULE = PROXY_GROUP_MODULES.find((module) => module.id === "steam");
const STEAM_RULES = STEAM_MODULE?.rules ?? [];
const steamRuleText = (rule: { text?: string }) => rule.text ?? "";
const STEAM_CDN_COUNT = STEAM_RULES.filter((rule) => rule.downloadCdn).length;
const STEAM_PROCESS_COUNT = STEAM_RULES.filter((rule) => steamRuleText(rule).startsWith("PROCESS-NAME,")).length;
const STEAM_DOMAIN_COUNT = STEAM_RULES.filter(
  (rule) => !rule.downloadCdn && /^DOMAIN(?:-SUFFIX)?,/u.test(steamRuleText(rule))
).length;

/** 除 Steam 之外的进程规则（cn 分组的 always 项）：同样只在 Clash 专用模式生成 */
const BUILTIN_PROCESS_COUNT = PROXY_GROUP_MODULES
  .filter((module) => module.id !== "steam")
  .flatMap((module) => module.rules)
  .filter((rule) => steamRuleText(rule).startsWith("PROCESS-")).length;

const DOMAIN_TITLES: Array<{ id: ManualDomainGroupId; title: string; moduleId: string }> = [
  { id: "direct", title: "直连域名", moduleId: "cn" },
  { id: "proxy", title: "代理域名", moduleId: "auto" },
  { id: "reject", title: "拦截域名", moduleId: "ad" },
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readFlag(config: ConfigRecord, field: string, fallback: boolean): boolean {
  const value = config[field];
  return typeof value === "boolean" ? value : fallback;
}

/** 模式：缺省或写错都按 generic 回显，与生成期归一化一致 */
function readRuleMode(config: ConfigRecord): RuleMode {
  return resolveRuleMode(config);
}

/**
 * 切换模式时同时写入 `ruleMode` 并清掉旧的 `dnsMode`：
 * 两个字段取值相同，留着旧字段会让「只读 dnsMode」的路径读到过期值。
 */
function writeRuleMode(config: ConfigRecord, mode: RuleMode): ConfigRecord {
  const { dnsMode: _legacy, ...rest } = config;
  return { ...rest, ruleMode: mode };
}

/** 文本编辑就是「整段替换」：先清掉现有条目，再按文本顺序插入新的 */
function replaceCustomRules(config: ConfigRecord, rules: CustomRuleInput[]): ConfigRecord {
  let next = config;
  for (const rule of readCustomRules(config).rules) next = deleteCustomRule(next, rule.id);
  return importCustomEntries(
    next,
    rules.map((rule) => ({ kind: "rule" as const, rule }))
  );
}

export function ConfigRulesSection({ config, onChange }: ConfigRulesSectionProps) {
  const view = React.useMemo(() => buildRuleEditorView(config), [config]);
  const manualDomains = React.useMemo(() => readManualDomains(config), [config]);
  const processRules = React.useMemo(() => normalizeManualProcessList(config.manualProcessRules), [config]);
  const overrides = React.useMemo(() => readNameOverrides(config), [config]);
  const enabledModules = React.useMemo(() => new Set(getEnabledModuleIds(config)), [config]);

  const [previewOpen, setPreviewOpen] = React.useState(false);

  const steamViaProxy = readFlag(config, "steamViaProxy", true);
  const steamDownloadViaProxy = readFlag(config, "steamDownloadViaProxy", false);
  const ruleMode = readRuleMode(config);
  const clashMode = ruleMode === "clash-meta";
  const setRuleMode = (mode: RuleMode) => onChange(writeRuleMode(config, mode));

  const domainGroups = React.useMemo<DomainGroupView[]>(
    () =>
      DOMAIN_TITLES.map(({ id, title, moduleId }) => ({
        id,
        title,
        target: resolveModuleName(moduleId, overrides),
        targetEnabled: enabledModules.has(moduleId),
        values: manualDomains[id],
      })),
    [manualDomains, overrides, enabledModules]
  );

  /** 手动域名三表写回：其它字段（含 manualDomains 里不认识的键）原样保留 */
  const writeDomains = (group: ManualDomainGroupId, values: string[]) => {
    const current = isPlainRecord(config.manualDomains) ? config.manualDomains : {};
    const next = { ...current, [group]: values };
    const empty = DOMAIN_TITLES.every(({ id }) => (Array.isArray(next[id]) ? next[id].length === 0 : true));
    // 加完又删空、本来就没有这三张表：不留下一个空对象当成改动
    if (empty && !("manualDomains" in config)) return;
    onChange({ ...config, manualDomains: next });
  };

  const addDomains = (group: ManualDomainGroupId, values: string[]) => {
    const current = manualDomains[group];
    writeDomains(group, [...current, ...values]);
  };

  const removeDomain = (group: ManualDomainGroupId, value: string) => {
    writeDomains(
      group,
      manualDomains[group].filter((item) => item !== value)
    );
  };

  const writeProcessRules = (values: string[]) => {
    if (values.length === 0 && !("manualProcessRules" in config)) return;
    onChange({ ...config, manualProcessRules: values });
  };

  const addProcessRules = (values: string[]) => writeProcessRules([...processRules, ...values]);
  const removeProcessRule = (value: string) => writeProcessRules(processRules.filter((item) => item !== value));

  const setSteam = (field: "steamViaProxy" | "steamDownloadViaProxy", value: boolean) => {
    onChange({ ...config, [field]: value });
  };

  const disabledPreviewRows = view.rows.filter((row) => !row.enabled).length;
  const previewCounts = [
    `当前输出 ${view.counts.lines} 条：内置 ${view.counts.builtin}`,
    view.counts.builtinDisabled > 0 ? `（另有 ${view.counts.builtinDisabled} 条已停用）` : "",
    ` · 自定义 ${view.counts.customRules} · 规则集 ${view.counts.customRuleSets}`,
    view.clashOnlyHidden > 0 ? `；另有 ${view.clashOnlyHidden} 条 Clash 专用规则当前不生成` : "",
    "。",
  ].join("");

  return (
    <>
      {/* 模式选择：两个分区互斥，只能选一个 */}
      <Card>
        <CardHeader>
          <CardTitle>规则模式</CardTitle>
          <p className="text-xs leading-relaxed text-fg-45">
            {`只能启用一种。通用规则不含任何内核专属语法，sing-box、Clash Premium、Stash、v2rayNG 等都能直接导入；Clash 专用会额外输出进程规则、GEO 规则集与防 DNS 泄露配置，但只有 Clash Meta / mihomo 系内核认。切换不会删除已填写的配置，只是不生成。`}
          </p>
        </CardHeader>
        <CardContent>
          <SegmentedControl
            label="规则模式"
            layoutGroupId="rule-mode"
            options={[
              { id: "generic", label: "通用规则" },
              { id: "clash-meta", label: "Clash 专用" },
            ]}
            activeId={ruleMode}
            onSelect={(id) => setRuleMode(id === "clash-meta" ? "clash-meta" : "generic")}
            className="self-start"
          />
          <InlineNote
            tone={clashMode ? "warning" : "success"}
            variant="plain"
            className="mt-3"
          >
            {clashMode
              ? "当前是 Clash 专用：输出含 PROCESS-* / GEOSITE / RULE-SET 与 dns 段，非 mihomo 内核会拒绝导入。"
              : "当前是通用规则：只输出 DOMAIN / IP-CIDR / MATCH，不含 dns 段，任何内核都能导入。"}
          </InlineNote>
        </CardContent>
      </Card>

      {/* ---------------- 通用规则 ---------------- */}
      <DomainOverrideCard groups={domainGroups} onAdd={addDomains} onRemove={removeDomain} />

      <Card>
        <CardHeader>
          <CardTitle>Steam 路由</CardTitle>
          <p className="text-xs leading-relaxed text-fg-45">
            {`Steam 的域名与下载 CDN 分成两组开关：关掉后这些规则改走 DIRECT，仍留在规则列表里。下载 CDN 默认直连，避免更新游戏时把代理流量打满。`}
          </p>
        </CardHeader>
        <CardContent className="space-y-2">
          <SwitchField
            label="Steam 流量走 Steam 代理"
            description="关闭后 Steam 服务域名全部直连。"
            checked={steamViaProxy}
            onCheckedChange={(checked) => setSteam("steamViaProxy", checked)}
          />
          <SwitchField
            label="下载 CDN 也走代理（默认直连）"
            description={
              steamViaProxy
                ? "开启后 Steam 下载 CDN 跟着走 Steam 代理；关闭时下载直连。"
                : "需要先开启「Steam 流量走 Steam 代理」，否则下载 CDN 始终直连。"
            }
            checked={steamDownloadViaProxy}
            disabled={!steamViaProxy}
            onCheckedChange={(checked) => setSteam("steamDownloadViaProxy", checked)}
          />
          <p className="text-2xs leading-relaxed text-fg-45">
            {`通用模式下生效 ${STEAM_DOMAIN_COUNT} 个 Steam/Valve 域名与 ${STEAM_CDN_COUNT} 个下载 CDN；另有 ${STEAM_PROCESS_COUNT} 条进程规则只在 Clash 专用模式生成。`}
          </p>
        </CardContent>
      </Card>

      <CustomRulesCard
        config={config}
        clashMode={clashMode}
        onApply={(rules) => onChange(replaceCustomRules(config, rules))}
        onDelete={(id) => onChange(deleteCustomRule(config, id))}
      />

      {/* ---------------- Clash 专用 ---------------- */}
      <Card>
        <CardHeader>
          <CardTitle>
            <span className="flex items-center gap-2">
              Clash 专用规则
              {clashMode ? (
                <Badge variant="secondary" className="shrink-0">已启用</Badge>
              ) : (
                <Badge variant="outline" className="shrink-0">未启用</Badge>
              )}
            </span>
          </CardTitle>
          <p className="text-xs leading-relaxed text-fg-45">
            {`以下能力依赖 mihomo 扩展语法，只有 Clash Meta / mihomo 系内核支持。切到「通用规则」时这些配置会原样保留、但不会生成到订阅里。`}
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          {clashMode ? null : (
            <InlineNote tone="warning" variant="plain">
              当前未启用 Clash 专用：下面这些配置不会出现在订阅里。需要时把上面的模式切到「Clash 专用」。
            </InlineNote>
          )}
          <div
            aria-disabled={!clashMode}
            className={cn("space-y-3", !clashMode && "opacity-60")}
          >
            <SwitchField
              label="防 DNS 泄露（fake-ip + DoH 分流）"
              description={
                clashMode
                  ? "输出 fake-ip、境外 DoH 经代理出站、国内 DoH 分流与 respect-rules。"
                  : "启用 Clash 专用后才会输出 dns 段；当前交给内核自己的默认 DNS。"
              }
              checked={clashMode}
              disabled={!clashMode}
              onCheckedChange={(checked) => setRuleMode(checked ? "clash-meta" : "generic")}
            />
            <p className="text-2xs leading-relaxed text-fg-45">
              {`进程规则（${STEAM_PROCESS_COUNT + BUILTIN_PROCESS_COUNT} 条内置 + 手动条目）、GEO 规则集与 RULE-SET 广告集合都随这个模式一起开关。`}
            </p>
            <p className="text-2xs leading-relaxed text-fg-45">
              {`「高级 JSON」里把 dnsYaml 写成非空时，整段基础配置改由你接管，这里的 DNS 开关不再生效。`}
            </p>
          </div>

          <div className="border-t border-ink/10 pt-3">
            <ProcessOverrideCard
              values={processRules}
              enabled={clashMode}
              onAdd={addProcessRules}
              onRemove={removeProcessRule}
            />
          </div>
        </CardContent>
      </Card>

      <RuleSetsCard
        config={config}
        clashMode={clashMode}
        onDelete={(id) => onChange(deleteCustomRuleSet(config, id))}
      />

      <Card>
        <CardHeader className="flex flex-col gap-3 pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="space-y-1">
            <CardTitle>最终规则预览</CardTitle>
            <p className="text-xs leading-relaxed text-fg-45">
              {`${previewCounts}自上而下逐条匹配、命中即停，MATCH 固定在最后。预览只读，改上面的分区即可。`}
            </p>
          </div>
          <Button
            variant="secondary"
            onClick={() => setPreviewOpen((open) => !open)}
            aria-expanded={previewOpen}
            aria-controls={previewOpen ? "config-rule-preview" : undefined}
            className="w-full shrink-0 sm:w-auto"
          >
            {previewOpen ? "收起预览" : "展开预览"}
            <DisclosureChevron open={previewOpen} />
          </Button>
        </CardHeader>
        <MotionReveal open={previewOpen} id="config-rule-preview">
          <CardContent className="pt-4">
            <ol
              aria-label="最终规则预览"
              className="custom-scrollbar max-h-96 space-y-0.5 overflow-y-auto rounded-xl border border-ink/10 bg-ink/5 p-2"
            >
              {view.rows.map((row) => (
                <li
                  key={row.key}
                  className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-2 rounded-md px-1 py-0.5"
                >
                  <span
                    className="text-right font-mono text-2xs tabular-nums text-fg-35"
                    title={row.line ? `第 ${row.line} 行` : "已停用，不会生成"}
                  >
                    {row.line ?? "–"}
                  </span>
                  <span
                    className={cn(
                      "break-all font-mono text-xs leading-relaxed",
                      row.enabled ? "text-fg-70" : "text-fg-45 line-through"
                    )}
                  >
                    {row.text}
                  </span>
                </li>
              ))}
              <li className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-2 rounded-md px-1 py-0.5">
                <span className="text-right font-mono text-2xs tabular-nums text-fg-35" title={`第 ${view.matchLine} 行`}>
                  {view.matchLine}
                </span>
                <span className="break-all font-mono text-xs leading-relaxed text-fg-80">{view.matchText}</span>
              </li>
            </ol>
            <p className="mt-2 flex items-center gap-1.5 text-2xs text-fg-45">
              <Icon icon={ListOrdered} size="sm" />
              {disabledPreviewRows > 0
                ? `带删除线的 ${disabledPreviewRows} 条已停用，不会生成。`
                : "所有规则都会生成；自定义条目固定插在「广告规则集」之前。"}
              {view.clashOnlyHidden > 0
                ? ` 另有 ${view.clashOnlyHidden} 条 Clash 专用规则不在这个列表里，切到「Clash 专用」才会生成。`
                : ""}
            </p>
          </CardContent>
        </MotionReveal>
      </Card>
    </>
  );
}
