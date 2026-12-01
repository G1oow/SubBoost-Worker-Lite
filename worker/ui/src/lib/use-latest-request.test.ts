// @vitest-environment jsdom
import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useLatestRequest } from "./use-latest-request";

describe("useLatestRequest", () => {
  it("start a new request aborts the previous one and invalidates its id", () => {
    const { result } = renderHook(() => useLatestRequest());

    const first = result.current.begin();
    const second = result.current.begin();

    expect(first.signal.aborted).toBe(true);
    expect(result.current.isLatest(first.id)).toBe(false);
    expect(result.current.isLatest(second.id)).toBe(true);
  });

  it("unmount aborts the in-flight request so late responses cannot write back", () => {
    const { result, unmount } = renderHook(() => useLatestRequest());

    const request = result.current.begin();
    expect(request.signal.aborted).toBe(false);

    unmount();

    expect(request.signal.aborted).toBe(true);
    expect(result.current.isLatest(request.id)).toBe(false);
  });

  it("a late response from an older request never overwrites the latest state", async () => {
    let resolveFirst: ((value: string) => void) | null = null;
    let resolveSecond: ((value: string) => void) | null = null;
    const first = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<string>((resolve) => {
      resolveSecond = resolve;
    });

    const { result } = renderHook(() => {
      const guard = useLatestRequest();
      const [value, setValue] = React.useState("");
      const load = React.useCallback(
        async (task: Promise<string>) => {
          const request = guard.begin();
          const next = await task;
          if (!guard.isLatest(request.id)) return;
          setValue(next);
        },
        [guard]
      );
      return { value, load };
    });

    let firstRun: Promise<void>;
    let secondRun: Promise<void>;
    act(() => {
      firstRun = result.current.load(first);
      secondRun = result.current.load(second);
    });

    // 第二次请求先返回，随后第一次请求才姗姗来迟：旧响应必须被丢弃
    await act(async () => {
      resolveSecond?.("最新");
      await secondRun!;
    });
    expect(result.current.value).toBe("最新");

    await act(async () => {
      resolveFirst?.("过期");
      await firstRun!;
    });
    expect(result.current.value).toBe("最新");
  });
});
