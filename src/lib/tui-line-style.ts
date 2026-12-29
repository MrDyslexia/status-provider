import type { TuiPluginApi } from "@opencode-ai/plugin/tui";

import { SESSION_TOKEN_SECTION_HEADING } from "./session-tokens-format.js";

/** Sidebar body tone: the (possibly width-clamped) session-token heading is normal text, the rest muted. */
export function getSidebarBodyLineTone(line: string): "text" | "muted" {
  return line.length > 0 && SESSION_TOKEN_SECTION_HEADING.startsWith(line) ? "text" : "muted";
}

export function getSidebarBodyLineColor(
  line: string,
  theme: Pick<TuiPluginApi["theme"]["current"], "text" | "textMuted">,
): TuiPluginApi["theme"]["current"]["text"] | TuiPluginApi["theme"]["current"]["textMuted"] {
  return getSidebarBodyLineTone(line) === "text" ? theme.text : theme.textMuted;
}
