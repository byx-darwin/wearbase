import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { setMockScenario } from "../mocks/handlers";
import { RateLimitProvider } from "./ratelimit";
import { SessionProvider, useSession } from "./session";

function Probe() {
  const { session, bootError, refresh } = useSession();
  return (
    <div>
      <button type="button" onClick={() => void refresh()}>
        刷新会话
      </button>
      <span data-testid="session">{session ? session.userId : "none"}</span>
      <span data-testid="bootError">{bootError ? String(bootError.code) : "none"}</span>
    </div>
  );
}

function renderProvider() {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <RateLimitProvider>
        <SessionProvider>
          <Probe />
        </SessionProvider>
      </RateLimitProvider>
    </QueryClientProvider>,
  );
}

describe("SessionProvider boot recovery", () => {
  it("should treat 401 as anonymous and not set a boot error", async () => {
    renderProvider();
    screen.getByRole("button", { name: "刷新会话" }).click();
    await waitFor(() => expect(screen.getByTestId("session").textContent).toBe("none"));
    expect(screen.getByTestId("bootError").textContent).toBe("none");
  });

  it("should surface 500 as a boot error instead of treating it as anonymous", async () => {
    setMockScenario({ serverError: true });
    renderProvider();
    screen.getByRole("button", { name: "刷新会话" }).click();
    await waitFor(() => expect(screen.getByTestId("bootError").textContent).toBe("50001"));
    expect(screen.getByTestId("session").textContent).toBe("none");
  });
});
