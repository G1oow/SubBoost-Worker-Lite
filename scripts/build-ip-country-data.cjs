#!/usr/bin/env node
/**
 * 生成「IPv4 → 国家/地区」离线查表数据（packages/core/src/geo/ip-country-data.ts）。
 *
 * 为什么需要这个脚本：
 * 节点命名模板的 `{flag}` 要按 IP 归属地判断，而 Workers 里没有任何 GeoIP 能力，
 * 只能把数据随代码一起发布。上游 CSV 有 9MB、30 万行，直接提交不可读；这里把它压成
 * 「连续区间 + 国家码」的二进制块（base64 字符串），运行时按需解码。
 *
 * 数据源：sapics/ip-location-db 的 `user-country`（PDDL 1.0，公共领域，无需署名），
 * 由公开路由数据 + geofeed 编制，与 GeoLite2 的国家一致率约 97.5%。
 *
 * 用法：
 *   node scripts/build-ip-country-data.cjs                 # 下载最新数据并写入仓库
 *   node scripts/build-ip-country-data.cjs --input x.csv   # 用本地 CSV（离线/固定版本）
 *   node scripts/build-ip-country-data.cjs --check         # 只校验仓库里的数据是否最新
 *
 * CSV 格式（无表头）：`start_ip,end_ip,country_code`，IP 为点分十进制。
 */
const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync, existsSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const { gzipSync } = require("node:zlib");

const ROOT = resolve(__dirname, "..");
const OUTPUT_PATH = join(ROOT, "packages/core/src/geo/ip-country-data.ts");
const SOURCE_URL =
  "https://github.com/sapics/ip-location-db/releases/download/latest/user-country-ipv4.csv";
const SOURCE_NAME = "user-country";
const SOURCE_LICENSE = "PDDL-1.0";

const IPV4_MAX = 0xffffffff;
const COUNTRY_CODE_PATTERN = /^[A-Z]{2}$/;

/** 点分十进制转无符号整数；不合法返回 null，由调用方计入跳过数 */
function parseIpv4(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    result = result * 256 + octet;
  }
  return result;
}

/**
 * 解析 CSV 为按起点排序的区间列表。
 *
 * 上游偶有缺行或重叠，这里只信任「起点升序 + 互不重叠」的部分：
 * 重叠区间会被截断到前一段结尾，起点早于已覆盖位置的整段丢弃，
 * 保证后面构造连续分区时不会出现负长度。
 */
function parseRanges(text) {
  const ranges = [];
  let skipped = 0;
  let overlaps = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [startText, endText, codeText] = line.split(",");
    const start = parseIpv4(startText ?? "");
    const end = parseIpv4(endText ?? "");
    const code = (codeText ?? "").trim().toUpperCase();
    if (start === null || end === null || start > end || !COUNTRY_CODE_PATTERN.test(code)) {
      skipped += 1;
      continue;
    }
    ranges.push([start, end, code]);
  }
  ranges.sort((a, b) => a[0] - b[0]);

  const normalized = [];
  let covered = 0;
  for (const [start, end, code] of ranges) {
    if (end < covered) {
      overlaps += 1;
      continue;
    }
    if (start >= covered) {
      normalized.push([start, end, code]);
      covered = end + 1;
      continue;
    }
    overlaps += 1;
    normalized.push([covered, end, code]);
    covered = end + 1;
  }
  return { ranges: normalized, skipped, overlaps };
}

/**
 * 把数据区间补成覆盖整个 IPv4 空间的连续分区。
 *
 * 查表时只需要「每段起点 + 国家码」，end 由下一段起点推出，所以空洞必须显式补成
 * 国家码为 0 的段；否则空洞里的地址会被算到前一段的国家上。
 */
function buildPartition(ranges) {
  const runs = [];
  let cursor = 0;
  const push = (start, end, code) => {
    const last = runs[runs.length - 1];
    if (last && last[2] === code && last[1] + 1 === start) {
      last[1] = end;
      return;
    }
    runs.push([start, end, code]);
  };
  for (const [start, end, code] of ranges) {
    if (start > cursor) push(cursor, start - 1, "");
    push(start, end, code);
    cursor = end + 1;
  }
  if (cursor <= IPV4_MAX) push(cursor, IPV4_MAX, "");
  return runs;
}

/** 变长整数：每字节低 7 位存数据，最高位表示「后面还有」 */
function writeVarint(output, value) {
  let rest = value;
  while (rest >= 128) {
    output.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  output.push(rest);
}

function encode(runs, codeIndex) {
  const bytes = [];
  let previousStart = 0;
  for (const [start, , code] of runs) {
    writeVarint(bytes, start - previousStart);
    bytes.push(codeIndex.get(code) ?? 0);
    previousStart = start;
  }
  return Buffer.from(bytes);
}

/** 国家码表：按字母序排列，索引 0 保留给「未知」，运行时用 (索引-1)*2 取两位码 */
function buildCodeTable(runs) {
  const codes = [...new Set(runs.map((run) => run[2]).filter(Boolean))].sort();
  return { codes, codeIndex: new Map(codes.map((code, index) => [code, index + 1])) };
}
function formatBytes(size) {
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(2)} MB`;
  return `${(size / 1024).toFixed(1)} KB`;
}

/**
 * 生成文件正文。
 *
 * 数据块必须是一行字符串字面量：拆成多个 `+` 会在模块初始化时产生几十万次拼接，
 * Worker 冷启动能明显感觉到。
 */
function renderModule({ sourceLabel, sha256, runs, codes, payload }) {
  const codesText = codes.join("");
  const payloadText = payload.toString("base64");
  return `/**
 * 自动生成，请勿手工编辑。
 *
 * 生成命令：node scripts/build-ip-country-data.cjs
 * 数据来源：${SOURCE_URL}
 * 数据集：${sourceLabel}（${SOURCE_LICENSE}）
 * 源文件 SHA-256：${sha256}
 * 区间数：${runs.length}（已补全为覆盖全部 IPv4 的连续分区）
 * 国家/地区码：${codes.length} 个
 *
 * 编码：IP_COUNTRY_RUNS 是 base64 的「每段起点差值（varint）+ 国家码索引（1 字节）」，
 * 段与段首尾相接，最后一段一直延伸到 255.255.255.255。解码与查表见 ./ip-country.ts。
 */
export const IP_COUNTRY_DATA_SOURCE = ${JSON.stringify(SOURCE_URL)};
export const IP_COUNTRY_DATA_LABEL = ${JSON.stringify(sourceLabel)};
export const IP_COUNTRY_DATA_LICENSE = ${JSON.stringify(SOURCE_LICENSE)};
export const IP_COUNTRY_DATA_SHA256 = ${JSON.stringify(sha256)};
export const IP_COUNTRY_RUN_COUNT = ${runs.length};

/** 两位国家/地区码按字母序拼接；索引 i 对应码位 [i*2, i*2+1] */
export const IP_COUNTRY_CODES = ${JSON.stringify(codesText)};

export const IP_COUNTRY_RUNS = ${JSON.stringify(payloadText)};
`;
}

async function loadSource(inputPath, url) {
  if (inputPath) {
    if (!existsSync(inputPath)) throw new Error(`找不到输入文件：${inputPath}`);
    return readFileSync(inputPath, "utf8");
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载失败：HTTP ${response.status} ${url}`);
  return response.text();
}

async function main() {
  const argv = process.argv.slice(2);
  const inputIndex = argv.findIndex((arg) => arg === "--input");
  const inputPath = inputIndex >= 0 ? resolve(argv[inputIndex + 1] ?? "") : "";
  const checkOnly = argv.includes("--check");

  const text = await loadSource(inputPath, SOURCE_URL);
  const sha256 = createHash("sha256").update(text).digest("hex").toUpperCase();

  const { ranges, skipped, overlaps } = parseRanges(text);
  if (ranges.length === 0) throw new Error("源数据里没有任何有效区间，放弃生成");

  const runs = buildPartition(ranges);
  const { codes, codeIndex } = buildCodeTable(runs);
  const payload = encode(runs, codeIndex);
  const base64 = payload.toString("base64");
  const compressed = gzipSync(payload, { level: 9 }).length;

  // 数据源没有内嵌版本号，用抓取当天日期标注；用本地文件时同样以当天为准
  const sourceLabel = `${SOURCE_NAME}@${new Date().toISOString().slice(0, 10)}`;
  const content = renderModule({ sourceLabel, sha256, runs, codes, payload });

  console.log(`源区间：${ranges.length}`);
  console.log(`分区段：${runs.length}`);
  console.log(`国家/地区码：${codes.length}`);
  if (skipped > 0) console.log(`跳过非法行：${skipped}`);
  if (overlaps > 0) console.log(`截断重叠区间：${overlaps}`);
  console.log(`二进制：${formatBytes(payload.length)}（gzip ${formatBytes(compressed)}）`);
  console.log(`base64：${formatBytes(base64.length)}（生成文件 ${formatBytes(content.length)}）`);

  if (checkOnly) {
    const current = existsSync(OUTPUT_PATH) ? readFileSync(OUTPUT_PATH, "utf8") : "";
    const same = stripDates(current) === stripDates(content);
    console.log(same ? `校验通过：${OUTPUT_PATH} 与源数据一致` : "校验失败：仓库里的数据需要重新生成");
    process.exit(same ? 0 : 1);
  }

  writeFileSync(OUTPUT_PATH, content, "utf8");
  console.log(`已写入：${OUTPUT_PATH}`);
}

/** 比较时忽略「生成日期」这个每次都会变的部分 */
function stripDates(content) {
  return content.replace(/@\d{4}-\d{2}-\d{2}/g, "@DATE");
}
/** 供测试直接引用纯函数，避免重复实现；作为脚本执行时才真正跑生成 */
module.exports = { parseIpv4, parseRanges, buildPartition, buildCodeTable, encode };

if (require.main === module) {
  main().catch((error) => {
    console.error(`生成失败：${error.message}`);
    process.exit(1);
  });
}
