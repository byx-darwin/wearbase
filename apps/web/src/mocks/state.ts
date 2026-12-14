// WearBase 单 App 后台 Mock 内存状态（仅 dev / test 使用，生产不打包）。
// 依据 contract.md 的联调夹具与 AC 场景，提供确定性的会话、准入、TOTP、
// 审批与 RBAC 状态机，供浏览器与 Vitest 复用。

// CSRF Cookie/请求头映射由生产客户端唯一维护；Mock 复用同一常量，
// 避免「Mock 通过、真实服务拒绝」的双套映射漂移。
import type { AuditEventItem, RateLimitRuleItem, StepUpPolicyItem } from "../api/types";
import { CSRF_COOKIE } from "../api/client";

export { CSRF_COOKIE };

export type MockApplicationStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface MockApplication {
  applicationId: string;
  displayName: string;
  status: MockApplicationStatus;
  revision: number;
  note?: string;
  roleId?: string;
  userId?: string;
}

export interface MockUser {
  userId: string;
  displayName: string;
  status: string;
  roleIds: string[];
  revision: number;
  totpBound: boolean;
}

export interface MockRole {
  roleId: string;
  name: string;
  permissions: string[];
  revision: number;
}

export interface MockIdentity {
  code: string;
  displayName: string;
  /** 稳定的非凭据主体标识（企业 IdP subject）；同名不同主体用不同 subjectId 区分。 */
  subjectId: string;
  applicationId?: string;
  userId?: string;
}

export interface PendingConfirmation {
  token: string;
  method: "SetRolePermissions" | "AssignRole" | "Review";
  target: string;
  revision: number;
  payload: Record<string, unknown>;
  expiresAt: string;
}

export type MockStepUpOperation = "ASSIGN_ROLE" | "SET_ROLE_PERMISSIONS";

export interface MockState {
  applications: Record<string, MockApplication>;
  users: Record<string, MockUser>;
  roles: Record<string, MockRole>;
  identities: Record<string, MockIdentity>;
  states: Record<string, { purpose: "APPLY" | "LOGIN"; code: string }>;
  challenges: Record<string, { userId: string; totpBindingRequired: boolean }>;
  bindings: Record<string, { secret: string; otpauthUri: string }>;
  sessions: Record<string, { sessionId: string; userId: string; expiresAt: string }>;
  pendingConfirmations: Record<string, PendingConfirmation>;
  stepUpPolicies: Record<MockStepUpOperation, StepUpPolicyItem>;
  stepUps: Record<string, { sessionId: string; operation: MockStepUpOperation; change: string; policyRevision: string; expiresAt: number }>;
  nextChallengeSeq: number;
  nextSessionSeq: number;
  nextRequestSeq: number;
  auditEvents: AuditEventItem[];
  rateLimitRules: Map<string, RateLimitRuleItem>;
  rateLimitCounts: Map<string, { window: number; count: number }>;
  nextApplicationSeq: number;
  nextStateSeq: number;
}

export interface Scenario {
  rateLimited: boolean;
  retryAfterSeconds: number;
  serverError: boolean;
  networkError: boolean;
}

export const VALID_TOTP_CODE = "012345";
export const SESSION_COOKIE = "wb_session";
export const CSRF_VALUE = "fixture";
export const DEFAULT_EXPIRES_AT = "2030-01-01T01:00:00Z";
export const PROVIDER = "FEISHU" as const;

export const DEFAULT_SCENARIO: Scenario = {
  rateLimited: false,
  retryAfterSeconds: 5,
  serverError: false,
  networkError: false,
};

export function seedState(): MockState {
  return {
    applications: {
      a1: {
        applicationId: "a1",
        displayName: "测试 A",
        status: "APPROVED",
        revision: 2,
        roleId: "viewer",
        userId: "uA",
      },
      "a-pending": {
        applicationId: "a-pending",
        displayName: "待审员工",
        status: "PENDING",
        revision: 1,
      },
      "a-rejected": {
        applicationId: "a-rejected",
        displayName: "被拒员工",
        status: "REJECTED",
        revision: 1,
        note: "信息不全",
      },
    },
    users: {
      uA: {
        userId: "uA",
        displayName: "测试 A",
        status: "ACTIVE",
        roleIds: ["viewer"],
        revision: 1,
        totpBound: false,
      },
      "u-admin": {
        userId: "u-admin",
        displayName: "管理员",
        status: "ACTIVE",
        roleIds: ["admin"],
        revision: 1,
        totpBound: true,
      },
      "u-reviewer": {
        userId: "u-reviewer",
        displayName: "审批人",
        status: "ACTIVE",
        roleIds: ["reviewer"],
        revision: 1,
        totpBound: true,
      },
    },
    roles: {
      viewer: {
        roleId: "viewer",
        name: "Viewer",
        permissions: ["user:read"],
        revision: 1,
      },
      reviewer: {
        roleId: "reviewer",
        name: "Reviewer",
        permissions: ["access:review", "user:read", "role:read", "user:role:assign"],
        revision: 1,
      },
      admin: {
        roleId: "admin",
        name: "Admin",
        permissions: [
          "access:review",
          "user:read",
          "role:read",
          "permission:read",
          "role:permission:write",
          "security:policy:manage",
          "audit:read",
          "rate-limit:manage",
          "user:role:assign",
        ],
        revision: 1,
      },
    },
    identities: {
      "fixture-code-a": {
        code: "fixture-code-a",
        displayName: "测试 A",
        subjectId: "sub-a",
        applicationId: "a1",
      },
      "fixture-code-admin": {
        code: "fixture-code-admin",
        displayName: "管理员",
        subjectId: "sub-admin",
        userId: "u-admin",
      },
      "fixture-code-reviewer": {
        code: "fixture-code-reviewer",
        displayName: "审批人",
        subjectId: "sub-reviewer",
        userId: "u-reviewer",
      },
      "fixture-code-new": { code: "fixture-code-new", displayName: "新员工", subjectId: "sub-new" },
      // 同名不同主体：与 fixture-code-new 同名但主体标识不同，用于跨主体草稿隔离回归。
      "fixture-code-new-b": {
        code: "fixture-code-new-b",
        displayName: "新员工",
        subjectId: "sub-new-b",
      },
      "fixture-code-pending": {
        code: "fixture-code-pending",
        displayName: "待审员工",
        subjectId: "sub-pending",
        applicationId: "a-pending",
      },
      "fixture-code-rejected": {
        code: "fixture-code-rejected",
        displayName: "被拒员工",
        subjectId: "sub-rejected",
        applicationId: "a-rejected",
      },
    },
    states: {},
    challenges: {},
    bindings: {},
    sessions: {},
    pendingConfirmations: {},
    stepUpPolicies: {
      ASSIGN_ROLE: { operation: "ASSIGN_ROLE", required: true, ttlSeconds: 120, revision: "1" },
      SET_ROLE_PERMISSIONS: { operation: "SET_ROLE_PERMISSIONS", required: true, ttlSeconds: 120, revision: "1" },
    },
    stepUps: {},
    nextChallengeSeq: 1,
    nextSessionSeq: 1,
    nextRequestSeq: 1,
    auditEvents: [],
    rateLimitRules: new Map(),
    rateLimitCounts: new Map(),
    nextApplicationSeq: 1,
    nextStateSeq: 1,
  };
}

export function permissionsForUser(state: MockState, userId: string): string[] {
  const user = state.users[userId];
  if (!user) {
    return [];
  }
  const result = new Set<string>();
  for (const roleId of user.roleIds) {
    const role = state.roles[roleId];
    if (role) {
      for (const permission of role.permissions) {
        result.add(permission);
      }
    }
  }
  return [...result].sort();
}

/** 企业身份 → 已获批用户；未申请/待审/被拒返回 null。 */
export function resolveApprovedUser(state: MockState, code: string): MockUser | null {
  const identity = state.identities[code];
  if (!identity) {
    return null;
  }
  if (identity.applicationId) {
    const application = state.applications[identity.applicationId];
    if (!application || application.status !== "APPROVED" || !application.userId) {
      return null;
    }
    return state.users[application.userId] ?? null;
  }
  if (identity.userId) {
    return state.users[identity.userId] ?? null;
  }
  return null;
}

// MSW 通过自身 Cookie 存储（而非浏览器原生 Cookie）维护请求 Cookie；
// 读取会话时使用 resolver 提供的 `cookies` 记录。
export function sessionFromCookies(
  state: MockState,
  cookies: Record<string, string>,
): { sessionId: string; userId: string; expiresAt: string } | null {
  const sessionId = cookies[SESSION_COOKIE];
  if (!sessionId) {
    return null;
  }
  return state.sessions[sessionId] ?? null;
}

// 注：真实服务在 HTTPS 下使用 `Secure; HttpOnly; SameSite=Lax` 下发会话。
// 本地 Mock 走 http://localhost，`Secure` 会被浏览器拒绝，因此省略以便端到端联调。
export function sessionCookieHeader(value = "", maxAge = 0): string {
  const base = `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax`;
  return maxAge > 0 ? `${base}; Max-Age=${maxAge}` : `${base}; Max-Age=0`;
}
