export type ApiErrorCode =
  | "BAD_REQUEST"
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "REFRESH_IN_PROGRESS"
  | "PAYLOAD_TOO_LARGE"
  | "CONFIGURATION_ERROR"
  | "UPSTREAM_ERROR"
  | "INTERNAL_ERROR";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ApiErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const BODY_LIMITS = {
  small: 64 * 1024,
  large: 1024 * 1024,
  /**
   * `PUT /api/sources` 的上限。
   *
   * 必须大于「所有手动源文本合计」的预算（见 MAX_TOTAL_MANUAL_TEXT_BYTES），
   * 否则会出现「界面允许、接口 413」的自相矛盾：单个源各 512 KiB 以内合规，
   * 两个源一起提交就会被 1 MiB 的 body 上限挡掉。
   */
  sources: 6 * 1024 * 1024,
} as const;

