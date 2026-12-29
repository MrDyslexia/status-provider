/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { Show, createEffect, createSignal } from "solid-js";
import { RGBA } from "@opentui/core";
import { createReportState } from "./lib/v2-report-state.js";
import {
  createStatusSurfaceState,
  getHomeCompactText,
  getStatusCompactText,
  getStatusSidebarView,
  parseCompactStatus,
  parseStatusSurfaces,
} from "./lib/v2-status-state.js";
import { createV2TuiReadAdapter, getV2SessionTimer } from "./lib/v2-tui-adapter.js";
import type { TuiSurfaceRegistration } from "./lib/tui-runtime.js";
import type { CompactStatusState } from "./lib/tui-panel-state.js";
import { resolveV2SurfaceRegistration } from "./lib/v2-tui-registration.js";
import { HOME_STATUS_KEY, createStatusRefreshController, routeStatusRefreshEvent } from "./lib/v2-status-refresh.js";
import { reportCommands, StatusProviderRpc } from "./rpc.js";
import { formatContextTotal, getContextPanelHeader, mixColor, renderContextPanel, type ContextView } from "./lib/context-panel-format.js";
import { createContextPanelStore, createRefreshScheduler } from "./lib/context-panel-state.js";
import { classifyContextEvent, loadContextPanel, type ContextPanelData } from "./lib/v2-context-panel.js";
import { parseContextEstimate } from "./lib/v2-context-hook.js";

const panelName = "status-provider.report";

export default Plugin.define({
  id: "status-provider",
  async setup(context) {
    const rpc = context.client.rpc(StatusProviderRpc);
    // Surfaces are decided once at setup from the status-provider config, as V1 did; if the
    // config cannot be read, V1 registered the sidebar only.
    let surfaces: TuiSurfaceRegistration | undefined;
    try {
      surfaces = await resolveV2SurfaceRegistration(context);
    } catch {
      surfaces = undefined;
    }
    const showSidebar = surfaces ? surfaces.sidebar.enabled : true;
    const showPrompt = surfaces?.compact.sessionPrompt ?? false;
    const showHome = surfaces?.compact.homeBottom ?? false;
    const [revision, setRevision] = createSignal(0);
    const [now, setNow] = createSignal(Date.now());
    const changed = () => setRevision((value) => value + 1);
    let homeStarted = false;
    // Surfaces are computed by the server, which can read the V2 integration connection
    // (auth.json alone does not hold V2 credentials).
    const status = createStatusSurfaceState(async (sessionID) => parseStatusSurfaces(
      await rpc.status({ sessionID }, { location: context.location ?? context.data.location.default() }),
    ), changed);
    const home = createStatusSurfaceState<CompactStatusState>(async () => parseCompactStatus(
      await rpc.home({}, { location: context.location ?? context.data.location.default() }),
    ), changed);
    const load = (key: string) => {
      if (key === HOME_STATUS_KEY) {
        if (showHome) void home.refresh(HOME_STATUS_KEY);
      } else if (showSidebar || showPrompt) void status.refresh(key);
    };
    // Mount retries, session re-selection and debounced event refreshes (V1 tui.tsx parity).
    const refresh = createStatusRefreshController(load);
    const tone = (value: "text" | "muted") => value === "text" ? context.theme?.text?.base : context.theme?.text?.muted;
    function Sidebar(props: { sessionID: string }) {
      createEffect(() => refresh.show(props.sessionID));
      const view = () => {
        revision();
        const surfaces = status.get(props.sessionID);
        const timer = surfaces?.showSessionTimer
          ? getV2SessionTimer(createV2TuiReadAdapter(context), props.sessionID, now()) : "";
        return getStatusSidebarView(surfaces, status.error(props.sessionID), timer);
      };
      return <Show when={view().visible}>
        <box gap={0}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={tone("text")}><b>{view().title}</b></text>
            <Show when={view().timer !== ""}>
              <text fg={tone("muted")} wrapMode="none">{view().timer}</text>
            </Show>
          </box>
          <box gap={0}>
            {view().lines.map((line) => <text fg={tone(line.tone)} wrapMode="none">{line.text}</text>)}
          </box>
        </box>
      </Show>;
    }
    function Compact(props: { sessionID: string }) {
      createEffect(() => refresh.show(props.sessionID));
      return <text>{(() => {
        revision();
        const surfaces = status.get(props.sessionID);
        const text = getStatusCompactText(surfaces, status.error(props.sessionID));
        const timer = surfaces?.showSessionTimer
          ? getV2SessionTimer(createV2TuiReadAdapter(context), props.sessionID, now()) : "";
        return timer && text ? `${timer} · ${text}` : timer || text;
      })()}</text>;
    }
    const unregisterSidebar = showSidebar
      ? context.ui.slot({
        append: "sidebar.content",
        render: (input) => <Sidebar sessionID={input.sessionID} />,
      })
      : undefined;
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
    const unregisterCompact = showPrompt
      ? context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => <Show when={input.sessionID}>{(sessionID: () => string) => <Compact sessionID={sessionID()} />}</Show>,
      })
      : undefined;
    const unregisterHome = showHome
      ? context.ui.slot({
        append: "home.footer.status",
        render: () => {
          createEffect(() => {
            if (!homeStarted) {
              homeStarted = true;
              load(HOME_STATUS_KEY);
            }
          });
          return <text>{(() => {
            revision();
            return getHomeCompactText(home.get(HOME_STATUS_KEY), home.error(HOME_STATUS_KEY));
          })()}</text>;
        },
      })
      : undefined;
    const refreshCurrent = () => {
      const route = context.ui.router.current();
      if (route.type === "session") load(route.sessionID);
      else if (route.type === "home") load(HOME_STATUS_KEY);
    };
    const stopStatusEvents = context.data.listen(({ details }) => {
      const target = routeStatusRefreshEvent(
        details, context.ui.router.current(), (context.location ?? context.data.location.default()).directory,
      );
      if (target) refresh.event(target);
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
    // `status_provider_info` tool output: private panel of that session (V1 showed it in the transcript).
    const unsubscribeReport = rpc.events.on("report", (event) => {
      const location = context.location ?? context.data.location.default();
      const data = event.data;
      if (
        event.location.directory !== location.directory ||
        data.workspaceID !== location.workspaceID ||
        typeof data.sessionID !== "string" ||
        typeof data.text !== "string"
      ) return;
      reports.show(data.sessionID, data.text);
      const route = context.ui.router.current();
      if (route.type === "session" && route.sessionID === data.sessionID) context.ui.panel.open(panelName);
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
      unregisterSidebar?.();
      unregisterContext();
      stopContextEvents();
      contextRefresh.dispose();
      contextPanels.dispose();
      unregisterCompact?.();
      unregisterHome?.();
      stopStatusEvents();
      refresh.dispose();
      clearInterval(timer);
      clearInterval(clock);
      status.dispose();
      home.dispose();
      unsubscribeToast();
      unsubscribeReport();
      reports.dispose();
    };
  },
});
