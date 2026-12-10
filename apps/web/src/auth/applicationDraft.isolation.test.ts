import { beforeEach, describe, expect, it } from "vitest";
import {
  clearApplicationDraft,
  clearApplicationDraftIfDifferentSubject,
  getApplicationDraft,
  setApplicationDraft,
} from "./applicationDraft";

// 第 6 次复评第 1 项回归：跨主体草稿隔离。
// 企业回跳用稳定的非凭据主体标识（ownerSubjectId）绑定恢复上下文及最近申请编号；
// 姓名只用于展示。无法确认归属时清掉旧草稿/编号，使用新 proof 只读查询本人。
// 回归覆盖：同名不同主体、同主体改名、无归属旧草稿；已受理不可重提由 Apply 组件回归覆盖。

describe("application draft cross-subject isolation", () => {
  beforeEach(() => {
    clearApplicationDraft();
  });

  it("should clear the draft when the same display name belongs to a different subject", () => {
    // 同名不同主体：displayName 相同但 subjectId 不同，必须清空，避免 A 的草稿串用给 B。
    setApplicationDraft({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" });
    clearApplicationDraftIfDifferentSubject("sub-new-b");
    expect(getApplicationDraft()).toBeNull();
  });

  it("should keep the draft when the same subject is renamed", () => {
    // 同主体改名：subjectId 一致（displayName 变化只用于展示），草稿必须保留。
    setApplicationDraft({ displayName: "旧名", status: "pending", ownerSubjectId: "sub-new" });
    clearApplicationDraftIfDifferentSubject("sub-new");
    expect(getApplicationDraft()?.status).toBe("pending");
  });

  it("should clear the draft when the new identity has no subject (cannot confirm ownership)", () => {
    // 新回调缺失主体标识：无法确认归属，清掉旧草稿。
    setApplicationDraft({ displayName: "新员工", status: "pending", ownerSubjectId: "sub-new" });
    clearApplicationDraftIfDifferentSubject(undefined);
    expect(getApplicationDraft()).toBeNull();
  });

  it("should clear an orphaned draft that has no subject binding", () => {
    // 无归属旧草稿：旧草稿没有主体绑定，无法确认归属，清掉。
    setApplicationDraft({ displayName: "新员工", status: "pending" });
    clearApplicationDraftIfDifferentSubject("sub-new");
    expect(getApplicationDraft()).toBeNull();
  });
});
