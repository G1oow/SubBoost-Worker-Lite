import { describe, expect, it } from "vitest";
import { requireAdmin } from "./auth";

function request(headers: Record<string, string> = {}): Request {
  return new Request("https://worker.example.com/api/state", { headers });
}

function env(token?: string): Env {
  return { ADMIN_TOKEN: token } as unknown as Env;
}

describe("requireAdmin", () => {
  it("rejects a request without an Authorization header", async () => {
    await expect(requireAdmin(request(), env("secret-token"))).rejects.toMatchObject({
      status: 401,
      code: "UNAUTHORIZED",
      message: "Unauthorized",
    });
  });

  it("rejects a wrong token", async () => {
    await expect(
      requireAdmin(request({ authorization: "Bearer wrong" }), env("secret-token"))
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("rejects a malformed header", async () => {
    await expect(
      requireAdmin(request({ authorization: "secret-token" }), env("secret-token"))
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    await expect(
      requireAdmin(request({ authorization: "Basic abc" }), env("secret-token"))
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("accepts the correct token", async () => {
    await expect(
      requireAdmin(request({ authorization: "Bearer secret-token" }), env("secret-token"))
    ).resolves.toBeUndefined();
  });

  it("accepts any value when ADMIN_TOKEN lists several (rotation window)", async () => {
    // 逗号与空白两种分隔都要认：环境变量里换行最常见
    for (const raw of ["new-token, old-token", "new-token\nold-token", "new-token  old-token"]) {
      await expect(
        requireAdmin(request({ authorization: "Bearer new-token" }), env(raw))
      ).resolves.toBeUndefined();
      await expect(
        requireAdmin(request({ authorization: "Bearer old-token" }), env(raw))
      ).resolves.toBeUndefined();
    }
  });

  it("rejects a token that matches none of the listed values", async () => {
    await expect(
      requireAdmin(request({ authorization: "Bearer stale-token" }), env("new-token, old-token"))
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    // 只匹配一部分也不是「前缀匹配」：必须整串相等
    await expect(
      requireAdmin(request({ authorization: "Bearer new" }), env("new-token, old-token"))
    ).rejects.toMatchObject({ status: 401, code: "UNAUTHORIZED" });
  });

  it("fails closed when ADMIN_TOKEN is missing or empty", async () => {
    await expect(requireAdmin(request(), env(undefined))).rejects.toMatchObject({
      status: 503,
      code: "CONFIGURATION_ERROR",
    });
    await expect(requireAdmin(request(), env("   "))).rejects.toMatchObject({
      status: 503,
      code: "CONFIGURATION_ERROR",
    });
  });
});
