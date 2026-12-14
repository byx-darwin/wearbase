import { describe, expect, it } from "vitest";
import { ApiError } from "./errors";

describe("ApiError", () => {
  it("should map business codes to stable user messages", () => {
    expect(new ApiError(401, 40104, "invalid_totp_code").userMessage()).toContain("验证码");
    expect(new ApiError(429, 42901, "rate_limited").userMessage()).toContain("请求过多");
    expect(new ApiError(403, 40302, "permission_denied").userMessage()).toContain("无权访问");
    expect(new ApiError(403, 40301, "application_not_approved").userMessage()).toContain("申请");
  });

  it("should expose typed predicates", () => {
    expect(new ApiError(401, 40104, "invalid_totp_code").isInvalidTotp()).toBe(true);
    expect(new ApiError(409, 40901, "confirmation_required").isConfirmationRequired()).toBe(true);
    expect(new ApiError(409, 40902, "revision_conflict").isRevisionConflict()).toBe(true);
    expect(new ApiError(429, 42901, "rate_limited").isRateLimited()).toBe(true);
  });

  it("should extract rate-limit wait seconds", () => {
    const error = new ApiError(429, 42901, "rate_limited", { data: { retryAfterSeconds: 5 } });
    expect(error.retryAfterSeconds()).toBe(5);
  });

  it("should treat a malformed 2xx envelope as an uncertain write outcome", () => {
    // 敏感写入收到畸形 2xx（invalid_response）不宣称已保存，也不当作明确未提交，先读回核对。
    expect(new ApiError(200, -1, "invalid_response").isUncertainOutcome()).toBe(true);
    expect(new ApiError(201, -1, "invalid_response").isUncertainOutcome()).toBe(true);
    expect(new ApiError(200, 200, "ok").isUncertainOutcome()).toBe(false);
  });

  it("should extract confirmation data", () => {
    const error = new ApiError(409, 40901, "confirmation_required", {
      data: {
        confirmationToken: "confirm-1",
        expiresAt: "2030-01-01T00:02:00Z",
        diff: { target: "viewer", before: { permissions: ["user:read"] }, after: { permissions: [] } },
      },
    });
    expect(error.confirmationData()?.confirmationToken).toBe("confirm-1");
  });

  it("should not classify a mismatched envelope as an approved branch", () => {
    // 503 携带 40102/40901 属于协议错配：不得触发退出或确认，只能按可重试的未知结果处理。
    const sessionMismatch = new ApiError(503, 40102, "session_expired", {
      requestId: "req-mismatch",
    });
    expect(sessionMismatch.isUnauthenticated()).toBe(false);
    expect(sessionMismatch.isSessionExpired()).toBe(false);
    expect(sessionMismatch.isUncertainOutcome()).toBe(true);
    expect(sessionMismatch.requestId).toBe("req-mismatch");

    const confirmationMismatch = new ApiError(503, 40901, "confirmation_required", {
      data: { confirmationToken: "confirm-1" },
    });
    expect(confirmationMismatch.isConfirmationRequired()).toBe(false);
    expect(confirmationMismatch.confirmationData()).toBeUndefined();
    expect(confirmationMismatch.isUncertainOutcome()).toBe(true);
  });
});
