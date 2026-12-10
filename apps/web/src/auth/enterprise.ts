import type { NavigateFunction } from "react-router-dom";
import { api } from "../api";
import type { LoginPurpose } from "../api/types";
import { getApplicationProofSubject, setResumeToStatus } from "./proof";

export const MOCK_IDENTITIES = [
  { code: "fixture-code-a", label: "测试 A（已批准 · 待绑定）" },
  { code: "fixture-code-admin", label: "管理员（已绑定）" },
  { code: "fixture-code-reviewer", label: "审批人（已绑定）" },
  { code: "fixture-code-new", label: "新员工（未申请）" },
  { code: "fixture-code-pending", label: "待审员工" },
  { code: "fixture-code-rejected", label: "被拒员工" },
];

export const DEFAULT_MOCK_CODE = "fixture-code-a";

/**
 * 发起企业身份认证。Mock（dev）阶段以同源回调模拟企业 IdP 跳转，
 * `code` 为夹具身份；生产阶段跳转真实企业授权地址，由 IdP 回跳回调页。
 * `resumeToStatus` 表示核验后回到申请进度查询页而非申请表单页。
 */
export async function beginEnterpriseAuth(
  purpose: LoginPurpose,
  mockCode: string,
  navigate: NavigateFunction,
  options: { resumeToStatus?: boolean } = {},
): Promise<void> {
  const { authorizeUrl, state } = await api.startLogin(purpose);
  // 仅在成功发起后保留 resume 意图，避免 startLogin 失败残留陈旧标记。
  // 恢复意图绑定到当前已核验主体，避免整页跳转后串用给其他主体。
  setResumeToStatus(options.resumeToStatus ?? false, getApplicationProofSubject() ?? undefined);
  if (import.meta.env.DEV) {
    navigate(
      `/login/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(mockCode)}`,
    );
    return;
  }
  window.location.assign(authorizeUrl);
}
