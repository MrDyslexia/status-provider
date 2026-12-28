/** Validate the state returned with an Anthropic authorization code. */
export function validateAnthropicOAuthState(raw: string, expected: string): string {
  const value = raw.trim();
  let code = "";
  let state = "";
  try {
    const url = new URL(value);
    const codes = url.searchParams.getAll("code");
    const states = url.searchParams.getAll("state");
    if (codes.length === 1 && states.length === 1) {
      code = codes[0] ?? "";
      state = states[0] ?? "";
    }
  } catch {
    const parts = value.split("#");
    if (parts.length === 2) {
      code = parts[0] ?? "";
      state = parts[1] ?? "";
    }
  }
  if (!code || !expected || state !== expected) throw new Error("Invalid OAuth response");
  return code;
}
