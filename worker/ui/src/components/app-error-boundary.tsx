import * as React from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { Button } from "@subboost/ui/components/ui/button";
import { Icon } from "@subboost/ui/components/ui/icon";

/**
 * 管理端顶层错误边界。
 *
 * 以前 `main.tsx` 直接渲染 `<App />`：任何一个面板抛错都会让整页变成空白，
 * 用户只能自己想到去刷新。这里兜住渲染异常，给「重试」与「刷新页面」两个动作。
 *
 * 兜底界面**只显示错误名**，不显示 message 原文与堆栈：接口报错里可能带着
 * 订阅链接、上游地址甚至凭据片段，白屏界面不该成为它们的出口。
 */
export type AppErrorBoundaryProps = {
  children: React.ReactNode;
  /** 外部状态变化时自动复位（例如切换页面/重新登录后希望再试一次） */
  resetKey?: unknown;
};

type AppErrorBoundaryState = {
  error: Error | null;
};

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error("未知错误") };
  }

  componentDidCatch(error: unknown): void {
    // 只记录错误名：排障靠名字与复现步骤，堆栈与 message 可能带凭据
    const name = error instanceof Error ? error.name : typeof error;
    console.error(`[AppErrorBoundary] 渲染异常：${name}`);
  }

  componentDidUpdate(prevProps: AppErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  private handleReload = (): void => {
    if (typeof window !== "undefined") window.location.reload();
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex min-h-[60vh] items-center justify-center px-4 py-24">
        <div
          role="alert"
          className="w-full max-w-md rounded-xl border border-card-border bg-surface-raised p-6 text-center shadow-(--surface-shadow)"
        >
          <span className="mx-auto flex size-10 items-center justify-center rounded-full bg-ink/5 text-warning-note-fg">
            <Icon icon={TriangleAlert} size="lg" />
          </span>
          <h1 className="mt-3 text-base font-semibold text-fg">界面出错了</h1>
          <p className="mt-1 break-words text-sm text-fg-45">
            某个面板渲染失败，页面已停止更新。可以重试，或刷新页面重新加载。
          </p>
          <p className="mt-2 text-2xs text-fg-35">错误类型：{error.name}</p>
          <div className="mt-5 flex flex-col justify-center gap-2 sm:flex-row">
            <Button variant="secondary" onClick={this.handleRetry}>
              <Icon icon={RotateCcw} />
              重试
            </Button>
            <Button onClick={this.handleReload}>刷新页面</Button>
          </div>
        </div>
      </div>
    );
  }
}
