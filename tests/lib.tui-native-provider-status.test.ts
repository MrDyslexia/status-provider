import { describe, expect, it, vi } from "vitest";

import { hasNativeProviderStatusClient } from "../src/lib/tui-native-provider-status.js";

describe("hasNativeProviderStatusClient", () => {
  it("detects the V2 host usage-limits feature without invoking it", () => {
    const limits = vi.fn();
    expect(hasNativeProviderStatusClient({ experimental: { usage: { limits } } })).toBe(true);
    expect(limits).not.toHaveBeenCalled();
  });

  it("no longer treats the V1 providerStatus shapes as native support", () => {
    expect(hasNativeProviderStatusClient({ experimental: { providerStatus: vi.fn() } })).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: { provider_status: vi.fn() } })).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: { provider: { status: vi.fn() } } })).toBe(false);
  });

  it("returns false for missing or unrelated client shapes", () => {
    expect(hasNativeProviderStatusClient(undefined)).toBe(false);
    expect(hasNativeProviderStatusClient(null)).toBe(false);
    expect(hasNativeProviderStatusClient({})).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: null })).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: { usage: null } })).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: { usage: {} } })).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: { usage: { limits: undefined } } })).toBe(false);
    // The deprecated top-level alias is not the experimental host feature.
    expect(hasNativeProviderStatusClient({ usage: { limits: vi.fn() } })).toBe(false);
  });

  it("ignores falsey primitive feature-flag sentinels", () => {
    expect(hasNativeProviderStatusClient({ experimental: { usage: { limits: false } } })).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: { usage: { limits: 0 } } })).toBe(false);
    expect(hasNativeProviderStatusClient({ experimental: { usage: { limits: "" } } })).toBe(false);
  });
});
