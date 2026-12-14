import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterAll, afterEach, beforeAll } from "vitest";
import { resetRateLimitGate } from "../api/ratelimitGate";
import { clearApplicationDraft } from "../auth/applicationDraft";
import { clearApplicationProof, clearLastApplicationId } from "../auth/proof";
import { resetMock } from "../mocks/handlers";
import { server } from "../mocks/server";

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  resetMock();
  resetRateLimitGate();
  clearApplicationDraft();
  clearApplicationProof();
  clearLastApplicationId();
  try {
    sessionStorage.clear();
  } catch {
    // 测试环境无 sessionStorage 时忽略。
  }
  cleanup();
  server.resetHandlers();
});

afterAll(() => {
  server.close();
});
