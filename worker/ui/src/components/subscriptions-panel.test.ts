// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "../lib/types";
import { SubscriptionsPanel } from "./subscriptions-panel";

/**
 * 守护「修改订阅的绑定源时报 400 源不存在」这条回归：
 * 源被删掉后，订阅的 sourceIds 里仍留着它的 id。旧实现把整份 sourceIds 当成勾选态
 * 直接回传，后端校验必然 400，而界面上根本看不到那个 id，用户无从下手。
 */

/** 源已被删除，但订阅里仍保留的残留 id */
const DANGLING_SOURCE_ID = "dangling-source-id";

const STATE: AppState = {
  // 版本号只是占位：这条用例不断言版本，避免版本升级时跟着红
  app: { name: "SubBoost Lite", version: "0.0.0" },
  sources: [
    {
      id: "s1",
      name: "示例源 A",
      kind: "remote",
      url: "https://example.com/sub?token=<token>",
      enabled: true,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    },
  ],
  subscriptions: [
    {
      id: "sub1",
      name: "默认订阅",
      sourceIds: ["s1", DANGLING_SOURCE_ID],
      sourceMode: "explicit",
      chainIds: [],
      monitorNodeIds: [],
      link: "https://worker.example.com/sub/tokenvalue",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    },
  ],
  config: {},
  configIsDefault: true,
  status: null,
};

const noopAsync = async () => {};
afterEach(cleanup);

/**
 * jsdom 没有 ResizeObserver：弹窗里的 Radix Switch 通过 use-size 依赖它，
 * 不 stub 的话一打开「修改订阅」就抛 ResizeObserver is not defined。
 */
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});
afterEach(cleanup);

describe("SubscriptionsPanel 修改订阅的绑定源", () => {
  it("只提交现存源，残留的已删除源不再让后端 400", async () => {
    const onUpdate = vi.fn(noopAsync);
    render(
      React.createElement(SubscriptionsPanel, {
        state: STATE,
        onCreate: noopAsync,
        onRotate: noopAsync,
        onDelete: noopAsync,
        onUpdate,
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "修改 默认订阅 的源" }));

    // 弹窗要说明这个订阅还挂着已删除的源，而不是让用户面对一串看不见的 id
    expect(await screen.findByText(/1 个已被删除的源/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(onUpdate).toHaveBeenCalledWith("sub1", {
      name: "默认订阅",
      sourceIds: ["s1"],
      sourceMode: "explicit",
      chainIds: [],
    monitorNodeIds: [],
    });
  });

  it("源被全部删除后，已存在的订阅仍然可见可操作（不再显示「请先添加源」空态）", () => {
    render(
      React.createElement(SubscriptionsPanel, {
        state: { ...STATE, sources: [] },
        onCreate: noopAsync,
        onRotate: noopAsync,
        onDelete: noopAsync,
        onUpdate: noopAsync,
      })
    );

    // 后端在源全删时仍保留订阅（空绑定，链接照常出提示节点），管理端不能把它藏起来
    expect(screen.getByText("默认订阅")).toBeTruthy();
    expect(screen.queryByText(/请先添加源/)).toBeNull();
    expect(screen.getByRole("button", { name: "修改 默认订阅 的源" })).toBeTruthy();
  });


  it("没有残留源时不存在误导性提示", async () => {
    render(
      React.createElement(SubscriptionsPanel, {
        state: {
          ...STATE,
          subscriptions: [{ ...STATE.subscriptions[0], sourceIds: ["s1"] }],
        },
        onCreate: noopAsync,
        onRotate: noopAsync,
        onDelete: noopAsync,
        onUpdate: noopAsync,
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "修改 默认订阅 的源" }));
    expect(await screen.findByRole("button", { name: "保存修改" })).toBeTruthy();
    expect(screen.queryByText(/已被删除的源/)).toBeNull();
  });
});

describe("SubscriptionsPanel 没有可用绑定源", () => {
  it("卡片红字说明只会输出提示节点，并且不显示成「全部启用源」", () => {
    render(
      React.createElement(SubscriptionsPanel, {
        state: {
          ...STATE,
          subscriptions: [{ ...STATE.subscriptions[0], sourceIds: [], sourceMode: "explicit" }],
        },
        onCreate: noopAsync,
        onRotate: noopAsync,
        onDelete: noopAsync,
      })
    );

    expect(screen.getByText("未绑定源")).toBeTruthy();
    expect(screen.getByText(/绑定的源已被删除/)).toBeTruthy();
    expect(screen.getByText(/当前订阅暂无绑定源/)).toBeTruthy();
    expect(screen.queryByText("全部启用源")).toBeNull();
  });

  it("关掉「聚合全部启用源」后保存，提交的是 explicit 的空绑定而不是 all", async () => {
    const onUpdate = vi.fn(noopAsync);
    render(
      React.createElement(SubscriptionsPanel, {
        state: {
          ...STATE,
          subscriptions: [{ ...STATE.subscriptions[0], sourceIds: [], sourceMode: "all" }],
        },
        onCreate: noopAsync,
        onRotate: noopAsync,
        onDelete: noopAsync,
        onUpdate,
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "修改 默认订阅 的源" }));
    fireEvent.click(await screen.findByRole("switch", { name: /聚合全部启用源/ }));
    // 一个源都没勾：必须明说只会剩一个提示节点，而不是悄悄回到全部启用源
    expect(await screen.findByText(/没有勾选任何源/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(onUpdate).toHaveBeenCalledWith("sub1", {
      name: "默认订阅",
      sourceIds: [],
      sourceMode: "explicit",
      chainIds: [],
    monitorNodeIds: [],
    });
  });
});

describe("SubscriptionsPanel 首屏不加载分享弹窗", () => {
  it("分享与 age 弹窗只在点开时才挂载", async () => {
    render(
      React.createElement(SubscriptionsPanel, {
        state: STATE,
        onCreate: noopAsync,
        onRotate: noopAsync,
        onDelete: noopAsync,
      })
    );

    // 首屏既没有弹窗，也没有二维码（qrcode.react 在懒加载的 chunk 里）
    expect(screen.queryAllByRole("dialog")).toHaveLength(0);
    expect(document.querySelector("canvas")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "分享 默认订阅 二维码" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(await screen.findByText(/链接等同于访问凭据/)).toBeTruthy();
  });

  it("age 弹窗同样按需加载", async () => {
    render(
      React.createElement(SubscriptionsPanel, {
        state: STATE,
        onCreate: noopAsync,
        onRotate: noopAsync,
        onDelete: noopAsync,
      })
    );

    expect(screen.queryByText("age 加密订阅")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "默认订阅 的 age 加密订阅" }));
    expect(await screen.findByText("age 加密订阅")).toBeTruthy();
  });

  /**
   * 源码守卫：回退成静态 import 时首屏会重新把 qrcode.react 拉下来，
   * 而且静态引入不会让任何渲染测试变红，只有 chunk 体积会悄悄涨回去。
   */
  it("分享 / age 弹窗保持动态 import，分包规则保留二维码独立 chunk", () => {
    const panelSource = readFileSync(join(__dirname, "subscriptions-panel.tsx"), "utf8");
    for (const mod of ["subscription-share-dialog", "subscription-age-dialog"]) {
      expect(panelSource).not.toContain(`from "./${mod}"`);
      expect(panelSource).toContain(`import("./${mod}")`);
    }

    const viteConfig = readFileSync(join(__dirname, "..", "..", "vite.config.ts"), "utf8");
    expect(viteConfig).toContain("codeSplitting");
    for (const group of ["react", "radix", "qrcode"]) {
      expect(viteConfig).toContain(`name: "${group}"`);
    }
  });
});
