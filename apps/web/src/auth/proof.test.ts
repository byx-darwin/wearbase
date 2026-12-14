import { beforeEach, describe, expect, it } from "vitest";
import {
  clearApplicationProof,
  consumeResumeToStatus,
  getApplicationProof,
  getApplicationProofSubject,
  getLastApplicationId,
  setApplicationProof,
  setLastApplicationId,
  setResumeToStatus,
} from "./proof";

function storageValues(storage: Storage): string {
  const values: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key) {
      values.push(storage.getItem(key) ?? "");
    }
  }
  return values.join(" ");
}

describe("auth proof and resume intent", () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    consumeResumeToStatus();
    clearApplicationProof();
  });

  it("should keep the resume intent one-time and persist it for a full-page redirect", () => {
    setResumeToStatus(true);
    expect(sessionStorage.getItem("wearbase.resumeToStatus")).toBe("1");
    expect(consumeResumeToStatus()).toBe(true);
    // 一次性：第二次消费为空。
    expect(consumeResumeToStatus()).toBe(false);
    expect(sessionStorage.getItem("wearbase.resumeToStatus")).toBeNull();
  });

  it("should clear the resume intent when the next flow is not a status resume", () => {
    setResumeToStatus(true);
    setResumeToStatus(false);
    expect(consumeResumeToStatus()).toBe(false);
    expect(sessionStorage.getItem("wearbase.resumeToStatus")).toBeNull();
  });

  it("should keep the application proof in memory only, never in storage", () => {
    setApplicationProof("p-secret");
    expect(getApplicationProof()).toBe("p-secret");
    expect(storageValues(sessionStorage)).not.toContain("p-secret");
    expect(storageValues(localStorage)).not.toContain("p-secret");
    clearApplicationProof();
    expect(getApplicationProof()).toBeNull();
  });

  it("should persist the last application id in sessionStorage for restore after redirect", () => {
    setLastApplicationId("a-pending");
    expect(getLastApplicationId()).toBe("a-pending");
    expect(sessionStorage.getItem("wearbase.lastApplicationId")).toBe("a-pending");
  });

  it("should bind the last application id to its subject and clear it on mismatch", () => {
    setLastApplicationId("a-pending", "sub-new");
    expect(getLastApplicationId("sub-new")).toBe("a-pending");
    // 同名不同主体 / 主体不一致：旧编号不属于当前身份，清掉。
    expect(getLastApplicationId("sub-new-b")).toBeNull();
    expect(sessionStorage.getItem("wearbase.lastApplicationId")).toBeNull();
  });

  it("should clear the last application id when ownership cannot be confirmed", () => {
    setLastApplicationId("a-pending", "sub-new");
    expect(getLastApplicationId(undefined)).toBeNull();
  });

  it("should not restore an unattributed application id for a new subject", () => {
    // 无归属的历史编号（未绑定主体）：换成新主体读取不得恢复，且应清掉。
    setLastApplicationId("a-old");
    expect(sessionStorage.getItem("wearbase.lastApplicationId")).toBe("a-old");
    expect(getLastApplicationId("sub-new")).toBeNull();
    expect(sessionStorage.getItem("wearbase.lastApplicationId")).toBeNull();
  });

  it("should keep the application proof in memory with its subject, never in storage", () => {
    setApplicationProof("p-secret", "sub-new");
    expect(getApplicationProofSubject()).toBe("sub-new");
    expect(storageValues(sessionStorage)).not.toContain("sub-new");
    clearApplicationProof();
    expect(getApplicationProofSubject()).toBeNull();
  });
});
