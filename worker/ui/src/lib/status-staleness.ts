import { formatDateTime, formatRelativeTime } from "./format";
import type { StatusRecord } from "./types";

export type StatusStaleness = {
  tone: "warning" | "danger";
  message: string;
};

function formatThreshold(ms: number): string {
  const hours = Math.round(ms / 3_600_000);
  return hours >= 1 ? `${hours} 小时` : `${Math.round(ms / 60_000)} 分钟`;
}

/**
 * 把「最近一次刷新是否失败」与「上次成功距今多久」收敛成一句提示。
 *
 * 旧版本 Worker 写下的状态没有 `ok` / `lastSuccessAt`：此时不推断、不告警，
 * 免得升级后把历史记录误报成失败。`now` 由调用方传入，测试才能固定时间。
 */
export function describeStatusStaleness(
  status: StatusRecord | null,
  staleAfterMs: number | undefined,
  now: number = Date.now()
): StatusStaleness | null {
  if (!status) return null;

  const lastSuccessMs = status.lastSuccessAt ? Date.parse(status.lastSuccessAt) : NaN;
  const hasSuccess = Number.isFinite(lastSuccessMs);
  const threshold =
    typeof staleAfterMs === "number" && Number.isFinite(staleAfterMs) && staleAfterMs > 0
      ? staleAfterMs
      : Number.POSITIVE_INFINITY;
  const stale = hasSuccess && now - lastSuccessMs > threshold;
  const runFailed = status.ok === false;

  if (!runFailed && !stale) return null;

  const successText = hasSuccess
    ? `上次成功刷新在 ${formatRelativeTime(status.lastSuccessAt, now)}（${formatDateTime(status.lastSuccessAt)}）`
    : "还没有成功刷新记录";
  const reasonText = runFailed
    ? `最近一次刷新未完成${status.error ? `：${status.error}` : ""}`
    : `已超过预期刷新间隔（${formatThreshold(threshold)}）`;

  return {
    tone: hasSuccess ? "warning" : "danger",
    message: `${reasonText}；${successText}。`,
  };
}
