export const TOPOLOGY_BACKGROUND_STORAGE_KEY = "subboost-topology-background";

/** 明确的偏好值才生效；缺失或损坏一律返回 null，交给默认策略。 */
export function parseTopologyPreference(value: unknown): boolean | null {
  if (value === "1" || value === 1 || value === true) return true;
  if (value === "0" || value === 0 || value === false) return false;
  return null;
}

function resolveStorage(storage?: Storage): Storage | null {
  if (storage) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * 是否显示拓扑背景。
 *
 * 有显式偏好时以用户选择为准；否则尊重系统「减少动效」：开启但不动画
 * 仍然会持续走 SVG 内的 dash 动画，对这类用户等于没有降级，所以默认关闭。
 */
export function readTopologyPreference(
  storage?: Storage,
  reducedMotion?: boolean
): boolean {
  const target = resolveStorage(storage);
  if (target) {
    try {
      const stored = parseTopologyPreference(target.getItem(TOPOLOGY_BACKGROUND_STORAGE_KEY));
      if (stored !== null) return stored;
    } catch {
      // 存储不可用时继续走默认策略
    }
  }
  return !(reducedMotion ?? prefersReducedMotion());
}

export function writeTopologyPreference(enabled: boolean, storage?: Storage): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(TOPOLOGY_BACKGROUND_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // 存储不可用时仅本次会话生效
  }
}
