import { describe, expect, it } from "vitest";
import {
  isLocalBaseURL,
  isLoopbackHost,
  resolveSelectedLocalModel,
} from "../src/lib/context-local-model.js";

describe("loopback host detection", () => {
  it("accepts localhost, the whole 127.0.0.0/8 block and ::1", () => {
    for (const host of ["localhost", "LOCALHOST", "localhost.", "127.0.0.1", "127.1.2.3", "127.255.255.255", "::1", "[::1]", "::ffff:127.0.0.1"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  it("rejects non-loopback hosts, including look-alikes", () => {
    for (const host of [
      "", "0.0.0.0", "128.0.0.1", "10.0.0.5", "192.168.1.10", "api.openai.com", "localhost.example.com",
      "127.0.0.1.nip.io", "127.0.0.256", "127.0.0", "::2", "fe80::1", "my-localhost",
    ]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });

  it("checks base URLs by host and rejects missing or invalid URLs", () => {
    expect(isLocalBaseURL("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isLocalBaseURL("http://localhost:11434")).toBe(true);
    expect(isLocalBaseURL("http://[::1]:1234/v1")).toBe(true);
    expect(isLocalBaseURL("https://api.anthropic.com/v1")).toBe(false);
    expect(isLocalBaseURL("http://192.168.1.20:8080/v1")).toBe(false);
    expect(isLocalBaseURL("not a url")).toBe(false);
    expect(isLocalBaseURL(undefined)).toBe(false);
  });
});

describe("selected local model resolution", () => {
  const providers = [
    { id: "basalt", settings: { baseURL: "http://127.0.0.1:8080/v1" } },
    { id: "openai", settings: {} },
    { id: "lan", settings: { baseURL: "http://10.0.0.5:8080/v1" } },
  ];
  const models = [
    { id: "qwen4", modelID: "qwen4", providerID: "basalt", limit: { context: 131072, output: 4096 } },
    { id: "gpt-5", modelID: "gpt-5", providerID: "openai", limit: { context: 400000, output: 1 } },
    { id: "remote", modelID: "remote", providerID: "openai", settings: { baseURL: "http://localhost:9000" }, limit: { context: 8000, output: 1 } },
    { id: "big", modelID: "big", providerID: "lan", limit: { context: 32000, output: 1 } },
  ];

  it("returns the context limit for a model served from a loopback provider base URL", () => {
    expect(resolveSelectedLocalModel({ providerID: "basalt", modelID: "qwen4" }, providers, models)).toEqual({
      providerID: "basalt", modelID: "qwen4", limit: 131072,
    });
  });

  it("lets a model-level base URL override the provider", () => {
    expect(resolveSelectedLocalModel({ providerID: "openai", modelID: "remote" }, providers, models)).toEqual({
      providerID: "openai", modelID: "remote", limit: 8000,
    });
  });

  it("hides remote, LAN, unknown and missing selections", () => {
    expect(resolveSelectedLocalModel({ providerID: "openai", modelID: "gpt-5" }, providers, models)).toBeUndefined();
    expect(resolveSelectedLocalModel({ providerID: "lan", modelID: "big" }, providers, models)).toBeUndefined();
    expect(resolveSelectedLocalModel({ providerID: "nope", modelID: "x" }, providers, models)).toBeUndefined();
    expect(resolveSelectedLocalModel(undefined, providers, models)).toBeUndefined();
  });

  it("keeps a local provider visible when the model entry is not listed (no limit)", () => {
    expect(resolveSelectedLocalModel({ providerID: "basalt", modelID: "other" }, providers, models)).toEqual({
      providerID: "basalt", modelID: "other",
    });
  });
});
