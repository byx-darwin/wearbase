import { describe, expect, it } from "vitest";
import { readAdminReturnTo, rememberAdminReturnTo, takeAdminReturnTo } from "./landing";

describe("后台登录返回路径", () => {
  it("应仅在正确的 OAuth 回调中恢复深链接一次", () => {
    rememberAdminReturnTo("expected-state", "/admin/storage?tab=locations#details");
    expect(takeAdminReturnTo("other-state")).toBeUndefined();
    expect(takeAdminReturnTo("expected-state")).toBe("/admin/storage?tab=locations#details");
    expect(takeAdminReturnTo("expected-state")).toBeUndefined();
  });

  it.each([
    "//other.example/admin",
    "https://other.example/admin",
    "/admin/../login",
    "/admin/%2e%2e/login",
    "/administrator",
    "/access/status",
  ])("应拒绝超出后台的返回路径 %s", (path) => {
    expect(readAdminReturnTo(path)).toBeUndefined();
  });
});
