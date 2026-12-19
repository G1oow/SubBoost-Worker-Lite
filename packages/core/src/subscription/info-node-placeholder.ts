import type { ParsedNode, SSNode } from "../types/node";
import { isSubscriptionInfoNodeName } from "./info-node-name";

/**
 * 信息节点的兼容占位节点。
 *
 * 信息节点（监控源流量、空订阅提示）只承载文本，本来不用于连接。此前它写成
 * `type: direct`：mihomo 认得，但 Karing / NekoBox / Routa 等基于 sing-box 的客户端
 * 解析 Clash 订阅时会报 `unsupported type [direct]`，或直接把这些节点丢掉。
 *
 * 改成固定占位 ss 端点：所有 Clash 与 sing-box 内核都认识这个协议，节点能正常出现在
 * 节点列表里；端点本身连不上（127.0.0.1:1），不会被误当成可用代理。
 * 内部标记以下划线开头，不写进 YAML，也不参与内容指纹。
 */
export const INFO_NODE_PLACEHOLDER_KEY = "_infoNodePlaceholder";
export const INFO_NODE_PLACEHOLDER_SERVER = "127.0.0.1";
export const INFO_NODE_PLACEHOLDER_PORT = 1;
export const INFO_NODE_PLACEHOLDER_CIPHER = "aes-128-gcm";
export const INFO_NODE_PLACEHOLDER_PASSWORD = "subboost-info-node";

export function createInfoNodePlaceholder(name: string): SSNode {
  return {
    name,
    type: "ss",
    server: INFO_NODE_PLACEHOLDER_SERVER,
    port: INFO_NODE_PLACEHOLDER_PORT,
    cipher: INFO_NODE_PLACEHOLDER_CIPHER,
    password: INFO_NODE_PLACEHOLDER_PASSWORD,
    [INFO_NODE_PLACEHOLDER_KEY]: true,
  };
}

export function isInfoNodePlaceholder(node: ParsedNode | Record<string, unknown>): boolean {
  return (node as Record<string, unknown>)[INFO_NODE_PLACEHOLDER_KEY] === true;
}

/**
 * 输出前把旧快照 / 第三方订阅里的 `type: direct` 信息节点换成占位 ss。
 *
 * 只在生成阶段改写输出：合并、改名、排序与分享链接仍按原始节点算身份，
 * 已经保存的改名键、顺序条目与旧快照因此不会失配。名称与 `_` 内部字段原样保留。
 */
export function toClientCompatibleInfoNode<T extends ParsedNode>(node: T): T {
  if (!node || typeof node !== "object") return node;
  if (node.type !== "direct") return node;
  const name = typeof node.name === "string" ? node.name : "";
  if (!isSubscriptionInfoNodeName(name)) return node;

  const internals: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as unknown as Record<string, unknown>)) {
    if (key.startsWith("_")) internals[key] = value;
  }
  return { ...createInfoNodePlaceholder(name), ...internals } as T;
}
