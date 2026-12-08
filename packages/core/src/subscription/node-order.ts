import { isRenameKey, nodeRenameKey } from "../node-rename-key";
import { isSubscriptionInfoNodeName } from "./info-node-name";
import type { ParsedNode } from "../types/node";

/**
 * 节点自定义顺序（`config.nodeOrder`）。
 *
 * 语义：
 * - 键是节点内容指纹（`nodeRenameKey`），与改名表、链引用同一套实现：改名不影响命中，
 *   上游改凭据/端口等身份字段后键改变，等价于「旧节点消失 + 新节点出现」。
 * - 顺序表里出现且当前存在的节点按表的先后排在前面，其余节点保持原相对顺序追加在末尾。
 *   这条规则保证「新增节点不会插进用户排好的位置」，也保证条目指向暂时消失的节点时不丢顺序。
 */

/** 顺序表条目上限：5000 个节点足够覆盖 10 个源 × 500 节点的画布上限还有余量 */
export const MAX_NODE_ORDER_ENTRIES = 5000;

/** 校验并清理顺序表：非指纹字符串、重复项一律丢弃，超长截断。 */
export function normalizeNodeOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!isRenameKey(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= MAX_NODE_ORDER_ENTRIES) break;
  }
  return out;
}

/**
 * 排序阶段的判重身份。
 *
 * 普通节点用内容指纹就够：上游合并已按指纹去重，这里只是兜底。
 * 信息节点不行——`剩余流量：…`、`🇸🇬 SG 名称 ｜ 70G/250G` 这类节点的节点体都是
 * `{type:"direct"}`，指纹完全一致，只按指纹判重会把它们并成一条，必须把名称算进去。
 * 与 `mergeNodeDedupeKey` 保持同一套语义，两处口径分叉就会「合并时还在、排序后消失」。
 */
function nodeOrderIdentity(node: ParsedNode): string {
  const key = nodeRenameKey(node);
  const name = typeof node.name === "string" ? node.name.trim() : "";
  return isSubscriptionInfoNodeName(name) ? `${name}\u0000${key}` : key;
}

/**
 * 按顺序表稳定重排节点。
 *
 * 返回新数组；顺序表为空或没有任何命中时原样返回入参，避免调用方白拷贝一次大数组。
 *
 * 顺序表存的是内容指纹，而一个指纹可能对应多个节点（见 `nodeOrderIdentity`），
 * 所以索引按「指纹 → 节点组」保存，命中时把整组按原相对顺序放到该位置。
 */
export function applyNodeOrder<T extends ParsedNode>(nodes: T[], order: string[]): T[] {
  if (order.length === 0 || nodes.length === 0) return nodes;

  const byKey = new Map<string, T[]>();
  for (const node of nodes) {
    const key = nodeRenameKey(node);
    const group = byKey.get(key);
    if (group) group.push(node);
    else byKey.set(key, [node]);
  }

  const emitted = new Set<string>();
  const head: T[] = [];
  for (const key of order) {
    const group = byKey.get(key);
    if (!group) continue;
    for (const node of group) {
      const identity = nodeOrderIdentity(node);
      if (emitted.has(identity)) continue;
      emitted.add(identity);
      head.push(node);
    }
  }
  if (head.length === 0) return nodes;

  const out = [...head];
  for (const node of nodes) {
    const identity = nodeOrderIdentity(node);
    if (emitted.has(identity)) continue;
    emitted.add(identity);
    out.push(node);
  }
  return out;
}
