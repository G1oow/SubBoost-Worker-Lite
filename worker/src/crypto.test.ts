import { describe, expect, it } from "vitest";
import {
  CryptoError,
  decryptString,
  deriveKey,
  encryptString,
  generateShortCode,
  generateToken,
  parseSecretList,
  sha256Hex,
  timingSafeEqual,
} from "./crypto";
import { SHORT_CODE_LENGTH, SHORT_CODE_PATTERN } from "./types";

const SECRET = "test-secret-key-0123456789";
const NEW_SECRET = "test-fixture-rotated-secret";
const OTHER_SECRET = "another-secret-key-0123456789";

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** 手工构造升级前的 `v1:<iv>:<ct>` 密文，用来验证存量数据仍可解 */
async function encryptLegacyV1(plain: string, secret: string): Promise<string> {
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plain)
  );
  return `v1:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(cipher))}`;
}

describe("encryptString / decryptString", () => {
  it("round-trips a plaintext string with a v2 header carrying a key id", async () => {
    const cipher = await encryptString("hello 世界", SECRET);
    expect(cipher.startsWith("v2:")).toBe(true);
    expect(cipher.split(":")).toHaveLength(4);
    await expect(decryptString(cipher, SECRET)).resolves.toBe("hello 世界");
  });

  it("uses a stable key id for the same secret", async () => {
    const first = await encryptString("a", SECRET);
    const second = await encryptString("b", SECRET);
    expect(first.split(":")[1]).toBe(second.split(":")[1]);
    // 不同密钥必须给出不同 key id，否则轮换时选不出正确的密钥
    expect((await encryptString("c", OTHER_SECRET)).split(":")[1]).not.toBe(first.split(":")[1]);
  });

  it("produces different ciphertext for the same plaintext", async () => {
    const first = await encryptString("same", SECRET);
    const second = await encryptString("same", SECRET);
    expect(first).not.toBe(second);
  });

  it("throws CryptoError when ciphertext is tampered", async () => {
    const cipher = await encryptString("hello", SECRET);
    const parts = cipher.split(":");
    const lastChar = parts[3].slice(-1);
    const flipped = lastChar === "A" ? "B" : "A";
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -1)}${flipped}`;
    await expect(decryptString(tampered, SECRET)).rejects.toBeInstanceOf(CryptoError);
  });

  it("rejects a ciphertext encrypted with an unknown key with a clear error", async () => {
    const cipher = await encryptString("hello", SECRET);
    const error = await decryptString(cipher, OTHER_SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CryptoError);
    expect((error as Error).message).toContain("密钥标识");
  });

  it("throws CryptoError on malformed ciphertext", async () => {
    await expect(decryptString("v1:abc", SECRET)).rejects.toBeInstanceOf(CryptoError);
    await expect(decryptString("v2:a:b", SECRET)).rejects.toBeInstanceOf(CryptoError);
    await expect(decryptString("garbage", SECRET)).rejects.toBeInstanceOf(CryptoError);
  });

  it("decrypts old data after a key rotation when both keys are provided", async () => {
    const oldCipher = await encryptString("legacy payload", SECRET);
    // 新密钥在前、旧密钥在后：新写入用新密钥，旧密文仍按 key id 选回旧密钥
    await expect(decryptString(oldCipher, [NEW_SECRET, SECRET])).resolves.toBe("legacy payload");
    await expect(decryptString(oldCipher, [NEW_SECRET])).rejects.toBeInstanceOf(CryptoError);

    const newCipher = await encryptString("fresh payload", NEW_SECRET);
    expect(newCipher.split(":")[1]).not.toBe(oldCipher.split(":")[1]);
    await expect(decryptString(newCipher, [NEW_SECRET, SECRET])).resolves.toBe("fresh payload");
  });

  it("still decrypts the pre-rotation v1 ciphertext", async () => {
    const legacy = await encryptLegacyV1("v1 payload", SECRET);
    await expect(decryptString(legacy, SECRET)).resolves.toBe("v1 payload");
    await expect(decryptString(legacy, [NEW_SECRET, SECRET])).resolves.toBe("v1 payload");
    // 没有任何一把密钥解得开时给出「解密失败」，不静默返回空串
    await expect(decryptString(legacy, NEW_SECRET)).rejects.toThrow("解密失败");
  });
});

describe("parseSecretList", () => {
  it("splits on commas and whitespace and keeps the declared order", () => {
    expect(parseSecretList("new-key, old-key")).toEqual(["new-key", "old-key"]);
    expect(parseSecretList("new-key\nold-key\r\n\r\nlegacy-key")).toEqual([
      "new-key",
      "old-key",
      "legacy-key",
    ]);
    expect(parseSecretList("   ")).toEqual([]);
    expect(parseSecretList(undefined)).toEqual([]);
  });
});

describe("generateToken", () => {
  it("is 43 base64url characters", () => {
    const token = generateToken();
    expect(token).toHaveLength(43);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("is unique across 100 generations", () => {
    const tokens = new Set(Array.from({ length: 100 }, () => generateToken()));
    expect(tokens.size).toBe(100);
  });
});

describe("generateShortCode", () => {
  it("is 16 base64url characters (96 bit) and matches the short code pattern", () => {
    const code = generateShortCode();
    expect(code).toHaveLength(SHORT_CODE_LENGTH);
    expect(code).toHaveLength(16);
    expect(code).toMatch(SHORT_CODE_PATTERN);
  });

  it("is unique across 100 generations", () => {
    const codes = new Set(Array.from({ length: 100 }, () => generateShortCode()));
    expect(codes.size).toBe(100);
  });

  it("keeps accepting the 8-character short codes issued before the upgrade", () => {
    expect(SHORT_CODE_PATTERN.test("AbCdEfGh")).toBe(true);
    expect(SHORT_CODE_PATTERN.test("AbCdEfGhIjKlMnOp")).toBe(true);
    // 中间长度从未签发过，不接受，免得把任意路径段当成短码去读 KV
    expect(SHORT_CODE_PATTERN.test("AbCdEfGhI")).toBe(false);
    expect(SHORT_CODE_PATTERN.test("AbCdEfGhIjKlMnOpQ")).toBe(false);
  });
});

describe("sha256Hex", () => {
  it("matches the known digest for abc", async () => {
    await expect(sha256Hex("abc")).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });
});

describe("timingSafeEqual", () => {
  it("compares equal and unequal strings", async () => {
    await expect(timingSafeEqual("a", "a")).resolves.toBe(true);
    await expect(timingSafeEqual("a", "b")).resolves.toBe(false);
    await expect(timingSafeEqual("a", "aa")).resolves.toBe(false);
    await expect(timingSafeEqual("", "")).resolves.toBe(true);
  });
});
