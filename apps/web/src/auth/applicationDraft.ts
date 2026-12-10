// 开通申请的「非敏感草稿 + 提交状态」，跨申请页 / 申请进度页 / 生产整页企业跳转保留。
//
// 提交结果未明（网络中断/5xx）时，姓名等非敏感草稿与「结果未明（待核对）」状态需要跨
// 页面延续：用户从申请页进入进度页按本人核对，返回申请页时仍须先核对，不得在结果未明
// 时静默重提。这里只保存 displayName、提交状态与发起核验的稳定非凭据主体标识
// （ownerSubjectId，企业 IdP subject），绝不保存 proof、code、state 或挑战。
// ownerSubjectId 仅用于「不同核验主体之间的草稿隔离」；姓名只用于展示，不参与归属判定。
// 权威隔离仍由服务端凭 proof 判定主体。
//
// 提交状态：
// - "submitting" 请求仍在进行，整页恢复时视为待核对；
// - "pending"  提交结果未明，须先按本人核对；
// - "accepted" 已确认受理，禁止重复提交；
// - "none"     未受理（或可重新提交）。
//
// 生产环境企业登录是整页跳转（window.location.assign → IdP 回跳），模块内存会被清空，
// 因此草稿持久化到 sessionStorage（单标签、会话级），并同步维护内存镜像供 SPA 路由切换。

export type ApplicationDraftStatus = "submitting" | "pending" | "accepted" | "none";

export interface ApplicationDraft {
  displayName: string;
  status: ApplicationDraftStatus;
  /** 发起核验的稳定非凭据主体标识（企业 IdP subject，非凭据），用于跨核验主体的草稿隔离。 */
  ownerSubjectId?: string;
  requestId?: string;
}

const DRAFT_KEY = "wearbase.applicationDraft";

let memory: ApplicationDraft | null = null;
let storedSnapshot: string | null = null;
const listeners = new Set<() => void>();
const inFlight = new Map<string, ApplicationDraft>();

export function subscribeApplicationDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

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
    // 忽略清理失败，内存镜像仍会被清除。
  }
}

export function setApplicationDraft(draft: ApplicationDraft): void {
  memory = draft;
  // A full reload cannot observe the original fetch settling. Recover as read-only.
  sessionSet(DRAFT_KEY, JSON.stringify(draft.status === "submitting" ? { ...draft, status: "pending" } : draft));
  storedSnapshot = sessionGet(DRAFT_KEY);
  notify();
}

export function getApplicationDraft(): ApplicationDraft | null {
  const raw = sessionGet(DRAFT_KEY);
  if (raw !== null && raw !== storedSnapshot) {
    try {
      memory = JSON.parse(raw) as ApplicationDraft;
      storedSnapshot = raw;
    } catch {
      return memory;
    }
  }
  return memory;
}

export function clearApplicationDraft(): void {
  memory = null;
  sessionRemove(DRAFT_KEY);
  storedSnapshot = sessionGet(DRAFT_KEY);
  notify();
}

/** 核验主体变更时清空旧草稿，避免 A 的待核对/姓名串用给 B（权威隔离仍在服务端）。 */
export function clearApplicationDraftIfDifferentSubject(subjectId: string | undefined): void {
  const draft = getApplicationDraft();
  if (!draft) {
    return;
  }
  // 无法确认归属（任一侧缺少稳定主体标识）或主体不一致：清掉旧草稿，避免串用给其他主体。
  if (!subjectId || draft.ownerSubjectId === undefined || draft.ownerSubjectId !== subjectId) {
    clearApplicationDraft();
  }
}

// Fall back to the current in-memory proof when the server omits a stable subject.
function submissionKey(proof: string, subjectId?: string): string {
  return subjectId ? `subject:${subjectId}` : `proof:${proof}`;
}

export function getApplicationDraftFor(proof: string | null, subjectId?: string): ApplicationDraft | null {
  const active = proof && inFlight.get(submissionKey(proof, subjectId));
  if (active) return active;
  const draft = getApplicationDraft();
  return draft?.ownerSubjectId === subjectId ? draft ?? null : null;
}

export function beginApplicationSubmission(proof: string, subjectId: string | undefined, displayName: string) {
  const draft = getApplicationDraftFor(proof, subjectId);
  if (draft && draft.status !== "none") return null;

  const key = submissionKey(proof, subjectId);
  const attempt: ApplicationDraft = { displayName, status: "submitting", ownerSubjectId: subjectId };
  inFlight.set(key, attempt);
  setApplicationDraft(attempt);
  return (next: ApplicationDraft | null): boolean => {
    if (inFlight.get(key) !== attempt) return false;
    inFlight.delete(key);
    if (getApplicationDraft() !== attempt) {
      notify();
      return false;
    }
    if (next) setApplicationDraft(next);
    else clearApplicationDraft();
    return true;
  };
}
