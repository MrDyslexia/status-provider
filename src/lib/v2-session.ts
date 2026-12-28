import type { Plugin } from "@opencode/plugin";

/** Adapt session metadata consumed by the existing status renderer. */
export function createV2SessionAdapter(context: Pick<Plugin.Context, "session">) {
  return {
    async get({ path }: { path: { id: string } }) {
      const session = await context.session.get({ sessionID: path.id });
      return {
        data: {
          parentID: session.parentID,
          modelID: session.model?.id,
          providerID: session.model?.providerID,
        },
      };
    },
  };
}
