// 企业身份申请 proof 仅在内存中流转，不进入 URL、浏览器历史、localStorage、
// sessionStorage、日志或遥测。页面整页刷新即失效；失效后需重新发起企业核验
// （APPLY 用途）获取新 proof 后才能查询或提交本人申请。
//
// 与 proof 不同，恢复意图（核验后回到申请进度页）与最近申请编号不是秘密：
// 生产环境企业登录是真实整页跳转（window.location.assign → IdP 回跳），内存会
// 被清空，因此这两项一次性、可校验的非敏感信息存 sessionStorage（单标签、会话
// 级、消费后清除），以便回调页恢复用户发起时的意图。二者都绑定到稳定的非凭据
// 主体标识（企业 IdP subject），姓名只用于展示；无法确认归属时清掉旧编号/恢复意图。
// 这里绝不保存 proof、code、state 或挑战。

import { clearApplicationHandoff } from "./applicationHandoff";

const RESUME_KEY = "wearbase.resumeToStatus";
const RESUME_SUBJECT_KEY = "wearbase.resumeToStatusSubject";
const APPLICATION_ID_KEY = "wearbase.lastApplicationId";
const APPLICATION_SUBJECT_KEY = "wearbase.lastApplicationSubject";

let applicationProof: string | null = null;
// 当前 proof 对应的稳定非凭据主体标识（企业 IdP subject），仅内存，用于跨核验身份隔离。
let applicationProofSubject: string | null = null;
let memoryResumeToStatus = false;
let memoryResumeSubject: string | null = null;
let memoryLastApplicationId: string | null = null;
let memoryLastApplicationSubject: string | null = null;

function sessionGet(key: string): string | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function sessionSet(key: string, value: string): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(key, value);
    }
  } catch {
    // sessionStorage 不可用（如隐私模式）时仅依赖内存降级。
  }
}

function sessionRemove(key: string): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(key);
    }
  } catch {
    // 忽略清理失败，内存值仍会消费一次。
  }
}

export function setApplicationProof(proof: string, subjectId?: string): void {
  // 新 proof 建立时丢弃上一轮未消费的本人核对交接，避免串用给其他主体。
  clearApplicationHandoff();
  applicationProof = proof;
  applicationProofSubject = subjectId ?? null;
}

export function getApplicationProof(): string | null {
  return applicationProof;
}

/** 当前 proof 对应的稳定非凭据主体标识（企业 IdP subject），用于申请草稿/编号隔离。 */
export function getApplicationProofSubject(): string | null {
  return applicationProofSubject;
}

export function clearApplicationProof(): void {
  clearApplicationHandoff();
  applicationProof = null;
  applicationProofSubject = null;
}

export function setLastApplicationId(applicationId: string, subjectId?: string): void {
  memoryLastApplicationId = applicationId;
  memoryLastApplicationSubject = subjectId ?? null;
  sessionSet(APPLICATION_ID_KEY, applicationId);
  if (subjectId) {
    sessionSet(APPLICATION_SUBJECT_KEY, subjectId);
  } else {
    sessionRemove(APPLICATION_SUBJECT_KEY);
  }
}

/** 清除最近申请编号及其主体绑定（退出、测试隔离等场景）。 */
export function clearLastApplicationId(): void {
  memoryLastApplicationId = null;
  memoryLastApplicationSubject = null;
  sessionRemove(APPLICATION_ID_KEY);
  sessionRemove(APPLICATION_SUBJECT_KEY);
}

function storedApplicationSubject(): string | null {
  return sessionGet(APPLICATION_SUBJECT_KEY) ?? memoryLastApplicationSubject;
}

/** 读取最近申请编号；编号绑定到主体，无法确认归属或主体不一致时清掉旧编号。 */
export function getLastApplicationId(subjectId?: string): string | null {
  const storedId = sessionGet(APPLICATION_ID_KEY) ?? memoryLastApplicationId;
  const storedSubject = storedApplicationSubject();
  if (storedSubject !== null && subjectId !== storedSubject) {
    // 与存储主体不一致（或读取方缺失主体）：旧编号不属于当前身份，清掉。
    clearLastApplicationId();
    return null;
  }
  // 旧编号未绑定主体（无归属）：在已知当前主体时无法确认归属，不得恢复给新主体。
  if (storedSubject === null && subjectId !== undefined) {
    clearLastApplicationId();
    return null;
  }
  return storedId;
}

/** 清除无法确认归属的旧编号：存储主体缺失或与当前主体不一致时清掉。 */
export function clearLastApplicationIdIfNotOwnedBy(subjectId: string | undefined): void {
  const storedSubject = storedApplicationSubject();
  if (storedSubject !== null && storedSubject === subjectId) {
    return; // 归属一致，保留。
  }
  clearLastApplicationId();
}

export function setResumeToStatus(value: boolean, subjectId?: string): void {
  memoryResumeToStatus = value;
  memoryResumeSubject = value ? subjectId ?? null : null;
  if (value) {
    sessionSet(RESUME_KEY, "1");
    if (subjectId) {
      sessionSet(RESUME_SUBJECT_KEY, subjectId);
    } else {
      sessionRemove(RESUME_SUBJECT_KEY);
    }
  } else {
    sessionRemove(RESUME_KEY);
    sessionRemove(RESUME_SUBJECT_KEY);
  }
}

/** 消费恢复意图（一次性）：优先读 sessionStorage（真实跳转）并清除；恢复意图绑定到主体。 */
export function consumeResumeToStatus(subjectId?: string): boolean {
  const fromSession = sessionGet(RESUME_KEY) === "1";
  const storedSubject = sessionGet(RESUME_SUBJECT_KEY);
  const memorySubject = memoryResumeSubject;
  sessionRemove(RESUME_KEY);
  sessionRemove(RESUME_SUBJECT_KEY);
  const value = fromSession || memoryResumeToStatus;
  memoryResumeToStatus = false;
  memoryResumeSubject = null;
  // 恢复意图绑定到主体：无法确认归属或主体不一致时不恢复（丢弃）。
  if (storedSubject !== null && subjectId !== storedSubject) {
    return false;
  }
  if (memorySubject !== null && subjectId !== memorySubject) {
    return false;
  }
  return value;
}
