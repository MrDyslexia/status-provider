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
    mocks.createRuntime.mockResolvedValue({
      runReport, loadStatusSurfaces, dispose: disposeRuntime, hooks: { event, "tool.execute.after": toolAfter },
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
      tool: { hook: vi.fn(async (_name, callback) => {
        toolHook = callback;
        return { dispose: vi.fn() };
      }) },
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
    expect(mocks.registerReport).toHaveBeenCalledWith(context, runReport, loadStatusSurfaces, expect.any(Function));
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
  });

  it("releases runtime, RPC and auth if Anthropic HTTP hook registration fails", async () => {
    const disposeRuntime = vi.fn();
    const disposeAuth = vi.fn();
    const disposeReport = vi.fn();
    mocks.restoreReader.mockClear();
    mocks.restoreGeminiSource.mockClear();
    mocks.restoreOpenAISource.mockClear();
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
