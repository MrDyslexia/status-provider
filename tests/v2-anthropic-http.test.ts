import { describe, expect, it, vi } from "vitest";
import { prepareAnthropicOAuthRequest, registerAnthropicHttpHooks } from "../src/lib/v2-anthropic-http.js";

describe("V2 Anthropic OAuth HTTP adapter", () => {
  it("preserves the request while applying OAuth headers and message transformations", async () => {
    const input = new Request("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "old-key", "anthropic-beta": "existing" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [], max_tokens: 32 }),
    });
    const output = await prepareAnthropicOAuthRequest(input, "test-access", {
      version: "2.1.84", userAgent: "test-agent", betaHeaders: [], scopes: "",
    });
    expect(output.method).toBe("POST");
    expect(new URL(output.url).searchParams.get("beta")).toBe("true");
    expect(output.headers.get("authorization")).toBe("Bearer test-access");
    expect(output.headers.has("x-api-key")).toBe(false);
    expect(output.headers.get("anthropic-beta")).toContain("existing");
    expect(output.headers.get("user-agent")).toBe("test-agent");
    expect(JSON.parse(await output.text())).toMatchObject({ model: "claude-sonnet-4-6", max_tokens: 32 });
    expect(JSON.parse(await input.text())).toMatchObject({ model: "claude-sonnet-4-6" });
  });

  function hostContext(credential: Record<string, unknown> | undefined) {
    const handlers: Record<string, (event: any) => Promise<void>> = {};
    const options: Record<string, unknown> = {};
    const dispose = vi.fn(async () => {});
    const status = vi.fn(async () => {});
    const context = {
      session: { hook: vi.fn(async (name: string, handler: any, opts: unknown) => {
        handlers[name] = handler;
        options[name] = opts;
        return { dispose };
      }) },
      integration: { connection: {
        active: vi.fn().mockResolvedValue({ id: "c1" }),
        resolve: vi.fn(async () => credential),
        status,
      } },
    };
    return { context, handlers, options, dispose, status };
  }
  const future = () => Date.now() + 60 * 60 * 1000;

  it("only transforms requests for the plugin's own OAuth connection", async () => {
    const credential = { type: "oauth", methodID: "other", access: "test-access", refresh: "r", expires: future() };
    const host = hostContext(credential);
    const stop = await registerAnthropicHttpHooks(host.context as never);
    expect(host.options["http.request"]).toEqual({ providerID: "anthropic" });
    expect(host.options["http.response"]).toEqual({ providerID: "anthropic" });
    const other = { request: new Request("https://api.anthropic.com/v1/messages") };
    await host.handlers["http.request"](other);
    expect(other.request.headers.has("authorization")).toBe(false);
    credential.methodID = "status-provider-browser";
    const ours = { request: new Request("https://api.anthropic.com/v1/messages") };
    await host.handlers["http.request"](ours);
    expect(ours.request.headers.get("authorization")).toBe("Bearer test-access");
    await stop();
    expect(host.dispose).toHaveBeenCalledTimes(2);
  });

  it("removes the mcp_ tool prefix from responses of its own OAuth connection only", async () => {
    const sse = 'event: content_block_start\ndata: {"type":"tool_use","name":"mcp_Read","input":{}}\n\n';
    const credential = { type: "oauth", methodID: "status-provider-browser", access: "a", refresh: "r", expires: future() };
    const host = hostContext(credential);
    await registerAnthropicHttpHooks(host.context as never);
    const request = new Request("https://api.anthropic.com/v1/messages");
    const ours = { request, response: new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }) };
    await host.handlers["http.response"](ours);
    expect(ours.response.status).toBe(200);
    expect(ours.response.headers.get("content-type")).toBe("text/event-stream");
    const text = await ours.response.text();
    expect(text).toContain('"name": "read"');
    expect(text).not.toContain("mcp_");
    credential.methodID = "other";
    const original = new Response(sse);
    const other = { request, response: original };
    await host.handlers["http.response"](other);
    expect(other.response).toBe(original);
  });

  it("never sends an expired access token and asks the user to sign in again", async () => {
    const credential = { type: "oauth", methodID: "status-provider-browser", access: "stale", refresh: "r", expires: Date.now() - 1000 };
    const host = hostContext(credential);
    await registerAnthropicHttpHooks(host.context as never);
    const event = { request: new Request("https://api.anthropic.com/v1/messages") };
    const original = event.request;
    await host.handlers["http.request"](event);
    expect(event.request).toBe(original);
    expect(event.request.headers.has("authorization")).toBe(false);
    expect(host.status).toHaveBeenCalledOnce();
    expect(host.status).toHaveBeenCalledWith(expect.objectContaining({
      integrationID: "anthropic",
      connection: { id: "c1" },
      status: expect.objectContaining({ status: "needs_auth" }),
    }));
  });

  it("treats a token expiring within the next minute as expired", async () => {
    const credential = { type: "oauth", methodID: "status-provider-browser", access: "soon", refresh: "r", expires: 1_000_000 + 30_000 };
    const host = hostContext(credential);
    await registerAnthropicHttpHooks(host.context as never, undefined, () => 1_000_000);
    const event = { request: new Request("https://api.anthropic.com/v1/messages") };
    await host.handlers["http.request"](event);
    expect(event.request.headers.has("authorization")).toBe(false);
    expect(host.status).toHaveBeenCalledOnce();
    credential.expires = 1_000_000 + 61_000;
    const fresh = { request: new Request("https://api.anthropic.com/v1/messages") };
    await host.handlers["http.request"](fresh);
    expect(fresh.request.headers.get("authorization")).toBe("Bearer soon");
    expect(host.status).toHaveBeenCalledOnce();
  });

  it("leaves still-encoded responses untouched", async () => {
    const credential = { type: "oauth", methodID: "status-provider-browser", access: "a", refresh: "r", expires: future() };
    const host = hostContext(credential);
    await registerAnthropicHttpHooks(host.context as never);
    const request = new Request("https://api.anthropic.com/v1/messages");
    const gzip = new Response("binary", { headers: { "content-encoding": "gzip" } });
    const encoded = { request, response: gzip };
    await host.handlers["http.response"](encoded);
    expect(encoded.response).toBe(gzip);
    const identity = { request, response: new Response('{"name":"mcp_Bash"}', { headers: { "content-encoding": "identity" } }) };
    await host.handlers["http.response"](identity);
    expect(await identity.response.text()).toContain('"name": "bash"');
  });
});
