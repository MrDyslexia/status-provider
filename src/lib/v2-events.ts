type StatusEvent = {
  type: "session.idle" | "session.compacted";
  properties: { sessionID: string };
};

type V2Event = {
  type: string;
  data?: { sessionID?: string };
  location?: { directory: string; workspaceID?: string };
};
const statusEventTypes = ["session.idle", "session.compaction.ended"] as const;

/** Convert V2 lifecycle events to the existing status refresh triggers. */
export function toLegacyStatusEvent(event: V2Event): StatusEvent | undefined {
  const sessionID = event.data?.sessionID;
  if (!sessionID) return undefined;

  if (event.type === "session.idle") {
    return { type: "session.idle", properties: { sessionID } };
  }
  if (event.type === "session.compaction.ended") {
    return { type: "session.compacted", properties: { sessionID } };
  }
  return undefined;
}

/** Subscribe until the plugin unloads; observe stream and handler failures. */
export function subscribeStatusEvents(
  subscribe: (options: {
    signal: AbortSignal;
    types: Array<(typeof statusEventTypes)[number]>;
  }) => AsyncIterable<V2Event>,
  handle: (event: StatusEvent) => void | Promise<void>,
  reportError: (error: unknown) => void,
  accepts: (event: V2Event) => boolean = () => true,
): () => void {
  const controller = new AbortController();
  void (async () => {
    try {
      for await (const event of subscribe({ signal: controller.signal, types: [...statusEventTypes] })) {
        if (controller.signal.aborted) break;
        if (!accepts(event)) continue;
        const status = toLegacyStatusEvent(event);
        if (status) await handle(status);
      }
    } catch (error) {
      if (!controller.signal.aborted) reportError(error);
    }
  })();
  return () => controller.abort();
}

/** Bind the adapter to the actual V2 event domain. */
export function subscribeOpenCodeStatusEvents(
  context: Pick<Plugin.Context, "event" | "location">,
  handle: (event: StatusEvent) => void | Promise<void>,
  reportError: (error: unknown) => void,
): () => void {
  return subscribeStatusEvents(
    (options) => context.event.subscribe(options),
    handle,
    reportError,
    (event) =>
      !!event.location &&
      event.location.directory === context.location.directory &&
      event.location.workspaceID === context.location.workspaceID,
  );
}
import type { Plugin } from "@opencode/plugin";

