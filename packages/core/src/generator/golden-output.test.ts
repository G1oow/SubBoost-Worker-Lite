import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateClashConfig, generateClashYaml } from "./index";
import { GOLDEN_CASES, richScenario } from "./golden-cases";
import type { ResolvedProxyChain } from "@subboost/core/subscription/chain-nodes";

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__");

function readFixture(name: string): string {
  return readFileSync(path.join(FIXTURE_DIR, name), "utf8");
}

/**
 * 黄金输出守护：fixture 由重构前的实现生成，重构（拆 `generateClashConfig`、合并重复实现）后
 * 必须逐字相同。它比逐个字段断言更能兜住"顺序/格式"这类静默变化。
 */
describe("黄金输出：生成结果与 fixture 逐字一致", () => {
  for (const item of GOLDEN_CASES) {
    it(`${item.fixture}`, () => {
      expect(generateClashYaml(item.options())).toBe(readFixture(item.fixture));
    });
  }

  it("collect.chains 带出的是最终生效的链", () => {
    const collect: { chains?: ResolvedProxyChain[] } = {};
    generateClashConfig(richScenario(), collect);

    expect(collect.chains?.map((chain) => chain.name)).toEqual(["🇺🇸 美国链"]);
    expect(collect.chains?.[0]).toMatchObject({
      exitGroupName: "🇺🇸 美国链",
      relayGroupName: "🇺🇸 美国链 · 前置",
      landingNodes: ["美国落地-1", "美国落地-2"],
      relayNodes: ["日本中转"],
      status: "ok",
      active: true,
    });
  });
});
