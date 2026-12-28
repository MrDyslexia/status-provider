/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { Show, createEffect, createSignal } from "solid-js";
import type { TuiPluginApi } from "@opencode-ai/plugin/tui";
import { createReportState } from "./lib/v2-report-state.js";
import {
  createStatusSurfaceState,
  getStatusCompactText,
  getStatusSidebarLines,
  parseStatusSurfaces,
} from "./lib/v2-status-state.js";
import { createV2TuiReadAdapter, getV2SessionTimer } from "./lib/v2-tui-adapter.js";
import { loadTuiHomeCompactStatus } from "./lib/tui-runtime.js";
import { getCompactStatusText } from "./lib/tui-panel-state.js";
import type { CompactStatusState } from "./lib/tui-panel-state.js";
import { reportCommands, StatusProviderRpc } from "./rpc.js";

const panelName = "status-provider.report";

export default Plugin.define({
  id: "status-provider",
  setup(context) {
    const rpc = context.client.rpc(StatusProviderRpc);
    const [revision, setRevision] = createSignal(0);
    const [now, setNow] = createSignal(Date.now());
    const [home, setHome] = createSignal<CompactStatusState>({ status: "loading" });
    let homeRevision = 0;
    let alive = true;
    let homeStarted = false;
    const refreshHome = async () => {
      const current = ++homeRevision;
      try {
        const location = context.location ?? context.data.location.default();
        await context.data.location.provider.sync(location);
        const api = createV2TuiReadAdapter(context);
        const value = await loadTuiHomeCompactStatus({ api: api as unknown as TuiPluginApi });
        if (alive && current === homeRevision) setHome(value);
      } catch {
        // Keep the previous status until the next refresh.
      }
    };
    const requested = new Set<string>();
    // Surfaces are computed by the server, which can read the V2 integration connection
    // (auth.json alone does not hold V2 credentials).
    const status = createStatusSurfaceState(async (sessionID) => parseStatusSurfaces(
      await rpc.status({ sessionID }, { location: context.location ?? context.data.location.default() }),
    ), () => setRevision((value) => value + 1));
    const ensureStatus = (sessionID: string) => {
      if (requested.has(sessionID)) return;
      requested.add(sessionID);
      void status.refresh(sessionID);
    };
    function Sidebar(props: { sessionID: string }) {
      createEffect(() => ensureStatus(props.sessionID));
      return <Show when={(() => { revision(); return status.get(props.sessionID)?.sidebar.status !== "disabled"; })()}>
        <text>{(() => {
          revision();
          const timer = status.get(props.sessionID)?.showSessionTimer
            ? getV2SessionTimer(createV2TuiReadAdapter(context), props.sessionID, now()) : "";
          return timer ? `Status  ${timer}` : "Status";
        })()}</text>
        <text>{(() => {
          revision();
          return getStatusSidebarLines(status.get(props.sessionID), status.error(props.sessionID)).join("\n");
        })()}</text>
      </Show>;
    }
    function Compact(props: { sessionID: string }) {
      createEffect(() => ensureStatus(props.sessionID));
      return <text>{(() => {
        revision();
        const surfaces = status.get(props.sessionID);
        const text = getStatusCompactText(surfaces, status.error(props.sessionID));
        const timer = surfaces?.showSessionTimer
          ? getV2SessionTimer(createV2TuiReadAdapter(context), props.sessionID, now()) : "";
        return timer && text ? `${timer} · ${text}` : timer || text;
      })()}</text>;
    }
    const unregisterSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <Sidebar sessionID={input.sessionID} />,
    });
    const unregisterCompact = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <Show when={input.sessionID}>{(sessionID: () => string) => <Compact sessionID={sessionID()} />}</Show>,
    });
    const unregisterHome = context.ui.slot({
      append: "home.footer.status",
      render: () => {
        createEffect(() => {
          if (!homeStarted) {
            homeStarted = true;
            void refreshHome();
          }
        });
        return <text>{getCompactStatusText(home())}</text>;
      },
    });
    const refreshCurrent = () => {
      const route = context.ui.router.current();
      if (route.type === "session") void status.refresh(route.sessionID);
      else if (route.type === "home") void refreshHome();
    };
    const stopStatusEvents = context.data.listen(({ details }) => {
      const route = context.ui.router.current();
      if (route.type !== "session" || !details.location) return;
      const location = context.location ?? context.data.location.default();
      if (details.location.directory !== location.directory) return;
      if (!["session.idle", "session.compaction.ended", "session.model.selected", "provider.updated", "integration.updated"].includes(details.type)) return;
      if ("sessionID" in details.data && details.data.sessionID !== route.sessionID) return;
      refreshCurrent();
    });
    const timer = setInterval(refreshCurrent, 60_000);
    timer.unref?.();
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    clock.unref?.();
    const reports = createReportState(
      async (sessionID, command, args) => {
        const result = await rpc.report(
          { sessionID, command, arguments: args },
          { location: context.location ?? context.data.location.default() },
        );
        if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string") {
          throw new Error("Invalid report response");
        }
        return result.text;
      },
      () => setRevision((value) => value + 1),
    );
    const unsubscribeToast = rpc.events.on("toast", (event) => {
      const location = context.location ?? context.data.location.default();
      const route = context.ui.router.current();
      const data = event.data;
      if (
        event.location.directory !== location.directory ||
        data.workspaceID !== location.workspaceID ||
        route.type !== "session" ||
        data.sessionID !== route.sessionID ||
        typeof data.message !== "string" ||
        !["info", "success", "warning", "error"].includes(String(data.variant))
      ) return;
      context.ui.toast.show({
        message: data.message,
        variant: data.variant as "info" | "success" | "warning" | "error",
        ...(typeof data.duration === "number" ? { duration: data.duration } : {}),
      });
    });
    const unregister = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === panelName}>
          <scrollbox>
            <text>{(() => {
              revision();
              const report = reports.get(panel.sessionID);
              if (!report || report.status === "loading") return "Loading report...";
              return report.status === "error" ? `Report unavailable: ${report.message}` : report.text;
            })()}</text>
          </scrollbox>
        </Show>
      ),
    });
    context.keymap.layer(() => ({
      mode: "global",
      commands: [...reportCommands.map((command) => ({
        id: `status-provider.${command}`,
        title: `Show ${command} report`,
        group: "Status Provider",
        palette: true as const,
        slash: { name: command, arguments: true as const },
        async run(input?: string) {
          const route = context.ui.router.current();
          if (route.type !== "session") {
            context.ui.toast.show({ variant: "warning", message: "Open a session before requesting a report." });
            return;
          }
          if (!context.ui.panel.open(panelName)) {
            context.ui.toast.show({ variant: "error", message: "Unable to open the report panel." });
            return;
          }
          await reports.load(route.sessionID, command, input ?? "");
        },
      })), {
        id: "status-provider.toast",
        title: "Show provider status toast",
        group: "Status Provider",
        palette: true as const,
        slash: { name: "status-provider-toast" },
        async run() {
          const route = context.ui.router.current();
          if (route.type !== "session") {
            context.ui.toast.show({ variant: "warning", message: "Open a session before requesting status." });
            return;
          }
          try {
            await rpc.toast(
              { sessionID: route.sessionID },
              { location: context.location ?? context.data.location.default() },
            );
          } catch {
            context.ui.toast.show({ variant: "error", message: "Unable to request provider status." });
          }
        },
      }],
    }));
    return () => {
      unregister();
      unregisterSidebar();
      unregisterCompact();
      unregisterHome();
      stopStatusEvents();
      clearInterval(timer);
      clearInterval(clock);
      alive = false;
      status.dispose();
      unsubscribeToast();
      reports.dispose();
    };
  },
});
