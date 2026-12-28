import { describe, expect, it } from "vitest";
import {
  apportion,
  buildContextBreakdown,
  estimateRequestContext,
  estimateTokens,
  estimateTranscript,
  resolveRealContextTotal,
} from "../src/lib/context-estimate.js";

const skillsBlock = (size: number) => {
  const open = "<available_skills>";
  const close = "</available_skills>";
  return `${open}${"S".repeat(size - open.length - close.length)}${close}`;
};

describe("token estimation", () => {
  it("approximates one token per four characters, rounding up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("x".repeat(400))).toBe(100);
  });
});

describe("server request estimate", () => {
  it("splits system prompt, skills listing and per-tool definitions", () => {
    const input = {
      system: [
        { type: "text" as const, text: `${"A".repeat(400)}${skillsBlock(400)}` },
        { type: "text" as const, text: "B".repeat(40) },
      ],
      tools: {
        read: { description: "D".repeat(79), input: { type: "object" } },
        bash: { description: "D".repeat(379), input: { type: "object" } },
        skill: { description: `Load a skill.${skillsBlock(400)}`, input: { type: "object" } },
      },
    };
    const before = JSON.stringify(input);
    expect(estimateRequestContext(input)).toEqual({
      system: 110,
      skills: 200,
      tools: [
        { name: "bash", tokens: 100 },
        { name: "read", tokens: 25 },
        { name: "skill", tokens: 9 },
      ],
    });
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("transcript estimate", () => {
  const messages = [
    { type: "user", text: "u".repeat(40) },
    {
      type: "assistant",
      content: [
        { type: "reasoning", text: "r".repeat(20) },
        { type: "text", text: "t".repeat(20) },
        {
          type: "tool", name: "read",
          state: { status: "completed", input: { path: "a" }, content: [{ type: "text", text: "x".repeat(400) }] },
        },
      ],
    },
    {
      type: "assistant",
      content: [{ type: "tool", name: "bash", state: { status: "error", input: {}, error: { type: "x", message: "m".repeat(40) } } }],
    },
    { type: "synthetic", text: "s".repeat(8) },
    { type: "skill", skill: "k", name: "k", text: "k".repeat(80) },
    { type: "system", text: "y".repeat(4) },
    { type: "shell", command: "ls", output: { output: "o".repeat(38) } },
    { type: "model-selected" },
  ];

  it("classifies user messages, responses (with reasoning and tool inputs) and per-tool results", () => {
    expect(estimateTranscript(messages)).toEqual({
      user: 12, responses: 14, system: 1, skills: 20, results: { read: 100, bash: 10, shell: 10 },
    });
  });

  it("counts only what follows the last completed compaction, with its summary as a response", () => {
    expect(estimateTranscript([
      { type: "user", text: "u".repeat(400) },
      { type: "compaction", status: "completed", summary: "c".repeat(40) },
      { type: "compaction", status: "running" },
      { type: "user", text: "v".repeat(8) },
    ])).toEqual({ user: 2, responses: 10, system: 0, skills: 0, results: {} });
  });
});

describe("real context total", () => {
  const assistant = (input: number, read: number, write: number) => ({
    type: "assistant", content: [], tokens: { input, output: 50, reasoning: 0, cache: { read, write } },
  });

  it("prefers the host context usage window", () => {
    expect(resolveRealContextTotal({
      usage: { window: { measured: 71200, limit: 131072 } }, messages: [assistant(1, 1, 1)], modelLimit: 100,
    })).toEqual({ total: 71200, limit: 131072 });
  });

  it("falls back to the last assistant message with usage (input + cache read + cache write)", () => {
    expect(resolveRealContextTotal({
      usage: { window: { measured: 0, limit: 0 } },
      messages: [assistant(10, 10, 10), assistant(1000, 60000, 200), { type: "assistant", content: [] }],
      modelLimit: 131072,
    })).toEqual({ total: 61200, limit: 131072 });
  });

  it("returns only the limit when nothing was measured yet", () => {
    expect(resolveRealContextTotal({ messages: [], modelLimit: 131072 })).toEqual({ limit: 131072 });
  });
});

describe("calibrated breakdown", () => {
  const server = { system: 110, skills: 200, tools: [{ name: "bash", tokens: 100 }, { name: "read", tokens: 25 }, { name: "skill", tokens: 9 }] };
  const transcript = { user: 12, responses: 14, system: 1, skills: 20, results: { read: 100, bash: 10, shell: 10 } };

  it("scales every category so the sum equals the real total", () => {
    const result = buildContextBreakdown({ server, transcript, realTotal: 1222 });
    expect(result.categories).toEqual([
      { id: "system", label: "System prompt", tokens: 222 },
      { id: "tools", label: "Tools / MCPs", tokens: 268 },
      { id: "skills", label: "Skills", tokens: 440 },
      { id: "user", label: "Mensajes usuario", tokens: 24 },
      { id: "responses", label: "Respuestas", tokens: 28 },
      { id: "results", label: "Resultados tool", tokens: 240 },
    ]);
    expect(result.tools).toEqual([
      { name: "bash", definition: 200, results: 20 },
      { name: "read", definition: 50, results: 200 },
      { name: "skill", definition: 18, results: 0 },
      { name: "shell", definition: 0, results: 20 },
    ]);
    expect(result).toMatchObject({ total: 1222, realTotal: 1222 });
  });

  it("keeps the exact real total with uneven scaling", () => {
    for (const realTotal of [1000, 997, 7, 131071]) {
      const result = buildContextBreakdown({ server, transcript, realTotal });
      expect(result.categories.reduce((sum, item) => sum + item.tokens, 0)).toBe(realTotal);
      const tools = result.categories.find((item) => item.id === "tools")!.tokens;
      expect(result.tools.reduce((sum, item) => sum + item.definition, 0)).toBe(tools);
    }
  });

  it("shows raw estimates when the real total is unknown, and the transcript alone without server data", () => {
    const raw = buildContextBreakdown({ server, transcript });
    expect(raw.total).toBe(611);
    expect(raw.realTotal).toBeUndefined();
    const partial = buildContextBreakdown({ transcript, realTotal: 400 });
    expect(partial.categories.find((item) => item.id === "system")!.tokens).toBeGreaterThan(0);
    expect(partial.categories.find((item) => item.id === "tools")!.tokens).toBe(0);
    expect(partial.total).toBe(400);
  });

  it("apportions integers by largest remainder", () => {
    expect(apportion([1, 1, 1], 10)).toEqual([4, 3, 3]);
    expect(apportion([0, 0], 5)).toEqual([0, 0]);
    expect(apportion([2, 1], 0)).toEqual([0, 0]);
  });
});
