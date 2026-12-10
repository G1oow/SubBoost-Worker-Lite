import type { AppState } from "./types";

/**
 * 刷新完成轮询。
 *
 * `POST /api/refresh` 是同步接口：服务端预算是 12 分钟，而普通请求超时只有 20 秒。
 * 超时并不代表刷新失败，服务端仍在跑（锁还在），只是这一轮响应没等回来。
 * 这里把「等结果」拆成独立的轮询：请求超时或撞上刷新锁时转成每隔几秒读一次
 * `/api/state`，直到 `refreshInProgress` 变回 false，再按最终 `status.ok` 给结论。
 *
 * 全部依赖可注入（`poll` / `sleep` / `now` / `onState`），不碰 DOM，可直接单测。
 */
export const REFRESH_POLL_INTERVAL_MS = 3_000;
/**
 * 轮询上限。刷新锁的 TTL 是 900 秒，这里取 10 分钟：
 * 到期不再无限等，如实告诉用户「仍在后台」，避免一个卡住的锁让页面永远转圈。
 */
export const REFRESH_POLL_MAX_MS = 10 * 60 * 1000;

export type RefreshWatchResult = {
  /** 最后一次轮询拿到的状态；一次都没拿到时为 null */
  state: AppState | null;
  /** 到达 maxWaitMs 仍在跑 */
  timedOut: boolean;
  /** 实际轮询次数 */
  polls: number;
};

export type RefreshWatchOptions = {
  poll: () => Promise<AppState>;
  isRunning: (state: AppState) => boolean;
  /** 每次成功轮询都回调，调用方据此把最新状态写回界面 */
  onState?: (state: AppState) => void;
  intervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export async function watchRefreshCompletion(
  options: RefreshWatchOptions
): Promise<RefreshWatchResult> {
  const intervalMs = options.intervalMs ?? REFRESH_POLL_INTERVAL_MS;
  const maxWaitMs = options.maxWaitMs ?? REFRESH_POLL_MAX_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAt = now();

  let state: AppState | null = null;
  let polls = 0;

  /**
   * 跑一次轮询。返回 true 表示已经收敛（不再 running）。
   * 单次失败不终止：`/api/state` 偶发失败（网络抖动、冷启动）不该让界面卡死，
   * 保留最后一次成功状态继续等下一轮即可。
   */
  const attempt = async (): Promise<boolean> => {
    polls += 1;
    try {
      const next = await options.poll();
      state = next;
      options.onState?.(next);
      return !options.isRunning(next);
    } catch {
      return false;
    }
  };

  if (await attempt()) return { state, timedOut: false, polls };

  while (now() - startedAt < maxWaitMs) {
    await sleep(intervalMs);
    if (now() - startedAt >= maxWaitMs) break;
    if (await attempt()) return { state, timedOut: false, polls };
  }

  return { state, timedOut: true, polls };
}
