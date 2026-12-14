import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDefaultUserConfig } from "@subboost/core/config/defaults";
import { sha256Hex } from "./crypto";
import { cacheKey, createStore, latestUpdatedAt, LOCK_SETTLE_MS, shortCodeKey, snapshotKey, tokenIndexKey } from "./store";
import { MemoryKV } from "./test-utils/memory-kv";
import {
  KEY_LOCK,
  KEY_SOURCES,
  KEY_SUBS,
  TTL_CACHE,
  TTL_LOCK,
  TTL_SNAPSHOT,
  type SnapshotRecord,
  type StoredSubscription,
} from "./types";

const ENCRYPTION_KEY = "unit-test-encryption-key-0123456789";

function createEnv(): { env: Env; kv: MemoryKV } {
  const kv = new MemoryKV();
  const env = { SUBBOOST_KV: kv as unknown as KVNamespace, ENCRYPTION_KEY } as unknown as Env;
  return { env, kv };
}

/** 测试节点：只用保留地址与占位凭据 */
function demoSnapshot(sourceId: string): SnapshotRecord {
  return {
    sourceId,
    nodes: [
      {
        name: "演示节点",
        type: "ss",
        server: "192.0.2.1",
        port: 8388,
        cipher: "aes-256-gcm",
        password: "<password>",
      },
    ],
    nodeCount: 1,
    fetchedAt: "2026-10-12T00:00:00.000Z",
    parseErrors: [],
  };
}

describe("createStore sources", () => {
  let kv: MemoryKV;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    store = createStore(created.env);
  });

  it("encrypts payload at rest and decrypts on read", async () => {
    const [saved] = await store.saveSources([
      { name: "remote", kind: "remote", url: "https://example.com/sub?token=abc" },
    ]);
    expect(saved.url).toBe("https://example.com/sub?token=abc");

    const raw = JSON.parse(kv.raw(KEY_SOURCES) as string) as Array<{ payloadEnc: string }>;
    expect(raw).toHaveLength(1);
    expect(raw[0].payloadEnc.startsWith("v2:")).toBe(true);
    expect(raw[0].payloadEnc).not.toContain("example.com");

    const listed = await store.listSources();
    expect(listed[0].url).toBe("https://example.com/sub?token=abc");
  });

  it("stores manual text encrypted and returns manualText", async () => {
    const [saved] = await store.saveSources([
      { name: "manual", kind: "manual", manualText: "ss://abc" },
    ]);
    expect(saved.manualText).toBe("ss://abc");
    expect(saved.url).toBeUndefined();
    const listed = await store.listSources();
    expect(listed[0].manualText).toBe("ss://abc");
  });

  it("deletes snapshots for removed sources and keeps snapshots of retained sources", async () => {
    const [first, second] = await store.saveSources([
      { name: "a", kind: "manual", manualText: "ss://a" },
      { name: "b", kind: "manual", manualText: "ss://b" },
    ]);
    for (const source of [first, second]) {
      await store.putSnapshot({
        sourceId: source.id,
        nodes: [],
        nodeCount: 0,
        fetchedAt: new Date().toISOString(),
        parseErrors: [],
      });
    }
    expect(kv.has(snapshotKey(first.id))).toBe(true);
    expect(kv.has(snapshotKey(second.id))).toBe(true);

    await store.saveSources([{ id: first.id, name: "a", kind: "manual", manualText: "ss://a" }]);
    const remaining = await store.listStoredSources();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(first.id);
    // 被移除源的快照删除，保留源的快照仍在
    expect(kv.has(snapshotKey(second.id))).toBe(false);
    expect(kv.has(snapshotKey(first.id))).toBe(true);
  });

  it("keeps ids stable when inputs carry an id", async () => {
    const [first] = await store.saveSources([{ name: "a", kind: "manual", manualText: "ss://a" }]);
    const [updated] = await store.saveSources([
      { id: first.id, name: "a2", kind: "manual", manualText: "ss://a2" },
    ]);
    expect(updated.id).toBe(first.id);
    expect(updated.createdAt).toBe(first.createdAt);
  });

  it("reorders sources without changing ciphertext, timestamps, snapshot or subscription cache", async () => {
    const [first, second] = await store.saveSources([
      { name: "a", kind: "manual", manualText: "ss://a" },
      { name: "b", kind: "manual", manualText: "ss://b" },
    ]);
    const { dto } = await store.createSubscription({ name: "sample", sourceIds: [first.id] });
    await store.putCache({ subscriptionId: dto.id, yaml: "proxies: []", nodeCount: 0, generatedAt: first.createdAt, configHash: "test" });
    await store.putSnapshot({ sourceId: first.id, nodes: [], nodeCount: 0, fetchedAt: first.createdAt, parseErrors: [] });
    const original = JSON.parse(kv.raw(KEY_SOURCES) as string) as Array<{ id: string }>;
    expect((await store.reorderSources([second.id, first.id])).map((item) => item.id)).toEqual([second.id, first.id]);
    expect(JSON.parse(kv.raw(KEY_SOURCES) as string)).toEqual([...original].reverse());
    expect(kv.has(snapshotKey(first.id))).toBe(true);
    expect(await store.getCache(dto.id)).toMatchObject({ yaml: "proxies: []" });
    for (const ids of [[first.id], [first.id, first.id], [first.id, "missing"]]) {
      await expect(store.reorderSources(ids)).rejects.toMatchObject({ status: 409 });
    }
  });

  it("throws CONFIGURATION_ERROR when ENCRYPTION_KEY is missing", async () => {
    const kvOnly = new MemoryKV();
    const storeWithoutKey = createStore({ SUBBOOST_KV: kvOnly as unknown as KVNamespace } as unknown as Env);
    await expect(storeWithoutKey.listSources()).rejects.toMatchObject({
      status: 503,
      code: "CONFIGURATION_ERROR",
    });
  });
});

describe("createStore subscriptions", () => {
  let kv: MemoryKV;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    store = createStore(created.env);
  });

  it("creates a subscription with a 43-char token and token index", async () => {
    const { dto, token } = await store.createSubscription({ name: "default", sourceIds: [] });
    expect(token).toHaveLength(43);
    expect(dto.link).toBe(`/sub/${token}`);

    const storedRaw = JSON.parse(kv.raw("meta:subs") as string) as Array<{ tokenHash: string; tokenEnc: string }>;
    expect(storedRaw).toHaveLength(1);
    expect(storedRaw[0].tokenEnc.startsWith("v2:")).toBe(true);
    expect(kv.has(tokenIndexKey(storedRaw[0].tokenHash))).toBe(true);

    const found = await store.findSubscriptionByToken(token);
    expect(found?.id).toBe(dto.id);
  });

  it("reorders subscriptions without rotating credentials or invalidating cache", async () => {
    const first = await store.createSubscription({ name: "a", sourceIds: [] });
    const second = await store.createSubscription({ name: "b", sourceIds: [] });
    await store.putCache({ subscriptionId: first.dto.id, yaml: "proxies: []", nodeCount: 0, generatedAt: first.dto.createdAt, configHash: "test" });
    const raw = JSON.parse(kv.raw("meta:subs") as string) as Array<{ id: string }>;
    expect((await store.reorderSubscriptions([second.dto.id, first.dto.id], "https://example.com")).map((item) => item.id))
      .toEqual([second.dto.id, first.dto.id]);
    expect(JSON.parse(kv.raw("meta:subs") as string)).toEqual([...raw].reverse());
    expect(await store.findSubscriptionByToken(first.token)).toMatchObject({ id: first.dto.id });
    expect(await store.getCache(first.dto.id)).toMatchObject({ yaml: "proxies: []" });
    await expect(store.reorderSubscriptions([first.dto.id, first.dto.id], "https://example.com"))
      .rejects.toMatchObject({ status: 409 });
  });

  it("rotates the token so the old token stops resolving", async () => {
    const { dto, token } = await store.createSubscription({ name: "default", sourceIds: [] });
    const rotated = await store.rotateSubscriptionToken(dto.id, "https://worker.example.com");
    expect(rotated).not.toBeNull();
    expect(rotated?.link.startsWith("https://worker.example.com/sub/")).toBe(true);

    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();
    const newToken = rotated?.link.split("/sub/")[1] as string;
    await expect(store.findSubscriptionByToken(newToken)).resolves.toMatchObject({ id: dto.id });
  });

  it("deletes subscription, token index and cache", async () => {
    const { dto, token } = await store.createSubscription({ name: "default", sourceIds: [] });
    await store.putCache({
      subscriptionId: dto.id,
      yaml: "proxies: []",
      nodeCount: 0,
      generatedAt: new Date().toISOString(),
      configHash: "hash",
    });
    await expect(store.deleteSubscription(dto.id)).resolves.toBe(true);
    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();
    await expect(store.getCache(dto.id)).resolves.toBeNull();
  });

  it("creates an idempotent short link and indexes the code", async () => {
    const { dto } = await store.createSubscription({ name: "default", sourceIds: [] });
    const origin = "https://worker.example.com";

    const first = await store.createShortLink(dto.id, origin);
    expect(first?.shortLink).toMatch(/^https:\/\/worker\.example\.com\/s\/[A-Za-z0-9_-]{16}$/);
    const code = (first?.shortLink as string).split("/s/").pop() as string;
    expect(kv.raw(shortCodeKey(code))).toBe(dto.id);
    await expect(store.findSubscriptionByShortCode(code)).resolves.toMatchObject({ id: dto.id });

    // 幂等：重复生成返回同一个短码，也不会多出一条订阅记录
    const second = await store.createShortLink(dto.id, origin);
    expect(second?.shortLink).toBe(first?.shortLink);
    await expect(store.listStoredSubscriptions()).resolves.toHaveLength(1);
  });

  it("revokes the short link and drops its index", async () => {
    const { dto } = await store.createSubscription({ name: "default", sourceIds: [] });
    const origin = "https://worker.example.com";
    const created = await store.createShortLink(dto.id, origin);
    const code = (created?.shortLink as string).split("/s/").pop() as string;

    const revoked = await store.revokeShortLink(dto.id, origin);
    expect(revoked?.shortLink).toBeUndefined();
    expect(kv.has(shortCodeKey(code))).toBe(false);
    await expect(store.findSubscriptionByShortCode(code)).resolves.toBeNull();

    // 重复撤销与未知订阅
    await expect(store.revokeShortLink(dto.id, origin)).resolves.toMatchObject({ id: dto.id });
    await expect(store.createShortLink("missing", origin)).resolves.toBeNull();
    await expect(store.revokeShortLink("missing", origin)).resolves.toBeNull();
  });

  it("rotates the short link to a fresh code and drops the old index", async () => {
    const { dto } = await store.createSubscription({ name: "default", sourceIds: [] });
    const origin = "https://worker.example.com";
    const created = await store.createShortLink(dto.id, origin);
    const oldCode = (created?.shortLink as string).split("/s/").pop() as string;

    const rotated = await store.rotateShortLink(dto.id, origin);
    expect(rotated?.shortLink).toMatch(/^https:\/\/worker\.example\.com\/s\/[A-Za-z0-9_-]{16}$/);
    const newCode = (rotated?.shortLink as string).split("/s/").pop() as string;
    expect(newCode).not.toBe(oldCode);
    // 轮换只换分享入口：token 链接必须原样保留
    expect(rotated?.link).toBe(created?.link);

    expect(kv.has(shortCodeKey(oldCode))).toBe(false);
    await expect(store.findSubscriptionByShortCode(oldCode)).resolves.toBeNull();
    await expect(store.findSubscriptionByShortCode(newCode)).resolves.toMatchObject({ id: dto.id });
    await expect(store.listStoredSubscriptions()).resolves.toHaveLength(1);
  });

  it("creates a short link when rotating a subscription that has none", async () => {
    const { dto } = await store.createSubscription({ name: "default", sourceIds: [] });
    const rotated = await store.rotateShortLink(dto.id, "https://worker.example.com");
    expect(rotated?.shortLink).toMatch(/^https:\/\/worker\.example\.com\/s\/[A-Za-z0-9_-]{16}$/);
    const code = (rotated?.shortLink as string).split("/s/").pop() as string;
    await expect(store.findSubscriptionByShortCode(code)).resolves.toMatchObject({ id: dto.id });
  });

  it("returns null when rotating the short link of an unknown subscription", async () => {
    await expect(store.rotateShortLink("missing", "https://worker.example.com")).resolves.toBeNull();
  });

  it("drops the short link when rotating the token", async () => {
    const { dto } = await store.createSubscription({ name: "default", sourceIds: [] });
    const created = await store.createShortLink(dto.id, "https://worker.example.com");
    const code = (created?.shortLink as string).split("/s/").pop() as string;

    const rotated = await store.rotateSubscriptionToken(dto.id, "https://worker.example.com");
    expect(rotated?.shortLink).toBeUndefined();
    await expect(store.findSubscriptionByShortCode(code)).resolves.toBeNull();
    expect(kv.has(shortCodeKey(code))).toBe(false);
  });

  it("drops the short link when deleting the subscription", async () => {
    const { dto } = await store.createSubscription({ name: "default", sourceIds: [] });
    const created = await store.createShortLink(dto.id, "https://worker.example.com");
    const code = (created?.shortLink as string).split("/s/").pop() as string;

    await expect(store.deleteSubscription(dto.id)).resolves.toBe(true);
    expect(kv.has(shortCodeKey(code))).toBe(false);
    await expect(store.findSubscriptionByShortCode(code)).resolves.toBeNull();
  });

  it("rejects malformed short codes without a KV read", async () => {
    const before = kv.operationCount;
    await expect(store.findSubscriptionByShortCode("../../etc/passwd")).resolves.toBeNull();
    await expect(store.findSubscriptionByShortCode("short")).resolves.toBeNull();
    expect(kv.operationCount).toBe(before);
  });

  it("still resolves short codes issued before the upgrade (8 characters)", async () => {
    const { dto } = await store.createSubscription({ name: "default", sourceIds: [] });
    // 模拟存量记录：升级前签发的短码是 8 字符
    const legacyCode = "LegacyCd";
    const raw = JSON.parse(kv.raw("meta:subs") as string) as Array<Record<string, unknown>>;
    raw[0].shortCode = legacyCode;
    await kv.put("meta:subs", JSON.stringify(raw));
    await kv.put(shortCodeKey(legacyCode), dto.id);

    await expect(store.findSubscriptionByShortCode(legacyCode)).resolves.toMatchObject({ id: dto.id });
    // 从未签发过的中间长度不接受，免得把任意路径段当成短码去读 KV
    await expect(store.findSubscriptionByShortCode("LegacyCdE")).resolves.toBeNull();
  });

});

describe("createStore 快照与缓存的静态加密", () => {
  let kv: MemoryKV;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    store = createStore(created.env);
  });

  it("encrypts snapshots at rest and returns the same record on read", async () => {
    const record = demoSnapshot("s1");
    await store.putSnapshot(record);

    const raw = kv.raw(snapshotKey("s1")) as string;
    expect(raw.startsWith("v2:")).toBe(true);
    // 与源 payload 同一威胁模型：KV 里不得留明文 server / 密码
    expect(raw).not.toContain("192.0.2.1");
    expect(raw).not.toContain("<password>");

    await expect(store.getSnapshot("s1")).resolves.toEqual(record);
  });

  it("encrypts the subscription cache at rest", async () => {
    const record = {
      subscriptionId: "sub1",
      yaml: "proxies:\n  - name: 演示节点\n    server: 192.0.2.1\n    port: 8388\n    password: <password>\n",
      nodeCount: 1,
      generatedAt: "2026-10-12T00:00:00.000Z",
      configHash: "h",
    };
    await store.putCache(record);

    const raw = kv.raw(cacheKey("sub1")) as string;
    expect(raw.startsWith("v2:")).toBe(true);
    expect(raw).not.toContain("192.0.2.1");
    expect(raw).not.toContain("<password>");

    await expect(store.getCache("sub1")).resolves.toEqual(record);
  });

  it("treats plaintext records written before the upgrade as a miss", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await kv.put(snapshotKey("s1"), JSON.stringify(demoSnapshot("s1")));
    await kv.put(
      cacheKey("sub1"),
      JSON.stringify({
        subscriptionId: "sub1",
        yaml: "proxies: []",
        nodeCount: 0,
        generatedAt: "2026-10-12T00:00:00.000Z",
        configHash: "h",
      })
    );

    // 解不出来就当未命中：调用方会重新抓取 / 重新生成，订阅不会 500
    await expect(store.getSnapshot("s1")).resolves.toBeNull();
    await expect(store.getCache("sub1")).resolves.toBeNull();
    await expect(store.getSnapshots(["s1", "missing"])).resolves.toEqual([null, null]);
    // 同一条记录只记一次日志，热路径不刷屏
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("reads many snapshots with a single bulk KV operation", async () => {
    for (const id of ["s1", "s2", "s3"]) await store.putSnapshot(demoSnapshot(id));

    const before = kv.operationCount;
    const snapshots = await store.getSnapshots(["s1", "s2", "s3", "missing"]);

    // 加密后仍是「一次批量读 + 本地解密」，不能退化成 N 次往返
    expect(kv.operationCount - before).toBe(1);
    expect(snapshots.map((item) => item?.sourceId ?? null)).toEqual(["s1", "s2", "s3", null]);
  });
});

describe("createStore 密钥轮换", () => {
  it("reads data written with the previous key while both keys are configured", async () => {
    const kv = new MemoryKV();
    const previousKey = "test-fixture-previous-key";
    const currentKey = "test-fixture-current-key";
    const namespace = kv as unknown as KVNamespace;
    const writer = createStore({ SUBBOOST_KV: namespace, ENCRYPTION_KEY: previousKey } as unknown as Env);
    // 新密钥在前、旧密钥在后：新写入用新密钥，存量数据仍按 key id 选回旧密钥
    const rotated = createStore({
      SUBBOOST_KV: namespace,
      ENCRYPTION_KEY: `${currentKey}, ${previousKey}`,
    } as unknown as Env);

    const [source] = await writer.saveSources([
      { name: "m", kind: "manual", manualText: "ss://example" },
    ]);
    await writer.putSnapshot(demoSnapshot(source.id));

    await expect(rotated.listSources()).resolves.toMatchObject([{ manualText: "ss://example" }]);
    await expect(rotated.getSnapshot(source.id)).resolves.toEqual(demoSnapshot(source.id));

    await rotated.putSnapshot(demoSnapshot("s2"));
    const keyIds = new Set(
      [snapshotKey(source.id), snapshotKey("s2")].map((key) => (kv.raw(key) as string).split(":")[1])
    );
    expect(keyIds.size).toBe(2);
  });
});

describe("createStore TTLs and config", () => {
  let kv: MemoryKV;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    store = createStore(created.env);
  });

  it("uses the documented TTLs", async () => {
    await store.putSnapshot({
      sourceId: "s1",
      nodes: [],
      nodeCount: 0,
      fetchedAt: new Date().toISOString(),
      parseErrors: [],
    });
    await store.putCache({
      subscriptionId: "sub1",
      yaml: "proxies: []",
      nodeCount: 0,
      generatedAt: new Date().toISOString(),
      configHash: "h",
    });
    await store.acquireLock("owner");

    expect(kv.expirationTtls.get(snapshotKey("s1"))).toBe(TTL_SNAPSHOT);
    expect(kv.expirationTtls.get("cache:sub1")).toBe(TTL_CACHE);
    expect(kv.expirationTtls.get("meta:refresh-lock")).toBe(TTL_LOCK);
  });

  it("returns the standard default config when unset", async () => {
    const result = await store.getConfig();
    expect(result.isDefault).toBe(true);
    expect(result.config).toEqual(buildDefaultUserConfig("standard"));
  });

  it("round-trips a custom config and resets to default", async () => {
    await store.putConfig({ mixedPort: 1234 });
    const stored = await store.getConfig();
    expect(stored.isDefault).toBe(false);
    expect(stored.config.mixedPort).toBe(1234);
    await store.resetConfig();
    const reset = await store.getConfig();
    expect(reset.isDefault).toBe(true);
  });

  it("acquires and releases the refresh lock", async () => {
    await expect(store.acquireLock("a")).resolves.toBe(true);
    await expect(store.acquireLock("b")).resolves.toBe(false);
    await store.releaseLock("b");
    await expect(store.acquireLock("b")).resolves.toBe(false);
    await store.releaseLock("a");
    await expect(store.acquireLock("b")).resolves.toBe(true);
  });

  it("reports the refresh lock owner for observers", async () => {
    await expect(store.getLockOwner()).resolves.toBeNull();
    await expect(store.acquireLock("owner-a")).resolves.toBe(true);
    await expect(store.getLockOwner()).resolves.toBe("owner-a");
    await store.releaseLock("owner-a");
    await expect(store.getLockOwner()).resolves.toBeNull();
  });
});


describe("createStore 源绑定方式", () => {
  let kv: MemoryKV;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    store = createStore(created.env);
  });

  it("删除源时自动剔掉订阅里的失效绑定，且不退回「全部启用源」", async () => {
    const sources = await store.saveSources([
      { name: "a", kind: "manual", manualText: "ss://a" },
      { name: "b", kind: "manual", manualText: "ss://b" },
    ]);
    await store.createSubscription({ name: "both", sourceIds: [sources[0].id, sources[1].id] });
    await store.createSubscription({ name: "only-a", sourceIds: [sources[0].id] });
    await store.createSubscription({ name: "all", sourceIds: [] });

    // 删掉 a：不需要用户逐条重存订阅
    await store.saveSources([{ id: sources[1].id, name: "b", kind: "manual", manualText: "ss://b" }]);

    const [both, onlyA, all] = await store.listSubscriptions("https://worker.example.com");
    expect(both.sourceIds).toEqual([sources[1].id]);
    expect(both.sourceMode).toBe("explicit");
    // 关键：绑定被删光时保持 explicit 的空绑定（输出占位节点），不能变成 all
    expect(onlyA.sourceIds).toEqual([]);
    expect(onlyA.sourceMode).toBe("explicit");
    expect(all.sourceMode).toBe("all");
  });

  it("老记录没有 sourceMode 时按 sourceIds 是否为空推断", async () => {
    const { dto } = await store.createSubscription({ name: "legacy", sourceIds: [] });
    const raw = JSON.parse(kv.raw("meta:subs") as string) as Array<Record<string, unknown>>;
    delete raw[0].sourceMode;
    await kv.put("meta:subs", JSON.stringify(raw));

    const [subscription] = await store.listSubscriptions("https://worker.example.com");
    expect(subscription.id).toBe(dto.id);
    expect(subscription.sourceMode).toBe("all");
  });

  it("改成「全部启用源」时清空 sourceIds，避免旧勾选在切回 explicit 时复活", async () => {
    const [source] = await store.saveSources([{ name: "a", kind: "manual", manualText: "ss://a" }]);
    const { dto } = await store.createSubscription({ name: "s", sourceIds: [source.id] });

    const updated = await store.updateSubscription(dto.id, { sourceMode: "all" }, "https://worker.example.com");
    expect(updated?.sourceMode).toBe("all");
    expect(updated?.sourceIds).toEqual([]);
  });
});

/** 读出 `meta:subs` 里的订阅记录（唯一真相） */
function storedSubscriptions(kv: MemoryKV): StoredSubscription[] {
  return JSON.parse(kv.raw(KEY_SUBS) as string) as StoredSubscription[];
}

/** 内联索引里的整条记录必须与 `meta:subs` 里的同一条逐字段一致 */
function expectIndexMatchesRecords(kv: MemoryKV): void {
  const subs = storedSubscriptions(kv);
  expect(subs.length).toBeGreaterThan(0);
  for (const sub of subs) {
    const raw = kv.raw(tokenIndexKey(sub.tokenHash));
    expect(raw, `缺少索引：${sub.id}`).toBeTruthy();
    expect(JSON.parse(raw as string)).toEqual(sub);
  }
}

describe("createStore token 索引内联", () => {
  let kv: MemoryKV;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    store = createStore(created.env);
  });

  it("命中时只读 1 次 KV，不再读整张 meta:subs", async () => {
    const { dto, token } = await store.createSubscription({ name: "s", sourceIds: [] });

    const before = kv.operationCount;
    const found = await store.findSubscriptionByToken(token);

    expect(found?.id).toBe(dto.id);
    expect(kv.operationCount - before).toBe(1);
  });

  it("旧格式（裸 id）索引仍能命中，tokenHash 对不上则按未命中处理", async () => {
    const { dto, token } = await store.createSubscription({ name: "s", sourceIds: [] });
    const tokenHash = await sha256Hex(token);

    // 升级前的索引值是裸 id：退回全表查找
    await kv.put(tokenIndexKey(tokenHash), dto.id);
    await expect(store.findSubscriptionByToken(token)).resolves.toMatchObject({ id: dto.id });

    // 裸 id 指向不存在的记录
    await kv.put(tokenIndexKey(tokenHash), "missing-id");
    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();

    // 内联格式必须 tokenHash 自洽：索引可能指向已轮换的旧记录
    const [record] = storedSubscriptions(kv);
    await kv.put(tokenIndexKey(tokenHash), JSON.stringify({ ...record, tokenHash: "stale-hash" }));
    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();

    // 索引损坏同样只是未命中，不抛错
    await kv.put(tokenIndexKey(tokenHash), "{\"broken\":");
    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();
  });

  it("改绑源、轮换 token、增删改短链之后索引与 meta:subs 一致", async () => {
    const [source] = await store.saveSources([
      { name: "a", kind: "manual", manualText: "ss://a" },
    ]);
    const { dto } = await store.createSubscription({ name: "s", sourceIds: [source.id] });
    const origin = "https://worker.example.com";
    expectIndexMatchesRecords(kv);

    await store.updateSubscription(dto.id, { name: "s2" }, origin);
    expectIndexMatchesRecords(kv);

    const linked = await store.createShortLink(dto.id, origin);
    const code = (linked?.shortLink as string).split("/s/").pop() as string;
    expect(storedSubscriptions(kv)[0].shortCode).toBe(code);
    expectIndexMatchesRecords(kv);

    await store.revokeShortLink(dto.id, origin);
    expect(storedSubscriptions(kv)[0].shortCode).toBeUndefined();
    expectIndexMatchesRecords(kv);

    await store.rotateShortLink(dto.id, origin);
    expectIndexMatchesRecords(kv);

    await store.rotateSubscriptionToken(dto.id, origin);
    expect(storedSubscriptions(kv)[0].shortCode).toBeUndefined();
    expectIndexMatchesRecords(kv);
  });

  it("删源剔除订阅绑定之后索引跟着重写", async () => {
    const sources = await store.saveSources([
      { name: "a", kind: "manual", manualText: "ss://a" },
      { name: "b", kind: "manual", manualText: "ss://b" },
    ]);
    await store.createSubscription({ name: "s", sourceIds: sources.map((item) => item.id) });

    await store.saveSources([{ id: sources[1].id, name: "b", kind: "manual", manualText: "ss://b" }]);

    expect(storedSubscriptions(kv)[0].sourceIds).toEqual([sources[1].id]);
    expectIndexMatchesRecords(kv);
  });

  it("删源剔除订阅绑定会推进 updatedAt，旧 baseUpdatedAt 保存被 409 拦下", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));
      const sources = await store.saveSources([
        { name: "a", kind: "manual", manualText: "ss://a" },
        { name: "b", kind: "manual", manualText: "ss://b" },
      ]);
      const { dto } = await store.createSubscription({
        name: "s",
        sourceIds: sources.map((item) => item.id),
      });

      vi.setSystemTime(new Date("2026-12-11T00:00:05.000Z"));
      await store.saveSources([
        { id: sources[1].id, name: "b", kind: "manual", manualText: "ss://b" },
      ]);

      const [sub] = storedSubscriptions(kv);
      expect(sub.sourceIds).toEqual([sources[1].id]);
      expect(sub.updatedAt).toBe("2026-12-11T00:00:05.000Z");

      // 另一标签页还拿着剔除绑定前的版本：必须冲突，不能静默覆盖这次剔除
      await expect(
        store.updateSubscription(
          dto.id,
          { name: "旧标签页" },
          "https://worker.example.com",
          { baseUpdatedAt: "2026-12-11T00:00:00.000Z" }
        )
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reorderSubscriptions 不重写索引", async () => {
    const first = await store.createSubscription({ name: "a", sourceIds: [] });
    const second = await store.createSubscription({ name: "b", sourceIds: [] });
    // 按 id 记索引原文：排序会改 meta:subs 的顺序，比较时不能依赖数组顺序
    const indexOf = () =>
      new Map(storedSubscriptions(kv).map((sub) => [sub.id, kv.raw(tokenIndexKey(sub.tokenHash))]));
    const indexBefore = indexOf();

    const before = kv.operationCount;
    await store.reorderSubscriptions([second.dto.id, first.dto.id], "https://worker.example.com");

    // 只有「读整表 + 写整表」两次操作，没有多余的索引写入
    expect(kv.operationCount - before).toBe(2);
    expect(indexOf()).toEqual(indexBefore);
  });

  it("deleteSubscription 之后旧 token 立刻查不到", async () => {
    const { dto, token } = await store.createSubscription({ name: "s", sourceIds: [] });
    const tokenHash = storedSubscriptions(kv)[0].tokenHash;

    await expect(store.deleteSubscription(dto.id)).resolves.toBe(true);

    expect(kv.raw(tokenIndexKey(tokenHash))).toBeUndefined();
    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();
  });
});

/**
 * 写入顺序不变量：索引里的记录永远不能比 `meta:subs` 更宽松。
 *
 * 内联索引之后，索引自带完整记录，命中时不再回表校验；「先写 `meta:subs`、再写/删索引」
 * 一旦索引那一步失败，就会留下 `meta:subs` 里已经没有、索引里却完整的记录——
 * `/sub/<token>` 仍然出内容，删除订阅或轮换 token 等于没撤销。
 * 这里用「让某一次 KV 写失败」验证方向：撤销类操作必须先把索引打掉。
 */
describe("token 索引写入顺序", () => {
  /** 在指定 key 的 put 上抛错，模拟线上 KV 写失败 */
  class FailingPutKV extends MemoryKV {
    failKey: string | null = null;

    override async put(
      key: string,
      value: string,
      options?: { expirationTtl?: number }
    ): Promise<void> {
      if (this.failKey !== null && key === this.failKey) throw new Error("模拟 KV 写入失败");
      return super.put(key, value, options);
    }
  }

  function createFailingStore(): { kv: FailingPutKV; store: ReturnType<typeof createStore> } {
    const kv = new FailingPutKV();
    const env = { SUBBOOST_KV: kv as unknown as KVNamespace, ENCRYPTION_KEY } as unknown as Env;
    return { kv, store: createStore(env) };
  }

  it("删除订阅时 meta:subs 写失败，旧 token 已经查不到", async () => {
    const { kv, store } = createFailingStore();
    const { dto, token } = await store.createSubscription({ name: "s", sourceIds: [] });

    kv.failKey = KEY_SUBS;
    await expect(store.deleteSubscription(dto.id)).rejects.toThrow("模拟 KV 写入失败");

    // 凭据在 meta:subs 更新成功之前就已经不可用
    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();
  });

  it("轮换 token 时 meta:subs 写失败，旧 token 已经查不到", async () => {
    const { kv, store } = createFailingStore();
    const { dto, token } = await store.createSubscription({ name: "s", sourceIds: [] });

    kv.failKey = KEY_SUBS;
    await expect(
      store.rotateSubscriptionToken(dto.id, "https://worker.example.com")
    ).rejects.toThrow("模拟 KV 写入失败");

    await expect(store.findSubscriptionByToken(token)).resolves.toBeNull();
  });

  it("更新订阅时索引写失败，meta:subs 保持原样", async () => {
    const { kv, store } = createFailingStore();
    const { dto } = await store.createSubscription({ name: "s", sourceIds: [] });
    const [record] = JSON.parse(kv.raw(KEY_SUBS) as string) as StoredSubscription[];

    kv.failKey = tokenIndexKey(record.tokenHash);
    await expect(
      store.updateSubscription(dto.id, { name: "s2" }, "https://worker.example.com")
    ).rejects.toThrow("模拟 KV 写入失败");

    // 索引没改成，记录也没动：两边仍然一致
    expect((JSON.parse(kv.raw(KEY_SUBS) as string) as StoredSubscription[])[0].name).toBe("s");
  });
});

describe("latestUpdatedAt", () => {
  it("空集合返回空串，多值取最大", () => {
    expect(latestUpdatedAt([])).toBe("");
    expect(
      latestUpdatedAt([
        { updatedAt: "2026-01-01T00:00:00.000Z" },
        { updatedAt: "2026-05-01T00:00:00.000Z" },
        { updatedAt: "2026-02-01T00:00:00.000Z" },
      ])
    ).toBe("2026-05-01T00:00:00.000Z");
    // 缺 updatedAt 的条目不参与比较
    expect(latestUpdatedAt([{}, { updatedAt: "2026-01-01T00:00:00.000Z" }])).toBe(
      "2026-01-01T00:00:00.000Z"
    );
  });
});

describe("createStore 写接口乐观并发（baseUpdatedAt）", () => {
  let kv: MemoryKV;
  let store: ReturnType<typeof createStore>;
  const STALE = "2026-01-01T00:00:00.000Z";
  const CONFLICT = { status: 409, code: "CONFLICT" };

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    store = createStore(created.env);
  });

  it("saveSources：过期 baseUpdatedAt → 409 且不写入", async () => {
    const [source] = await store.saveSources([
      { name: "a", kind: "manual", manualText: "ss://a" },
    ]);
    const before = kv.raw(KEY_SOURCES);

    await expect(
      store.saveSources([{ id: source.id, name: "a2", kind: "manual", manualText: "ss://a2" }], {
        baseUpdatedAt: STALE,
      })
    ).rejects.toMatchObject(CONFLICT);

    expect(kv.raw(KEY_SOURCES)).toBe(before);
  });

  it("saveSources：与当前最大值相等则成功，不传也成功", async () => {
    const [source] = await store.saveSources([
      { name: "a", kind: "manual", manualText: "ss://a" },
    ]);
    const current = latestUpdatedAt(await store.listStoredSources());

    const [saved] = await store.saveSources(
      [{ id: source.id, name: "a2", kind: "manual", manualText: "ss://a2" }],
      { baseUpdatedAt: current }
    );
    expect(saved.name).toBe("a2");

    const [again] = await store.saveSources([
      { id: source.id, name: "a3", kind: "manual", manualText: "ss://a3" },
    ]);
    expect(again.name).toBe("a3");
  });

  it("updateSubscription：过期 baseUpdatedAt → 409 且记录与索引都没变", async () => {
    const { dto } = await store.createSubscription({ name: "s", sourceIds: [] });
    const subsBefore = kv.raw(KEY_SUBS);
    const indexBefore = storedSubscriptions(kv).map((sub) => kv.raw(tokenIndexKey(sub.tokenHash)));

    await expect(
      store.updateSubscription(dto.id, { name: "changed" }, "https://worker.example.com", {
        baseUpdatedAt: STALE,
      })
    ).rejects.toMatchObject(CONFLICT);

    expect(kv.raw(KEY_SUBS)).toBe(subsBefore);
    expect(storedSubscriptions(kv).map((sub) => kv.raw(tokenIndexKey(sub.tokenHash)))).toEqual(indexBefore);
  });

  it("updateSubscription：与当前 updatedAt 相等则成功，不传也成功", async () => {
    const { dto } = await store.createSubscription({ name: "s", sourceIds: [] });
    const current = storedSubscriptions(kv)[0].updatedAt;

    const updated = await store.updateSubscription(dto.id, { name: "s2" }, "https://worker.example.com", {
      baseUpdatedAt: current,
    });
    expect(updated?.name).toBe("s2");

    await expect(
      store.updateSubscription(dto.id, { name: "s3" }, "https://worker.example.com")
    ).resolves.toMatchObject({ name: "s3" });
  });

  it("createSubscription：过期 baseUpdatedAt → 409 且整表与 token 索引都没变", async () => {
    await store.createSubscription({ name: "s", sourceIds: [] });
    const subsBefore = kv.raw(KEY_SUBS);
    const indexBefore = storedSubscriptions(kv).map((sub) => kv.raw(tokenIndexKey(sub.tokenHash)));
    const current = latestUpdatedAt(await store.listStoredSubscriptions());

    await expect(
      store.createSubscription({ name: "新订阅", sourceIds: [] }, { baseUpdatedAt: STALE })
    ).rejects.toMatchObject(CONFLICT);
    expect(kv.raw(KEY_SUBS)).toBe(subsBefore);
    expect(storedSubscriptions(kv).map((sub) => kv.raw(tokenIndexKey(sub.tokenHash)))).toEqual(
      indexBefore
    );

    const created = await store.createSubscription(
      { name: "新订阅", sourceIds: [] },
      { baseUpdatedAt: current }
    );
    expect(created.dto.name).toBe("新订阅");
    await expect(store.listStoredSubscriptions()).resolves.toHaveLength(2);
  });

  it("删除 / 轮换 token / 短链三件套：过期 baseUpdatedAt → 409 且没有写入", async () => {
    const { dto } = await store.createSubscription({ name: "s", sourceIds: [] });
    const origin = "https://worker.example.com";
    const ops: Array<[string, () => Promise<unknown>]> = [
      ["deleteSubscription", () => store.deleteSubscription(dto.id, { baseUpdatedAt: STALE })],
      [
        "rotateSubscriptionToken",
        () => store.rotateSubscriptionToken(dto.id, origin, { baseUpdatedAt: STALE }),
      ],
      ["createShortLink", () => store.createShortLink(dto.id, origin, { baseUpdatedAt: STALE })],
      ["rotateShortLink", () => store.rotateShortLink(dto.id, origin, { baseUpdatedAt: STALE })],
      ["revokeShortLink", () => store.revokeShortLink(dto.id, origin, { baseUpdatedAt: STALE })],
    ];

    for (const [label, run] of ops) {
      const subsBefore = kv.raw(KEY_SUBS);
      await expect(run(), label).rejects.toMatchObject(CONFLICT);
      expect(kv.raw(KEY_SUBS), label).toBe(subsBefore);
    }
  });
  it("删除已被别的标签页删掉的订阅：版本过期先报 409（而不是 404 留在界面上）", async () => {
    const kept = await store.createSubscription({ name: "t", sourceIds: [] });
    const removed = await store.createSubscription({ name: "s", sourceIds: [] });
    // 让 s 成为「最新一条」：删掉它会把整表版本推回 t 的时间戳，
    // 别依赖真实时钟精度（同一毫秒内创建不会推进 updatedAt）
    await kv.put(
      KEY_SUBS,
      JSON.stringify(
        storedSubscriptions(kv).map((sub) =>
          sub.id === removed.dto.id
            ? { ...sub, updatedAt: "2026-06-01T00:00:05.000Z" }
            : { ...sub, updatedAt: "2026-06-01T00:00:01.000Z" }
        )
      )
    );
    const staleVersion = latestUpdatedAt(await store.listStoredSubscriptions());
    expect(staleVersion).toBe("2026-06-01T00:00:05.000Z");

    // 另一个标签页删掉了 s
    await store.deleteSubscription(removed.dto.id);

    // 老客户端仍拿旧版本：必须 409（前端只对 409 重拉整表），而不是 404 让卡片留着
    await expect(
      store.deleteSubscription(removed.dto.id, { baseUpdatedAt: staleVersion })
    ).rejects.toMatchObject(CONFLICT);
    // 版本对得上（缺省）时才是「本来就没有」
    await expect(store.deleteSubscription(removed.dto.id)).resolves.toBe(false);
    await expect(store.deleteSubscription(kept.dto.id)).resolves.toBe(true);
  });

  it("跨记录并发：整表版本对不上就 409，哪怕改的不是同一条订阅", async () => {
    const first = await store.createSubscription({ name: "a", sourceIds: [] });
    const second = await store.createSubscription({ name: "b", sourceIds: [] });
    const base = latestUpdatedAt(await store.listStoredSubscriptions());
    // 造出「另一个标签页刚改过订阅 1」的状态：同一毫秒内创建/改名不会推进时间戳，
    // 直接写一个更晚的 updatedAt，别让用例依赖真实时钟精度
    await kv.put(
      KEY_SUBS,
      JSON.stringify(
        storedSubscriptions(kv).map((sub) =>
          sub.id === first.dto.id
            ? { ...sub, name: "a-已改", updatedAt: "2099-01-01T00:00:00.000Z" }
            : sub
        )
      )
    );

    const subsBefore = kv.raw(KEY_SUBS);
    await expect(
      store.updateSubscription(second.dto.id, { name: "b2" }, "https://worker.example.com", {
        baseUpdatedAt: base,
      })
    ).rejects.toMatchObject(CONFLICT);
    expect(kv.raw(KEY_SUBS)).toBe(subsBefore);
  });
});

describe("createStore acquireLock 回读校验", () => {
  let kv: MemoryKV;
  let env: Env;

  beforeEach(() => {
    const created = createEnv();
    kv = created.kv;
    env = created.env;
  });

  it("无竞争：返回 true，锁值是自己的 owner", async () => {
    const sleeps: number[] = [];
    const store = createStore(env, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(store.acquireLock("owner-a")).resolves.toBe(true);

    expect(kv.raw(KEY_LOCK)).toBe("owner-a");
    expect(sleeps).toEqual([LOCK_SETTLE_MS]);
  });

  it("竞争：等待期间被别人覆盖 → 返回 false 且不删对方的值", async () => {
    const store = createStore(env, {
      sleep: async () => {
        // 模拟另一个实例在「判空之后、回读之前」写入了自己的 owner
        await kv.put(KEY_LOCK, "owner-b");
      },
    });

    await expect(store.acquireLock("owner-a")).resolves.toBe(false);

    expect(kv.raw(KEY_LOCK)).toBe("owner-b");
  });
});
