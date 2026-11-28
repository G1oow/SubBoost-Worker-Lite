import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TopologyBackground } from "./topology-background";

describe("TopologyBackground", () => {
  it("renders both theme assets as a decorative layer", () => {
    const html = renderToStaticMarkup(React.createElement(TopologyBackground));

    expect(html).toContain('data-testid="topology-background"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('src="/topology-dark.svg"');
    expect(html).toContain('src="/topology-light.svg"');
    // 两张图靠主题类互斥显示，切主题时不需要重新挂载组件
    expect(html).toContain("theme-when-dark");
    expect(html).toContain("theme-when-light");
  });
});

describe("topology artwork", () => {
  const readArtwork = (name: string) =>
    readFileSync(join(__dirname, "..", "..", "public", name), "utf8");

  it("keeps separate dark and light line palettes with a reduced-motion fallback", () => {
    const dark = readArtwork("topology-dark.svg");
    const light = readArtwork("topology-light.svg");

    // 两套线条颜色必须真的不同，否则浅色主题只是在深色图上盖一层白
    expect(dark).toContain("#a5b4fc");
    expect(light).toContain("#2563eb");
    for (const svg of [dark, light]) {
      expect(svg).toContain("topologyFlow");
      expect(svg).toContain("topologyNode");
      expect(svg).toContain("prefers-reduced-motion");
    }
  });
});
