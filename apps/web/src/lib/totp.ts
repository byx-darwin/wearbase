// TOTP 验证码与绑定信息的小工具。验证码为 RFC 6238 六位数字，允许前导零与粘贴。

const TOTP_CODE_PATTERN = /^\d{6}$/;

/** 是否为合法的六位数字验证码（允许前导零）。 */
export function isValidTotpCode(value: string): boolean {
  return TOTP_CODE_PATTERN.test(value.trim());
}

/** 清洗输入：仅保留数字，最长 6 位，便于表单即时约束。 */
export function normalizeTotpInput(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}
