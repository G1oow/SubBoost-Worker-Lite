import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GEOIP_CACHE_KEY_PREFIX,
  GEOIP_CACHE_TTL_SECONDS,
  GEOIP_FAILURE_TTL_SECONDS,
  GEOIP_MAX_LOOKUPS,
  collectGeoLookupIps,
  createGeoIpLookup,
  resetGeoIpMemoryForTests,
} from "./geoip";
import { MemoryKV } from "./test-utils/memory-kv";

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const kvOf = (kv: MemoryKV) => kv as unknown as KVNamespace;

function fetchStub(handler: (url: string) => Response | Promise<Response>) {
  return vi.fn(async (input: RequestInfo | URL) => handler(String(input))) as unknown as typeof fetch;
}

beforeEach(() => {
  resetGeoIpMemoryForTests();
});

describe("collectGeoLookupIps", () => {
  it("skips the lookup entirely when the template has no region variable", () => {
    const nodes = [{ name: "节点 01", server: "198.51.100.10" }];
    expect(collectGeoLookupIps(nodes, "{name} · {port}")).toEqual([]);
    expect(collectGeoLookupIps(nodes)).toEqual([]);
  });

  it("collects only IPv4 nodes whose name has no region, once each", () => {
    const nodes = [
      { name: "节点 01", server: "198.51.100.10" },
      { name: "节点 02", server: "198.51.100.10" },
      { name: "香港 01", server: "198.51.100.11" },
      { name: "域名节点", server: "example.org" },
      { name: "IPv6 节点", server: "2001:db8::1" },
      { name: "没有 server" },
    ];
    expect(collectGeoLookupIps(nodes, "{flag}{name}")).toEqual(["198.51.100.10"]);
  });

  it("matches the region variables case-insensitively", () => {
    expect(collectGeoLookupIps([{ name: "节点 01", server: "198.51.100.10" }], "{REGION}")).toEqual([
      "198.51.100.10",
    ]);
  });
});

describe("createGeoIpLookup", () => {
  it("asks the primary provider and returns the two-letter code", async () => {
    const fetchImpl = fetchStub((url) =>
      url.includes("api.country.is") ? jsonResponse({ ip: "198.51.100.10", country: "US" }) : jsonResponse({}, 500)
    );
    const lookup = await createGeoIpLookup({ ips: ["198.51.100.10"], fetchImpl });
    expect(lookup("198.51.100.10")).toBe("US");
    expect(lookup("198.51.100.99")).toBe("");
  });

  it("falls back to the second provider when the first one fails", async () => {
    const fetchImpl = fetchStub((url) =>
      url.includes("api.country.is")
        ? jsonResponse({}, 503)
        : jsonResponse({ success: true, country_code: "jp" })
    );
    const lookup = await createGeoIpLookup({ ips: ["198.51.100.12"], fetchImpl });
    expect(lookup("198.51.100.12")).toBe("JP");
  });

  it("returns empty and caches the failure when every provider fails", async () => {
    const fetchImpl = fetchStub(() => jsonResponse({}, 500));
    const kv = new MemoryKV();
    const lookup = await createGeoIpLookup({ ips: ["198.51.100.13"], kv: kvOf(kv), fetchImpl });
    expect(lookup("198.51.100.13")).toBe("");
    expect(await kv.get(GEOIP_CACHE_KEY_PREFIX + "198.51.100.13", "text")).toBe("-");
    expect(kv.expirationTtls.get(GEOIP_CACHE_KEY_PREFIX + "198.51.100.13")).toBe(GEOIP_FAILURE_TTL_SECONDS);
  });

  it("rejects codes that are not two letters", async () => {
    const fetchImpl = fetchStub(() => jsonResponse({ country: "USA" }));
    const lookup = await createGeoIpLookup({ ips: ["198.51.100.14"], fetchImpl });
    expect(lookup("198.51.100.14")).toBe("");
  });

  it("writes the success to KV with the long TTL and reads it back without fetching", async () => {
    const kv = new MemoryKV();
    const success = fetchStub(() => jsonResponse({ country: "DE" }));
    const first = await createGeoIpLookup({ ips: ["198.51.100.15"], kv: kvOf(kv), fetchImpl: success });
    expect(first("198.51.100.15")).toBe("DE");
    expect(kv.expirationTtls.get(GEOIP_CACHE_KEY_PREFIX + "198.51.100.15")).toBe(GEOIP_CACHE_TTL_SECONDS);

    // 换一个 isolate（清内存缓存），这次只读 KV，不再请求接口
    resetGeoIpMemoryForTests();
    const neverCalled = fetchStub(() => {
      throw new Error("不应该再请求接口");
    });
    const second = await createGeoIpLookup({ ips: ["198.51.100.15"], kv: kvOf(kv), fetchImpl: neverCalled });
    expect(second("198.51.100.15")).toBe("DE");
    expect(neverCalled).not.toHaveBeenCalled();
  });

  it("reuses the isolate memory cache before touching KV", async () => {
    const fetchImpl = fetchStub(() => jsonResponse({ country: "SG" }));
    await createGeoIpLookup({ ips: ["198.51.100.16"], fetchImpl });
    const kv = new MemoryKV();
    const again = await createGeoIpLookup({ ips: ["198.51.100.16"], kv: kvOf(kv), fetchImpl });
    expect(again("198.51.100.16")).toBe("SG");
    expect(kv.operationCount).toBe(0);
  });

  it("still answers when the KV read throws", async () => {
    const kv = {
      get: vi.fn(async () => {
        throw new Error("kv down");
      }),
      put: vi.fn(async () => {
        throw new Error("kv down");
      }),
    } as unknown as KVNamespace;
    const fetchImpl = fetchStub(() => jsonResponse({ country: "NL" }));
    const lookup = await createGeoIpLookup({ ips: ["198.51.100.17"], kv, fetchImpl });
    expect(lookup("198.51.100.17")).toBe("NL");
  });

  it("treats a stored failure marker as an empty answer", async () => {
    const kv = new MemoryKV();
    await kv.put(GEOIP_CACHE_KEY_PREFIX + "198.51.100.18", "-", { expirationTtl: 60 });
    const fetchImpl = fetchStub(() => jsonResponse({ country: "IT" }));
    const lookup = await createGeoIpLookup({ ips: ["198.51.100.18"], kv: kvOf(kv), fetchImpl });
    expect(lookup("198.51.100.18")).toBe("");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caps how many addresses one call may look up", async () => {
    const ips = Array.from({ length: GEOIP_MAX_LOOKUPS + 5 }, (_, index) => `198.51.100.${index + 1}`);
    const fetchImpl = fetchStub(() => jsonResponse({ country: "US" }));
    const lookup = await createGeoIpLookup({ ips, fetchImpl });
    expect(lookup(ips[0])).toBe("US");
    expect(lookup(ips[GEOIP_MAX_LOOKUPS + 4])).toBe("");
  });

  it("ignores empty addresses and keeps concurrency bounded", async () => {
    let running = 0;
    let peak = 0;
    const fetchImpl = (async () => {
      running += 1;
      peak = Math.max(peak, running);
      await Promise.resolve();
      running -= 1;
      return jsonResponse({ country: "FR" });
    }) as unknown as typeof fetch;
    const ips = Array.from({ length: 12 }, (_, index) => `198.51.100.${index + 20}`);
    const lookup = await createGeoIpLookup({ ips: ["", ...ips], fetchImpl });
    expect(peak).toBeLessThanOrEqual(4);
    expect(lookup(ips[0])).toBe("FR");
  });

  it("stops starting new lookups once the overall deadline has passed", async () => {
    // deadlineMs: -1 等价于「预算一开始就耗尽」：一个接口都不该打
    const fetchImpl = fetchStub(() => jsonResponse({ country: "US" }));
    const ips = Array.from({ length: 8 }, (_, index) => `198.51.100.${index + 40}`);
    const lookup = await createGeoIpLookup({ ips, deadlineMs: -1, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(lookup(ips[0])).toBe("");
  });
});
