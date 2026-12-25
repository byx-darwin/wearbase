import { ApiError, isApprovedErrorEnvelope } from "./errors";
import {
  clearRateLimitedIf,
  currentRateLimitVersion,
  currentRetryAfterSeconds,
  isRateLimitedNow,
  recordRateLimited,
} from "./ratelimitGate";

// 服务端 HTTP/JSON 成功响应统一为 `{code:200,msg:"ok",data:{...}}`；
// 失败为实际 4xx/5xx 且响应体 `{code,msg,data?}`。本模块负责把传输层
// 统一成 `data` 或抛出类型化的 `ApiError`（含业务码、请求 ID 与结构数据）。

const API_BASE = "/api/admin/v1";
// 与服务端 JSON 处理函数（apps/server/src/http/handlers/api.rs 的 CSRF_COOKIE）及契约夹具一致：
// 服务端签发可读的 `XSRF-TOKEN` Cookie，客户端以 `X-CSRF-Token` 请求头回传。
// Mock 直接复用本文件的常量，避免两套映射漂移。
export const CSRF_COOKIE = "XSRF-TOKEN";
export const CSRF_HEADER = "X-CSRF-Token";
const REQUEST_ID_HEADER = "X-Request-ID";

interface ErrorBody {
  code: number;
  msg: string;
  data?: unknown;
}

/** 顶层 JSON 与成功 data 都必须是「对象」（非 null、非数组、非标量）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCookie(name: string): string | undefined {
  if (typeof document === "undefined") {
    return undefined;
  }
  const prefix = `${name}=`;
  const match = document.cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  if (!match) {
    return undefined;
  }
  const value = match.slice(prefix.length);
  return value.length > 0 ? decodeURIComponent(value) : undefined;
}

// 写请求的 CSRF 凭据优先读取服务端下发的 `XSRF-TOKEN` Cookie。夹具回退值严格隔离在
// Mock/开发环境：生产缺失真实 CSRF 时绝不伪造凭据继续提交，而是省略该请求头，
// 交由服务端同源/CSRF 校验拒绝并返回可恢复错误。Cookie 名与当前 HTTP 入口一致，
// 不依赖网关改名。
function csrfToken(): string | undefined {
  const cookie = readCookie(CSRF_COOKIE);
  if (cookie) {
    return cookie;
  }
  if (import.meta.env.DEV) {
    return "fixture";
  }
  return undefined;
}

export interface RequestOptions {
  signal?: AbortSignal;
  method?: "GET" | "POST";
  body?: unknown;
  csrf?: boolean;
  /** 使用申请凭证的请求由申请流程处理 401。 */
  usesApplicationProof?: boolean;
  /** 手动请求（用户显式点击重试/查询/提交）绕过无等待 429 的限流门控。 */
  manual?: boolean;
  /** 接口特有成功校验：在通用封套校验通过后、解除限流门控前执行；抛错即按可恢复失败处理。 */
  validate?: (data: unknown) => void;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "POST";
  const manual = options.manual === true;

  // 自动请求在共享限流窗口内被直接拦截；手动请求仅在「有明确等待窗口」内同样拦截，
  // 无等待 429 保留手动单次重试（界面由同一截止时间禁用/放行按钮）。
  // 手动标记只来自本次请求的显式选项，不使用跨 await 的共享作用域。
  const now = Date.now();
  for (const scope of [undefined, path]) {
    const seconds = currentRetryAfterSeconds(now, scope);
    if (isRateLimitedNow(now, scope) && (!manual || seconds !== undefined)) {
      const data = scope === undefined ? (seconds === undefined ? undefined : { retryAfterSeconds: seconds })
        : { retryAfterSeconds: seconds, scope: "ENDPOINT" };
      throw new ApiError(429, 42901, "rate_limited", { data, rateLimitPath: scope });
    }
  }

  const manualVersion = manual ? currentRateLimitVersion() : 0;
  const endpointVersion = manual ? currentRateLimitVersion(path) : 0;

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (options.csrf !== false) {
    const token = csrfToken();
    if (token) {
      headers[CSRF_HEADER] = token;
    }
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      signal: options.signal,
      headers,
      credentials: "same-origin",
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new ApiError(0, -1, "network_error", { network: true });
  }

  const requestId = response.headers.get(REQUEST_ID_HEADER) ?? undefined;

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(response.status, -1, "invalid_response", { requestId });
  }
  // 顶层 JSON 必须是对象；null/数组/标量直接按可恢复的 invalid_response 处理，
  // 避免对 null 取属性抛类型化之外的原生异常。
  if (!isRecord(payload)) {
    throw new ApiError(response.status, -1, "invalid_response", { requestId });
  }

  if (response.status === 200) {
    const code = payload.code;
    const msg = payload.msg;
    const data = payload.data;
    // 成功封套必须同时满足：HTTP 200、业务码 200、msg=ok、对象 data。
    // 缺 data 或非 ok 响应按可恢复错误处理，不得确认退出、广播退出或解除 429。
    if (code === 200 && msg === "ok" && isRecord(data)) {
      // 接口特有校验（Logout 空对象、会话必要字段、企业回调两分支、写入必需字段）
      // 在确认成功和解除门控前执行；校验失败保留传输层请求 ID 便于排查。
      try {
        options.validate?.(data);
      } catch (validationError) {
        if (validationError instanceof ApiError && validationError.requestId === undefined) {
          throw new ApiError(validationError.httpStatus, validationError.code, validationError.msg, {
            data: validationError.data,
            requestId,
            network: validationError.network,
          });
        }
        throw validationError;
      }
      // 手动请求成功且期间没有更新的 429 时解除门控；旧成功不得清除并行新窗口。
      if (manual) {
        clearRateLimitedIf(manualVersion);
        clearRateLimitedIf(endpointVersion, path);
      }
      return data as T;
    }
    // HTTP 200 但封套不满足契约：按可恢复错误处理。
    throw new ApiError(response.status, -1, "invalid_response", { requestId });
  }

  // 2xx 但非 200：契约要求成功统一为 HTTP 200，按可恢复的 invalid_response 处理，
  // 不得当作成功（例如 201 不得确认退出）。
  if (response.status >= 200 && response.status < 300) {
    throw new ApiError(response.status, -1, "invalid_response", { requestId });
  }

  const errorBody = payload as unknown as ErrorBody;
  if (typeof errorBody.code !== "number" || typeof errorBody.msg !== "string") {
    // 非 2xx 但错误体缺数字业务码或稳定 msg：按可恢复的畸形响应处理，不驱动任何全局状态。
    throw new ApiError(response.status, -1, "invalid_response", { requestId });
  }

  // 只有 HTTP 状态、数字业务码与稳定 msg 三者均符合已批准错误表时，才允许触发
  // 清会话/限流等全局副作用。维护性 503 携带 40102 或 42901 时保持原会话与待核对
  // 状态，仅作为可重试的协议错误抛出（保留请求 ID）。
  const approvedEnvelope = isApprovedErrorEnvelope(
    response.status,
    errorBody.code,
    errorBody.msg,
  );
  let rateLimitPath: string | undefined;
  if (typeof window !== "undefined" && approvedEnvelope) {
    if (!options.usesApplicationProof && (errorBody.code === 40101 || errorBody.code === 40102)) {
      window.dispatchEvent(new Event("wearbase:unauthorized"));
    }
    if (errorBody.code === 42901) {
      const detail = isRecord(errorBody.data) ? errorBody.data : {};
      const seconds = typeof detail.retryAfterSeconds === "number" ? detail.retryAfterSeconds : undefined;
      if (detail.scope === "ENDPOINT") {
        rateLimitPath = path;
        recordRateLimited(seconds, path);
      } else if (detail.scope !== "PERSONAL" && detail.scope !== "BOTH") {
        recordRateLimited(seconds);
        window.dispatchEvent(new CustomEvent("wearbase:ratelimited", {
          detail: { retryAfterSeconds: seconds },
        }));
      }
    }
  }
  throw new ApiError(response.status, errorBody.code, errorBody.msg, {
    data: errorBody.data,
    requestId,
    rateLimitPath,
  });
}

// 会话上下文字段（GET /api/admin/v1/session 与 VerifyTotp 返回一致）。
export interface SessionContextData {
  sessionId: string;
  userId: string;
  permissions: string[];
  expiresAt: string;
}
