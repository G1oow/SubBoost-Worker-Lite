// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "./segmented-control";

/**
 * 分段控件的键盘导航分支只能在 jsdom 里覆盖：
 * `motion-branches.test.ts` 用 renderToStaticMarkup，拿不到事件回调。
 *
 * 本文件只用 createElement（不用 JSX）：vitest 的 include 只匹配 `*.test.ts`。
 */

const OPTIONS = [
  { id: "a", label: "甲" },
  { id: "b", label: "乙" },
  { id: "c", label: "丙" },
];

function renderControl(overrides: {
  options?: Array<{ id: string; label: string }>;
  activeId?: string;
} = {}) {
  const onSelect = vi.fn();
  const view = render(
    React.createElement(SegmentedControl, {
      options: overrides.options ?? OPTIONS,
      activeId: overrides.activeId ?? "a",
      onSelect,
      label: "分段",
      layoutGroupId: "test",
    })
  );
  const tablist = view.container.querySelector('[role="tablist"]') as HTMLElement;
  return { onSelect, tablist, view };
}

afterEach(() => {
  cleanup();
});

describe("SegmentedControl 键盘导航", () => {
  it("ArrowRight / ArrowDown 移到下一项，末尾回绕到首项", () => {
    for (const key of ["ArrowRight", "ArrowDown"]) {
      const { onSelect, tablist } = renderControl({ activeId: "c" });
      fireEvent.keyDown(tablist, { key });
      expect(onSelect, key).toHaveBeenCalledWith("a");
      cleanup();
    }
  });

  it("ArrowLeft / ArrowUp 移到上一项，首项回绕到末项", () => {
    for (const key of ["ArrowLeft", "ArrowUp"]) {
      const { onSelect, tablist } = renderControl({ activeId: "a" });
      fireEvent.keyDown(tablist, { key });
      expect(onSelect, key).toHaveBeenCalledWith("c");
      cleanup();
    }
  });

  it("Home 回到首项、End 到末项", () => {
    const home = renderControl({ activeId: "b" });
    fireEvent.keyDown(home.tablist, { key: "Home" });
    expect(home.onSelect).toHaveBeenCalledWith("a");
    cleanup();

    const end = renderControl({ activeId: "b" });
    fireEvent.keyDown(end.tablist, { key: "End" });
    expect(end.onSelect).toHaveBeenCalledWith("c");
  });

  it("其它按键不改变选中项", () => {
    const { onSelect, tablist } = renderControl({ activeId: "b" });
    fireEvent.keyDown(tablist, { key: "Tab" });
    fireEvent.keyDown(tablist, { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("没有选项时按键不报错也不选中", () => {
    const { onSelect, tablist } = renderControl({ options: [], activeId: "a" });
    expect(() => fireEvent.keyDown(tablist, { key: "ArrowRight" })).not.toThrow();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("SegmentedControl roving tabIndex", () => {
  it("只有当前项是可 Tab 落点，activeId 不在选项里时退回首项", () => {
    const matched = renderControl({ activeId: "b" });
    const tabs = matched.view.container.querySelectorAll('[role="tab"]');
    expect(Array.from(tabs).map((tab) => tab.getAttribute("tabindex"))).toEqual(["-1", "0", "-1"]);
    cleanup();

    const missing = renderControl({ activeId: "not-exist" });
    const fallbackTabs = missing.view.container.querySelectorAll('[role="tab"]');
    expect(Array.from(fallbackTabs).map((tab) => tab.getAttribute("tabindex"))).toEqual([
      "0",
      "-1",
      "-1",
    ]);
  });

  it("点选与选中态仍然生效", () => {
    const { onSelect } = renderControl({ activeId: "a" });
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.click(tabs[1]);
    expect(onSelect).toHaveBeenCalledWith("b");
  });
});
