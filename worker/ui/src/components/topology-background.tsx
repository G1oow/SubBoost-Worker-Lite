import * as React from "react";
import { cn } from "@subboost/ui/lib/utils";

/**
 * 全站拓扑流动背景。
 * 图形放在 public 下的两张 SVG 里，而不是在 TSX 里手写 SVG：
 * 业务代码只允许通过 lucide + `<Icon>` 渲染图标，装饰性背景图走静态资源。
 * 深浅两套线条颜色各一张，靠 `theme-when-*` 互斥显示；SVG 内部自己跑
 * stroke-dashoffset 动画，并在 `prefers-reduced-motion` 下停掉。
 */
export function TopologyBackground({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      data-testid="topology-background"
      className={cn("topology-background", className)}
    >
      <img
        alt=""
        aria-hidden="true"
        draggable={false}
        src="/topology-dark.svg"
        className="topology-background__image theme-when-dark"
      />
      <img
        alt=""
        aria-hidden="true"
        draggable={false}
        src="/topology-light.svg"
        className="topology-background__image theme-when-light"
      />
    </div>
  );
}
