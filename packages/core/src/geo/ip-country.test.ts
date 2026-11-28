import { describe, expect, it } from "vitest";
import {
  IP_COUNTRY_CODES,
  IP_COUNTRY_RUN_COUNT,
  IP_COUNTRY_RUNS,
} from "./ip-country-data";
import {
  createIpCountryLookup,
  decodeIpCountryTable,
  lookupIpCountry,
  parseIpv4ToNumber,
  type IpCountryTable,
} from "./ip-country";
import { zhCountryName } from "../country-names-zh";

/*
 * 用例里的地址只用「保留地址」：10/8、127/8、RFC 5737 的 192.0.2.0/24 等。
 * 查表算法用伪造的连续分区验证；仓库内置的真数据只做结构断言 + 「保留地址查不到」，
 * 这样测试既不会把真实公网 IP 写进仓库，也不会因为上游数据更新而红。
 */

/** 每段只需要起点与国家码：段与段首尾相接，末段延伸到 255.255.255.255 */
type RunSpec = [start: string, code: string];

/** 按生成脚本的格式编码：起点差值 varint + 国家码索引（0 = 未知） */
function encodeTable(spec: RunSpec[]): IpCountryTable {
  const codes = [...new Set(spec.map(([, code]) => code).filter(Boolean))].sort();
  const codeIndex = new Map(codes.map((code, index) => [code, index + 1]));

  const bytes: number[] = [];
  const writeVarint = (value: number) => {
    let rest = value;
    while (rest >= 128) {
      bytes.push((rest % 128) | 128);
      rest = Math.floor(rest / 128);
    }
    bytes.push(rest);
  };

  let previousStart = 0;
  for (const [start, code] of spec) {
    const value = parseIpv4ToNumber(start);
    expect(value).not.toBeNull();
    writeVarint((value as number) - previousStart);
    bytes.push(codeIndex.get(code) ?? 0);
    previousStart = value as number;
  }

  return { codes: codes.join(""), runs: btoa(String.fromCharCode(...bytes)) };
}

describe("parseIpv4ToNumber", () => {
  it("converts dotted quads and rejects everything else", () => {
    expect(parseIpv4ToNumber("10.0.0.1")).toBe(167772161);
    expect(parseIpv4ToNumber(" 10.0.0.1 ")).toBe(167772161);
    expect(parseIpv4ToNumber("255.255.255.255")).toBe(4294967295);
    expect(parseIpv4ToNumber("256.0.0.1")).toBeNull();
    expect(parseIpv4ToNumber("10.0.0")).toBeNull();
    expect(parseIpv4ToNumber("10.0.0.01a")).toBeNull();
    expect(parseIpv4ToNumber("example.org")).toBeNull();
    expect(parseIpv4ToNumber("2001:db8::1")).toBeNull();
    expect(parseIpv4ToNumber("")).toBeNull();
  });
});

describe("createIpCountryLookup", () => {
  // 全部落在保留地址段内，只用来验证「二分 + 连续分区」的算法
  const table = encodeTable([
    ["0.0.0.0", ""],
    ["10.0.0.0", "HK"],
    ["11.0.0.0", ""],
    ["127.0.0.0", "JP"],
    ["128.0.0.0", ""],
    ["198.51.100.0", "US"],
    ["198.51.101.0", ""],
  ]);

  it("returns the country of the surrounding run", () => {
    const lookup = createIpCountryLookup(table);
    expect(lookup("10.0.0.1")).toBe("HK");
    expect(lookup("10.255.255.255")).toBe("HK");
    expect(lookup("127.0.0.1")).toBe("JP");
    expect(lookup("198.51.100.7")).toBe("US");
  });

  it("returns an empty string for unknown runs and non-IPv4 input", () => {
    const lookup = createIpCountryLookup(table);
    expect(lookup("0.0.0.0")).toBe("");
    expect(lookup("192.0.2.1")).toBe("");
    expect(lookup("255.255.255.255")).toBe("");
    expect(lookup("example.org")).toBe("");
    expect(lookup("2001:db8::1")).toBe("");
  });

  it("decodes run starts from the base64 payload", () => {
    expect([...decodeIpCountryTable(table).starts]).toEqual([
      0, 167772160, 184549376, 2130706432, 2147483648, 3325256704, 3325256960,
    ]);
  });
});

describe("内置 IP 库", () => {
  it("国家码表是合法的两位码且不重复", () => {
    expect(IP_COUNTRY_CODES.length % 2).toBe(0);
    expect(IP_COUNTRY_CODES.length).toBeGreaterThan(2);
    const codes = IP_COUNTRY_CODES.match(/.{2}/g) ?? [];
    expect(codes.every((code) => /^[A-Z]{2}$/.test(code))).toBe(true);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("段表严格升序，段数与生成文件记录一致", () => {
    const { starts, countryIndexes } = decodeIpCountryTable({
      codes: IP_COUNTRY_CODES,
      runs: IP_COUNTRY_RUNS,
    });
    expect(starts.length).toBe(IP_COUNTRY_RUN_COUNT);
    expect(countryIndexes.length).toBe(starts.length);
    for (let index = 1; index < starts.length; index += 1) {
      expect(starts[index]).toBeGreaterThan(starts[index - 1]);
    }
  });

  it("保留地址与域名查不到国家", () => {
    expect(lookupIpCountry("10.0.0.1")).toBe("");
    expect(lookupIpCountry("127.0.0.1")).toBe("");
    expect(lookupIpCountry("192.0.2.1")).toBe("");
    expect(lookupIpCountry("198.51.100.1")).toBe("");
    expect(lookupIpCountry("203.0.113.1")).toBe("");
    expect(lookupIpCountry("example.org")).toBe("");
    expect(lookupIpCountry("")).toBe("");
  });

  it("每个码位都有中文地区名，{region} 不会因为缺表而空掉", () => {
    const codes = IP_COUNTRY_CODES.match(/.{2}/g) ?? [];
    const missing = codes.filter((code) => zhCountryName(code) === "");
    expect(missing).toEqual([]);
  });
});
