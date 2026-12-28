import type { TuiSessionStatusSurfaces } from "./tui-runtime.js";
import { getCompactStatusText, getSidebarPanelLines } from "./tui-panel-state.js";
import { sanitizeSingleLineDisplayText } from "./display-sanitize.js";

const MAX_ERROR_LENGTH = 120;
const SURFACE_STATUSES = ["loading", "disabled", "ready"];

function describeError(error: unknown): string {
  const raw = error instanceof Error
    ? error.message
    : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : String(error);
  const text = sanitizeSingleLineDisplayText(raw) || "Unknown error";
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text;
}

/** Validate a `status` RPC response before it reaches the UI. */
export function parseStatusSurfaces(value: unknown): TuiSessionStatusSurfaces {
  const invalid = () => new Error("Invalid status response");
  if (!value || typeof value !== "object") throw invalid();
  const { sidebar, compact, showSessionTimer } = value as Record<string, unknown>;
  if (typeof showSessionTimer !== "boolean") throw invalid();
  if (!sidebar || typeof sidebar !== "object" || !compact || typeof compact !== "object") throw invalid();
  const side = sidebar as Record<string, unknown>;
  const comp = compact as Record<string, unknown>;
  if (
    !SURFACE_STATUSES.includes(String(side.status)) ||
    !Array.isArray(side.lines) || side.lines.some((line) => typeof line !== "string") ||
    !SURFACE_STATUSES.includes(String(comp.status)) ||
    (comp.text !== undefined && typeof comp.text !== "string") ||
    (comp.status === "ready" && typeof comp.text !== "string")
  ) throw invalid();
  return {
    sidebar: { status: side.status as TuiSessionStatusSurfaces["sidebar"]["status"], lines: side.lines as string[] },
    compact: comp as TuiSessionStatusSurfaces["compact"],
    showSessionTimer,
  };
}

/** Sidebar lines: a short error line wins over stale or missing surfaces. */
export function getStatusSidebarLines(value: TuiSessionStatusSurfaces | undefined, error: string | undefined): string[] {
  if (error) return [`Error: ${error}`];
  return getSidebarPanelLines(value?.sidebar ?? { status: "loading", lines: [] });
}

/** Compact text: shows the error unless the compact surface is known to be disabled. */
export function getStatusCompactText(value: TuiSessionStatusSurfaces | undefined, error: string | undefined): string {
  if (error && value?.compact.status !== "disabled") return `Error: ${error}`;
  return getCompactStatusText(value?.compact ?? { status: "loading" });
}

/** Hold the latest per-session status surfaces without applying stale results. */
export function createStatusSurfaceState(
  load: (sessionID: string) => Promise<TuiSessionStatusSurfaces>,
  changed: () => void,
) {
  const values = new Map<string, TuiSessionStatusSurfaces>();
  const errors = new Map<string, string>();
  const revisions = new Map<string, number>();
  let disposed = false;

  return {
    get: (sessionID: string) => values.get(sessionID),
    /** Last load error for the session, cleared by the next successful load. */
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
