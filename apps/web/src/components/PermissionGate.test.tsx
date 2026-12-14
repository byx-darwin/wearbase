import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PermissionGate } from "./PermissionGate";

vi.mock("../auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/session")>();
  return {
    ...actual,
    useSession: vi.fn(),
  };
});

import { useSession } from "../auth/session";

const mockUseSession = vi.mocked(useSession);

function setSession(permissions: string[]) {
  mockUseSession.mockReturnValue({
    session: {
      sessionId: "sid-1",
      userId: "uA",
      permissions,
      expiresAt: "2030-01-01T01:00:00Z",
    },
    status: "ready",
    reverifying: false,
    bootError: null,
    reverifyError: null,
    logoutPhase: "idle",
    logoutError: null,
    logoutNotice: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
    refresh: vi.fn(),
    retryReverify: vi.fn(),
    clear: vi.fn(),
  });
}

describe("PermissionGate", () => {
  it("should render children when the permission is granted", () => {
    setSession(["user:read"]);
    render(
      <PermissionGate permission="user:read">
        <button>编辑</button>
      </PermissionGate>,
    );
    expect(screen.getByRole("button", { name: "编辑" })).toBeInTheDocument();
  });

  it("should hide children when the permission is missing", () => {
    setSession([]);
    render(
      <PermissionGate permission="user:read">
        <button>编辑</button>
      </PermissionGate>,
    );
    expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
  });
});
