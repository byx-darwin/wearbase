import type { NavigateFunction } from "react-router-dom";
import { api } from "../api";
import type { LoginPurpose } from "../api/types";
import { rememberAdminReturnTo } from "./landing";
import { getApplicationProofSubject, setResumeToStatus } from "./proof";

export const DEFAULT_MOCK_CODE = "fixture-code";

export const MOCK_IDENTITIES = [
  { code: DEFAULT_MOCK_CODE, label: "测试 A" },
  { code: "admin-code", label: "管理员" },
  { code: "reviewer-code", label: "审批人" },
];

export function isFixtureEnterpriseAuthorizeUrl(value: string): boolean {
  try {
    const { origin, pathname } = new URL(value);
    return origin === "https://id.example.test" && pathname === "/auth";
  } catch {
    return false;
  }
}

/**
 * 发起企业身份认证。Mock（dev）阶段以同源回调模拟企业 IdP 跳转，
 * `code` 为夹具身份；生产阶段跳转真实企业授权地址，由 IdP 回跳回调页。
 * `resumeToStatus` 表示核验后回到申请进度查询页而非申请表单页。
 */
export async function beginEnterpriseAuth(
  purpose: LoginPurpose,
  mockCode: string,
  navigate: NavigateFunction,
  options: { resumeToStatus?: boolean; returnTo?: string } = {},
): Promise<void> {
  const { authorizeUrl, state } = await api.startLogin(purpose);
  if (purpose === "LOGIN") {
    rememberAdminReturnTo(state, options.returnTo);
  }
  // 仅在成功发起后保留 resume 意图，避免 startLogin 失败残留陈旧标记。
  // 恢复意图绑定到当前已核验主体，避免整页跳转后串用给其他主体。
  setResumeToStatus(options.resumeToStatus ?? false, getApplicationProofSubject() ?? undefined);
  if (import.meta.env.DEV && isFixtureEnterpriseAuthorizeUrl(authorizeUrl)) {
    navigate(
      `/login/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(mockCode)}`,
    );
    return;
  }
  window.location.assign(authorizeUrl);
}
