import { describe, expect, it } from "vitest";
import { validateAnthropicOAuthState } from "../src/lib/v2-oauth-state.js";

describe("V2 Anthropic OAuth state", () => {
  it("accepts matching state in the pasted code or callback URL", () => {
    expect(validateAnthropicOAuthState("code#expected", "expected")).toBe("code");
    expect(validateAnthropicOAuthState("https://example.test/callback?code=code&state=expected", "expected"))
      .toBe("code");
  });

  it("rejects missing, mismatched and empty values", () => {
    for (const input of [
      "", "code", "code#wrong", "code#", "#expected", "code#expected#extra",
      "https://example.test/?code=code",
      "https://example.test/?code=a&code=b&state=expected",
      "https://example.test/?code=code&state=expected&state=other",
    ]) {
      expect(() => validateAnthropicOAuthState(input, "expected")).toThrow("Invalid OAuth response");
    }
    expect(() => validateAnthropicOAuthState("code#expected", "")).toThrow("Invalid OAuth response");
  });
});
