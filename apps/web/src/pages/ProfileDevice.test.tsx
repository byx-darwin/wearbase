import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { AuthFlowProvider } from "../auth/flow";
import { RateLimitProvider } from "../auth/ratelimit";
import { SessionProvider } from "../auth/session";
import { rememberTotpReplacementIntent } from "../auth/totpReplacement";
import { EnterpriseCallback } from "./EnterpriseCallback";
import { ProfileDevice } from "./ProfileDevice";

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

function LocationProbe() {
  const location = useLocation();
  return <span aria-label="当前地址">{location.pathname + location.search + JSON.stringify(location.state)}</span>;
}

it("continues a replacement reauthentication without retaining OAuth credentials in the address or history state", async () => {
  rememberTotpReplacementIntent("test-state");
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (endpoint, init) => {
    const rpc = String(endpoint).split("/").at(-1) ?? "";
    calls.push(rpc);
    const input = JSON.parse(String(init?.body));
    switch (rpc) {
      case "VerifyTotpReplacementIdentity":
        expect(input).toEqual({ state: "test-state", code: "fixture-oauth-proof" });
        return ok({ challenge: "test-replacement-challenge" });
      case "BeginTotpReplacement":
        expect(input).toEqual({ challenge: "test-replacement-challenge", code: "123456" });
        return ok({
          ticket: "pending-enrollment",
          secret: "NEWDEVICEKEY",
          otpauthUri: "otpauth://totp/WearBase:test?secret=NEWDEVICEKEY",
        });
      case "ConfirmTotpReplacement":
        expect(input).toEqual({ ticket: "pending-enrollment", code: "654321" });
        return ok({});
      default:
        throw new Error("unexpected authentication RPC");
    }
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RateLimitProvider>
        <SessionProvider>
          <AuthFlowProvider>
            <MemoryRouter initialEntries={["/login/callback?state=test-state&code=fixture-oauth-proof"]}>
              <Routes>
                <Route path="/login/callback" element={<EnterpriseCallback />} />
                <Route path="/admin/profile" element={<ProfileDevice />} />
              </Routes>
              <LocationProbe />
            </MemoryRouter>
          </AuthFlowProvider>
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
  const oldCode = await screen.findByLabelText(/原验证器的动态码/);
  expect(screen.getByLabelText("当前地址")).toHaveTextContent(/^\/admin\/profilenull$/);
  expect(window.sessionStorage.length).toBe(0);
  fireEvent.change(oldCode, { target: { value: "123456" } });
  fireEvent.click(screen.getByRole("button", { name: "验证原设备" }));

  const newCode = await screen.findByLabelText(/新验证器的动态码/);
  expect(newCode).toHaveValue("");
  fireEvent.change(newCode, { target: { value: "654321" } });
  fireEvent.click(screen.getByRole("button", { name: "确认更换" }));
  expect(await screen.findByRole("status")).toHaveTextContent("原设备的动态码已失效");
  expect(calls).toEqual(["VerifyTotpReplacementIdentity", "BeginTotpReplacement", "ConfirmTotpReplacement"]);
});

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ code: 200, msg: "ok", data }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
