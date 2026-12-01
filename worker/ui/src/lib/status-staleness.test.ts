import { describe, expect, it } from "vitest";
import { describeStatusStaleness } from "./status-staleness";
import type { StatusRecord } from "./types";

const NOW = Date.parse("2026-10-12T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

function status(patch: Partial<StatusRecord> = {}): StatusRecord {
  return {
    lastRunAt: "2026-10-12T11:00:00.000Z",
    lastTrigger: "cron",
    durationMs: 1000,
    sources: [],
    subscriptions: [],
    ...patch,
  };
}

describe("describeStatusStaleness", () => {
  it("没有状态记录时不提示", () => {
    expect(describeStatusStaleness(null, 24 * HOUR, NOW)).toBeNull();
  });

  it("最近一次全成功且未超时就保持安静", () => {
    expect(
      describeStatusStaleness(status({ ok: true, lastSuccessAt: new Date(NOW - HOUR).toISOString() }), 24 * HOUR, NOW)
    ).toBeNull();
  });

  it("旧版本记录没有 ok/lastSuccessAt 时不误报", () => {
    expect(describeStatusStaleness(status(), 24 * HOUR, NOW)).toBeNull();
  });

  it("整轮失败时说明失败原因与上次成功时间", () => {
    const result = describeStatusStaleness(
      status({
        ok: false,
        error: "upstream timeout",
        lastSuccessAt: new Date(NOW - 3 * HOUR).toISOString(),
      }),
      24 * HOUR,
      NOW
    );
    expect(result?.tone).toBe("warning");
    expect(result?.message).toContain("最近一次刷新未完成：upstream timeout");
    expect(result?.message).toContain("上次成功刷新在 3 小时前");
  });

  it("从未成功过时用 danger 提示没有成功记录", () => {
    const result = describeStatusStaleness(status({ ok: false, error: "locked" }), 24 * HOUR, NOW);
    expect(result?.tone).toBe("danger");
    expect(result?.message).toContain("还没有成功刷新记录");
  });

  it("超过阈值仍未失败时提示陈旧", () => {
    const result = describeStatusStaleness(
      status({ ok: true, lastSuccessAt: new Date(NOW - 30 * HOUR).toISOString() }),
      24 * HOUR,
      NOW
    );
    expect(result?.tone).toBe("warning");
    expect(result?.message).toContain("已超过预期刷新间隔（24 小时）");
    expect(result?.message).toContain("上次成功刷新在 1 天前");
  });

  it("阈值缺失或非法时不做陈旧推断", () => {
    const stale = status({ ok: true, lastSuccessAt: new Date(NOW - 30 * HOUR).toISOString() });
    expect(describeStatusStaleness(stale, undefined, NOW)).toBeNull();
    expect(describeStatusStaleness(stale, Number.NaN, NOW)).toBeNull();
    expect(describeStatusStaleness(stale, 0, NOW)).toBeNull();
  });
});
