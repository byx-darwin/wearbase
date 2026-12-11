import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { AuthFlowProvider } from "../auth/flow";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider } from "../auth/session";
import { PersonalProfile } from "./ProfileDevice";

afterEach(() => vi.restoreAllMocks());

it("shows the verified address only after a confirmation response and never displays the emailed code", async () => {
  const backend = vi.spyOn(globalThis, "fetch").mockImplementation(async (endpoint, init) => {
    const payload = JSON.parse(String(init?.body));
    if (String(endpoint).endsWith("/GetEmail")) return ok({ email: "old@example.test" });
    if (String(endpoint).endsWith("/SendEmailCode")) {
      expect(payload).toEqual({ email: "new@example.test" });
      return ok({ challenge: "opaque-challenge", expiresAt: "2030-01-02T00:00:00Z" });
    }
    expect(payload).toEqual({ challenge: "opaque-challenge", code: "123456" });
    return ok({ email: "new@example.test" });
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <RateLimitProvider>
          <SessionProvider>
            <AuthFlowProvider><PersonalProfile /></AuthFlowProvider>
          </SessionProvider>
        </RateLimitProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await screen.findByText("old@example.test");
  fireEvent.click(screen.getByRole("button", { name: "更改邮箱" }));
  fireEvent.change(screen.getByLabelText(/新邮箱地址/), { target: { value: "new@example.test" } });
  fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));
  const code = await screen.findByLabelText(/邮箱验证码/);
  expect(code).toHaveValue("");
  expect(screen.getByText("old@example.test")).toBeInTheDocument();
  fireEvent.change(code, { target: { value: "123456" } });
  fireEvent.click(screen.getByRole("button", { name: "确认更改" }));
  expect(await screen.findByText("new@example.test")).toBeInTheDocument();
  expect(screen.queryByText("old@example.test")).not.toBeInTheDocument();
  expect(backend).toHaveBeenCalledTimes(3);
});

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
