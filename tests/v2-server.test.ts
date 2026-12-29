import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createRuntime: vi.fn(),
  registerReport: vi.fn(),
  registerAuth: vi.fn(),
  registerHttp: vi.fn(),
  setReader: vi.fn(),
  restoreReader: vi.fn(),
  setGeminiSource: vi.fn(),
  restoreGeminiSource: vi.fn(),
  setOpenAISource: vi.fn(),
  restoreOpenAISource: vi.fn(),
  setApiKeySource: vi.fn(),
  restoreApiKeySource: vi.fn(),
  setCopilotSource: vi.fn(),
  restoreCopilotSource: vi.fn(),
  registerContextHook: vi.fn(),
  contextStore: { get: vi.fn(), set: vi.fn() },
}));

vi.mock("../src/plugin.js", () => ({ createStatusProviderRuntime: mocks.createRuntime }));
vi.mock("../src/lib/v2-report-rpc.js", () => ({ registerReportRpc: mocks.registerReport }));
vi.mock("../src/lib/v2-anthropic-auth.js", () => ({
  registerAnthropicBrowserAuth: mocks.registerAuth,
  methodID: "status-provider-browser",
}));
vi.mock("../src/lib/v2-anthropic-http.js", () => ({ registerAnthropicHttpHooks: mocks.registerHttp }));
vi.mock("../src/lib/v2-context-hook.js", () => ({
  registerContextEstimateHook: mocks.registerContextHook,
  createContextEstimateStore: () => mocks.contextStore,
}));
vi.mock("../src/lib/anthropic.js", () => ({ setAnthropicAuthStateReader: mocks.setReader }));
mocks.setReader.mockImplementation(() => mocks.restoreReader);
vi.mock("../src/lib/google-gemini-cli.js", () => ({ setGeminiCliStatusSource: mocks.setGeminiSource }));
mocks.setGeminiSource.mockImplementation(() => mocks.restoreGeminiSource);
vi.mock("../src/lib/openai.js", () => ({ setOpenAIStatusSource: mocks.setOpenAISource }));
mocks.setOpenAISource.mockImplementation(() => mocks.restoreOpenAISource);
vi.mock("../src/lib/v2-api-key-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/v2-api-key-source.js")>()),
  setV2ApiKeySource: mocks.setApiKeySource,
}));
mocks.setApiKeySource.mockImplementation(() => mocks.restoreApiKeySource);
vi.mock("../src/lib/copilot.js", () => ({ setCopilotStatusSource: mocks.setCopilotSource }));
mocks.setCopilotSource.mockImplementation(() => mocks.restoreCopilotSource);

describe("V2 server report setup", () => {
  it("registers private reports at the plugin location and disposes registration", async () => {
    const runReport = vi.fn();
    const loadStatusSurfaces = vi.fn();
    mocks.setReader.mockClear();
    mocks.restoreReader.mockClear();
    const event = vi.fn();
    const toolAfter = vi.fn();
    let toolHook!: (event: unknown) => Promise<void>;
    const disposeRuntime = vi.fn();
    const disposeAuth = vi.fn();
    const dispose = vi.fn();
    const emit = vi.fn();
    const loadHomeStatus = vi.fn();
    mocks.createRuntime.mockResolvedValue({
      runReport, loadStatusSurfaces, loadHomeStatus, dispose: disposeRuntime,
      hooks: { event, "tool.execute.after": toolAfter },
    });
    mocks.registerReport.mockResolvedValue({ dispose, events: { emit } });
    mocks.registerAuth.mockResolvedValue({ dispose: disposeAuth });
    const stopHttp = vi.fn(async () => {});
    mocks.registerHttp.mockResolvedValue(stopHttp);
    const stopContextHook = vi.fn(async () => {});
    mocks.registerContextHook.mockResolvedValue(stopContextHook);
    const context = {
      location: { directory: "/project" },
      session: { get: vi.fn() },
      provider: { list: vi.fn() },
      rpc: {},
      integration: { connection: {
        active: vi.fn().mockResolvedValue({ id: "c1" }),
        resolve: vi.fn().mockResolvedValue({
          type: "oauth", methodID: "status-provider-browser", access: "a", refresh: "r",
          expires: Date.now() + 3_600_000,
        }),
      } },
      tool: {
        hook: vi.fn(async (_name, callback) => {
          toolHook = callback;
          return { dispose: vi.fn() };
        }),
        transform: vi.fn(async () => ({ dispose: vi.fn() })),
      },
      event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
        yield { type: "session.idle", location: { directory: "/project" }, data: { sessionID: "s1" } };
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      })() },
    };
    const { default: plugin } = await import("../src/server-v2.js");
    const cleanup = await plugin.setup(context as never);
    expect(mocks.createRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ client: expect.any(Object) }),
      expect.objectContaining({ directory: "/project", notify: expect.any(Function) }),
    );
    expect(mocks.registerReport).toHaveBeenCalledWith(
      context, runReport, loadStatusSurfaces, expect.any(Function), loadHomeStatus,
    );
    const loadContext = mocks.registerReport.mock.calls.at(-1)![3] as (sessionID: string) => unknown;
    mocks.contextStore.get.mockReturnValueOnce({ available: true, system: 1, skills: 0, tools: [] });
    expect(loadContext("s1")).toEqual({ available: true, system: 1, skills: 0, tools: [] });
    expect(mocks.contextStore.get).toHaveBeenCalledWith("s1");
    expect(mocks.registerContextHook).toHaveBeenCalledWith(context, mocks.contextStore);
    expect(mocks.setReader).toHaveBeenCalledOnce();
    const reader = mocks.setReader.mock.calls[0]![0] as () => Promise<unknown>;
    await expect(reader()).resolves.toMatchObject({ state: "ok", accessToken: "a" });
    expect(context.integration.connection.active).toHaveBeenCalledWith("anthropic");
    expect(mocks.restoreReader).not.toHaveBeenCalled();
    expect(mocks.setGeminiSource).toHaveBeenCalledOnce();
    const geminiSource = mocks.setGeminiSource.mock.calls[0]![0] as { readAuth: () => Promise<unknown> };
    await expect(geminiSource.readAuth()).resolves.toEqual({ state: "not-configured" });
    expect(context.integration.connection.active).toHaveBeenCalledWith("google");
    expect(mocks.restoreGeminiSource).not.toHaveBeenCalled();
    expect(mocks.setOpenAISource).toHaveBeenCalledOnce();
    const openaiSource = mocks.setOpenAISource.mock.calls[0]![0] as { readAuth: () => Promise<unknown> };
    // The fake host resolves an Anthropic-method credential: not a ChatGPT login for OpenAI.
    await expect(openaiSource.readAuth()).resolves.toMatchObject({ state: "unsupported-method" });
    expect(context.integration.connection.active).toHaveBeenCalledWith("openai");
    expect(mocks.restoreOpenAISource).not.toHaveBeenCalled();
    expect(mocks.setApiKeySource).toHaveBeenCalledOnce();
    const apiKeySource = mocks.setApiKeySource.mock.calls[0]![0] as {
      readKey: (ids: readonly string[]) => Promise<unknown>;
    };
    // The fake host resolves an OAuth credential: not an API key.
    await expect(apiKeySource.readKey(["synthetic"])).resolves.toMatchObject({ state: "invalid", integrationID: "synthetic" });
    expect(context.integration.connection.active).toHaveBeenCalledWith("synthetic");
    expect(mocks.restoreApiKeySource).not.toHaveBeenCalled();
    expect(mocks.setCopilotSource).toHaveBeenCalledOnce();
    const copilotSource = mocks.setCopilotSource.mock.calls[0]![0] as { readAuth: () => Promise<unknown> };
    await expect(copilotSource.readAuth()).resolves.toMatchObject({ state: "unsupported" });
    expect(context.integration.connection.active).toHaveBeenCalledWith("github-copilot");
    expect(mocks.restoreCopilotSource).not.toHaveBeenCalled();
    expect(mocks.registerAuth).toHaveBeenCalledWith(context);
    expect(mocks.registerHttp).toHaveBeenCalledWith(context);
    await vi.waitFor(() => expect(event).toHaveBeenCalledWith({
      event: { type: "session.idle", properties: { sessionID: "s1" } },
    }));
    await toolHook({
      tool: "question", sessionID: "s1", id: "call", status: "completed",
      result: { content: "answer", metadata: {} },
    });
    expect(toolAfter).toHaveBeenCalledWith(
      { tool: "question", sessionID: "s1", callID: "call" },
      expect.objectContaining({ metadata: expect.objectContaining({ status: "completed" }) }),
    );
    await toolHook({ tool: "question", sessionID: "s1", id: "failed", status: "error", error: {} });
    expect(toolAfter).toHaveBeenCalledWith(
      { tool: "question", sessionID: "s1", callID: "failed" },
      expect.objectContaining({ metadata: { status: "error" } }),
    );
    const options = mocks.createRuntime.mock.calls.at(-1)![1];
    await options.notify("s1", { message: "status", variant: "info" });
    expect(emit).toHaveBeenCalledWith("toast", {
      sessionID: "s1", message: "status", variant: "info",
    });
    await cleanup?.();
    expect(disposeRuntime).toHaveBeenCalledOnce();
    expect(disposeAuth).toHaveBeenCalledOnce();
    expect(stopHttp).toHaveBeenCalledOnce();
    expect(stopContextHook).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.restoreReader).toHaveBeenCalledOnce();
    expect(mocks.restoreGeminiSource).toHaveBeenCalledOnce();
    expect(mocks.restoreOpenAISource).toHaveBeenCalledOnce();
    expect(mocks.restoreApiKeySource).toHaveBeenCalledOnce();
    expect(mocks.restoreCopilotSource).toHaveBeenCalledOnce();
  });

  it("releases runtime, RPC and auth if Anthropic HTTP hook registration fails", async () => {
    const disposeRuntime = vi.fn();
    const disposeAuth = vi.fn();
    const disposeReport = vi.fn();
    mocks.restoreReader.mockClear();
    mocks.restoreGeminiSource.mockClear();
    mocks.restoreOpenAISource.mockClear();
    mocks.restoreApiKeySource.mockClear();
    mocks.restoreCopilotSource.mockClear();
    mocks.createRuntime.mockResolvedValueOnce({ runReport: vi.fn(), dispose: disposeRuntime, hooks: {} });
    mocks.registerReport.mockResolvedValueOnce({ dispose: disposeReport, events: { emit: vi.fn() } });
    mocks.registerAuth.mockResolvedValueOnce({ dispose: disposeAuth });
    mocks.registerHttp.mockRejectedValueOnce(new Error("http hook failed"));
    const { default: plugin } = await import("../src/server-v2.js");
    await expect(plugin.setup({
      location: { directory: "/project" }, session: { get: vi.fn() }, provider: { list: vi.fn() },
    } as never)).rejects.toThrow("http hook failed");
    expect(disposeRuntime).toHaveBeenCalledOnce();
    expect(disposeAuth).toHaveBeenCalledOnce();
    expect(disposeReport).toHaveBeenCalledOnce();
    expect(mocks.restoreReader).toHaveBeenCalledOnce();
    expect(mocks.restoreGeminiSource).toHaveBeenCalledOnce();
    expect(mocks.restoreOpenAISource).toHaveBeenCalledOnce();
    expect(mocks.restoreApiKeySource).toHaveBeenCalledOnce();
    expect(mocks.restoreCopilotSource).toHaveBeenCalledOnce();
  });

  it("releases earlier registrations if the context hook registration fails", async () => {
    const disposeRuntime = vi.fn();
    const disposeReport = vi.fn();
    const stopHttp = vi.fn(async () => {});
    mocks.createRuntime.mockResolvedValueOnce({ runReport: vi.fn(), dispose: disposeRuntime, hooks: {} });
    mocks.registerReport.mockResolvedValueOnce({ dispose: disposeReport, events: { emit: vi.fn() } });
    mocks.registerAuth.mockResolvedValueOnce({ dispose: vi.fn() });
    mocks.registerHttp.mockResolvedValueOnce(stopHttp);
    mocks.registerContextHook.mockRejectedValueOnce(new Error("context hook failed"));
    const { default: plugin } = await import("../src/server-v2.js");
    await expect(plugin.setup({
      location: { directory: "/project" }, session: { get: vi.fn() }, provider: { list: vi.fn() },
    } as never)).rejects.toThrow("context hook failed");
    expect(disposeRuntime).toHaveBeenCalledOnce();
    expect(disposeReport).toHaveBeenCalledOnce();
    expect(stopHttp).toHaveBeenCalledOnce();
  });

  it("registers the status_provider_info model tool with the V1 description, args and output", async () => {
    const emit = vi.fn();
    const disposeTool = vi.fn(async () => {});
    const added: any[] = [];
    const runProviderInfoTool = vi.fn(async (_args, ctx, deliver) => {
      ctx.metadata({ title: "Status Provider Info" });
      await deliver(ctx.sessionID, "# Status Provider Info\nreport");
      return "";
    });
    mocks.createRuntime.mockResolvedValueOnce({
      runReport: vi.fn(), loadStatusSurfaces: vi.fn(), loadHomeStatus: vi.fn(), runProviderInfoTool,
      dispose: vi.fn(), hooks: { event: vi.fn() },
    });
    mocks.registerReport.mockResolvedValueOnce({ dispose: vi.fn(), events: { emit } });
    mocks.registerAuth.mockResolvedValueOnce({ dispose: vi.fn() });
    mocks.registerHttp.mockResolvedValueOnce(vi.fn(async () => {}));
    mocks.registerContextHook.mockResolvedValueOnce(vi.fn(async () => {}));
    const transform = vi.fn(async (callback: (editor: unknown) => void) => {
      callback({ add: (info: unknown) => added.push(info) });
      return { dispose: disposeTool };
    });
    const { default: plugin } = await import("../src/server-v2.js");
    const cleanup = await plugin.setup({
      location: { directory: "/project", workspaceID: "w1" },
      session: { get: vi.fn() },
      provider: { list: vi.fn() },
      integration: { connection: { active: vi.fn().mockResolvedValue(undefined), resolve: vi.fn() } },
      tool: { hook: vi.fn(async () => ({ dispose: vi.fn() })), transform },
      event: { subscribe: () => (async function* () {})() },
    } as never);
    expect(transform).toHaveBeenCalledOnce();
    expect(added).toHaveLength(1);
    const info = added[0];
    expect(info.name).toBe("status_provider_info");
    expect(info.description).toBe(
      "Diagnostics for toast + TUI + pricing + local storage (includes unknown pricing report).",
    );
    expect(info.input).toEqual({
      type: "object",
      properties: {
        refreshGoogleTokens: {
          type: "boolean",
          description: "If true, refresh Google Antigravity access tokens before reporting",
        },
        skewMs: {
          type: "integer",
          minimum: 0,
          description: "Refresh tokens expiring within this window (ms). Default: 120000",
        },
        force: { type: "boolean", description: "If true, refresh even if cached token looks valid" },
      },
    });
    const progress = vi.fn(async () => {});
    const result = await info.execute(
      { refreshGoogleTokens: true, skewMs: 5, force: false },
      { sessionID: "s1", progress, signal: new AbortController().signal },
    );
    expect(result).toEqual({ content: "", metadata: { title: "Status Provider Info" } });
    expect(runProviderInfoTool).toHaveBeenCalledWith(
      { refreshGoogleTokens: true, skewMs: 5, force: false },
      expect.objectContaining({ sessionID: "s1", metadata: expect.any(Function) }),
      expect.any(Function),
    );
    expect(emit).toHaveBeenCalledWith("report", {
      sessionID: "s1", workspaceID: "w1", title: "Status Provider Info", text: "# Status Provider Info\nreport",
    });
    // Invalid argument types are dropped instead of reaching the report builder.
    await info.execute({ refreshGoogleTokens: "yes", skewMs: -1 }, { sessionID: "s1", progress });
    expect(runProviderInfoTool).toHaveBeenLastCalledWith({}, expect.anything(), expect.any(Function));
    expect(disposeTool).not.toHaveBeenCalled();
    await cleanup?.();
    expect(disposeTool).toHaveBeenCalledOnce();
  });

  it("releases the model tool if a later registration fails", async () => {
    const disposeTool = vi.fn(async () => {});
    const disposeRuntime = vi.fn();
    mocks.createRuntime.mockResolvedValueOnce({
      runReport: vi.fn(), loadStatusSurfaces: vi.fn(), loadHomeStatus: vi.fn(), runProviderInfoTool: vi.fn(),
      dispose: disposeRuntime, hooks: { event: vi.fn() },
    });
    mocks.registerReport.mockResolvedValueOnce({ dispose: vi.fn(), events: { emit: vi.fn() } });
    mocks.registerAuth.mockResolvedValueOnce({ dispose: vi.fn() });
    mocks.registerHttp.mockResolvedValueOnce(vi.fn(async () => {}));
    mocks.registerContextHook.mockResolvedValueOnce(vi.fn(async () => {}));
    const { default: plugin } = await import("../src/server-v2.js");
    await expect(plugin.setup({
      location: { directory: "/project" },
      session: { get: vi.fn() },
      provider: { list: vi.fn() },
      tool: {
        transform: vi.fn(async () => ({ dispose: disposeTool })),
        hook: vi.fn(async () => { throw new Error("tool hook failed"); }),
      },
      event: { subscribe: () => (async function* () {})() },
    } as never)).rejects.toThrow("tool hook failed");
    expect(disposeTool).toHaveBeenCalledOnce();
    expect(disposeRuntime).toHaveBeenCalledOnce();
  });

  it("disposes the runtime if RPC registration fails", async () => {
    const dispose = vi.fn();
    mocks.createRuntime.mockResolvedValueOnce({ runReport: vi.fn(), dispose });
    mocks.registerReport.mockRejectedValueOnce(new Error("registration failed"));
    const { default: plugin } = await import("../src/server-v2.js");
    await expect(plugin.setup({
      location: { directory: "/project" }, session: {}, provider: {}, rpc: {},
    } as never)).rejects.toThrow("registration failed");
    expect(dispose).toHaveBeenCalledOnce();
  });
});
