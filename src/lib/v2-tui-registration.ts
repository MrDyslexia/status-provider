import type { Plugin } from "@opencode/plugin/tui";
import type { TuiPluginApi } from "@opencode-ai/plugin/tui";

import { resolveTuiSurfaceRegistration, type TuiSurfaceRegistration } from "./tui-runtime.js";
import { createV2TuiReadAdapter } from "./v2-tui-adapter.js";

/**
 * Which TUI surfaces to register, decided once at setup as V1 did (tui-runtime
 * `resolveTuiSurfaceRegistration`): `tuiSidebarPanel.enabled`, `tuiCompactStatus.enabled/
 * sessionPrompt/homeBottom`, and `suppressWhenNativeProviderStatus` against the V2 host's
 * `client.experimental.usage.limits`. Reads only status-provider config, no credentials.
 */
export async function resolveV2SurfaceRegistration(
  context: Pick<Plugin.Context, "location" | "options" | "data" | "client">,
): Promise<TuiSurfaceRegistration> {
  const api = createV2TuiReadAdapter(context);
  return await resolveTuiSurfaceRegistration(api as unknown as TuiPluginApi, context.client);
}
