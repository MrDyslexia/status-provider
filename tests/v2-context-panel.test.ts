import { describe, expect, it, vi } from "vitest";
import { classifyContextEvent, loadContextPanel, type ContextPanelSources } from "../src/lib/v2-context-panel.js";

const sources = (overrides: Partial<ContextPanelSources> = {}): ContextPanelSources => ({
  selection: () => ({ providerID: "basalt", modelID: "qwen4" }),
  providers: async () => [{ id: "basalt", settings: { baseURL: "http://127.0.0.1:8080/v1" } }, { id: "openai" }],
  models: async () => [{ id: "qwen4", providerID: "basalt", limit: { context: 131072 } }],
  messages: () => [
    { type: "user", text: "u".repeat(400) },
    { type: "assistant", content: [{ type: "text", text: "t".repeat(400) }], tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 900, write: 0 } } },
  ],
  usage: async () => ({ window: { measured: 2000, limit: 131072 } }),
  server: async () => ({ available: true, system: 200, skills: 0, tools: [{ name: "read", tokens: 100 }] }),
  ...overrides,
});

describe("context panel loader", () => {
  it("is hidden for a non-local selected model and does not query usage or the server", async () => {
    const usage = vi.fn();
    const server = vi.fn();
    await expect(loadContextPanel(sources({ selection: () => ({ providerID: "openai", modelID: "gpt" }), usage, server }), "s1"))
      .resolves.toEqual({ status: "hidden" });
    expect(usage).not.toHaveBeenCalled();
    expect(server).not.toHaveBeenCalled();
  });

  it("calibrates the current session's breakdown to the host context usage", async () => {
    const result = await loadContextPanel(sources(), "s1");
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.limit).toBe(131072);
    expect(result.breakdown.realTotal).toBe(2000);
    expect(result.breakdown.categories.reduce((sum, item) => sum + item.tokens, 0)).toBe(2000);
    expect(result.breakdown.tools.map((tool) => tool.name)).toEqual(["read"]);
  });

  it("falls back to the last assistant usage and transcript-only estimates when usage and RPC fail", async () => {
    const result = await loadContextPanel(sources({
      usage: async () => { throw new Error("experimental endpoint missing"); },
      server: async () => { throw new Error("rpc down"); },
    }), "s1");
    if (result.status !== "ready") throw new Error("expected ready");
    expect(result.breakdown.realTotal).toBe(1000);
    expect(result.limit).toBe(131072);
    expect(result.breakdown.categories.find((item) => item.id === "tools")!.tokens).toBe(0);
  });

  it("classifies streaming and completion events", () => {
    expect(classifyContextEvent("session.text.delta")).toBe("stream");
    expect(classifyContextEvent("session.tool.success")).toBe("stream");
    expect(classifyContextEvent("session.step.ended")).toBe("complete");
    expect(classifyContextEvent("session.idle")).toBe("complete");
    expect(classifyContextEvent("integration.updated")).toBeUndefined();
  });
});
