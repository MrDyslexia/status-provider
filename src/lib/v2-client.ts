import type { Plugin } from "@opencode/plugin";
import { createV2SessionAdapter } from "./v2-session.js";

/** Adapt the V2 reads used by existing report generators. */
export function createV2ClientAdapter(context: Pick<Plugin.Context, "session" | "provider" | "options">) {
  return {
    config: {
      async get() {
        return { data: { experimental: { statusProvider: context.options } } };
      },
      async providers() {
        const result = await context.provider.list();
        return { data: { providers: result.data.map((provider) => ({ id: provider.id })) } };
      },
    },
    session: {
      ...createV2SessionAdapter(context),
      async prompt(): Promise<never> {
        throw new Error("Private report output must use the panel");
      },
    },
    app: {
      async log(): Promise<void> {
        // V2 exposes no equivalent of the V1 app.log client method.
      },
    },
    tui: {
      async showToast(): Promise<never> {
        throw new Error("V2 toast delivery is not connected");
      },
    },
  };
}
