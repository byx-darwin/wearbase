import { describe, expect, it } from "vitest";
import { setMockScenario } from "../mocks/handlers";
import { api } from "./index";
import { protoContract } from "./protoContract";
import type { Session } from "./types";

// 契约一致性测试（对应 AC-14）：以方法 + 所属消息为粒度，把 Web 的 HTTP/JSON 客户端
// 与 `proto/wearbase/admin/v1/` IDL 钉在一起，防止请求/响应、枚举与错误详情漂移。
// 派生类型由契约/Rust 唯一写入的 `src/generated/` 提供（生成器 proto/gen-web-types.mjs）。
// 生成物与 IDL 的只读漂移检查见 `genDrift.test.ts`（临时目录输出，不覆写提交产物）。

it("keeps login OTP and recipient verification separate from authenticated writes", () => {
  const { services, messages, enums } = protoContract();
  expect(services.has("SecurityService")).toBe(false);
  expect(enums.has("StepUpOperation")).toBe(false);
  expect([...messages.keys()].filter(name => name.includes("StepUp"))).toEqual([]);
  const fields = (name: string) => {
    const message = messages.get(name);
    expect(message, name).toBeDefined();
    return message?.map(field => field.name);
  };
  for (const name of ["AssignRoleRequest", "SetRolePermissionsRequest", "SetIntegrationConfigRequest",
    "ReviewIncidentRequest", "BeginTotpReplacementRequest", "ConfirmTotpReplacementRequest"]) {
    expect(fields(name)).not.toContain("step_up_token");
    expect(fields(name)).not.toContain("code");
  }
  for (const name of ["VerifyTotpRequest", "ConfirmProfileEmailRequest", "VerifySmsSceneTestRequest"]) {
    expect(fields(name)).toContain("code");
  }
});

async function loginAs(code: string): Promise<Session> {
  const start = await api.startLogin("LOGIN");
  const login = await api.completeEnterpriseLogin(start.state, code);
  if (login.kind !== "login") {
    throw new Error(`expected login result for ${code}`);
  }
  return api.verifyTotp(login.challenge, "012345");
}

describe("IDL-derived client types (method + message granularity)", () => {
  const contract = protoContract();

  it("should map every consumed RPC to its IDL request/response message", () => {
    const consumed = [
      ["AccessService", "Apply", "ApplyRequest", "ApplyResponse"],
      ["AccessService", "GetApplication", "GetApplicationRequest", "GetApplicationResponse"],
      ["AccessService", "Review", "ReviewRequest", "ReviewResponse"],
      ["AuthService", "StartLogin", "StartLoginRequest", "StartLoginResponse"],
      [
        "AuthService",
        "CompleteEnterpriseLogin",
        "CompleteEnterpriseLoginRequest",
        "CompleteEnterpriseLoginResponse",
      ],
      ["AuthService", "BeginTotpBinding", "BeginTotpBindingRequest", "BeginTotpBindingResponse"],
      ["AuthService", "VerifyTotp", "VerifyTotpRequest", "VerifyTotpResponse"],
      ["AuthService", "Logout", "LogoutRequest", "LogoutResponse"],
      ["AuthService", "GetSession", "GetSessionRequest", "GetSessionResponse"],
      ["IamService", "ListUsers", "ListUsersRequest", "ListUsersResponse"],
      ["IamService", "ListRoles", "ListRolesRequest", "ListRolesResponse"],
      ["IamService", "ListPermissions", "ListPermissionsRequest", "ListPermissionsResponse"],
      [
        "IamService",
        "SetRolePermissions",
        "SetRolePermissionsRequest",
        "SetRolePermissionsResponse",
      ],
      ["IamService", "AssignRole", "AssignRoleRequest", "AssignRoleResponse"],
      ["StorageService", "GetProviderConfig", "GetIntegrationConfigRequest", "IntegrationConfig"],
      ["StorageService", "SetProviderConfig", "SetIntegrationConfigRequest", "IntegrationConfig"],
      ["StorageService", "PutTestObject", "PutTestObjectRequest", "TestObjectResponse"],
      ["StorageService", "GetTestObject", "GetTestObjectRequest", "TestObjectResponse"],
      ["StorageService", "GetResult", "GetIntegrationResultRequest", "IntegrationResult"],
      ["NotificationService", "GetChannelConfig", "GetIntegrationConfigRequest", "IntegrationConfig"],
      ["NotificationService", "SetChannelConfig", "SetIntegrationConfigRequest", "IntegrationConfig"],
      ["NotificationService", "ListTemplates", "ListNotificationTemplatesRequest", "ListNotificationTemplatesResponse"],
      ["NotificationService", "SaveTemplate", "SaveNotificationTemplateRequest", "IntegrationTemplate"],
      ["NotificationService", "PreviewTemplate", "PreviewNotificationRequest", "NotificationPreview"],
      ["NotificationService", "SendTest", "SendTestNotificationRequest", "IntegrationResult"],
      ["NotificationService", "GetResult", "GetIntegrationResultRequest", "IntegrationResult"],
    ] as const;

    for (const [service, method, request, response] of consumed) {
      const rpc = contract.services.get(service)?.get(method);
      expect(rpc, `${service}.${method} 应存在于 IDL`).toBeDefined();
      expect(rpc?.request, `${service}.${method} 请求消息应为 ${request}`).toBe(request);
      expect(rpc?.response, `${service}.${method} 响应消息应为 ${response}`).toBe(response);
    }
  });

  it("should keep the session view four fields aligned across messages", () => {
    const required = ["session_id", "user_id", "permissions", "expires_at"];
    for (const message of ["SessionView", "VerifyTotpResponse", "GetSessionResponse"]) {
      const fields = (contract.messages.get(message) ?? []).map((field) => field.name);
      expect(fields, `${message} 应存在`).toEqual(expect.arrayContaining(required));
    }
  });

  it("should keep the BusinessError typed details aligned", () => {
    const fields = (contract.messages.get("BusinessError") ?? []).map((field) => field.name);
    expect(fields).toEqual(
      expect.arrayContaining(["code", "msg", "fields", "confirmation", "rate_limit"]),
    );
    expect(contract.messages.has("FieldViolation")).toBe(true);
    expect(contract.messages.has("ConfirmationDetail")).toBe(true);
    expect(contract.messages.has("DiffDetail")).toBe(true);
    expect(contract.messages.has("RateLimitDetail")).toBe(true);
  });

  it("should keep enum value names stable", () => {
    expect(contract.enums.get("ApplicationStatus")).toEqual([
      "APPLICATION_STATUS_UNSPECIFIED",
      "PENDING",
      "APPROVED",
      "REJECTED",
    ]);
    expect(contract.enums.get("ReviewDecision")).toEqual([
      "REVIEW_DECISION_UNSPECIFIED",
      "APPROVE",
      "REJECT",
    ]);
  });
});

describe("contract fixtures (business codes and session consistency)", () => {
  it("should return identical session view from VerifyTotp and GetSession", async () => {
    const session = await loginAs("fixture-code-a");
    expect(session.sessionId).toMatch(/^sid-/);
    expect(session.permissions).toContain("user:read");

    const current = await api.getSession();
    expect(current).toEqual(session);
  });

  it("should reject a pending application login with 40301", async () => {
    const start = await api.startLogin("LOGIN");
    await expect(
      api.completeEnterpriseLogin(start.state, "fixture-code-pending"),
    ).rejects.toMatchObject({ code: 40301, httpStatus: 403 });
  });

  it("should require proof for self application query (40401 otherwise)", async () => {
    const start = await api.startLogin("APPLY");
    const login = await api.completeEnterpriseLogin(start.state, "fixture-code-new");
    if (login.kind !== "apply") {
      throw new Error("expected apply result");
    }
    const applied = await api.apply(login.applicationProof, "新员工");
    await expect(
      api.getApplication({ applicationId: applied.applicationId }),
    ).rejects.toMatchObject({ code: 40401 });
    const application = await api.getApplication({
      applicationId: applied.applicationId,
      applicationProof: login.applicationProof,
    });
    expect(application.status).toBe("PENDING");
  });

  it("should deny a read-only session writing role permissions with 40302", async () => {
    await loginAs("fixture-code-a");
    await expect(
      api.setRolePermissions({
        roleId: "viewer",
        permissions: [],
        expectedRevision: "1",
        confirmationToken: undefined,
      }),
    ).rejects.toMatchObject({ code: 40302, httpStatus: 403 });
  });

  it("should require confirmation for an admin permission change with 40901", async () => {
    await loginAs("fixture-code-admin");
    try {
      await api.setRolePermissions({
        roleId: "viewer",
        permissions: [],
        expectedRevision: "1",
        confirmationToken: undefined,
      });
      throw new Error("expected confirmation_required");
    } catch (error) {
      const err = error as {
        code?: number;
        httpStatus?: number;
        confirmationData?: () => {
          confirmationToken: string;
          expiresAt: string;
          diff: unknown;
        } | undefined;
      };
      expect(err.code).toBe(40901);
      expect(err.httpStatus).toBe(409);
      const data = err.confirmationData?.();
      expect(data?.confirmationToken).toMatch(/^confirm-/);
      expect(data?.expiresAt).toBeTruthy();
      expect(data?.diff).toBeTruthy();
    }
  });

  it("should surface rate limit with 42901 and retry seconds", async () => {
    setMockScenario({ rateLimited: true, retryAfterSeconds: 5 });
    try {
      await api.listUsers();
      throw new Error("expected rate_limited");
    } catch (error) {
      const err = error as { code?: number; httpStatus?: number; retryAfterSeconds?: () => number };
      expect(err.code).toBe(42901);
      expect(err.httpStatus).toBe(429);
      expect(err.retryAfterSeconds?.()).toBe(5);
    }
  });

  it("should return 40101 after logout reuses the old session", async () => {
    await loginAs("fixture-code-a");
    await api.logout();
    await expect(api.getSession()).rejects.toMatchObject({ code: 40101, httpStatus: 401 });
  });
});

describe("cursor pagination", () => {
  it("should page through all users and end with an empty token", async () => {
    await loginAs("fixture-code-a");
    const collected: string[] = [];
    let token = "";
    do {
      const page = await api.listUsers(token, 1);
      expect(page.items.length).toBeLessThanOrEqual(1);
      collected.push(...page.items.map((user) => user.userId));
      token = page.nextPageToken;
    } while (token);

    expect(collected.length).toBeGreaterThanOrEqual(3);
    expect(new Set(collected).size).toBe(collected.length);
  });

  it("should return empty items and empty token beyond the last page", async () => {
    await loginAs("fixture-code-a");
    const page = await api.listUsers("999", 20);
    expect(page.items).toEqual([]);
    expect(page.nextPageToken).toBe("");
  });
});
