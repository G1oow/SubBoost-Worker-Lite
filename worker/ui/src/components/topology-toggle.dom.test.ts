// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AppShell } from "./app-shell";

const NAV_ITEMS = [
  { id: "dashboard", label: "仪表板" },
  { id: "sources", label: "源管理" },
];

afterEach(() => {
  cleanup();
});

function renderShell() {
  return render(
    React.createElement(
      AppShell,
      {
        title: "SubBoost Lite",
        version: "test",
        navItems: NAV_ITEMS,
        activeNav: "dashboard",
        onNavigate: () => {},
      },
      React.createElement("p", null, "content")
    )
  );
}

describe("topology background toggle", () => {
  it("mounts the background by default and removes it from the header toggle", () => {
    renderShell();

    expect(screen.getByTestId("topology-background")).toBeTruthy();
    const toggle = screen.getByLabelText("关闭拓扑背景");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(toggle);

    expect(screen.queryByTestId("topology-background")).toBeNull();
    const reopen = screen.getByLabelText("开启拓扑背景");
    expect(reopen.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(reopen);

    expect(screen.getByTestId("topology-background")).toBeTruthy();
  });
});
