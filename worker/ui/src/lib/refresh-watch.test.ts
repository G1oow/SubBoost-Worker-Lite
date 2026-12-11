import { describe, expect, it, vi } from "vitest";
import {
  REFRESH_POLL_INTERVAL_MS,
  REFRESH_POLL_MAX_MS,
  watchRefreshCompletion,
} from "./refresh-watch";
import type { AppState } from "./types";

/**
 * 刷新完成轮询的守卫。
 *
 * 服务端预算是 12 分钟、单请求超时只有 20 秒，超时后必须靠轮询 `/api/state`
 * 等到 `refreshInProgress` 变回 false。这里全部用注入的假 `sleep` / `now`，
 * 测试不做真实等待。
 */

function makeState(overrides: Partial<AppState> = {}): AppState {
  return {
    app: { name: "SubBoost Lite", version: "0.0.0" },
    sources: [],
    subscriptions: [],
    config: {},
    configIsDefault: true,
    status: null,
    ...overrides,
  };
}

/** 假时钟：`sleep` 直接推进时间，`now` 读它，测试零等待 */
function makeClock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms;
    },
  };
}

describe("watchRefreshCompletion", () => {
  it("首次轮询就不在刷新中：一次 poll 后直接返回", async () => {
    const clock = makeClock();
    const poll = vi.fn(async () => makeState({ refreshInProgress: false }));
    const onState = vi.fn();

    const result = await watchRefreshCompletion({
      poll,
      isRunning: (state) => state.refreshInProgress === true,
      onState,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result.timedOut).toBe(false);
    expect(result.polls).toBe(1);
    expect(result.state?.refreshInProgress).toBe(false);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenCalledTimes(1);
  });

  it("第 3 次轮询转为结束：polls 为 3，onState 被调用 3 次", async () => {
    const clock = makeClock();
    let calls = 0;
    const poll = vi.fn(async () => {
      calls += 1;
      return makeState({ refreshInProgress: calls < 3 });
    });
    const onState = vi.fn();

    const result = await watchRefreshCompletion({
      poll,
      isRunning: (state) => state.refreshInProgress === true,
      onState,
      intervalMs: 3_000,
      maxWaitMs: 60_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result.timedOut).toBe(false);
    expect(result.polls).toBe(3);
    expect(poll).toHaveBeenCalledTimes(3);
    expect(onState).toHaveBeenCalledTimes(3);
    // 每次回调拿到的都是当次轮询的状态，调用方据此把最新状态写回界面
    expect(onState.mock.calls.at(-1)?.[0]).toMatchObject({ refreshInProgress: false });
  });

  it("poll 持续抛错：到 maxWaitMs 返回 timedOut，不抛出", async () => {
    const clock = makeClock();
    const poll = vi.fn(async () => {
      throw new Error("Failed to fetch");
    });

    const result = await watchRefreshCompletion({
      poll,
      isRunning: () => true,
      intervalMs: 1_000,
      maxWaitMs: 5_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result.timedOut).toBe(true);
    // 一次成功都没有：state 保持 null，调用方据此只能说「仍在后台」
    expect(result.state).toBeNull();
    expect(result.polls).toBeGreaterThan(1);
  });

  it("poll 中途失败后仍保留最后一次成功状态，并在结束时按它收敛", async () => {
    const clock = makeClock();
    let calls = 0;
    const poll = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw new Error("Failed to fetch");
      return makeState({ refreshInProgress: calls < 3 });
    });

    const result = await watchRefreshCompletion({
      poll,
      isRunning: (state) => state.refreshInProgress === true,
      intervalMs: 1_000,
      maxWaitMs: 30_000,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result.timedOut).toBe(false);
    expect(result.polls).toBe(3);
    expect(result.state?.refreshInProgress).toBe(false);
  });

  it("默认轮询间隔与上限与契约一致", () => {
    expect(REFRESH_POLL_INTERVAL_MS).toBe(3_000);
    expect(REFRESH_POLL_MAX_MS).toBe(10 * 60 * 1000);
  });
});
