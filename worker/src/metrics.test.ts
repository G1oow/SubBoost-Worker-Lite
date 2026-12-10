import { describe, expect, it } from "vitest";
import { durationBucket, recordMetric, type MetricEvent } from "./metrics";
import { refreshAll, type PipelineDeps } from "./pipeline";
import { route } from "./router";
import { MemoryKV } from "./test-utils/memory-kv";

/**
 * 假 dataset：只记下 `writeDataPoint` 的入参，不做任何解析。
 *
 * 断言直接对着入参写（而不是对着 recordMetric 的返回值）：这一层的契约就是
 * 「Analytics Engine 到底收到了什么」，中间的映射函数不应成为断言对象。
 */
type DataPoint = { blobs?: string[]; doubles?: number[]; indexes?: string[] };

function createFakeDataset(): { points: DataPoint[]; dataset: AnalyticsEngineDataset } {
  const points: DataPoint[] = [];
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint(event) {
      points.push(event);
    },
  };
  return { points, dataset };
}

/** 四种事件的全部枚举组合：契约用例与「不含敏感片段」用例都跑这一份 */
const ALL_EVENTS: MetricEvent[] = [
  { name: "refresh", trigger: "cron", ok: true, durationMs: 120 },
  { name: "refresh", trigger: "manual", ok: false, durationMs: 90_000 },
  { name: "subscription", result: "ok" },
  { name: "subscription", result: "not-found" },
  { name: "subscription", result: "no-nodes" },
  { name: "auth", result: "unauthenticated" },
  { name: "auth", result: "invalid" },
  { name: "auth", result: "locked" },
  { name: "generation-error", stage: "parse" },
  { name: "generation-error", stage: "generate" },
  { name: "generation-error", stage: "cache" },
];

function writtenStrings(points: DataPoint[]): string {
  return points
    .flatMap((point) => [
      ...(point.blobs ?? []),
      ...(point.indexes ?? []),
      ...(point.doubles ?? []).map((value) => String(value)),
    ])
    .join(" ");
}

describe("recordMetric 契约", () => {
  it("没有 ANALYTICS 绑定时静默 no-op（不抛错、不写点）", () => {
    const fake = createFakeDataset();
    // 绑定名写错（拼错的键）不能被当成已绑定：这是「部署忘了加 binding」最像的现场
    const typoEnv = { ANALYTICS_TYPO: fake.dataset } as unknown as { ANALYTICS?: AnalyticsEngineDataset };

    expect(() => recordMetric({}, ALL_EVENTS[0])).not.toThrow();
    expect(() => recordMetric(undefined, ALL_EVENTS[0])).not.toThrow();
    expect(() => recordMetric(null, ALL_EVENTS[0])).not.toThrow();
    expect(() => recordMetric(typoEnv, ALL_EVENTS[0])).not.toThrow();

    expect(fake.points).toHaveLength(0);
  });

  it("blobs / indexes / doubles 符合固定布局", () => {
    const fake = createFakeDataset();
    for (const event of ALL_EVENTS) recordMetric({ ANALYTICS: fake.dataset }, event);

    expect(fake.points.map((point) => point.blobs)).toEqual([
      ["refresh", "cron", "ok", "<1s"],
      ["refresh", "manual", "fail", ">=60s"],
      ["subscription", "ok"],
      ["subscription", "not-found"],
      ["subscription", "no-nodes"],
      ["auth", "unauthenticated"],
      ["auth", "invalid"],
      ["auth", "locked"],
      ["generation-error", "parse"],
      ["generation-error", "generate"],
      ["generation-error", "cache"],
    ]);
    // indexes 固定取事件名：Analytics Engine 按它采样，同事件必须落在同一个索引上
    for (const point of fake.points) {
      expect(point.indexes).toEqual([point.blobs?.[0]]);
      // doubles 只放常量占位：真实耗时进这里会变成高基数数值序列
      expect(point.doubles).toEqual([1]);
    }
  });

  it.each([
    [0, "<1s"],
    [999, "<1s"],
    [1_000, "1-10s"],
    [9_999, "1-10s"],
    [10_000, "10-60s"],
    [59_999, "10-60s"],
    [60_000, ">=60s"],
    [600_000, ">=60s"],
  ])("耗时 %i ms 折算成档位 %s", (durationMs, bucket) => {
    const fake = createFakeDataset();
    recordMetric(
      { ANALYTICS: fake.dataset },
      { name: "refresh", trigger: "cron", ok: true, durationMs }
    );

    expect(durationBucket(durationMs)).toBe(bucket);
    expect(fake.points).toHaveLength(1);
    expect(fake.points[0].blobs).toEqual(["refresh", "cron", "ok", bucket]);
  });

  it("非有限耗时也不让指标丢点", () => {
    const fake = createFakeDataset();
    // Infinity 只可能来自被钳制掉的超时预算，NaN 归到最小档位：两者都不该抛错或跳过写入
    expect(durationBucket(Number.POSITIVE_INFINITY)).toBe(">=60s");
    expect(durationBucket(Number.NaN)).toBe("<1s");

    recordMetric(
      { ANALYTICS: fake.dataset },
      { name: "refresh", trigger: "cron", ok: false, durationMs: Number.POSITIVE_INFINITY }
    );
    expect(fake.points[0].blobs).toEqual(["refresh", "cron", "fail", ">=60s"]);
  });

  it("写入内容不含 token / URL / 路径 / 主机名", () => {
    const fake = createFakeDataset();
    for (const event of ALL_EVENTS) recordMetric({ ANALYTICS: fake.dataset }, event);

    const payload = writtenStrings(fake.points);
    expect(payload.length).toBeGreaterThan(0);
    for (const fragment of ["token", "http", "://", "/sub/", "/s/", "example.com"]) {
      expect(payload).not.toContain(fragment);
    }
  });

  it("writeDataPoint 抛错时不冒泡到调用方", () => {
    const dataset: AnalyticsEngineDataset = {
      writeDataPoint() {
        throw new Error("analytics quota exceeded");
      },
    };

    // 指标是纯旁路：绑定写失败（配额、参数被运行时拒绝）不许改变调用方的控制流
    expect(() => recordMetric({ ANALYTICS: dataset }, ALL_EVENTS[0])).not.toThrow();
    expect(() => recordMetric({ ANALYTICS: dataset }, ALL_EVENTS[2])).not.toThrow();
  });
});

/** 只实现 `refreshAll` 会碰到的部分，其余方法由类型断言兜住 */
function refreshDeps(
  store: Partial<PipelineDeps["store"]>,
  env: { ANALYTICS?: AnalyticsEngineDataset }
): PipelineDeps {
  return {
    store: store as unknown as PipelineDeps["store"],
    fetchText: (async () => ({ status: 200, headers: {}, text: "", finalUrl: "" })) as unknown as PipelineDeps["fetchText"],
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    defaultUserAgent: "localtest-fixture-agent/1.0",
    env: env as unknown as Env,
  };
}

const EMPTY_STORE: Partial<PipelineDeps["store"]> = {
  acquireLock: async () => true,
  releaseLock: async () => {},
  getStatus: async () => null,
  listSources: async () => [],
  listStoredSubscriptions: async () => [],
  putStatus: async () => {},
};

describe("refreshAll 埋点", () => {
  it("成功收尾记一条 refresh（trigger + ok + 耗时档位）", async () => {
    const fake = createFakeDataset();
    const result = await refreshAll(refreshDeps(EMPTY_STORE, { ANALYTICS: fake.dataset }), {
      trigger: "cron",
    });

    expect(result).toMatchObject({ status: { ok: true, lastTrigger: "cron" } });
    expect(fake.points).toHaveLength(1);
    expect(fake.points[0].blobs).toEqual(["refresh", "cron", "ok", "<1s"]);
    expect(fake.points[0].indexes).toEqual(["refresh"]);
  });

  it("失败路径同样记一条 ok=fail 的 refresh，并把原始错误继续抛出", async () => {
    const fake = createFakeDataset();
    const deps = refreshDeps(
      {
        ...EMPTY_STORE,
        listSources: async () => {
          throw new Error("kv unavailable");
        },
      },
      { ANALYTICS: fake.dataset }
    );

    await expect(refreshAll(deps, { trigger: "manual" })).rejects.toThrow("kv unavailable");
    expect(fake.points).toHaveLength(1);
    expect(fake.points[0].blobs).toEqual(["refresh", "manual", "fail", "<1s"]);
  });

  it("锁被占用（skipped）不记点：那不是一次真实刷新", async () => {
    const fake = createFakeDataset();
    const deps = refreshDeps({ ...EMPTY_STORE, acquireLock: async () => false }, {
      ANALYTICS: fake.dataset,
    });

    await expect(refreshAll(deps, { trigger: "cron" })).resolves.toEqual({ skipped: "locked" });
    expect(fake.points).toHaveLength(0);
  });
});

const ADMIN_TOKEN = "localtest-fixture-admin-token";
const SUB_TOKEN = "localtest-fixture-sub-token";

function routeEnv(dataset: AnalyticsEngineDataset | undefined): Env {
  return {
    SUBBOOST_KV: new MemoryKV(),
    ASSETS: { fetch: async () => new Response("", { status: 200 }) },
    ADMIN_TOKEN,
    ANALYTICS: dataset,
  } as unknown as Env;
}

describe("router 埋点", () => {
  const fixedNow = () => new Date("2026-01-01T00:00:00.000Z");

  it("/api/state 没带 Authorization → auth=unauthenticated", async () => {
    const fake = createFakeDataset();
    const response = await route(new Request("http://example.com/api/state"), routeEnv(fake.dataset), {
      now: fixedNow,
      negativeCache: null,
    });

    expect(response.status).toBe(401);
    expect(fake.points.map((point) => point.blobs)).toEqual([["auth", "unauthenticated"]]);
  });

  it("/api/state 凭据不对 → auth=invalid，且写入内容不含凭据", async () => {
    const fake = createFakeDataset();
    const response = await route(
      new Request("http://example.com/api/state", {
        headers: { authorization: "Bearer wrong-token-value" },
      }),
      routeEnv(fake.dataset),
      { now: fixedNow, negativeCache: null }
    );

    expect(response.status).toBe(401);
    expect(fake.points.map((point) => point.blobs)).toEqual([["auth", "invalid"]]);
    expect(writtenStrings(fake.points)).not.toContain("wrong-token-value");
  });

  it("同一 IP 反复失败被锁定 → auth=locked（与 invalid 分开）", async () => {
    const fake = createFakeDataset();
    const env = routeEnv(fake.dataset);
    const results: number[] = [];
    // 失败锁定阈值是 5 次/窗口，等到出现 429 即为「被锁定」；上限 10 次避免死循环
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await route(
        new Request("http://example.com/api/state", {
          headers: { authorization: "Bearer wrong-token-value", "cf-connecting-ip": "192.0.2.10" },
        }),
        env,
        { now: fixedNow, negativeCache: null }
      );
      results.push(response.status);
      if (response.status === 429) break;
    }

    expect(results).toContain(429);
    expect(fake.points.at(-1)?.blobs).toEqual(["auth", "locked"]);
  });

  it("/sub/<token> 未命中 → subscription=not-found，且写入内容不含 token 与路径", async () => {
    const fake = createFakeDataset();
    const response = await route(
      new Request(`http://example.com/sub/${SUB_TOKEN}`),
      routeEnv(fake.dataset),
      { now: fixedNow, negativeCache: null }
    );

    expect(response.status).toBe(404);
    expect(fake.points.map((point) => point.blobs)).toEqual([["subscription", "not-found"]]);
    const payload = writtenStrings(fake.points);
    expect(payload).not.toContain(SUB_TOKEN);
    expect(payload).not.toContain("/sub/");
    expect(payload).not.toContain("example.com");
  });
});
