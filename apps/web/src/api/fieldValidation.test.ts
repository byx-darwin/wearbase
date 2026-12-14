import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./index";
import { isRateLimitedNow, recordRateLimited, resetRateLimitGate } from "./ratelimitGate";

// 第 8 次复评 B3.1 回归：写入/本人查询的成功响应必须先校验必需业务字段，
// 再确认已保存或解除限流；畸形 2xx（如 AssignRole 返回 data:{}）进入结果未明的
// 只读核对，门控保持，后续自动请求不发包。

function okResponse(data: unknown) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Request-ID": "req-fields" },
    }),
  );
}

describe("per-interface success field validation (B3.1)", () => {
  afterEach(() => {
    resetRateLimitGate();
    vi.restoreAllMocks();
  });

  it("should treat AssignRole data:{} as an uncertain outcome and keep the gate", async () => {
    recordRateLimited(undefined);
    const fetchSpy = okResponse({});

    await expect(
      api.assignRole({
        userId: "uA",
        roleId: "viewer",
        expectedRevision: "1",
        confirmationToken: undefined,
          stepUpToken: undefined,
      }),
    ).rejects.toMatchObject({ msg: "invalid_response", requestId: "req-fields" });

    // 未确认已保存，因此不得解除限流。
    expect(isRateLimitedNow()).toBe(true);

    // 后续自动请求不发包。
    await expect(api.listUsers()).rejects.toMatchObject({ code: 42901 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "Apply",
      () => api.apply("p1", "测试 A"),
      { status: "PENDING" },
    ],
    [
      "Review",
      () =>
        api.review({
          applicationId: "a1",
          decision: "APPROVE",
          roleId: undefined,
          note: undefined,
          expectedRevision: "1",
          confirmationToken: undefined,
        }),
      { status: "APPROVED", roleAssigned: true },
    ],
    [
      "SetRolePermissions",
      () =>
        api.setRolePermissions({
          roleId: "viewer",
          permissions: ["user:read"],
          expectedRevision: "1",
          confirmationToken: undefined,
        }),
      { revision: "2" },
    ],
    [
      "AssignRole",
      () =>
        api.assignRole({
          userId: "uA",
          roleId: "viewer",
          expectedRevision: "1",
          confirmationToken: undefined,
          stepUpToken: undefined,
        }),
      { roleIds: ["viewer"] },
    ],
  ])("should reject %s success data missing required fields", async (_name, invoke, data) => {
    okResponse(data);
    await expect(invoke()).rejects.toMatchObject({ msg: "invalid_response" });
  });

  it("should reject GetApplication success data missing required status", async () => {
    okResponse({ applicationId: "a1" });
    await expect(api.getApplication({ applicationProof: "p1" })).rejects.toMatchObject({
      msg: "invalid_response",
      requestId: "req-fields",
    });
  });

  it("should still accept a contract-valid GetApplication without optional displayName/revision", async () => {
    okResponse({ applicationId: "a1", status: "APPROVED" });
    await expect(api.getApplication({ applicationProof: "p1" })).resolves.toEqual({
      applicationId: "a1",
      status: "APPROVED",
    });
  });

  it("should keep the gate when SetRolePermissions returns an empty object", async () => {
    recordRateLimited(undefined);
    okResponse({});
    await expect(
      api.setRolePermissions({
        roleId: "viewer",
        permissions: [],
        expectedRevision: "1",
        confirmationToken: undefined,
      }),
    ).rejects.toMatchObject({ msg: "invalid_response" });
    expect(isRateLimitedNow()).toBe(true);
  });
});
