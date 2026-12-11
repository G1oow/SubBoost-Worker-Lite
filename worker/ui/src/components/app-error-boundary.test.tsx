// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppErrorBoundary } from "./app-error-boundary";

/**
 * 错误边界守卫。
 *
 * 以前渲染异常会让整页白屏，用户只能自己想到去刷新。这里钉住三件事：
 * 兜底界面出现（不是白屏）、「重试」能让子树重新渲染、兜底文案里不出现
 * 原始 message 与堆栈（接口报错可能带订阅链接甚至凭据片段）。
 */

/**
 * 会抛错的子组件：抛不抛由模块级标记决定。
 * 用标记而不是 props，才能在「点重试」之后不重新挂载边界、直接观察子树重渲染。
 */
let boom = false;

function FlakyChild() {
  if (boom) throw new Error("上游地址 https://example.com/sub?token=<token> 不可达");
  return <p>正常内容</p>;
}

beforeEach(() => {
  boom = false;
  // React 会把边界捕获到的异常打到 console.error：这里静音，避免污染测试输出
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AppErrorBoundary", () => {
  it("子组件抛错时显示兜底界面，而不是白屏", () => {
    boom = true;
    render(
      <AppErrorBoundary>
        <FlakyChild />
      </AppErrorBoundary>
    );

    expect(screen.getByRole("heading", { name: "界面出错了" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeTruthy();
  });

  it("兜底界面只显示错误名，不回显 message 原文与凭据", () => {
    boom = true;
    const { container } = render(
      <AppErrorBoundary>
        <FlakyChild />
      </AppErrorBoundary>
    );

    expect(container.textContent).toContain("错误类型：Error");
    // message 里带着订阅链接与 token 占位符：一个字都不许出现
    expect(container.textContent).not.toContain("example.com");
    expect(container.textContent).not.toContain("<token>");
    expect(container.textContent).not.toContain("不可达");
  });

  it("点「重试」后子树重新渲染出正常内容", () => {
    boom = true;
    render(
      <AppErrorBoundary>
        <FlakyChild />
      </AppErrorBoundary>
    );
    expect(screen.getByRole("heading", { name: "界面出错了" })).toBeTruthy();

    // 「修好」之后点重试：边界清空错误状态，子树重新渲染
    boom = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    expect(screen.queryByRole("heading", { name: "界面出错了" })).toBeNull();
    expect(screen.getByText("正常内容")).toBeTruthy();
  });

  it("resetKey 变化时自动复位", () => {
    boom = true;
    const { rerender } = render(
      <AppErrorBoundary resetKey="a">
        <FlakyChild />
      </AppErrorBoundary>
    );
    expect(screen.getByRole("heading", { name: "界面出错了" })).toBeTruthy();

    boom = false;
    rerender(
      <AppErrorBoundary resetKey="b">
        <FlakyChild />
      </AppErrorBoundary>
    );

    expect(screen.queryByRole("heading", { name: "界面出错了" })).toBeNull();
    expect(screen.getByText("正常内容")).toBeTruthy();
  });

  it("没有异常时直接渲染子树", () => {
    render(
      <AppErrorBoundary>
        <FlakyChild />
      </AppErrorBoundary>
    );

    expect(screen.getByText("正常内容")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "界面出错了" })).toBeNull();
  });
});
