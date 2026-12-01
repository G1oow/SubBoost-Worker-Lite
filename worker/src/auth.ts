import { parseSecretList, timingSafeEqual } from "./crypto";
import { ApiError } from "./errors";

export async function requireAdmin(request: Request, env: Env): Promise<void> {
  // ADMIN_TOKEN 支持多值（逗号/空白分隔）：轮换可以写成「先加新、再用新登录、最后删旧」，
  // 全程不需要停机，已登录的端也不会在部署瞬间掉线。
  const expected = parseSecretList(env.ADMIN_TOKEN);
  if (expected.length === 0) {
    throw new ApiError(503, "CONFIGURATION_ERROR", "ADMIN_TOKEN 未配置");
  }

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer (.+)$/i.exec(header.trim());
  const provided = match?.[1]?.trim();
  if (!provided) {
    throw new ApiError(401, "UNAUTHORIZED", "Unauthorized");
  }

  // 遍历全部候选、不短路：任何「命中即停」都会让比较耗时随命中位置变化，
  // 从而泄露「第几把凭据有效」，也就泄露了当前处在轮换的哪一阶段。
  const results = await Promise.all(expected.map((token) => timingSafeEqual(provided, token)));
  if (!results.some(Boolean)) {
    throw new ApiError(401, "UNAUTHORIZED", "Unauthorized");
  }
}
