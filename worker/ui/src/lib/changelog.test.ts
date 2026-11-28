import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHANGELOG, CHANGELOG_SECTION_LABELS, changelogReleaseUrl } from "./changelog";

/**
 * 更新日志的数据守卫。
 *
 * 这一页没有后端接口兜底，写坏了会直接在用户面前显示错内容，所以把「条目结构」和
 * 「必须覆盖当前版本」都钉在测试里：发版时忘了补条目，`npm run test:unit` 会红。
 */

// __dirname = worker/ui/src/lib → 仓库根在上四层
const ROOT = join(__dirname, "..", "..", "..", "..");
const APP_VERSION = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }
).version;

/** 把 1.10.0 这类版本拆成可比对的数字数组 */
function versionParts(version: string): number[] {
  return version.split(".").map((part) => Number(part));
}

function isNewer(a: string, b: string): boolean {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

describe("changelog data", () => {
  it("lists versions newest first without duplicates", () => {
    const versions = CHANGELOG.map((entry) => entry.version);
    expect(new Set(versions).size).toBe(versions.length);
    for (let index = 1; index < versions.length; index += 1) {
      expect(
        isNewer(versions[index - 1] ?? "", versions[index] ?? ""),
        `${versions[index - 1]} 应排在 ${versions[index]} 前面`
      ).toBe(true);
    }
  });

  it("uses plain version numbers and YYYY-MM-DD dates", () => {
    for (const entry of CHANGELOG) {
      // 页面统一加 v 前缀，条目里自己再带一个就会渲染成 vv1.7.0
      expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/u);
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(entry.title.trim()).not.toBe("");
    }
  });

  it("only uses known section labels with at least one item each", () => {
    for (const entry of CHANGELOG) {
      expect(entry.sections.length).toBeGreaterThan(0);
      for (const section of entry.sections) {
        expect(CHANGELOG_SECTION_LABELS).toContain(section.label);
        expect(section.items.length, `${entry.version} 的「${section.label}」是空的`).toBeGreaterThan(
          0
        );
        for (const item of section.items) {
          expect(item.trim()).not.toBe("");
          // 面板只认反引号这一种行内标记；写成 **粗体** 会把星号原样露出来
          expect(item, "条目里不要用 Markdown 粗体").not.toContain("**");
        }
      }
    }
  });

  it("covers the version currently shipped in package.json", () => {
    // 发版时在 lib/changelog.ts 顶部补一条即可；漏补会让页面停在旧版本上
    expect(
      CHANGELOG.some((entry) => entry.version === APP_VERSION),
      `lib/changelog.ts 缺少 v${APP_VERSION} 的条目`
    ).toBe(true);
  });

  it("builds a release page link per version", () => {
    expect(changelogReleaseUrl("1.7.0")).toMatch(/\/releases\/tag\/v1\.7\.0$/u);
  });
});
