import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { expect, it, vi } from "vitest";
import { server } from "../mocks/server";
import { TotpLoginForm } from "./TotpLoginForm";

const endpoint = "/api/admin/v1/AuthService/VerifyTotp";
const challenge = "private-test-challenge";
const requestId = "abcdefff".repeat(4);
const first = "1".repeat(6);
const next = "0" + "2".repeat(5);

function form(binding = false) {
  const onVerified = vi.fn();
  const onExpired = vi.fn();
  render(<TotpLoginForm {...{ challenge, binding, onVerified, onExpired }} disabled={false} />);
  const input = screen.getByLabelText("6 位验证码");
  const submit = screen.getByRole("button");
  return { input, submit, onVerified, onExpired };
}

it("有残留数字时再手输六位不截断、不发送，清空后可重新输入", async () => {
  const user = userEvent.setup();
  const send = vi.fn(() => HttpResponse.error());
  server.use(http.post(endpoint, send));
  const { input } = form();
  await user.type(input, "9" + next + "{Enter}");
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("超过");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  await user.type(input, next);
  expect(screen.queryByRole("alert")).toBeNull();
  expect((input as HTMLInputElement).value === next).toBe(true);
});

it.each(["-", "\u200b", "a", "１"])("非允许字符 %s 不能被悄悄删除后提交", (separator) => {
  const { input } = form();
  fireEvent.change(input, { target: { value: first.slice(0, 3) + separator + first.slice(3) } });
  expect(input).toHaveValue("");
  expect(screen.getByRole("alert")).toHaveTextContent("数字");
});

it("一次填入分组数字时保留前导零，不允许浏览器先截断", () => {
  const { input } = form();
  expect(input).not.toHaveAttribute("maxlength");
  fireEvent.input(input, { target: { value: next.slice(0, 3) + "\u202f" + next.slice(3) } });
  expect((input as HTMLInputElement).value === next).toBe(true);
});

it("浏览器静默改写输入值时不提交旧状态", () => {
  const { input, submit } = form();
  fireEvent.change(input, { target: { value: first } });
  (input as HTMLInputElement).value = next;
  fireEvent.click(submit);
  expect(input).toHaveValue("");
  expect(screen.getByText(/未发送请求/)).toBeInTheDocument();
});

it.each([false, true])("503 后清空、聚焦且只提交重输的新码（首次绑定 %s）", async (binding) => {
  const matches: boolean[] = [];
  server.use(http.post(endpoint, async ({ request }) => {
    const body = await request.json() as { challenge: string; code: string };
    matches.push(body.challenge === challenge && body.code === (matches.length ? next : first));
    if (matches.length === 1) {
      return HttpResponse.json({ code: 50301, msg: "service_unavailable", data: { private: challenge } },
        { status: 503, headers: { "X-Request-Id": requestId } });
    }
    return HttpResponse.json({ code: 200, msg: "ok", data: {
      sessionId: "sid", userId: "admin", permissions: [], expiresAt: "2030-01-01T00:00:00Z",
    } });
  }));
  const { input, submit, onVerified } = form(binding);
  const user = userEvent.setup();
  await user.type(input, first);
  await user.click(submit);
  await screen.findByRole("alert");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  expect(document.body.textContent).toContain(requestId);
  expect(screen.getByText(/· 服务暂时不可用/)).toHaveTextContent(binding ? "首次绑定" : "登录验证");
  expect(document.body.textContent).not.toContain(challenge);
  expect(document.body.textContent).not.toContain(first);
  await user.keyboard("{Enter}");
  expect(matches).toEqual([true]);
  await user.keyboard(next + "{Enter}");
  await waitFor(() => expect(onVerified).toHaveBeenCalledOnce());
  expect(matches).toEqual([true, true]);
  expect(document.body.textContent).not.toContain(requestId);
});

it.each([
  ["未收到服务端响应", () => HttpResponse.error()],
  ["请求受限", () => HttpResponse.json({ code: 42901, msg: "rate_limited" }, { status: 429 })],
  ["响应格式异常", () => HttpResponse.json({ code: 40104, msg: challenge },
    { status: 503, headers: { "X-Request-Id": challenge } })],
  ["服务端未通过验证码校验", () => HttpResponse.json({ code: 40104, msg: "invalid_totp_code" }, { status: 401 })],
] as const)("%s 后不保留旧码，诊断仅使用安全分类", async (reason, reply) => {
  server.use(http.post(endpoint, reply));
  const { input, submit, onExpired } = form();
  fireEvent.change(input, { target: { value: first } });
  fireEvent.click(submit);
  await screen.findByRole("alert");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  expect(onExpired).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("查看诊断信息"));
  expect(screen.getByText("登录验证 · " + reason)).toBeVisible();
  expect(screen.queryByText(/请求 ID/)).toBeNull();
  expect(document.body.textContent).not.toContain(challenge);
  expect(document.body.textContent).not.toContain(first);
});

it("挑战过期时清空并交还登录流程，不发起重试", async () => {
  server.use(http.post(endpoint, () =>
    HttpResponse.json({ code: 40103, msg: "challenge_expired" }, { status: 401 })));
  const { input, submit, onExpired } = form();
  fireEvent.change(input, { target: { value: first } });
  fireEvent.click(submit);
  await waitFor(() => expect(onExpired).toHaveBeenCalledOnce());
  expect(input).toHaveValue("");
});
