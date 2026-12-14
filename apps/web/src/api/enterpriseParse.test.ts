import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./index";

// 第 8 次复评 B3.2 回归：校验与分流使用同一解析逻辑。
// 空 challenge + 有效 proof 必须解析为 APPLY，不能进入 LOGIN/TOTP 分支；
// 双凭据与无凭据均拒绝；两个正常分支保持。

function okResponse(data: unknown, requestId = "req-login") {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
    }),
  );
}

describe("enterprise callback single parse/dispatch (B3.2)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("should parse an empty challenge plus a valid proof as APPLY, never LOGIN", async () => {
    okResponse({ challenge: "", applicationProof: "p1", displayName: "测试 A", subjectId: "sub-a" });
    await expect(api.completeEnterpriseLogin("s1", "c1")).resolves.toEqual({
      kind: "apply",
      applicationProof: "p1",
      displayName: "测试 A",
      subjectId: "sub-a",
    });
  });

  it("should reject both challenge and applicationProof", async () => {
    okResponse({ challenge: "c1", applicationProof: "p1", displayName: "测试 A" });
    await expect(api.completeEnterpriseLogin("s1", "c1")).rejects.toMatchObject({
      msg: "invalid_response",
    });
  });

  it("should reject neither challenge nor applicationProof", async () => {
    okResponse({ displayName: "测试 A" });
    await expect(api.completeEnterpriseLogin("s1", "c1")).rejects.toMatchObject({
      msg: "invalid_response",
    });
  });

  it("should parse the normal LOGIN branch", async () => {
    okResponse({ challenge: "c1", totpBindingRequired: true });
    await expect(api.completeEnterpriseLogin("s1", "c1")).resolves.toEqual({
      kind: "login",
      challenge: "c1",
      totpBindingRequired: true,
    });
  });

  it("should parse the normal APPLY branch", async () => {
    okResponse({ applicationProof: "p1", displayName: "测试 A" });
    await expect(api.completeEnterpriseLogin("s1", "c1")).resolves.toMatchObject({
      kind: "apply",
      applicationProof: "p1",
    });
  });

  it("should reject a LOGIN response whose totpBindingRequired flag is missing, keeping the request id", async () => {
    okResponse({ challenge: "c1" }, "req-missing-flag");
    await expect(api.completeEnterpriseLogin("s1", "c1")).rejects.toMatchObject({
      httpStatus: 200,
      code: -1,
      msg: "invalid_response",
      requestId: "req-missing-flag",
    });
  });

  it("should reject a LOGIN response whose totpBindingRequired flag is a string, keeping the request id", async () => {
    okResponse({ challenge: "c1", totpBindingRequired: "true" }, "req-string-flag");
    await expect(api.completeEnterpriseLogin("s1", "c1")).rejects.toMatchObject({
      httpStatus: 200,
      code: -1,
      msg: "invalid_response",
      requestId: "req-string-flag",
    });
  });

  it("should parse an explicit false totpBindingRequired flag as daily verification", async () => {
    okResponse({ challenge: "c1", totpBindingRequired: false });
    await expect(api.completeEnterpriseLogin("s1", "c1")).resolves.toEqual({
      kind: "login",
      challenge: "c1",
      totpBindingRequired: false,
    });
  });
});
