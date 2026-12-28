/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { Show, createEffect, createSignal } from "solid-js";
import { RGBA } from "@opentui/core";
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
import { formatContextTotal, getContextPanelHeader, mixColor, renderContextPanel, type ContextView } from "./lib/context-panel-format.js";
import { createContextPanelStore, createRefreshScheduler } from "./lib/context-panel-state.js";
import { classifyContextEvent, loadContextPanel, type ContextPanelData } from "./lib/v2-context-panel.js";
import { parseContextEstimate } from "./lib/v2-context-hook.js";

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
    // "Contexto de sesión": local models only; logic lives in the pure context-* modules.
    const locationRef = () => context.location ?? context.data.location.default();
    const contextPanels = createContextPanelStore<ContextPanelData>((sessionID) => loadContextPanel({
      selection(id) {
        const current = context.ui.model.current();
        if (current) return { providerID: current.providerID, modelID: current.modelID };
        const model = context.data.session.get(id)?.model;
        return model ? { providerID: model.providerID, modelID: model.id } : undefined;
      },
      async providers() {
        if (!context.data.location.provider.list(locationRef())) await context.data.location.provider.sync(locationRef());
        return context.data.location.provider.list(locationRef()) ?? [];
      },
      async models() {
        if (!context.data.location.model.list(locationRef())) await context.data.location.model.sync(locationRef());
        return context.data.location.model.list(locationRef()) ?? [];
      },
      messages: (id) => context.data.session.message.list(id),
      usage: (id) => context.client.experimental.session.contextUsage({ sessionID: id }),
      server: async (id) => parseContextEstimate(await rpc.context({ sessionID: id }, { location: locationRef() })),
    }, sessionID), () => setRevision((value) => value + 1));
    const contextRefresh = createRefreshScheduler(750, (sessionID) => void contextPanels.refresh(sessionID));
    const [contextView, setContextView] = createSignal<ContextView>("cat");
    const [contextCollapsed, setContextCollapsed] = createSignal(false);
    type Color = { r: number; g: number; b: number; a: number };
    const isColor = (value: unknown): value is Color =>
      !!value && typeof value === "object" && ["r", "g", "b", "a"].every((key) => typeof (value as Record<string, unknown>)[key] === "number");
    // Single color, intensity by weight (P5 B): blend from the muted text color to the primary action color.
    const weightColor = (weight: number) => {
      const strong = context.theme?.text?.action?.primary?.base ?? context.theme?.text?.base;
      const muted = context.theme?.text?.muted;
      if (!isColor(strong) || !isColor(muted)) return strong;
      const mixed = mixColor(muted, strong, 0.35 + 0.65 * weight);
      return RGBA.fromValues(mixed.r, mixed.g, mixed.b, mixed.a);
    };
    function ContextPanel(props: { sessionID: string }) {
      createEffect(() => {
        context.ui.model.current();
        contextRefresh.now(props.sessionID);
      });
      const data = () => { revision(); return contextPanels.get(props.sessionID); };
      const error = () => { revision(); return contextPanels.error(props.sessionID); };
      const lines = () => {
        const value = data();
        if (value?.status !== "ready") return [];
        return renderContextPanel(value.breakdown, {
          view: contextView(), collapsed: contextCollapsed(), ...(value.limit ? { limit: value.limit } : {}),
        });
      };
      const header = () => getContextPanelHeader({ view: contextView(), collapsed: contextCollapsed() });
      // Hidden unless the last successful load found a local model; a later error keeps the data and adds a line.
      return <Show when={data()?.status === "ready"}>
        <box gap={0}>
          <box flexDirection="row" justifyContent="space-between">
            <box onMouseUp={() => setContextCollapsed((value) => !value)}>
              <text fg={context.theme?.text?.base} wrapMode="none">{`${header().arrow} ${header().title}`}</text>
            </box>
            <Show when={!contextCollapsed()} fallback={
              <text fg={context.theme?.text?.base} wrapMode="none">{(() => {
                const value = data();
                return value?.status === "ready" ? formatContextTotal(value.breakdown) : "";
              })()}</text>
            }>
              <box flexDirection="row">
                {header().segments.map((segment) => (
                  <box onMouseUp={() => { if (segment.view) setContextView(segment.view); }}>
                    <text fg={segment.active ? context.theme?.text?.action?.primary?.base : context.theme?.text?.muted} wrapMode="none">
                      {segment.text}
                    </text>
                  </box>
                ))}
              </box>
            </Show>
          </box>
          <Show when={error()}>
            <text fg={context.theme?.text?.muted} wrapMode="none">{`  Error: ${error()}`}</text>
          </Show>
          {lines().slice(1).map((line) => (
            <text fg={line.kind === "summary" ? context.theme?.text?.base : weightColor(line.weight)} wrapMode="none">{line.text}</text>
          ))}
        </box>
      </Show>;
    }
    const unregisterContext = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <ContextPanel sessionID={input.sessionID} />,
    });
    const stopContextEvents = context.data.listen(({ details }) => {
      const kind = classifyContextEvent(details.type);
      if (!kind) return;
      const route = context.ui.router.current();
      if (route.type !== "session") return;
      if (details.location && details.location.directory !== locationRef().directory) return;
      if (details.data && typeof details.data === "object" && "sessionID" in details.data && details.data.sessionID !== route.sessionID) return;
      if (kind === "complete") contextRefresh.now(route.sessionID);
      else contextRefresh.request(route.sessionID);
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
      unregisterContext();
      stopContextEvents();
      contextRefresh.dispose();
      contextPanels.dispose();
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
