/**
 * Status refresh triggers for the V2 TUI (V1 tui.tsx parity).
 *
 * V1 refreshed the status surfaces 150 and 600 ms after `message.updated`,
 * `message.removed`, `session.updated` and `tui.session.select`, and retried
 * 500/1500/4000 ms after mount because session state hydrates asynchronously.
 * V2 has no such events; these are their V2 `context.data.listen` equivalents.
 */
export const STATUS_EVENT_REFRESH_DELAYS_MS = [150, 600] as const;
export const STATUS_MOUNT_RECOVERY_DELAYS_MS = [500, 1_500, 4_000] as const;

export type StatusRefreshMode = "immediate" | "debounced";

/** Already-wired V2 triggers that refresh at once. */
const IMMEDIATE_EVENTS = new Set([
  "session.idle", "session.compaction.ended", "session.model.selected", "provider.updated", "integration.updated",
]);

/** V2 equivalents of the V1 events; streaming deltas are left out on purpose. */
const DEBOUNCED_EVENTS = new Set([
  // message.updated: a new user message, a finished step and its recorded usage.
  "session.execution.started", "session.synthetic", "session.step.ended", "session.usage.recorded",
  // message.removed: reverting messages.
  "session.revert.committed", "session.revert.cleared",
  // session.updated: session-level changes that affect the shown provider or state.
  "session.agent.selected", "session.metadata.updated", "session.execution.failed", "session.execution.interrupted",
  // tui.session.select
  "session.viewed",
]);

export function classifyStatusRefreshEvent(type: string): StatusRefreshMode | undefined {
  if (IMMEDIATE_EVENTS.has(type)) return "immediate";
  if (DEBOUNCED_EVENTS.has(type)) return "debounced";
  return undefined;
}

export type StatusRefreshTarget = {
  key: string;
  kind: "session" | "home";
  mode: StatusRefreshMode;
};

type RouteLike = { readonly type: string; readonly sessionID?: string };
type EventLike = { type: string; location?: { directory: string }; data?: unknown };

export const HOME_STATUS_KEY = "home";

/**
 * Scope an event to what is on screen: the open session (events of other sessions
 * are dropped) or the home line (any session of the location, as V1 did).
 * Events without a location or from another directory are ignored.
 */
export function routeStatusRefreshEvent(
  event: EventLike,
  route: RouteLike,
  directory: string,
): StatusRefreshTarget | undefined {
  if (!event.location || event.location.directory !== directory) return undefined;
  const mode = classifyStatusRefreshEvent(event.type);
  if (!mode) return undefined;
  if (route.type === "home") return { key: HOME_STATUS_KEY, kind: "home", mode };
  if (route.type !== "session" || !route.sessionID) return undefined;
  const data = event.data;
  if (data && typeof data === "object" && "sessionID" in data && (data as { sessionID?: unknown }).sessionID !== route.sessionID) {
    return undefined;
  }
  return { key: route.sessionID, kind: "session", mode };
}

type Timers = {
  set: (callback: () => void, delay: number) => unknown;
  clear: (handle: unknown) => void;
};

const defaultTimers: Timers = {
  set: (callback, delay) => {
    const handle = setTimeout(callback, delay);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Debounced refresh scheduling per key: each delay slot restarts on a new trigger,
 * so a burst of events yields one refresh per slot after the burst.
 */
export function createStatusRefreshController(refresh: (key: string) => void, timers: Timers = defaultTimers) {
  const pending = new Map<string, unknown>();
  const seen = new Set<string>();
  let shown: string | undefined;
  let disposed = false;

  const schedule = (key: string, delays: readonly number[]) => {
    if (disposed) return;
    for (const delay of delays) {
      const slot = `${delay}\u0000${key}`;
      const previous = pending.get(slot);
      if (previous !== undefined) timers.clear(previous);
      pending.set(slot, timers.set(() => {
        pending.delete(slot);
        if (!disposed) refresh(key);
      }, delay));
    }
  };

  return {
    /**
     * A surface shows `sessionID`. First time: load now and retry after mount.
     * Coming back to a known session: refresh like V1 `tui.session.select`.
     */
    show(sessionID: string): void {
      if (disposed || shown === sessionID) return;
      shown = sessionID;
      if (!seen.has(sessionID)) {
        seen.add(sessionID);
        refresh(sessionID);
        schedule(sessionID, STATUS_MOUNT_RECOVERY_DELAYS_MS);
        return;
      }
      schedule(sessionID, STATUS_EVENT_REFRESH_DELAYS_MS);
    },
    event(target: { key: string; mode: StatusRefreshMode }): void {
      if (disposed) return;
      if (target.mode === "immediate") refresh(target.key);
      else schedule(target.key, STATUS_EVENT_REFRESH_DELAYS_MS);
    },
    dispose(): void {
      disposed = true;
      for (const handle of pending.values()) timers.clear(handle);
      pending.clear();
    },
  };
}
