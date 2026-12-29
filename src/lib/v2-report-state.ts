type ReportState =
  | { status: "loading" }
  | { status: "ready"; text: string }
  | { status: "error"; message: string };

/** Keep report results local to the client and isolated per session. */
export function createReportState(
  fetch: (sessionID: string, command: string, args: string) => Promise<string>,
  changed: () => void,
) {
  const reports = new Map<string, ReportState>();
  const revisions = new Map<string, number>();
  let disposed = false;

  return {
    get(sessionID: string): ReportState | undefined {
      return reports.get(sessionID);
    },
    async load(sessionID: string, command: string, args: string): Promise<void> {
      if (disposed) return;
      const revision = (revisions.get(sessionID) ?? 0) + 1;
      revisions.set(sessionID, revision);
      reports.set(sessionID, { status: "loading" });
      changed();
      try {
        const text = await fetch(sessionID, command, args);
        if (disposed || revisions.get(sessionID) !== revision) return;
        reports.set(sessionID, { status: "ready", text });
      } catch (error) {
        if (disposed || revisions.get(sessionID) !== revision) return;
        reports.set(sessionID, {
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      changed();
    },
    /** Show a report pushed by the server (e.g. the `status_provider_info` tool); supersedes a pending load. */
    show(sessionID: string, text: string): void {
      if (disposed) return;
      revisions.set(sessionID, (revisions.get(sessionID) ?? 0) + 1);
      reports.set(sessionID, { status: "ready", text });
      changed();
    },
    dispose(): void {
      disposed = true;
      reports.clear();
      revisions.clear();
    },
  };
}
