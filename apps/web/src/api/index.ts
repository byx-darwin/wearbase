import { request } from "./client";
import { ApiError } from "./errors";
import type {
  BeginTotpReplacementRequest,
  BeginTotpReplacementResponse,
  ConfirmProfileEmailRequest,
  GetProfileEmailRequest,
  GetProfileEmailResponse,
  SendProfileEmailCodeRequest,
  SendProfileEmailCodeResponse,
  ConfirmTotpReplacementRequest,
  ConfirmTotpReplacementResponse,
  StartTotpReplacementRequest,
  VerifyTotpReplacementIdentityResponse,
} from "../generated";
import type {
  IncidentDetail, IncidentSummary, ListIncidentsRequest, ListIncidentsResponse, ReviewIncidentRequest,
  DepartmentItem, ListDepartmentsResponse, ListAccessApplicationsRequest,
  ListAccessApplicationsResponse, SaveDepartmentRequest, UserItem, UpdateUserRequest,
} from "../generated";
import type {
  Application,
  ListEventsRequest,
  ListEventsResponse,
  ApplyRequest,
  ApplyResponse,
  AssignRoleRequest,
  AssignRoleResponse,
  BeginTotpBindingRequest,
  BeginTotpBindingResponse,
  CompleteEnterpriseLoginRequest,
  CompleteEnterpriseLoginResponse,
  CompleteEnterpriseLoginResult,
  GetApplicationParams,
  GetSessionResponse,
  ListPermissionsRequest,
  ListPermissionsResponse,
  ListRolesRequest,
  ListRolesResponse,
  ListUsersRequest,
  ListUsersResponse,
  LoginPurpose,
  LogoutRequest,
  LogoutResponse,
  ReviewRequest,
  ReviewResponse,
  SetRolePermissionsRequest,
  RoleGrantScope,
  RoleRpcScope,
  Role,
  SetRolePermissionsResponse,
  StartLoginRequest,
  StartLoginResponse,
  ListStepUpPoliciesResponse,
  GetRateLimitRuleRequest,
  ListRateLimitRulesResponse,
  RateLimitDefaultItem,
  RateLimitRuleItem,
  SetDefaultRateLimitRuleRequest,
  SetRateLimitRuleRequest,
  SetStepUpPolicyRequest,
  StepUpOperation,
  StepUpPolicyItem,
  VerifyStepUpRequest,
  VerifyStepUpResponse,
  VerifyTotpRequest,
  VerifyTotpResponse,
} from "./types";

// 请求/响应类型由 src/generated/（契约/Rust 唯一写入，生成器 proto/gen-web-types.mjs）
// 派生，各接口的方法参数与返回类型直接消费派生请求/响应消息；可省略字段由
// 映射层显式处理。`manual` 逐请求标记用户显式操作（重试/查询/提交/退出），绕过自动
// 请求的限流门控，绝不共享跨 await 的手动作用域。

interface ManualOptions {
  manual?: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAuditId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
}

function isDepartmentId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function isDepartment(value: unknown): value is DepartmentItem {
  return isObject(value) && isDepartmentId(value.id) && isNonEmptyString(value.name) &&
    (value.parentId === undefined || isDepartmentId(value.parentId)) &&
    typeof value.revision === "string" && /^[1-9]\d{0,18}$/.test(value.revision) &&
    (value.memberCount === undefined ||
      (typeof value.memberCount === "number" && Number.isInteger(value.memberCount) && value.memberCount >= 0));
}

function isIncident(value: unknown): value is IncidentSummary {
  return isObject(value) && typeof value.id === "string" && /^[0-9a-f]{32}$/.test(value.id) &&
    isNonEmptyString(value.category) && isNonEmptyString(value.summary) &&
    (value.requestId === undefined || typeof value.requestId === "string") &&
    isNonEmptyString(value.version) && isAuditId(value.occurrences) && isAuditId(value.revision) &&
    typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.updatedAt === "string" && Number.isFinite(Date.parse(value.updatedAt)) &&
    typeof value.status === "string" && ["pending", "diagnosing", "diagnosed", "awaiting_review", "approved",
      "validating", "prepared", "rejected", "failed"].includes(value.status);
}

function isAuditEvent(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { eventId, requestId, actorUserId, method, occurredAt, outcome, businessCode } = value;
  return isAuditId(eventId) && typeof requestId === "string" &&
    /^[A-Za-z0-9_.:-]{1,128}$/.test(requestId) &&
    (actorUserId === undefined || typeof actorUserId === "string") &&
    (method === "AUDIT_METHOD_REVIEW_INCIDENT" || method === "AUDIT_METHOD_UPDATE_USER" || method === "AUDIT_METHOD_ASSIGN_ROLE" || method === "AUDIT_METHOD_SET_ROLE_PERMISSIONS" ||
      method === "AUDIT_METHOD_SET_STEP_UP_POLICY" || method === "AUDIT_METHOD_SET_STORAGE_CONFIG" ||
      method === "AUDIT_METHOD_SAVE_DEPARTMENT" || method === "AUDIT_METHOD_SAVE_MENU_RULE" ||
      method === "AUDIT_METHOD_SAVE_SMS_SCENE" || method === "AUDIT_METHOD_SET_NOTIFICATION_CONFIG" ||
      method === "AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT" || method === "AUDIT_METHOD_CONFIRM_PROFILE_EMAIL") &&
    typeof occurredAt === "string" && Number.isFinite(Date.parse(occurredAt)) &&
    ((outcome === "AUDIT_OUTCOME_SUCCEEDED" && businessCode === 200) ||
      (outcome === "AUDIT_OUTCOME_REJECTED" && typeof businessCode === "number" &&
        Number.isInteger(businessCode) && businessCode >= 40000));
}

const stepUpOperations = [
  "ASSIGN_ROLE", "SET_ROLE_PERMISSIONS", "SET_OSS_CONFIG", "SET_COS_CONFIG", "SET_AWS_SMS_CONFIG",
  "SET_AMAZON_SES_CONFIG", "SET_ALIYUN_SMS_CONFIG", "SET_TENCENT_SMS_CONFIG", "SET_SMTP_CONFIG",
] as const satisfies readonly StepUpOperation[];

function isStepUpPolicy(value: unknown): value is StepUpPolicyItem {
  return isObject(value) && stepUpOperations.some((operation) => value.operation === operation) &&
    typeof value.required === "boolean" && typeof value.ttlSeconds === "number" &&
    Number.isInteger(value.ttlSeconds) && value.ttlSeconds >= 30 && value.ttlSeconds <= 600 &&
    typeof value.revision === "string" && /^[1-9]\d{0,18}$/.test(value.revision);
}

function isRateLimitRule(value: unknown): value is RateLimitRuleItem {
  if (!isObject(value)) return false;
  const { endpoint, userId, maxRequests, windowSeconds, revision, inherited } = value;
  if (typeof inherited !== "boolean" || typeof revision !== "string" || !/^(0|[1-9]\d{0,18})$/.test(revision)) {
    return false;
  }
  const personal = userId !== undefined;
  if (personal) {
    if (typeof userId !== "string" || userId.length === 0 || userId.length > 510 ||
        [...userId].length > 255 || /\p{Cc}/u.test(userId) || endpoint !== "") return false;
    if (inherited) return maxRequests === 0 && windowSeconds === 0;
  } else if (typeof endpoint !== "string" || endpoint.length > 128 || !/^[A-Za-z]+Service\/[A-Za-z]+$/.test(endpoint)) {
    return false;
  }
  return Number.isInteger(maxRequests) && typeof maxRequests === "number" && maxRequests >= (inherited ? 0 : 1) &&
    maxRequests <= (inherited ? 0xffffffff : 1_000_000) &&
    Number.isInteger(windowSeconds) && typeof windowSeconds === "number" && windowSeconds >= 1 &&
    windowSeconds <= (inherited ? 0xffffffff : 3600);
}

function isMatchingRule(value: unknown, target: GetRateLimitRuleRequest): value is RateLimitRuleItem {
  return isRateLimitRule(value) && value.endpoint === target.endpoint && value.userId === target.userId;
}

function isDefaultRateLimitRule(value: unknown): value is RateLimitDefaultItem {
  if (!isObject(value)) return false;
  const { maxRequests, windowSeconds, revision } = value;
  if (typeof revision !== "string" || !/^(0|[1-9]\d{0,18})$/.test(revision)) return false;
  const deploymentDefault = revision === "0";
  return typeof maxRequests === "number" && Number.isInteger(maxRequests)
    && maxRequests >= (deploymentDefault ? 0 : 1) && maxRequests <= (deploymentDefault ? 0xffffffff : 1_000_000)
    && typeof windowSeconds === "number" && Number.isInteger(windowSeconds)
    && windowSeconds >= 1 && windowSeconds <= (deploymentDefault ? 0xffffffff : 3600);
}

function invalidResponse(): ApiError {
  return new ApiError(200, -1, "invalid_response");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const APPLICATION_STATUSES = new Set(["PENDING", "APPROVED", "REJECTED"]);
const ENTERPRISE_PROVIDERS = new Set([
  "ENTERPRISE_PROVIDER_UNSPECIFIED",
  "FEISHU",
  "DINGTALK",
  "WECOM",
]);

function isApplicationStatus(value: unknown): boolean {
  return typeof value === "string" && APPLICATION_STATUSES.has(value);
}

/** Logout 成功只接受空对象 data（contract.md 夹具 03）。 */
function assertEmptyObject(data: unknown): void {
  if (!isObject(data) || Object.keys(data).length > 0) {
    throw invalidResponse();
  }
}

/** 会话视图必要字段（VerifyTotp 与 GetSession 一致：sessionId/userId/permissions/expiresAt）。 */
function assertSessionView(data: unknown): void {
  if (
    !isObject(data) ||
    !isNonEmptyString(data.sessionId) ||
    !isNonEmptyString(data.userId) ||
    !isStringArray(data.permissions) ||
    !isNonEmptyString(data.expiresAt)
  ) {
    throw invalidResponse();
  }
}

/** 申请视图：编号与状态为必需字段；displayName/revision/roleId 允许缺省。 */
function assertApplication(data: unknown): void {
  if (!isObject(data) || !isNonEmptyString(data.applicationId) || !isApplicationStatus(data.status)) {
    throw invalidResponse();
  }
  if (data.displayName !== undefined && typeof data.displayName !== "string") {
    throw invalidResponse();
  }
  if (data.revision !== undefined && typeof data.revision !== "string") {
    throw invalidResponse();
  }
  if ((data.roleId !== undefined && typeof data.roleId !== "string") ||
      (data.departmentId !== undefined && !isDepartmentId(data.departmentId))) {
    throw invalidResponse();
  }
}

/** Apply：必须返回已受理的申请编号与状态，才可清除草稿/标记成功。 */
function assertApplyResponse(data: unknown): void {
  if (!isObject(data) || !isNonEmptyString(data.applicationId) || !isApplicationStatus(data.status)) {
    throw invalidResponse();
  }
}

/** Review：状态、是否分配角色与最新 revision 均为必需业务字段。 */
function assertReviewResponse(data: unknown): void {
  if (
    !isObject(data) ||
    !isApplicationStatus(data.status) ||
    typeof data.roleAssigned !== "boolean" ||
    !isNonEmptyString(data.revision)
  ) {
    throw invalidResponse();
  }
}

/** SetRolePermissions：返回最新 revision 与生效权限集，才可宣称已保存。 */
function assertSetRolePermissionsResponse(data: unknown): void {
  if (
    !isObject(data) ||
    !isNonEmptyString(data.revision) ||
    !isStringArray(data.permissions)
  ) {
    throw invalidResponse();
  }
}

/** AssignRole：返回最新 revision 与角色集，才可宣称已保存。 */
function assertAssignRoleResponse(data: unknown): void {
  if (!isObject(data) || !isNonEmptyString(data.revision) || !isStringArray(data.roleIds)) {
    throw invalidResponse();
  }
}

function assertStartLoginResponse(data: unknown): void {
  if (
    !isObject(data) ||
    !isNonEmptyString(data.authorizeUrl) ||
    !isNonEmptyString(data.state) ||
    typeof data.provider !== "string" ||
    !ENTERPRISE_PROVIDERS.has(data.provider)
  ) {
    throw invalidResponse();
  }
}

function assertBeginTotpBindingResponse(data: unknown): void {
  if (!isObject(data) || !isNonEmptyString(data.secret) || !isNonEmptyString(data.otpauthUri)) {
    throw invalidResponse();
  }
}

function assertListEnvelope(data: unknown, itemValidator: (item: unknown) => boolean): void {
  if (
    !isObject(data) ||
    !Array.isArray(data.items) ||
    !data.items.every(itemValidator) ||
    typeof data.nextPageToken !== "string"
  ) {
    throw invalidResponse();
  }
}

function isUserItem(value: unknown): boolean {
  return (
    isObject(value) &&
    isNonEmptyString(value.userId) &&
    (value.displayName === undefined || typeof value.displayName === "string") &&
    (value.status === undefined || typeof value.status === "string") &&
    isStringArray(value.roleIds) &&
    (value.revision === undefined || typeof value.revision === "string") &&
    (value.departmentId === undefined || isDepartmentId(value.departmentId)) &&
    (value.lastLoginAt === undefined || (typeof value.lastLoginAt === "string" && Number.isFinite(Date.parse(value.lastLoginAt))))
  );
}

function isRoleScope(value: unknown, field: "roleIds" | "rpcNames"): boolean {
  return value === undefined || (isObject(value) &&
    (value[field] === undefined || isStringArray(value[field])) &&
    (value.inherited === undefined || typeof value.inherited === "boolean"));
}

function isRoleItem(value: unknown): boolean {
  return (
    isObject(value) &&
    isNonEmptyString(value.roleId) &&
    (value.canEditGrantScope === undefined || typeof value.canEditGrantScope === "boolean") &&
    isRoleScope(value.grantScope, "roleIds") &&
    isRoleScope(value.rpcScope, "rpcNames") &&
    (value.name === undefined || typeof value.name === "string") &&
    isStringArray(value.permissions) &&
    (value.revision === undefined || typeof value.revision === "string")
  );
}

function isPermissionItem(value: unknown): boolean {
  return (
    isObject(value) &&
    isNonEmptyString(value.code) &&
    (value.name === undefined || typeof value.name === "string")
  );
}

/**
 * 企业回调的唯一解析/分流入口：先归一化空字符串，再按「恰有一个有效凭据」构建判别联合。
 * 校验与后续分流都消费本函数的同一结果，空 challenge 不会被当作 LOGIN。
 */
function parseEnterpriseLogin(data: unknown): CompleteEnterpriseLoginResult {
  if (!isObject(data)) {
    throw invalidResponse();
  }
  const challenge = isNonEmptyString(data.challenge) ? data.challenge : undefined;
  const proof = isNonEmptyString(data.applicationProof) ? data.applicationProof : undefined;
  if ((challenge === undefined) === (proof === undefined)) {
    throw invalidResponse();
  }
  if (proof !== undefined) {
    if (data.displayName !== undefined && typeof data.displayName !== "string") {
      throw invalidResponse();
    }
    if (data.subjectId !== undefined && !isNonEmptyString(data.subjectId)) {
      throw invalidResponse();
    }
    return {
      kind: "apply",
      applicationProof: proof,
      // ProtoJSON 会省略非 optional 标量的缺省值；姓名只用于展示，不用于归属判定。
      displayName: typeof data.displayName === "string" ? data.displayName : "",
      subjectId: typeof data.subjectId === "string" ? data.subjectId : undefined,
    };
  }
  // LOGIN 必须显式携带 boolean 首绑标志（IDL optional bool，LOGIN 必现）。缺失或
  // 字符串等错误类型在校验阶段即拒绝，不能默认成 false 而误入日常验证码页。
  if (typeof data.totpBindingRequired !== "boolean") {
    throw invalidResponse();
  }
  return {
    kind: "login",
    challenge: challenge as string,
    totpBindingRequired: data.totpBindingRequired,
  };
}

function assertEnterpriseLogin(data: unknown): void {
  parseEnterpriseLogin(data);
}

function normalizeEnterpriseLogin(
  data: CompleteEnterpriseLoginResponse,
): CompleteEnterpriseLoginResult {
  return parseEnterpriseLogin(data);
}

export const api = {
  startLogin(purpose: LoginPurpose): Promise<StartLoginResponse> {
    const body: StartLoginRequest = { purpose };
    return request<StartLoginResponse>("/AuthService/StartLogin", {
      body,
      manual: true,
      validate: assertStartLoginResponse,
    });
  },

  getProfileEmail(manual = false): Promise<GetProfileEmailResponse> {
    const body: GetProfileEmailRequest = {};
    return request<GetProfileEmailResponse>("/ProfileService/GetEmail", {
      body,
      manual,
      validate(data) {
        if (!isObject(data) || (data.email !== undefined && !isNonEmptyString(data.email))) {
          throw invalidResponse();
        }
      },
    });
  },

  sendProfileEmailCode(email: string): Promise<SendProfileEmailCodeResponse> {
    const body: SendProfileEmailCodeRequest = { email };
    return request<SendProfileEmailCodeResponse>("/ProfileService/SendEmailCode", {
      body,
      manual: true,
      validate(data) {
        if (!isObject(data) || !isNonEmptyString(data.challenge) ||
            typeof data.expiresAt !== "string" || !Number.isFinite(Date.parse(data.expiresAt))) {
          throw invalidResponse();
        }
      },
    });
  },

  confirmProfileEmail(challenge: string, code: string): Promise<GetProfileEmailResponse> {
    const body: ConfirmProfileEmailRequest = { challenge, code };
    return request<GetProfileEmailResponse>("/ProfileService/ConfirmEmail", {
      body,
      manual: true,
      validate(data) {
        if (!isObject(data) || !isNonEmptyString(data.email)) throw invalidResponse();
      },
    });
  },

  startTotpReplacement(): Promise<StartLoginResponse> {
    const body: StartTotpReplacementRequest = {};
    return request<StartLoginResponse>("/AuthService/StartTotpReplacement", {
      body,
      manual: true,
      validate: assertStartLoginResponse,
    });
  },

  verifyTotpReplacementIdentity(state: string, code: string): Promise<VerifyTotpReplacementIdentityResponse> {
    const body: CompleteEnterpriseLoginRequest = { state, code };
    return request<VerifyTotpReplacementIdentityResponse>("/AuthService/VerifyTotpReplacementIdentity", {
      body,
      validate(data) {
        if (!isObject(data) || !isNonEmptyString(data.challenge)) throw invalidResponse();
      },
    });
  },

  beginTotpReplacement(challenge: string, code: string): Promise<BeginTotpReplacementResponse> {
    const body: BeginTotpReplacementRequest = { challenge, code };
    return request<BeginTotpReplacementResponse>("/AuthService/BeginTotpReplacement", {
      body,
      manual: true,
      validate(data) {
        if (!isObject(data) || !isNonEmptyString(data.ticket) ||
            typeof data.otpauthUri !== "string" || !data.otpauthUri.startsWith("otpauth://totp/")) {
          throw invalidResponse();
        }
        assertBeginTotpBindingResponse(data);
      },
    });
  },

  confirmTotpReplacement(ticket: string, code: string): Promise<ConfirmTotpReplacementResponse> {
    const body: ConfirmTotpReplacementRequest = { ticket, code };
    return request<ConfirmTotpReplacementResponse>("/AuthService/ConfirmTotpReplacement", {
      body,
      manual: true,
      validate(data) {
        if (!isObject(data)) throw invalidResponse();
      },
    });
  },

  async completeEnterpriseLogin(
    state: string,
    code: string,
  ): Promise<CompleteEnterpriseLoginResult> {
    const body: CompleteEnterpriseLoginRequest = { state, code };
    const data = await request<CompleteEnterpriseLoginResponse>(
      "/AuthService/CompleteEnterpriseLogin",
      { body, validate: assertEnterpriseLogin },
    );
    return normalizeEnterpriseLogin(data);
  },

  updateUser(body: Partial<UpdateUserRequest>): Promise<UserItem> {
    return request<UserItem>("/IamService/UpdateUser", {
      body,
      manual: true,
      validate: (data) => {
        if (!isUserItem(data) || !isObject(data) || data.userId !== body.userId ||
            !isNonEmptyString(data.displayName) || !isNonEmptyString(data.revision)) {
          throw invalidResponse();
        }
      },
    });
  },

  listDepartments(applicationProof?: string, options: ManualOptions = {}): Promise<ListDepartmentsResponse> {
    return request<ListDepartmentsResponse>("/AccessService/ListDepartments", {
      body: { applicationProof },
      usesApplicationProof: applicationProof !== undefined,
      manual: options.manual === true,
      validate: (data) => {
        if (!isObject(data) || !Array.isArray(data.items) || !data.items.every(isDepartment)) {
          throw invalidResponse();
        }
      },
    });
  },

  saveDepartment(body: Partial<SaveDepartmentRequest>): Promise<DepartmentItem> {
    return request<DepartmentItem>("/AccessService/SaveDepartment", {
      body,
      manual: true,
      validate: (data) => { if (!isDepartment(data)) throw invalidResponse(); },
    });
  },

  apply(applicationProof: string, displayName: string, departmentId?: string): Promise<ApplyResponse> {
    const body: ApplyRequest = { applicationProof, displayName, departmentId };
    return request<ApplyResponse>("/AccessService/Apply", {
      body,
      usesApplicationProof: true,
      manual: true,
      validate: assertApplyResponse,
    });
  },

  getApplication(
    params: GetApplicationParams,
    options: ManualOptions = {},
  ): Promise<Application> {
    return request<Application>("/AccessService/GetApplication", {
      body: params,
      usesApplicationProof: Boolean(params.applicationProof),
      manual: options.manual === true,
      validate: assertApplication,
    });
  },

  listAccessApplications(
    body: Partial<ListAccessApplicationsRequest>,
    options: ManualOptions = {},
  ): Promise<ListAccessApplicationsResponse> {
    return request<ListAccessApplicationsResponse>("/AccessService/ListApplications", {
      body,
      manual: options.manual === true,
      validate: (data) => assertListEnvelope(data, (item) =>
        isObject(item) && isNonEmptyString(item.applicationId) && isApplicationStatus(item.status) &&
        isNonEmptyString(item.displayName) && typeof item.revision === "string" &&
        (item.roleId === undefined || typeof item.roleId === "string") &&
        (item.departmentId === undefined || isDepartmentId(item.departmentId)) &&
        (item.submittedAt === undefined || isNonEmptyString(item.submittedAt))),
    });
  },

  review(params: ReviewRequest): Promise<ReviewResponse> {
    return request<ReviewResponse>("/AccessService/Review", {
      body: params,
      manual: true,
      validate: assertReviewResponse,
    });
  },

  beginTotpBinding(challenge: string): Promise<BeginTotpBindingResponse> {
    const body: BeginTotpBindingRequest = { challenge };
    return request<BeginTotpBindingResponse>("/AuthService/BeginTotpBinding", {
      body,
      manual: true,
      validate: assertBeginTotpBindingResponse,
    });
  },

  verifyTotp(challenge: string, code: string): Promise<VerifyTotpResponse> {
    const body: VerifyTotpRequest = { challenge, code };
    return request<VerifyTotpResponse>("/AuthService/VerifyTotp", {
      body,
      manual: true,
      validate: assertSessionView,
    });
  },

  logout(): Promise<LogoutResponse> {
    const body: LogoutRequest = {};
    // Logout 成功只接受空对象 data（contract.md 夹具 03）；校验在解除限流门控前执行。
    return request<LogoutResponse>("/AuthService/Logout", {
      body,
      manual: true,
      validate: assertEmptyObject,
    });
  },

  getSession(options: ManualOptions = {}): Promise<GetSessionResponse> {
    return request<GetSessionResponse>("/session", {
      method: "GET",
      csrf: false,
      manual: options.manual === true,
      validate: assertSessionView,
    });
  },

  listUsers(
    pageToken = "",
    pageSize = 20,
    options: ManualOptions = {},
  ): Promise<ListUsersResponse> {
    const body: ListUsersRequest = { pageSize, pageToken };
    return request<ListUsersResponse>("/IamService/ListUsers", {
      method: "POST",
      body,
      manual: options.manual === true,
      validate: (data) => assertListEnvelope(data, isUserItem),
    });
  },

  listRoles(
    pageToken = "",
    pageSize = 20,
    options: ManualOptions = {},
  ): Promise<Omit<ListRolesResponse, "items"> & { items: Role[] }> {
    const body: ListRolesRequest = { pageSize, pageToken };
    return request<Omit<ListRolesResponse, "items"> & { items: Role[] }>("/IamService/ListRoles", {
      method: "POST",
      body,
      manual: options.manual === true,
      validate: (data) => assertListEnvelope(data, isRoleItem),
    });
  },

  listPermissions(
    pageToken = "",
    pageSize = 100,
    options: ManualOptions = {},
  ): Promise<ListPermissionsResponse> {
    const body: ListPermissionsRequest = { pageSize, pageToken };
    return request<ListPermissionsResponse>("/IamService/ListPermissions", {
      method: "POST",
      body,
      manual: options.manual === true,
      validate: (data) => assertListEnvelope(data, isPermissionItem),
    });
  },

  setRolePermissions(params: Omit<SetRolePermissionsRequest, "stepUpToken"> & { stepUpToken?: string }): Promise<SetRolePermissionsResponse> {
    return request<SetRolePermissionsResponse>("/IamService/SetRolePermissions", {
      body: params,
      manual: true,
      validate: assertSetRolePermissionsResponse,
    });
  },

  listIncidents(params: ListIncidentsRequest, options: ManualOptions = {}): Promise<ListIncidentsResponse> {
    return request<ListIncidentsResponse>("/AuditService/ListIncidents", {
      body: params, manual: options.manual,
      validate(data) {
        if (!isObject(data) || !Array.isArray(data.items) || data.items.length > 20 || !data.items.every(isIncident) ||
          (data.nextBeforeId !== undefined && (!data.items.length || data.nextBeforeId !== data.items[data.items.length - 1]?.id))) {
          throw invalidResponse();
        }
      },
    });
  },

  getIncident(id: string, options: ManualOptions = {}): Promise<IncidentDetail> {
    return request<IncidentDetail>("/AuditService/GetIncident", {
      body: { id }, manual: options.manual,
      validate(data) {
        if (!isObject(data) || !isIncident(data.incident) || data.incident.id !== id ||
            !["diagnosis", "patch", "baseCommit", "patchSha256", "reviewerId", "reviewNote", "report", "mrTitle", "mrBody"]
              .every((key) => data[key] === undefined || typeof data[key] === "string")) throw invalidResponse();
        if (data.incident.status === "awaiting_review" && (!isNonEmptyString(data.patch) ||
            !isNonEmptyString(data.baseCommit) || typeof data.patchSha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(data.patchSha256))) throw invalidResponse();
      },
    });
  },

  reviewIncident(body: ReviewIncidentRequest): Promise<IncidentSummary> {
    return request<IncidentSummary>("/AuditService/ReviewIncident", {
      body, manual: true,
      validate(data) {
        if (!isIncident(data) || data.id !== body.id || data.status !== (body.decision === "approve" ? "approved" : "rejected") ||
            BigInt(data.revision) !== BigInt(body.expectedRevision) + 1n) throw invalidResponse();
      },
    });
  },

  listAuditEvents(params: ListEventsRequest, options: ManualOptions = {}): Promise<ListEventsResponse> {
    return request<ListEventsResponse>("/AuditService/ListEvents", {
      body: params,
      manual: options.manual === true,
      validate: (data) => {
        if (!isObject(data) || !Array.isArray(data.items) || data.items.length > 100 ||
            !data.items.every(isAuditEvent) ||
            (data.nextBeforeEventId !== undefined && !isAuditId(data.nextBeforeEventId))) {
          throw invalidResponse();
        }
      },
    });
  },

  listRateLimitRules(options: ManualOptions = {}): Promise<ListRateLimitRulesResponse> {
    return request<ListRateLimitRulesResponse>("/RateLimitService/ListRules", {
      body: {}, manual: options.manual, csrf: false,
      validate(data) {
        if (!isObject(data) || !Array.isArray(data.items) || data.items.length === 0 || data.items.length > 256 ||
            !data.items.every(isRateLimitRule) || data.items.some((item) => item.userId !== undefined) ||
            new Set(data.items.map((item) => item.endpoint)).size !== data.items.length ||
            (data.defaultRule !== undefined && !isDefaultRateLimitRule(data.defaultRule))) {
          throw invalidResponse();
        }
      },
    });
  },

  getRateLimitRule(params: GetRateLimitRuleRequest, options: ManualOptions = {}): Promise<RateLimitRuleItem> {
    return request<RateLimitRuleItem>("/RateLimitService/GetRule", {
      body: params, manual: options.manual, csrf: false,
      validate(data) {
        if (!isMatchingRule(data, params)) throw invalidResponse();
      },
    });
  },

  setRateLimitRule(params: Omit<SetRateLimitRuleRequest, "userId"> & { userId?: string }): Promise<RateLimitRuleItem> {
    return request<RateLimitRuleItem>("/RateLimitService/SetRule", {
      body: params, manual: true,
      validate(data) {
        if (!isMatchingRule(data, { endpoint: params.endpoint, userId: params.userId }) || data.inherited !== params.resetToDefault ||
            data.revision === params.expectedRevision) {
          throw invalidResponse();
        }
      },
    });
  },

  setDefaultRateLimitRule(params: SetDefaultRateLimitRuleRequest): Promise<RateLimitDefaultItem> {
    return request<RateLimitDefaultItem>("/RateLimitService/SetDefaultRule", {
      body: params, manual: true,
      validate(data) {
        if (!isDefaultRateLimitRule(data) || data.revision === "0" || data.revision === params.expectedRevision
          || data.maxRequests !== params.maxRequests || data.windowSeconds !== params.windowSeconds) {
          throw invalidResponse();
        }
      },
    });
  },

  listStepUpPolicies(options: ManualOptions = {}): Promise<ListStepUpPoliciesResponse> {
    return request<ListStepUpPoliciesResponse>("/SecurityService/ListStepUpPolicies", {
      body: {},
      manual: options.manual === true,
      validate: (data) => {
        if (!isObject(data) || !Array.isArray(data.items) || data.items.length > stepUpOperations.length ||
            !data.items.every(isStepUpPolicy)) {
          throw invalidResponse();
        }
        const actual = new Set(data.items.map((item) => item.operation));
        if (actual.size !== data.items.length || !actual.has("ASSIGN_ROLE") || !actual.has("SET_ROLE_PERMISSIONS")) {
          throw invalidResponse();
        }
      },
    });
  },

  setStepUpPolicy(params: SetStepUpPolicyRequest): Promise<StepUpPolicyItem> {
    return request<StepUpPolicyItem>("/SecurityService/SetStepUpPolicy", {
      body: params,
      manual: true,
      validate: (data) => {
        if (!isStepUpPolicy(data) || data.operation !== params.operation) {
          throw invalidResponse();
        }
      },
    });
  },

  verifyStepUp(params: { code: string } & (
    { assignRole: NonNullable<VerifyStepUpRequest["assignRole"]>; setRolePermissions?: never; integrationConfig?: never } |
    { setRolePermissions: Omit<NonNullable<VerifyStepUpRequest["setRolePermissions"]>, "grantScope" | "rpcScope"> & {
      grantScope?: RoleGrantScope; rpcScope?: RoleRpcScope
    }; assignRole?: never; integrationConfig?: never } |
    { integrationConfig: NonNullable<VerifyStepUpRequest["integrationConfig"]>; assignRole?: never; setRolePermissions?: never }
  )): Promise<VerifyStepUpResponse> {
    return request<VerifyStepUpResponse>("/SecurityService/VerifyStepUp", {
      body: params,
      manual: true,
      validate: (data) => {
        if (!isObject(data) || typeof data.stepUpToken !== "string" ||
            !/^[\da-f]{32}$/.test(data.stepUpToken) || typeof data.expiresAt !== "string" ||
            !Number.isFinite(Date.parse(data.expiresAt))) {
          throw invalidResponse();
        }
      },
    });
  },

  assignRole(params: AssignRoleRequest): Promise<AssignRoleResponse> {
    return request<AssignRoleResponse>("/IamService/AssignRole", {
      body: params,
      manual: true,
      validate: assertAssignRoleResponse,
    });
  },
};
