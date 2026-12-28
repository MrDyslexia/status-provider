import { createHash, randomBytes } from "node:crypto";
import { Integration } from "@opencode/plugin";
import type { Plugin } from "@opencode/plugin";
import {
  buildAnthropicAuthorizeUrl,
  exchangeAnthropicAuthorizationCode,
  refreshTokens,
} from "./anthropic-credentials.js";
import { validateAnthropicOAuthState } from "./v2-oauth-state.js";

export const methodID: Integration.MethodID = Integration.MethodID.make("status-provider-browser");

/** Register the browser flow without changing or persisting credentials directly. */
export async function registerAnthropicBrowserAuth(
  context: Pick<Plugin.Context, "integration">,
  exchange: typeof exchangeAnthropicAuthorizationCode = exchangeAnthropicAuthorizationCode,
  refresh: typeof refreshTokens = refreshTokens,
) {
  const inFlight = new Map<string, ReturnType<typeof refresh>>();
  return context.integration.transform((editor) => {
    editor.method.update({
      integrationID: "anthropic",
      method: { id: methodID, type: "oauth", label: "Claude Pro/Max (browser)" },
      async authorize() {
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const state = randomBytes(32).toString("base64url");
        return {
          url: buildAnthropicAuthorizeUrl({ challenge, state }),
          instructions: "Open the link and paste the complete authorization code and state.",
          mode: "code" as const,
          async callback(rawCode: string) {
            const code = validateAnthropicOAuthState(rawCode, state);
            const tokens = await exchange({ rawCode: code, verifier, state });
            return { type: "oauth" as const, methodID, ...tokens };
          },
        };
      },
      async refresh(credential) {
        let pending = inFlight.get(credential.refresh);
        if (!pending) {
          const token = credential.refresh;
          pending = refresh(token).finally(() => inFlight.delete(token));
          inFlight.set(token, pending);
        }
        return { ...credential, ...await pending };
      },
    });
  });
}
