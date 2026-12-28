import type { Plugin } from "@opencode/plugin/tui";
import { formatSessionTimerText, resolveSessionStartMs } from "./session-timer.js";

/** Translate V2 cached reads used by the existing TUI status renderer. */
export function createV2TuiReadAdapter(context: Pick<Plugin.Context, "location" | "options" | "data">) {
  const location = context.location ?? context.data.location.default();
  return {
    state: {
      get provider() {
        return (context.data.location.provider.list(location) ?? []).map((provider) => ({ id: provider.id }));
      },
      path: { worktree: location.directory, directory: location.directory },
      session: {
        get: (sessionID: string) => context.data.session.get(sessionID),
        messages: (sessionID: string) => context.data.session.message.list(sessionID),
      },
    },
    client: {
      config: {
        async get() {
          return { data: { experimental: { statusProvider: context.options } } };
        },
        async providers() {
          return { data: { providers: context.data.location.provider.list(location) ?? [] } };
        },
      },
    },
  };
}

export function getV2SessionTimer(
  adapter: ReturnType<typeof createV2TuiReadAdapter>,
  sessionID: string,
  now: number,
): string {
  return formatSessionTimerText(resolveSessionStartMs(adapter, sessionID), now);
}
