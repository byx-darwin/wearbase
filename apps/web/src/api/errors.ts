// 统一错误码与前端处理映射（依据 contract.md 错误表）。
// 前端只按数字业务码与机器可读 msg 处理，不解析后端人类文案。

export type BusinessCode =
  | 40001
  | 40101
  | 40102
  | 40103
  | 40104
  | 40301
  | 40302
  | 40303
  | 40401
  | 40901
  | 40902
  | 42901
  | 50001
  | 50301;

export interface FieldError {
  field: string;
  reason: string;
}

export interface ConfirmationDiff {
  target: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

export interface ConfirmationRequiredData {
  confirmationToken: string;
  expiresAt: string;
  diff: ConfirmationDiff;
}

export interface RateLimitedData {
  retryAfterSeconds?: number;
}

/**
 * 页面可消费的统一错误类别。
 *
 * 页面不得再裸读业务码；必须消费本分类结果，确保 HTTP 状态、业务码与 msg 的
 * 错配不会触发字段错误、清除凭据、退出或限流等业务副作用。
 */
export type WebErrorKind =
  | "invalid_field"
  | "unauthenticated"
  | "challenge_expired"
  | "invalid_totp"
  | "application_not_approved"
  | "permission_denied"
  | "step_up_required"
  | "not_found"
  | "confirmation_required"
  | "revision_conflict"
  | "rate_limited"
  | "uncertain"
  | "other";

/**
 * 已批准的错误封套表（contract.md「失败使用实际 HTTP 状态」）。
 *
 * 每个数字业务码只对应一个 HTTP 状态与稳定 msg。客户端在触发退出、限流或确认流程前
 * 必须同时核对三元组；例如维护性 503 即使携带 40102/session_expired，也只能按可重试
 * 的协议错误处理，不得清会话或建立限流。
 */
const ERROR_ENVELOPES: Record<BusinessCode, { httpStatus: number; msg: string }> = {
  40001: { httpStatus: 400, msg: "invalid_field" },
  40101: { httpStatus: 401, msg: "unauthenticated" },
  40102: { httpStatus: 401, msg: "session_expired" },
  40103: { httpStatus: 401, msg: "challenge_expired" },
  40104: { httpStatus: 401, msg: "invalid_totp_code" },
  40301: { httpStatus: 403, msg: "application_not_approved" },
  40302: { httpStatus: 403, msg: "permission_denied" },
  40303: { httpStatus: 403, msg: "step_up_required" },
  40401: { httpStatus: 404, msg: "not_found" },
  40901: { httpStatus: 409, msg: "confirmation_required" },
  40902: { httpStatus: 409, msg: "revision_conflict" },
  42901: { httpStatus: 429, msg: "rate_limited" },
  50001: { httpStatus: 500, msg: "internal_error" },
  50301: { httpStatus: 503, msg: "service_unavailable" },
};

/** 错误三元组是否与已批准的错误封套表完全一致。 */
export function isApprovedErrorEnvelope(
  httpStatus: number,
  code: number,
  msg: string,
): boolean {
  const envelope = ERROR_ENVELOPES[code as BusinessCode];
  return envelope !== undefined && envelope.httpStatus === httpStatus && envelope.msg === msg;
}

// 前端展示用的稳定文案，按业务码映射。
const USER_MESSAGES: Partial<Record<BusinessCode, string>> = {
  40001: "提交内容有误，请检查后重试。",
  40101: "请先登录。",
  40102: "登录已失效，请重新登录。",
  40103: "验证已过期，请重新发起企业登录。",
  40104: "验证码不正确或已过期，请输入验证器上的当前验证码。",
  40301: "账号尚未获批，请查询开通申请进度。",
  40302: "无权访问此页面。",
  40303: "请验证这次角色分配。",
  40401: "找不到你要的内容。",
  40902: "内容已发生变化，请刷新后重新操作。",
  42901: "后台请求过多，请稍后重试。",
  50001: "服务暂时不可用，请稍后重试。",
  50301: "服务暂时不可用，请稍后重试。",
};

export class ApiError extends Error {
  readonly httpStatus: number;
  readonly code: number;
  readonly msg: string;
  readonly data?: unknown;
  readonly requestId?: string;
  readonly network: boolean;
  readonly rateLimitPath?: string;
  readonly personalRetryUntil?: number;

  constructor(
    httpStatus: number,
    code: number,
    msg: string,
    options: { data?: unknown; requestId?: string; network?: boolean; rateLimitPath?: string } = {},
  ) {
    super(msg);
    this.name = "ApiError";
    this.httpStatus = httpStatus;
    this.code = code;
    this.msg = msg;
    this.data = options.data;
    this.requestId = options.requestId;
    this.network = options.network ?? false;
    this.rateLimitPath = options.rateLimitPath;
    const scope = this.rateLimitScope();
    const seconds = this.retryAfterSeconds();
    // Personal cooldown belongs to this response and cannot carry over to another session.
    if ((scope === "PERSONAL" || scope === "BOTH") && seconds !== undefined && Number.isSafeInteger(seconds) && seconds > 0) {
      this.personalRetryUntil = Date.now() + seconds * 1000;
    }
  }

  /** 错误三元组是否与已批准的错误封套表完全一致。 */
  hasApprovedEnvelope(): boolean {
    return isApprovedErrorEnvelope(this.httpStatus, this.code, this.msg);
  }

  /** 面向用户的稳定文案；错配封套只给通用可重试提示，不误导为会话失效或配额耗尽。 */
  userMessage(): string {
    if (!this.hasApprovedEnvelope()) {
      return this.httpStatus >= 500
        ? "服务暂时不可用，请稍后重试。"
        : "请求失败，请稍后重试。";
    }
    if (this.rateLimitScope() === "ENDPOINT") return "此接口请求过多，请稍后重试。";
    if (this.rateLimitScope() === "PERSONAL") return "个人请求额度已用完，请稍后重试。";
    if (this.rateLimitScope() === "BOTH") return "个人与接口请求额度均已用完，请稍后重试。";
    return USER_MESSAGES[this.code as BusinessCode] ?? "请求失败，请稍后重试。";
  }

  /** 仅 40101/40102 的已批准封套可触发清会话；错配状态保留会话。 */
  isUnauthenticated(): boolean {
    return (this.code === 40101 || this.code === 40102) && this.hasApprovedEnvelope();
  }

  /** 仅 400/40001/invalid_field 的已批准封套可按字段错误处理。 */
  isInvalidField(): boolean {
    return this.code === 40001 && this.hasApprovedEnvelope();
  }

  isSessionExpired(): boolean {
    return this.code === 40102 && this.hasApprovedEnvelope();
  }

  isChallengeExpired(): boolean {
    return this.code === 40103 && this.hasApprovedEnvelope();
  }

  /** 当申请接口使用 proof 时，由该接口的调用方处理核验失效。 */
  isApplicationProofRejected(): boolean {
    return (this.code === 40101 || this.code === 40103) && this.hasApprovedEnvelope();
  }

  isInvalidTotp(): boolean {
    return this.code === 40104 && this.hasApprovedEnvelope();
  }

  isApplicationNotApproved(): boolean {
    return this.code === 40301 && this.hasApprovedEnvelope();
  }

  isPermissionDenied(): boolean {
    return this.code === 40302 && this.hasApprovedEnvelope();
  }

  isStepUpRequired(): boolean {
    return this.code === 40303 && this.hasApprovedEnvelope();
  }

  isConfirmationRequired(): boolean {
    return this.code === 40901 && this.hasApprovedEnvelope();
  }

  isRevisionConflict(): boolean {
    return this.code === 40902 && this.hasApprovedEnvelope();
  }

  isRateLimited(): boolean {
    return this.code === 42901 && this.hasApprovedEnvelope();
  }

  rateLimitScope(): "ENDPOINT" | "PERSONAL" | "BOTH" | undefined {
    if (!this.isRateLimited()) return undefined;
    const scope = (this.data as { scope?: unknown } | undefined)?.scope;
    return scope === "ENDPOINT" || scope === "PERSONAL" || scope === "BOTH" ? scope : undefined;
  }

  isNotFound(): boolean {
    return this.code === 40401 && this.hasApprovedEnvelope();
  }

  /**
   * 「权威无记录」：只有 HTTP 404、业务码 40401 与稳定 msg=not_found 三者一致，
   * 才能把本人核对结果当作查无记录并允许重新提交。503 等异常状态即使携带 40401
   * 也只能按可恢复失败处理，保持只读待核对。
   */
  isAuthoritativeNotFound(): boolean {
    return this.httpStatus === 404 && this.code === 40401 && this.msg === "not_found";
  }

  /**
   * 写入结果不确定：网络中断、5xx、畸形封套（invalid_response，含异常 2xx）或任何
   * 与批准表不一致的错误三元组，均不得宣称已保存、也不当作明确未提交，须先读回核对。
   */
  isUncertainOutcome(): boolean {
    // 成功封套本身不是写入失败；其余任何未获批准/非 2xx 的成功语义都按结果未知处理。
    if (this.httpStatus === 200 && this.code === 200 && this.msg === "ok") {
      return false;
    }
    return (
      this.network ||
      this.httpStatus >= 500 ||
      this.msg === "invalid_response" ||
      !this.hasApprovedEnvelope()
    );
  }

  confirmationData(): ConfirmationRequiredData | undefined {
    return this.isConfirmationRequired()
      ? (this.data as ConfirmationRequiredData | undefined)
      : undefined;
  }

  retryAfterSeconds(): number | undefined {
    if (!this.isRateLimited()) {
      return undefined;
    }
    const value = (this.data as RateLimitedData | undefined)?.retryAfterSeconds;
    return typeof value === "number" ? value : undefined;
  }

  isStepUpDisabled(): boolean {
    return this.isInvalidField() &&
      this.fieldErrors().some(({ field, reason }) => field === "operation" && reason === "step_up_disabled");
  }

  fieldErrors(): FieldError[] {
    if (Array.isArray(this.data)) {
      return this.data as FieldError[];
    }
    if (
      typeof this.data === "object" &&
      this.data !== null &&
      Array.isArray((this.data as { fields?: unknown }).fields)
    ) {
      return (this.data as { fields: FieldError[] }).fields;
    }
    return [];
  }

  /**
   * 统一错误分类：只有已批准三元组才返回具体类别；网络中断、5xx、畸形封套或
   * 任何状态/业务码/msg 错配统一归入 `uncertain`，供写入进入只读待核对。
   */
  classify(): WebErrorKind {
    if (this.isInvalidField()) {
      return "invalid_field";
    }
    if (this.isChallengeExpired()) {
      return "challenge_expired";
    }
    if (this.isInvalidTotp()) {
      return "invalid_totp";
    }
    if (this.isUnauthenticated()) {
      return "unauthenticated";
    }
    if (this.isApplicationNotApproved()) {
      return "application_not_approved";
    }
    if (this.isPermissionDenied()) {
      return "permission_denied";
    }
    if (this.isStepUpRequired()) {
      return "step_up_required";
    }
    if (this.isNotFound()) {
      return "not_found";
    }
    if (this.isConfirmationRequired()) {
      return "confirmation_required";
    }
    if (this.isRevisionConflict()) {
      return "revision_conflict";
    }
    if (this.isRateLimited()) {
      return "rate_limited";
    }
    if (this.isUncertainOutcome()) {
      return "uncertain";
    }
    return "other";
  }
}
