import { addBetaParam, rewriteOrigin } from "./anthropic-custom-fetch.js";
import type { Plugin } from "@opencode/plugin";
import { getBetaFlags, getBetasForModel, getIntro, type IntrospectionResult } from "./anthropic-introspection.js";
import { createToolNameUnprefixStream, transformRequestBody } from "./anthropic-transforms.js";
import { methodID } from "./v2-anthropic-auth.js";

const integrationID = "anthropic";
/** Tokens this close to expiry are treated as expired to absorb clock skew and in-flight time. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * Apply the OAuth adaptation only when the active Anthropic connection was created by this
 * plugin's browser method; other connections (API keys, other plugins) pass through untouched.
 *
 * Requests get the OAuth headers and the `mcp_` tool-name prefix; responses get the prefix
 * removed again, as the V1 custom fetch did. An expired access token is never sent: V2 offers
 * plugins no way to persist refreshed tokens outside the host's `refresh` flow, and refreshing
 * here would rotate the stored refresh token away, so the connection is marked `needs_auth`.
 */
export async function registerAnthropicHttpHooks(
  context: Pick<Plugin.Context, "session" | "integration">,
  intro: () => IntrospectionResult = getIntro,
  now: () => number = Date.now,
): Promise<() => Promise<void>> {
  const ownOAuth = async () => {
    const connection = await context.integration.connection.active(integrationID);
    if (!connection) return undefined;
    const credential = await context.integration.connection.resolve(connection);
    if (credential?.type !== "oauth" || credential.methodID !== methodID) return undefined;
    return { connection, credential };
  };
  const request = await context.session.hook(
    "http.request",
    async (event) => {
      const own = await ownOAuth();
      if (!own) return;
      if (own.credential.expires <= now() + EXPIRY_MARGIN_MS) {
        await context.integration.connection.status({
          integrationID,
          connection: own.connection,
          status: { status: "needs_auth", message: "Claude Pro/Max session expired. Sign in again." },
        });
        return;
      }
      event.request = await prepareAnthropicOAuthRequest(event.request, own.credential.access, intro());
    },
    { providerID: integrationID },
  );
  const response = await context.session.hook(
    "http.response",
    async (event) => {
      if (!event.response.body) return;
      // The rewrite works on text; a body still carrying a compression encoding would be corrupted.
      const encoding = event.response.headers.get("content-encoding")?.trim().toLowerCase();
      if (encoding && encoding !== "identity") return;
      if (!(await ownOAuth())) return;
      const headers = new Headers(event.response.headers);
      headers.delete("content-length");
      event.response = new Response(createToolNameUnprefixStream(event.response.body.getReader()), {
        status: event.response.status,
        statusText: event.response.statusText,
        headers,
      });
    },
    { providerID: integrationID },
  );
  return async () => {
    await Promise.all([request.dispose(), response.dispose()]);
  };
}

/** Adapt a V2 Anthropic request without consuming the original request body. */
export async function prepareAnthropicOAuthRequest(
  request: Request,
  access: string,
  intro: IntrospectionResult,
): Promise<Request> {
  const base = rewriteOrigin(addBetaParam(request.clone())) as Request;
  const headers = new Headers(base.headers);
  let body: string | undefined;
  let model: string | null = null;
  if (base.body && headers.get("content-type")?.toLowerCase().includes("application/json")) {
    const transformed = transformRequestBody(await base.clone().text(), intro.version);
    body = transformed.body;
    model = transformed.modelId;
  }
  const betas = getBetaFlags(intro.betaHeaders);
  const selected = model ? getBetasForModel(model, betas) : betas;
  const incoming = (headers.get("anthropic-beta") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  headers.set("anthropic-beta", [...new Set([...selected, ...incoming])].join(","));
  headers.set("authorization", `Bearer ${access}`);
  headers.set("user-agent", intro.userAgent);
  headers.set("x-app", "cli");
  headers.delete("x-api-key");
  return new Request(base, body === undefined ? { headers } : { headers, body });
}
