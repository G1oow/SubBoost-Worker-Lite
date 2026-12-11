/**
 * 记录版本比较（纯函数，无运行时依赖）。
 *
 * 「客户端手里这份数据的版本」在服务端与浏览器里必须是同一套口径：管理端拿它做乐观并发的
 * `baseUpdatedAt`，服务端拿它和存储里的当前值比对。两处各写一份时，只要有一边改了比较方式
 * （比如从字典序换成时间戳解析），冲突检测就会在无声中失效——一边发的值另一边永远认不出来。
 *
 * 时间戳是 ISO 8601（`new Date().toISOString()`），定长且带时区，字典序即时间序。
 */

/** 一组记录里最新的 `updatedAt`；空集合返回空串（没有可比较的版本） */
export function latestUpdatedAt(items: ReadonlyArray<{ updatedAt?: string }>): string {
  let latest = "";
  for (const item of items) {
    const value = typeof item.updatedAt === "string" ? item.updatedAt : "";
    if (value > latest) latest = value;
  }
  return latest;
}
