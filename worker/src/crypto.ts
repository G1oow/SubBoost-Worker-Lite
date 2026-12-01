export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoError";
  }
}

// HKDF 参数固定，保证同一 secret 派生结果稳定（改 salt 等于让存量密文全部失效）
const HKDF_SALT = "subboost-worker-lite:v1";
const HKDF_INFO = "aes-256-gcm";
/** 密文里携带的密钥标识长度：HKDF 派生结果的前 8 字节（base64url 11 字符） */
const KEY_ID_BYTES = 8;
/** 短链码随机字节数：12 字节 → 16 字符 base64url（96 bit 熵） */
const SHORT_CODE_BYTES = 12;
/**
 * 密文格式。
 *
 * - `v2:<keyId>:<iv>:<ct>`：当前格式，带密钥标识，支持 `ENCRYPTION_KEY` 多值轮换；
 * - `v1:<iv>:<ct>`：升级前的格式，没有 key id，只保留解密能力，不再产出。
 */
const CIPHER_VERSION = "v2";
const LEGACY_CIPHER_VERSION = "v1";
type DerivedKey = { key: CryptoKey; keyId: string };
const KEY_CACHE = new Map<string, Promise<DerivedKey>>();

// 复制到独立的 ArrayBuffer，避免 TS 6 下 Uint8Array<ArrayBufferLike> 与 BufferSource 的类型不兼容
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new CryptoError("密文格式不正确");
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const padLength = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLength));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * 解析多值凭据环境变量（逗号或空白分隔）。
 *
 * 顺序有意义：`ENCRYPTION_KEY` 的第一把用于加密，全部用于解密，所以轮换时把新密钥
 * 写在前、旧密钥留在后面，存量密文靠密文里的 key id 选回旧密钥。
 */
export function parseSecretList(value: string | null | undefined): string[] {
  return (value ?? "").split(/[\s,]+/).filter((item) => item.length > 0);
}

/** HKDF 派生：返回 AES 密钥本身与由同一份派生结果推出的密钥标识 */
async function deriveKeyMaterial(secret: string): Promise<DerivedKey> {
  if (!secret) throw new CryptoError("加密密钥不能为空");
  const cached = KEY_CACHE.get(secret);
  if (cached) return cached;

  const promise = (async () => {
    const material = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      "HKDF",
      false,
      ["deriveBits"]
    );
    const bits = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new TextEncoder().encode(HKDF_SALT),
          info: new TextEncoder().encode(HKDF_INFO),
        },
        material,
        256
      )
    );
    const key = await crypto.subtle.importKey("raw", toArrayBuffer(bits), { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
    // key id 取派生结果的前 8 字节：同一 secret 恒定，且不回推得出 secret 本身
    return { key, keyId: toBase64Url(bits.slice(0, KEY_ID_BYTES)) };
  })();

  KEY_CACHE.set(secret, promise);
  try {
    return await promise;
  } catch (err) {
    KEY_CACHE.delete(secret);
    throw err;
  }
}

export async function deriveKey(secret: string): Promise<CryptoKey> {
  return (await deriveKeyMaterial(secret)).key;
}

function decodePart(value: string): Uint8Array {
  try {
    return fromBase64Url(value);
  } catch {
    throw new CryptoError("密文格式不正确");
  }
}

async function decryptWith(key: CryptoKey, iv: Uint8Array, data: Uint8Array): Promise<string> {
  if (iv.byteLength !== 12 || data.byteLength < 16) throw new CryptoError("密文格式不正确");
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(data)
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new CryptoError("解密失败");
  }
}

/**
 * 按密文里的 key id 选密钥。
 *
 * 未知 key id 说明这条密文由别的密钥产生（通常是 ENCRYPTION_KEY 漏掉了旧密钥），
 * 此时明确报错而不是逐个盲试：盲试得到的只有「解密失败」，运维看不出是缺了哪一把。
 */
async function selectKeyByKeyId(keyId: string, secrets: string[]): Promise<CryptoKey> {
  for (const secret of secrets) {
    const derived = await deriveKeyMaterial(secret);
    if (derived.keyId === keyId) return derived.key;
  }
  throw new CryptoError(
    `密文的密钥标识未知（keyId=${keyId}），请把对应密钥补进 ENCRYPTION_KEY`
  );
}

export async function encryptString(plain: string, secret: string): Promise<string> {
  const { key, keyId } = await deriveKeyMaterial(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(new TextEncoder().encode(plain))
  );
  return `${CIPHER_VERSION}:${keyId}:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(cipher))}`;
}

/**
 * 解密。`secret` 可以是多把密钥（轮换期间新旧并存）：
 * 新版密文按 key id 精确选密钥，`v1:` 旧密文没有 key id，按顺序试到解开为止。
 */
export async function decryptString(
  cipher: string,
  secret: string | readonly string[]
): Promise<string> {
  const secrets = (typeof secret === "string" ? [secret] : [...secret]).filter(Boolean);
  if (secrets.length === 0) throw new CryptoError("加密密钥不能为空");

  const parts = cipher.split(":");
  if (parts[0] === CIPHER_VERSION) {
    if (parts.length !== 4) throw new CryptoError("密文格式不正确");
    const iv = decodePart(parts[2]);
    const data = decodePart(parts[3]);
    return decryptWith(await selectKeyByKeyId(parts[1], secrets), iv, data);
  }

  if (parts[0] === LEGACY_CIPHER_VERSION) {
    if (parts.length !== 3) throw new CryptoError("密文格式不正确");
    const iv = decodePart(parts[1]);
    const data = decodePart(parts[2]);
    for (const candidate of secrets) {
      try {
        const derived = await deriveKeyMaterial(candidate);
        return await decryptWith(derived.key, iv, data);
      } catch {
        continue;
      }
    }
    throw new CryptoError("解密失败");
  }

  throw new CryptoError("密文格式不正确");
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function generateToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * 短链码：12 字节 base64url，固定 16 字符（96 bit 熵）。
 * 字符集与 token 一致（[A-Za-z0-9_-]），可直接放进 URL 路径。
 *
 * 短链是「只凭 URL 就能取订阅」的公开凭据，熵必须够大：48 bit 在无前置限流时可以枚举。
 * 已签发的 8 字符短码（48 bit）继续按原长度可解析，见 `SHORT_CODE_PATTERN`。
 */
export function generateShortCode(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(SHORT_CODE_BYTES)));
}

export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let index = 0; index < hashA.length; index += 1) {
    diff |= hashA.charCodeAt(index) ^ hashB.charCodeAt(index);
  }
  // 长度不等时同样返回 false，但比较过程不提前退出
  return diff === 0 && a.length === b.length;
}

