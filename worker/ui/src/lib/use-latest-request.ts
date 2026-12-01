import * as React from "react";

export type LatestRequest = {
  /** 单调递增的请求序号：只有最新序号允许写回状态 */
  id: number;
  /** 本次请求的取消信号；被下一轮请求或组件卸载 abort */
  signal: AbortSignal;
};

export type UseLatestRequest = {
  /** 开始一轮新请求：上一轮立刻 abort，旧响应即使后到也会被判为过期 */
  begin: () => LatestRequest;
  isLatest: (id: number) => boolean;
};

/**
 * 「只认最新一次请求」的守卫。
 *
 * 用法：`const request = begin();` 把 `request.signal` 传给 fetch；
 * 写状态前用 `isLatest(request.id)` 判断，组件卸载后所有请求都会被 abort，
 * 晚到的响应不会再把旧数据写回。
 */
export function useLatestRequest(): UseLatestRequest {
  const sequence = React.useRef(0);
  const activeController = React.useRef<AbortController | null>(null);

  React.useEffect(
    () => () => {
      // 卸载时先让序号失效，再 abort：晚到的 catch/finally 都会走「非最新」分支
      sequence.current += 1;
      activeController.current?.abort();
      activeController.current = null;
    },
    []
  );

  const begin = React.useCallback((): LatestRequest => {
    sequence.current += 1;
    activeController.current?.abort();
    const controller = new AbortController();
    activeController.current = controller;
    return { id: sequence.current, signal: controller.signal };
  }, []);

  const isLatest = React.useCallback((id: number) => id === sequence.current, []);

  return React.useMemo(() => ({ begin, isLatest }), [begin, isLatest]);
}

/** 判断是否为取消类错误：调用方据此静默退出，不弹错误提示 */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}
