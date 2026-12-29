import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../src/lib/v2-tui-registration.js", () => ({ resolveV2SurfaceRegistration: mocks.resolve }));

import plugin from "../src/tui-v2.js";

type Registration = {
  sidebar: { enabled: boolean };
  compact: { enabled: boolean; homeBottom: boolean; sessionPrompt: boolean; hasNativeProviderStatus: boolean; suppressedByNativeProviderStatus: boolean };
};

const registration = (sidebar: boolean, sessionPrompt: boolean, homeBottom: boolean): Registration => ({
  sidebar: { enabled: sidebar },
  compact: {
    enabled: sessionPrompt || homeBottom, homeBottom, sessionPrompt,
    hasNativeProviderStatus: false, suppressedByNativeProviderStatus: false,
  },
});

function setup(route: { type: string; sessionID?: string } = { type: "session", sessionID: "s1" }) {
  const location = { directory: "/project", workspaceID: "w1" };
  let listener: ((event: unknown) => void) | undefined;
  const handlers = new Map<string, (event: unknown) => void>();
  const status = vi.fn().mockResolvedValue({
    sidebar: { status: "ready", lines: ["Claude 5h 75%"] }, compact: { status: "disabled" }, showSessionTimer: false,
  });
  const home = vi.fn().mockResolvedValue({ status: "ready", text: "Claude 75%" });
  const context = {
    location,
    client: { rpc: () => ({ status, home, events: { on: (name: string, fn: (event: unknown) => void) => {
      handlers.set(name, fn);
      return vi.fn();
    } } }) },
    data: { listen: (fn: (event: unknown) => void) => { listener = fn; return vi.fn(); } },
    keymap: { layer: vi.fn() },
    ui: {
      slot: vi.fn(() => vi.fn()),
      router: { current: () => route },
      panel: { open: vi.fn().mockReturnValue(true) },
      toast: { show: vi.fn() },
    },
  };
  const slots = () => (context.ui.slot.mock.calls as unknown as Array<[{ append: string }]>).map(([claim]) => claim.append);
  return { context, location, status, home, slots, emit: (event: unknown) => listener!(event), handlers };
}

describe("V2 TUI surfaces", () => {
  beforeEach(() => { mocks.resolve.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  it("registers only the sidebar with the default config (compact off), like V1", async () => {
    mocks.resolve.mockResolvedValue(registration(true, false, false));
    const { context, slots } = setup();
    const cleanup = await plugin.setup(context as never);
    expect(mocks.resolve).toHaveBeenCalledWith(context);
    // Status panel + context panel in the sidebar, report panel; no compact lines.
    expect(slots().filter((slot) => slot === "sidebar.content")).toHaveLength(2);
    expect(slots()).not.toContain("prompt.footer.status");
    expect(slots()).not.toContain("home.footer.status");
    expect(slots()).toContain("session.panel");
    await cleanup?.();
  });

  it("skips the status sidebar when tuiSidebarPanel is off and registers only the enabled compact lines", async () => {
    mocks.resolve.mockResolvedValue(registration(false, true, false));
    let { context, slots } = setup();
    let cleanup = await plugin.setup(context as never);
    expect(slots().filter((slot) => slot === "sidebar.content")).toHaveLength(1);
    expect(slots()).toContain("prompt.footer.status");
    expect(slots()).not.toContain("home.footer.status");
    await cleanup?.();

    mocks.resolve.mockResolvedValue(registration(true, false, true));
    ({ context, slots } = setup());
    cleanup = await plugin.setup(context as never);
    expect(slots()).not.toContain("prompt.footer.status");
    expect(slots()).toContain("home.footer.status");
    await cleanup?.();
  });

  it("falls back to the sidebar only when the configuration cannot be resolved (V1)", async () => {
    mocks.resolve.mockRejectedValue(new Error("config unreadable"));
    const { context, slots } = setup();
    const cleanup = await plugin.setup(context as never);
    expect(slots().filter((slot) => slot === "sidebar.content")).toHaveLength(2);
    expect(slots()).not.toContain("prompt.footer.status");
    expect(slots()).not.toContain("home.footer.status");
    await cleanup?.();
  });

  it("refreshes the open session on V2 message/session events, debounced at 150/600 ms", async () => {
    vi.useFakeTimers();
    mocks.resolve.mockResolvedValue(registration(true, false, false));
    const { context, location, status, emit } = setup();
    const cleanup = await plugin.setup(context as never);
    emit({ details: { type: "session.step.ended", location, data: { sessionID: "s1" } } });
    emit({ details: { type: "session.revert.committed", location, data: { sessionID: "s1" } } });
    emit({ details: { type: "session.step.ended", location, data: { sessionID: "s2" } } });
    emit({ details: { type: "session.text.delta", location, data: { sessionID: "s1" } } });
    expect(status).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith({ sessionID: "s1" }, { location });
    await vi.advanceTimersByTimeAsync(450);
    expect(status).toHaveBeenCalledTimes(2);
    emit({ details: { type: "session.idle", location, data: { sessionID: "s1" } } });
    expect(status).toHaveBeenCalledTimes(3);
    await cleanup?.();
  });

  it("does not load session status when neither the sidebar nor the prompt line is registered", async () => {
    vi.useFakeTimers();
    mocks.resolve.mockResolvedValue(registration(false, false, true));
    const { context, location, status, emit } = setup();
    const cleanup = await plugin.setup(context as never);
    emit({ details: { type: "session.idle", location, data: { sessionID: "s1" } } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(status).not.toHaveBeenCalled();
    await cleanup?.();
  });

  it("loads the home line through the server RPC on home-route events", async () => {
    vi.useFakeTimers();
    mocks.resolve.mockResolvedValue(registration(true, false, true));
    const { context, location, home, emit } = setup({ type: "home" });
    const cleanup = await plugin.setup(context as never);
    emit({ details: { type: "integration.updated", location, data: {} } });
    expect(home).toHaveBeenCalledWith({}, { location });
    emit({ details: { type: "session.step.ended", location, data: { sessionID: "s9" } } });
    await vi.advanceTimersByTimeAsync(150);
    expect(home).toHaveBeenCalledTimes(2);
    emit({ details: { type: "integration.updated", location: { directory: "/other" }, data: {} } });
    expect(home).toHaveBeenCalledTimes(2);
    await cleanup?.();
  });

  it("does not load the home line when homeBottom is not registered", async () => {
    mocks.resolve.mockResolvedValue(registration(true, false, false));
    const { context, location, home, emit } = setup({ type: "home" });
    const cleanup = await plugin.setup(context as never);
    emit({ details: { type: "integration.updated", location, data: {} } });
    expect(home).not.toHaveBeenCalled();
    await cleanup?.();
  });

  it("opens the private report panel for status_provider_info results of the open session", async () => {
    mocks.resolve.mockResolvedValue(registration(true, false, false));
    const { context, location, handlers } = setup();
    const cleanup = await plugin.setup(context as never);
    const report = handlers.get("report");
    expect(report).toBeDefined();
    const data = { sessionID: "s1", workspaceID: "w1", title: "Status Provider Info", text: "# Status Provider Info" };
    report!({ location: { directory: "/other" }, data });
    report!({ location, data: { ...data, workspaceID: "w2" } });
    report!({ location, data: { ...data, sessionID: "s2" } });
    report!({ location, data: { ...data, text: 1 } });
    expect(context.ui.panel.open).not.toHaveBeenCalled();
    report!({ location, data });
    expect(context.ui.panel.open).toHaveBeenCalledWith("status-provider.report");
    await cleanup?.();
  });
});
