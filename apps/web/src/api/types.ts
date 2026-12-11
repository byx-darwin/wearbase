// WearBase 单 App 运营后台 HTTP/JSON 映射层的线上类型（ProtoJSON lowerCamelCase）。
//
// 服务请求/响应、枚举与会话视图由契约/Rust 唯一写入的 `src/generated/` 派生
// （生成器 `proto/gen-web-types.mjs`，从 `proto/wearbase/admin/v1/{identity,iam}.proto`
// 生成，契约唯一源）。Web 运行路径直接消费这些派生类型，不手写 DTO、不维护自有派生。
//
// 传输专属/视图类型（错误 data 形状、判别联合、分页辅助、可省略字段视图）不在 IDL
// 中，仍在本文件显式声明并注明，与派生类型分开。

import type {
  ApplicationStatus,
  ApplyRequest,
  ApplyResponse,
  AssignRoleRequest,
  AssignRoleResponse,
  BeginTotpBindingRequest,
  BeginTotpBindingResponse,
  CompleteEnterpriseLoginRequest,
  CompleteEnterpriseLoginResponse,
  EnterpriseProvider,
  GetApplicationRequest,
  GetApplicationResponse,
  GetSessionRequest,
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
  PermissionItem,
  ReviewDecision,
  ReviewRequest,
  ReviewResponse,
  RoleItem,
  RoleGrantScope,
  RoleRpcScope,
  SessionView,
  SetRolePermissionsRequest as WireSetRolePermissionsRequest,
  SetRolePermissionsResponse as WireSetRolePermissionsResponse,
  StartLoginRequest,
  StartLoginResponse,
  UserItem,
  VerifyStepUpRequest,
  VerifyStepUpResponse,
  VerifyTotpRequest,
  VerifyTotpResponse,
} from "../generated";

export type {
  ApplicationStatus,
  ApplyRequest,
  ApplyResponse,
  AssignRoleRequest,
  AssignRoleResponse,
  BeginTotpBindingRequest,
  BeginTotpBindingResponse,
  CompleteEnterpriseLoginRequest,
  CompleteEnterpriseLoginResponse,
  EnterpriseProvider,
  GetApplicationRequest,
  GetApplicationResponse,
  GetSessionRequest,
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
  PermissionItem,
  ReviewDecision,
  ReviewRequest,
  ReviewResponse,
  RoleItem,
  RoleGrantScope,
  RoleRpcScope,
  SessionView,
  StartLoginRequest,
  StartLoginResponse,
  UserItem,
  VerifyStepUpRequest,
  VerifyStepUpResponse,
  VerifyTotpRequest,
  VerifyTotpResponse,
};

export type Permission = string;

// ── 派生类型的语义别名（便于页面消费）───────────────────────────────────
export type Session = SessionView;
export type User = UserItem;
export type Role = Omit<RoleItem, "grantScope" | "rpcScope" | "canEditGrantScope"> & {
  grantScope?: RoleGrantScope;
  rpcScope?: RoleRpcScope;
  canEditGrantScope?: boolean;
};
export type SetRolePermissionsRequest = Omit<WireSetRolePermissionsRequest, "grantScope" | "rpcScope"> & {
  grantScope?: RoleGrantScope;
  rpcScope?: RoleRpcScope;
};
export type SetRolePermissionsResponse = Omit<WireSetRolePermissionsResponse, "grantScope" | "rpcScope"> & {
  grantScope?: RoleGrantScope;
  rpcScope?: RoleRpcScope;
};
export type PermissionInfo = PermissionItem;
export type TotpBinding = BeginTotpBindingResponse;

// ── 传输专属 / 视图类型（非 IDL 消息，见 contract.md 与 IDL 注释）──────────

/** 申请详情视图：IDL `GetApplicationResponse` + 审批人可见备注（HTTP 视图扩展）。 */
export interface Application extends GetApplicationResponse {
  // 审批人可见的审批备注；申请人不返回。IDL GetApplicationResponse 尚未含该字段，
  // 联调确认后由契约/Rust 补充字段号，此处仅作 HTTP 视图扩展。
  note?: string;
}

/** 企业登录完成后的判别联合（Web 视图，用于按用途分流）。 */
export type CompleteEnterpriseLoginResult =
  | {
      kind: "apply";
      applicationProof: string;
      displayName: string;
      /** 稳定的非凭据主体标识（企业 IdP subject，ProtoJSON subjectId / PB subject_id）。
       * 用于跨核验身份的草稿/恢复上下文隔离；姓名只用于展示。契约/Rust 在 IDL 声明该
       * 字段前，映射层按可选扩展读取，缺省为 undefined（视为「无法确认归属」）。 */
      subjectId: string | undefined;
    }
  | { kind: "login"; challenge: string; totpBindingRequired: boolean };

/** 游标分页的结构辅助（对应 IDL 的 `items` / `next_page_token` 约定）。 */
export interface Page<T> {
  items: T[];
  nextPageToken: string;
}

// ── 可省略字段的请求视图（映射层显式处理）───────────────────────────────
//
// IDL 将 `GetApplicationRequest` 的 `application_id` / `application_proof` 声明为
// 非 optional 的 proto3 标量（空串为缺省），契约允许二者省略其一：审批人按编号查、
// 申请人凭 proof 按本人查。ProtoJSON 会省略缺省值，因此映射层用 Partial 显式表达
// 「可省略」，由 request() 的 JSON 序列化丢弃 undefined 字段。

/** GetApplication 请求参数：applicationId / applicationProof 至少其一，按需省略。 */
export type GetApplicationParams = Partial<GetApplicationRequest>;

export type { ListStepUpPoliciesResponse, SetStepUpPolicyRequest, StepUpOperation, StepUpPolicyItem } from "../generated";

export type { AuditEventItem, AuditMethod, AuditOutcome, ListEventsRequest, ListEventsResponse } from "../generated";
export type { GetRateLimitRuleRequest, RateLimitDefaultItem, RateLimitRuleItem, SetDefaultRateLimitRuleRequest, SetRateLimitRuleRequest } from "../generated";

type GeneratedLimitList = import("../generated").ListRateLimitRulesResponse;
/** Older servers did not include the default quota in the list envelope. */
export type ListRateLimitRulesResponse = Omit<GeneratedLimitList, "defaultRule"> & Partial<Pick<GeneratedLimitList, "defaultRule">>;
