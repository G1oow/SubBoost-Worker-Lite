import { isRenameKey, nodeRenameKey } from "../node-rename-key";
import { isSubscriptionInfoNodeName } from "./info-node-name";
import type { ParsedNode } from "../types/node";

/**
 * 节点自定义顺序（`config.nodeOrder`）。
 *
 * 语义：
 * - 普通节点：条目就是内容指纹（`nodeRenameKey`），与改名表、链引用同一套实现：改名不影响命中，
 *   上游改凭据/端口等身份字段后键改变，等价于「旧节点消失 + 新节点出现」。
 * - 信息节点（监控源产出的流量节点）：节点体都是 `{type:"direct"}`，指纹完全相同，光靠指纹
 *   只能表达「整组排在哪」，画布上逐卡拖动保存后会被折叠成一条、重新加载又整组回到源顺序。
 *   这类节点写成「名称 + NUL + 指纹」，顺序表因此能精确到一台服务器。
 * - 纯指纹条目仍然有效：命中时整组按原相对顺序输出（旧配置与普通节点都走这条）。
 * - 顺序表里出现且当前存在的节点按表的先后排在前面，其余节点保持原相对顺序追加在末尾。
 *   这条规则保证「新增节点不会插进用户排好的位置」，也保证条目指向暂时消失的节点时不丢顺序。
 */

/** 顺序表条目上限：5000 个节点足够覆盖 10 个源 × 500 节点的画布上限还有余量 */
export const MAX_NODE_ORDER_ENTRIES = 5000;

/** 条目里名称与指纹的分隔符：NUL 既不会出现在节点名里，也不在十六进制指纹里 */
export const NODE_ORDER_ENTRY_SEPARATOR = "\u0000";

/** 条目校验：纯指纹，或「名称 + NUL + 指纹」 */
export function isNodeOrderEntry(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const separator = value.indexOf(NODE_ORDER_ENTRY_SEPARATOR);
  if (separator < 0) return isRenameKey(value);
  const name = value.slice(0, separator).trim();
  return name.length > 0 && isRenameKey(value.slice(separator + 1));
}

/**
 * 节点在顺序表里的条目。
 *
 * 信息节点必须把名称算进去：否则同一监控源的多台服务器在顺序表里是同一个条目，
 * 画布逐卡排序保存后会被折叠成一条，重新加载就整组回到源顺序 —— 用户看到的
 * 「监控节点在画布上排不动」就是它。与排序阶段的判重同一套口径。
 */
export function nodeOrderEntry(node: ParsedNode): string {
  const key = nodeRenameKey(node);
  const name = typeof node.name === "string" ? node.name.trim() : "";
  return isSubscriptionInfoNodeName(name) ? `${name}${NODE_ORDER_ENTRY_SEPARATOR}${key}` : key;
}

/** 校验并清理顺序表：非条目字符串、重复项一律丢弃，超长截断。 */
export function normalizeNodeOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!isNodeOrderEntry(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= MAX_NODE_ORDER_ENTRIES) break;
  }
  return out;
}

/**
 * 按顺序表稳定重排节点。
 *
 * 返回新数组；顺序表为空或没有任何命中时原样返回入参，避免调用方白拷贝一次大数组。
 *
 * 条目可能精确指向一张卡（信息节点），也可能只给指纹（普通节点、旧配置）：
 * 后者命中时整组按原相对顺序放在该位置，前者只放对应那一张。
 */
export function applyNodeOrder<T extends ParsedNode>(nodes: T[], order: string[]): T[] {
  if (order.length === 0 || nodes.length === 0) return nodes;

  const byEntry = new Map<string, T[]>();
  const byKey = new Map<string, T[]>();
  for (const node of nodes) {
    const entry = nodeOrderEntry(node);
    const key = nodeRenameKey(node);
    const entryGroup = byEntry.get(entry);
    if (entryGroup) entryGroup.push(node);
    else byEntry.set(entry, [node]);
    const keyGroup = byKey.get(key);
    if (keyGroup) keyGroup.push(node);
    else byKey.set(key, [node]);
  }

  const emitted = new Set<string>();
  const head: T[] = [];
  const pushGroup = (group: T[] | undefined) => {
    if (!group) return;
    for (const node of group) {
      const identity = nodeOrderEntry(node);
      if (emitted.has(identity)) continue;
      emitted.add(identity);
      head.push(node);
    }
  };

  for (const entry of order) {
    // 先按精确条目命中单卡，再回退成「这个指纹下的整组」
    pushGroup(byEntry.get(entry));
    pushGroup(byKey.get(entry));
  }
  if (head.length === 0) return nodes;

  const out = [...head];
  for (const node of nodes) {
    const identity = nodeOrderEntry(node);
    if (emitted.has(identity)) continue;
    emitted.add(identity);
    out.push(node);
  }
  return out;
}
