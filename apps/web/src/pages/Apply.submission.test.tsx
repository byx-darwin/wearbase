import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { api } from "../api";
import { setApplicationProof, getLastApplicationId } from "../auth/proof";
import { RateLimitProvider } from "../auth/ratelimit";
import { ApplicationStatus } from "./ApplicationStatus";
import { Apply } from "./Apply";

function response(status: number, code: number, msg: string, data?: unknown) {
  return Response.json({ code, msg, data }, { status, headers: { "X-Request-ID": "req-apply" } });
}

function setup() {
  setApplicationProof("proof-a", "subject-a");
  vi.spyOn(api, "listDepartments").mockResolvedValue({ items: [] });
  let settle!: (value: Response) => void;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
    () => new Promise<Response>((resolve) => { settle = resolve; }),
  );
  return {
    fetchSpy,
    finish: (value: Response) => act(async () => settle(value)),
    writes: () => fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/AccessService/Apply")),
  };
}

function renderFlow() {
  return render(
    <MemoryRouter>
      <RateLimitProvider>
        <Routes>
          <Route path="/" element={<Apply />} />
          <Route path="/access/apply" element={<Apply />} />
          <Route path="/access/status" element={<ApplicationStatus />} />
        </Routes>
      </RateLimitProvider>
    </MemoryRouter>,
  );
}

function submit() {
  const button = screen.getByRole("button", { name: "提交申请" });
  // 模拟绕过 disabled 的表单提交事件，验证处理器本身的门控。
  fireEvent.submit(button.closest("form")!);
}

function fill() {
  fireEvent.change(screen.getByLabelText(/姓名/), { target: { value: "新员工" } });
}

it("keeps exactly one Apply across remount while the first fetch is pending", async () => {
  const { writes, finish, fetchSpy } = setup();
  fetchSpy.mockImplementation(() => new Promise<Response>(() => {}));
  const first = renderFlow();
  fill();
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  submit();
  first.unmount();
  renderFlow();
  fill();
  submit();
  const count = writes().length;
  const locked = screen.getByRole("button", { name: "提交申请" }).hasAttribute("disabled");
  await finish(response(503, 50301, "dependency_unavailable"));
  expect(count).toBe(1);
  expect(locked).toBe(true);
});

it("after an unknown outcome only queries the verified applicant and keeps Apply at one", async () => {
  const { writes, finish, fetchSpy } = setup();
  fetchSpy.mockImplementation(() => new Promise<Response>(() => {}));
  const first = renderFlow();
  fill();
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  submit();
  await finish(response(503, 50301, "dependency_unavailable"));
  first.unmount();
  renderFlow();
  submit();
  fireEvent.click(screen.getByRole("button", { name: "查询申请进度" }));
  const queries = fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/AccessService/GetApplication"));
  expect(writes()).toHaveLength(1);
  expect(queries).toHaveLength(1);
  expect(JSON.parse(String(queries[0]?.[1]?.body))).toEqual({ applicationProof: "proof-a" });
  expect(screen.queryByRole("textbox", { name: "申请编号" })).toBeNull();
  expect(screen.getByText(/req-apply/)).toBeInTheDocument();
});

it("after an authoritative no-record result allows one new Apply for a total of two", async () => {
  const { writes, finish, fetchSpy } = setup();
  fetchSpy.mockResolvedValueOnce(response(404, 40401, "not_found"));
  let settleRetry!: (value: Response) => void;
  fetchSpy.mockImplementationOnce(() => new Promise<Response>((resolve) => { settleRetry = resolve; }));
  fetchSpy.mockImplementation(() => new Promise<Response>(() => {}));
  renderFlow();
  fill();
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  submit();
  await finish(response(503, 50301, "dependency_unavailable"));
  fireEvent.click(screen.getByRole("button", { name: "查询申请进度" }));
  fireEvent.click(await screen.findByRole("link", { name: "返回申请" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  submit();
  submit();
  const count = writes().length;
  await act(async () => settleRetry(response(200, 200, "ok", { applicationId: "a1", status: "PENDING" })));
  expect(count).toBe(2);
  expect(getLastApplicationId("subject-a")).toBe("a1");
});

it("does not let a late Apply success from another identity replace a newer submission", async () => {
  const { finish, fetchSpy } = setup();
  fetchSpy.mockResolvedValueOnce(response(503, 50301, "dependency_unavailable"));
  const first = renderFlow();
  fill();
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  submit();
  first.unmount();
  setApplicationProof("proof-b", "subject-b");
  renderFlow();
  fill();
  await waitFor(() => expect(screen.getByRole("button", { name: "提交申请" })).toBeEnabled());
  submit();
  await waitFor(() => expect(screen.getByText(/提交结果未确认/)).toBeInTheDocument());
  await finish(response(200, 200, "ok", { applicationId: "old", status: "PENDING" }));
  expect(screen.getByRole("button", { name: "提交申请" })).toBeDisabled();
  expect(getLastApplicationId("subject-b")).toBeNull();
});
