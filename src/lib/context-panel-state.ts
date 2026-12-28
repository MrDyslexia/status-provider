import { sanitizeSingleLineDisplayText } from "./display-sanitize.js";

const MAX_ERROR_LENGTH = 120;

/**
 * Live refresh for the context panel: streaming events call `request`, which runs at most once per
 * `delayMs` (the first event of a burst arms the timer; later ones join it), so the panel keeps
 * moving while a response streams. `now` runs immediately for completed responses.
 */
export function createRefreshScheduler(delayMs: number, run: (sessionID: string) => void) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let disposed = false;
  const cancel = (sessionID: string) => {
    const timer = timers.get(sessionID);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(sessionID);
  };
  return {
    request(sessionID: string): void {
      if (disposed || timers.has(sessionID)) return;
      const timer = setTimeout(() => {
        timers.delete(sessionID);
        if (!disposed) run(sessionID);
      }, delayMs);
      (timer as { unref?: () => void }).unref?.();
      timers.set(sessionID, timer);
    },
    now(sessionID: string): void {
      if (disposed) return;
      cancel(sessionID);
      run(sessionID);
    },
    dispose(): void {
      disposed = true;
      for (const sessionID of [...timers.keys()]) cancel(sessionID);
    },
  };
}

function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const text = sanitizeSingleLineDisplayText(raw) || "Unknown error";
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;
}

/** Latest panel data per session; stale loads are dropped and errors kept until the next success. */
export function createContextPanelStore<T>(load: (sessionID: string) => Promise<T>, changed: () => void) {
  const values = new Map<string, T>();
  const errors = new Map<string, string>();
  const revisions = new Map<string, number>();
  let disposed = false;
  return {
    get: (sessionID: string) => values.get(sessionID),
    error: (sessionID: string) => errors.get(sessionID),
    async refresh(sessionID: string): Promise<void> {
      if (disposed) return;
      const revision = (revisions.get(sessionID) ?? 0) + 1;
      revisions.set(sessionID, revision);
      try {
        const value = await load(sessionID);
        if (disposed || revisions.get(sessionID) !== revision) return;
        values.set(sessionID, value);
        errors.delete(sessionID);
      } catch (error) {
        if (disposed || revisions.get(sessionID) !== revision) return;
        errors.set(sessionID, describeError(error));
      }
      changed();
    },
    dispose(): void {
      disposed = true;
      values.clear();
      errors.clear();
      revisions.clear();
    },
  };
}
