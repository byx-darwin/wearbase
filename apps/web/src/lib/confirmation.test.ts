import { describe, expect, it } from "vitest";
import { isConfirmationExpired } from "./confirmation";

describe("confirmation expiry", () => {
  const base = {
    confirmationToken: "confirm-1",
    diff: { target: "viewer", before: { permissions: [] }, after: { permissions: [] } },
  };

  it("should treat a past expiresAt as expired", () => {
    expect(
      isConfirmationExpired({ ...base, expiresAt: "2030-01-01T00:00:00Z" }, Date.parse("2030-01-01T00:00:01Z")),
    ).toBe(true);
  });

  it("should treat a future expiresAt as valid", () => {
    expect(
      isConfirmationExpired({ ...base, expiresAt: "2030-01-01T00:02:00Z" }, Date.parse("2030-01-01T00:00:00Z")),
    ).toBe(false);
  });

  it("should treat an unparseable expiresAt as never expired", () => {
    expect(
      isConfirmationExpired({ ...base, expiresAt: "not-a-date" }, Date.parse("2030-01-01T00:00:00Z")),
    ).toBe(false);
  });
});
