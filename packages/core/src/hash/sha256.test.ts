import { describe, expect, it } from "vitest";
import { sha256Hex } from "./sha256";

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

describe("sha256Hex", () => {
  // 标准测试向量（FIPS 180-4 / NIST 示例）
  it("matches the NIST test vectors", () => {
    expect(sha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    expect(sha256Hex(utf8("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    // 56 字节：长度前缀跨块边界
    expect(sha256Hex(utf8("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
  });

  it("hashes multi-block and UTF-8 input", () => {
    expect(sha256Hex(new Uint8Array(1000).fill(0x61))).toBe(
      "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"
    );
    expect(sha256Hex(utf8("你好，SubBoost"))).toBe(
      "c121cc05515923e594c48450813b0e737f2b689df50e7b8ddc0be6032638664b"
    );
  });
});
