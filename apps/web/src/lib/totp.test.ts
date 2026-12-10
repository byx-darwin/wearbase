import { describe, expect, it } from "vitest";
import { isValidTotpCode, normalizeTotpInput } from "./totp";

describe("totp validation", () => {
  it("should accept six digits with leading zeros", () => {
    expect(isValidTotpCode("012345")).toBe(true);
    expect(isValidTotpCode("000000")).toBe(true);
  });

  it("should reject non-six-digit input", () => {
    expect(isValidTotpCode("")).toBe(false);
    expect(isValidTotpCode("12345")).toBe(false);
    expect(isValidTotpCode("1234567")).toBe(false);
    expect(isValidTotpCode("12a456")).toBe(false);
    expect(isValidTotpCode(" 123456 ")).toBe(true);
  });

  it("should normalize to digits only and cap at six", () => {
    expect(normalizeTotpInput("1a2b3c4d5e6f7")).toBe("123456");
    expect(normalizeTotpInput(" 0 1 2 ")).toBe("012");
  });
});
