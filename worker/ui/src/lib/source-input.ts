import type { SourceDto, SourceInput } from "./types";

/**
 * 把读到的源转回写接口的入参。
 *
 * 保存源是整表替换：删除源也走 `PUT /api/sources`，因此这张转换必须在
 * 「编辑弹窗保存」与「列表里删除」两条路径上完全一致——各写一份时，
 * 少带一个字段就会在删除时静默把该字段清空。
 */
export function toSourceInput(source: SourceDto): SourceInput {
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    ...(source.kind === "remote" ? { url: source.url } : {}),
    ...(source.kind === "manual" ? { manualText: source.manualText } : {}),
    ...(source.kind === "monitor" && source.monitorConfig
      ? { monitorConfig: source.monitorConfig }
      : {}),
    enabled: source.enabled,
    ...(source.userAgent ? { userAgent: source.userAgent } : {}),
    ...(source.nodeRenames && Object.keys(source.nodeRenames).length > 0
      ? { nodeRenames: source.nodeRenames }
      : {}),
    ...(source.nodeNameTemplate ? { nodeNameTemplate: source.nodeNameTemplate } : {}),
  };
}