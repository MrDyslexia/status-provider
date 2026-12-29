import { describe, expect, it, vi } from "vitest";

// Every surface registered (compact lines on); config gating is covered in v2-tui-surfaces.test.ts.
vi.mock("../src/lib/v2-tui-registration.js", () => ({
  resolveV2SurfaceRegistration: async () => ({
    sidebar: { enabled: true },
    compact: {
      enabled: true, homeBottom: true, sessionPrompt: true,
      hasNativeProviderStatus: false, suppressedByNativeProviderStatus: false,
    },
  }),
}));

import plugin from "../src/tui-v2.js";

describe("V2 private report panel", () => {
  it("requests the current session report and opens a private panel", async () => {
    const report = vi.fn().mockResolvedValue({ text: "private" });
    let commands: Array<{ id: string; run: (input?: string) => Promise<void> }> = [];
    const context = {
      location: { directory: "/project" },
      client: { rpc: vi.fn(() => ({ report, events: { on: vi.fn(() => vi.fn()) } })) },
      data: { location: { default: () => ({ directory: "/project" }) }, listen: () => vi.fn() },
      keymap: { layer: vi.fn((factory) => { commands = factory().commands; }) },
      ui: {
        slot: vi.fn(() => vi.fn()),
        router: { current: () => ({ type: "session", sessionID: "s1" }) },
        panel: { open: vi.fn().mockReturnValue(true) },
        toast: { show: vi.fn() },
      },
    };
    const cleanup = await plugin.setup(context as never);
    expect(context.ui.slot).toHaveBeenCalledWith(expect.objectContaining({ append: "sidebar.content" }));
    expect(context.ui.slot).toHaveBeenCalledWith(expect.objectContaining({ append: "prompt.footer.status" }));
    expect(context.ui.slot).toHaveBeenCalledWith(expect.objectContaining({ append: "home.footer.status" }));
    const command = commands.find((item) => item.id === "status-provider.tokens_between");
    expect(command).toBeDefined();
    await command!.run("2026-01-01 2026-01-15");
    expect(report).toHaveBeenCalledWith(
      { sessionID: "s1", command: "tokens_between", arguments: "2026-01-01 2026-01-15" },
      { location: { directory: "/project" } },
    );
    expect(context.ui.panel.open).toHaveBeenCalledWith("status-provider.report");
    await cleanup?.();
  });

  it("does not request a report when no session is open", async () => {
    const report = vi.fn();
    let commands: Array<{ id: string; run: () => Promise<void> }> = [];
    const context = {
      location: { directory: "/project" },
      client: { rpc: () => ({ report, events: { on: vi.fn(() => vi.fn()) } }) },
      data: { listen: () => vi.fn() },
      keymap: { layer: (factory: () => { commands: typeof commands }) => { commands = factory().commands; } },
      ui: {
        slot: () => vi.fn(),
        router: { current: () => ({ type: "home" }) },
        panel: { open: vi.fn() },
        toast: { show: vi.fn() },
      },
    };
    const cleanup = await plugin.setup(context as never);
    await commands.find((item) => item.id === "status-provider.status")!.run();
    expect(report).not.toHaveBeenCalled();
    expect(context.ui.panel.open).not.toHaveBeenCalled();
    expect(context.ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({ variant: "warning" }));
    await cleanup?.();
  });

  it("shows toast events only for the active session and matching location", async () => {
    let listener!: (event: unknown) => void;
    const stop = vi.fn();
    const location = { directory: "/project", workspaceID: "w1" };
    const show = vi.fn();
    const context = {
      location,
      client: { rpc: () => ({ events: { on: (name: string, fn: typeof listener) => {
        if (name !== "toast") return vi.fn();
        listener = fn;
        return stop;
      } } }) },
      data: { listen: () => vi.fn() },
      keymap: { layer: vi.fn() },
      ui: {
        slot: () => vi.fn(),
        router: { current: () => ({ type: "session", sessionID: "s1" }) },
        toast: { show },
      },
    };
    const cleanup = await plugin.setup(context as never);
    listener({ location, data: { sessionID: "s2", workspaceID: "w1", message: "other", variant: "info" } });
    listener({ location: { directory: "/other" }, data: { sessionID: "s1", workspaceID: "w1", message: "other", variant: "info" } });
    listener({ location, data: { sessionID: "s1", workspaceID: "w2", message: "other", variant: "info" } });
    listener({ location, data: { sessionID: "s1", message: "other", variant: "info" } });
    listener({ location, data: { sessionID: "s1", workspaceID: "w1", message: "ok", variant: "info" } });
    expect(show).toHaveBeenCalledOnce();
    expect(show).toHaveBeenCalledWith({ message: "ok", variant: "info" });
    await cleanup?.();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("loads session status surfaces from the server RPC", async () => {
    let listener!: (event: unknown) => void;
    const location = { directory: "/project" };
    const status = vi.fn().mockResolvedValue({
      sidebar: { status: "ready", lines: ["Claude 5h 75%"] },
      compact: { status: "disabled" },
      showSessionTimer: false,
    });
    const context = {
      location,
      client: { rpc: () => ({ status, events: { on: () => vi.fn() } }) },
      data: { listen: (fn: typeof listener) => { listener = fn; return vi.fn(); } },
      keymap: { layer: vi.fn() },
      ui: {
        slot: () => vi.fn(),
        router: { current: () => ({ type: "session", sessionID: "s1" }) },
        toast: { show: vi.fn() },
      },
    };
    const cleanup = await plugin.setup(context as never);
    listener({ details: { type: "session.idle", location, data: { sessionID: "s1" } } });
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith({ sessionID: "s1" }, { location }));
    await cleanup?.();
  });

  it("requests a manual toast without opening the report panel", async () => {
    let commands: Array<{ id: string; run: () => Promise<void> }> = [];
    const toast = vi.fn().mockResolvedValue({});
    const location = { directory: "/project" };
    const context = {
      location,
      client: { rpc: () => ({ toast, events: { on: () => vi.fn() } }) },
      data: { listen: () => vi.fn() },
      keymap: { layer: (factory: () => { commands: typeof commands }) => { commands = factory().commands; } },
      ui: {
        slot: () => vi.fn(),
        router: { current: () => ({ type: "session", sessionID: "s1" }) },
        panel: { open: vi.fn() },
        toast: { show: vi.fn() },
      },
    };
    const cleanup = await plugin.setup(context as never);
    await commands.find((item) => item.id === "status-provider.toast")!.run();
    expect(toast).toHaveBeenCalledWith({ sessionID: "s1" }, { location });
    expect(context.ui.panel.open).not.toHaveBeenCalled();
    await cleanup?.();
  });
});
