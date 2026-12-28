/**
 * Hybrid context estimate for the "Contexto de sesión" panel.
 *
 * Token counts per category are approximated with a deterministic rule — one token per four
 * characters, rounded up per piece of text (`estimateTokens`) — and then calibrated: every
 * category is scaled so the categories add up exactly to the real context total reported by
 * OpenCode (context usage window, else the last assistant message's input + cache read + cache
 * write). The split is an estimate; only the total is real.
 */

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const SKILLS_BLOCK = /<available_skills>[\s\S]*?<\/available_skills>/g;

/** Split text into the `<available_skills>` listing and everything else. */
function splitSkills(text: string): { rest: string; skills: string } {
  const skills = text.match(SKILLS_BLOCK)?.join("") ?? "";
  return { rest: skills ? text.replace(SKILLS_BLOCK, "") : text, skills };
}

export interface ToolEstimate {
  readonly name: string;
  readonly tokens: number;
}

/** Server-side estimate of what the TUI cannot see: system prompt, skills listing, tool definitions. */
export interface ServerContextEstimate {
  readonly system: number;
  readonly skills: number;
  readonly tools: readonly ToolEstimate[];
}

export interface RequestContextInput {
  readonly system: ReadonlyArray<{ readonly text: string }>;
  readonly tools: Readonly<Record<string, { readonly description: string; readonly input: unknown }>>;
}

/**
 * Estimate the outgoing request (V2 `session.hook("context")` input). The skills listing is
 * detected by its `<available_skills>` block wherever OpenCode places it (system or tool text);
 * the input is only read.
 */
export function estimateRequestContext(input: RequestContextInput): ServerContextEstimate {
  let system = 0;
  let skills = 0;
  for (const part of input.system) {
    const split = splitSkills(part.text);
    system += estimateTokens(split.rest);
    skills += estimateTokens(split.skills);
  }
  const tools: ToolEstimate[] = [];
  for (const [name, definition] of Object.entries(input.tools)) {
    const split = splitSkills(definition.description ?? "");
    skills += estimateTokens(split.skills);
    tools.push({ name, tokens: estimateTokens(`${name}${split.rest}${JSON.stringify(definition.input ?? {})}`) });
  }
  tools.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return { system, skills, tools };
}

export interface TranscriptEstimate {
  readonly user: number;
  readonly responses: number;
  readonly system: number;
  readonly skills: number;
  /** Tool results per tool name. */
  readonly results: Readonly<Record<string, number>>;
}

type Loose = Record<string, unknown>;
const record = (value: unknown): Loose | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Loose : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : "");

function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.map((item) => {
    const part = record(item);
    if (!part) return "";
    return part.type === "text" ? str(part.text) : str(part.name) || str(part.uri);
  }).join("");
}

/**
 * Estimate the V2 session transcript (`data.session.message.list`). Only messages after the last
 * completed compaction count, and its summary counts as a response. User and synthetic messages →
 * user; assistant text, reasoning and tool inputs → responses; tool outputs → results per tool;
 * shell messages → results of `shell`; skill messages → skills; system notices → system.
 */
export function estimateTranscript(messages: readonly unknown[]): TranscriptEstimate {
  let start = 0;
  messages.forEach((message, index) => {
    const value = record(message);
    if (value?.type === "compaction" && value.status === "completed") start = index;
  });
  let user = 0;
  let responses = 0;
  let system = 0;
  let skills = 0;
  const results: Record<string, number> = {};
  const addResult = (name: string, tokens: number) => {
    results[name] = (results[name] ?? 0) + tokens;
  };
  for (const message of messages.slice(start)) {
    const value = record(message);
    if (!value) continue;
    switch (value.type) {
      case "user":
      case "synthetic":
        user += estimateTokens(str(value.text));
        break;
      case "system":
        system += estimateTokens(str(value.text));
        break;
      case "skill":
        skills += estimateTokens(str(value.text));
        break;
      case "compaction":
        if (value.status === "completed") responses += estimateTokens(str(value.summary));
        break;
      case "shell":
        addResult("shell", estimateTokens(`${str(value.command)}${str(record(value.output)?.output)}`));
        break;
      case "assistant":
        for (const item of Array.isArray(value.content) ? value.content : []) {
          const part = record(item);
          if (!part) continue;
          if (part.type === "text" || part.type === "reasoning") {
            responses += estimateTokens(str(part.text));
          } else if (part.type === "tool") {
            const state = record(part.state) ?? {};
            const input = typeof state.input === "string" ? state.input : JSON.stringify(state.input ?? {});
            responses += estimateTokens(input);
            const output = `${toolContentText(state.content)}${str(record(state.error)?.message)}`;
            if (state.status === "completed" || state.status === "error") addResult(str(part.name) || "tool", estimateTokens(output));
          }
        }
        break;
    }
  }
  return { user, responses, system, skills, results };
}

export interface ContextUsageLike {
  readonly window?: { readonly measured?: number; readonly limit?: number };
}

/** Real context total and window: host context usage first, else the last assistant usage. */
export function resolveRealContextTotal(input: {
  usage?: ContextUsageLike;
  messages: readonly unknown[];
  modelLimit?: number;
}): { total?: number; limit?: number } {
  const measured = input.usage?.window?.measured;
  const windowLimit = input.usage?.window?.limit;
  const limit = typeof windowLimit === "number" && windowLimit > 0 ? windowLimit : input.modelLimit;
  const withLimit = limit && limit > 0 ? { limit } : {};
  if (typeof measured === "number" && measured > 0) return { total: measured, ...withLimit };
  for (let index = input.messages.length - 1; index >= 0; index--) {
    const value = record(input.messages[index]);
    if (value?.type !== "assistant") continue;
    const tokens = record(value.tokens);
    if (!tokens) continue;
    const cache = record(tokens.cache) ?? {};
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const total = num(tokens.input) + num(cache.read) + num(cache.write);
    if (total > 0) return { total, ...withLimit };
  }
  return withLimit;
}

/** Integers proportional to `values` that add up exactly to `total` (largest remainder, ties by order). */
export function apportion(values: readonly number[], total: number): number[] {
  const sum = values.reduce((acc, value) => acc + value, 0);
  if (sum <= 0 || total <= 0) return values.map(() => 0);
  const exact = values.map((value) => (value * total) / sum);
  const result = exact.map(Math.floor);
  let remaining = total - result.reduce((acc, value) => acc + value, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (const { index } of order) {
    if (remaining <= 0) break;
    result[index]! += 1;
    remaining -= 1;
  }
  return result;
}

export type ContextCategoryID = "system" | "tools" | "skills" | "user" | "responses" | "results";

export interface ContextBreakdown {
  readonly categories: ReadonlyArray<{ readonly id: ContextCategoryID; readonly label: string; readonly tokens: number }>;
  readonly tools: ReadonlyArray<{ readonly name: string; readonly definition: number; readonly results: number }>;
  /** Sum of the categories: the real total when calibrated, else the raw estimate. */
  readonly total: number;
  /** Real context total (calibration target); absent when only estimates exist. */
  readonly realTotal?: number;
}

const LABELS: Record<ContextCategoryID, string> = {
  system: "System prompt",
  tools: "Tools / MCPs",
  skills: "Skills",
  user: "Mensajes usuario",
  responses: "Respuestas",
  results: "Resultados tool",
};

/** Combine server and transcript estimates and calibrate them to the real total when known. */
export function buildContextBreakdown(input: {
  server?: ServerContextEstimate;
  transcript: TranscriptEstimate;
  realTotal?: number;
}): ContextBreakdown {
  const { server, transcript } = input;
  const definitions = server?.tools ?? [];
  const resultNames = Object.keys(transcript.results);
  // Leaves: system, skills, user, responses, one per tool definition and one per tool result.
  const raw = [
    (server?.system ?? 0) + transcript.system,
    (server?.skills ?? 0) + transcript.skills,
    transcript.user,
    transcript.responses,
    ...definitions.map((tool) => tool.tokens),
    ...resultNames.map((name) => transcript.results[name] ?? 0),
  ];
  const rawSum = raw.reduce((acc, value) => acc + value, 0);
  const calibrate = typeof input.realTotal === "number" && input.realTotal > 0 && rawSum > 0;
  const leaves = calibrate ? apportion(raw, input.realTotal!) : raw;
  const [system, skills, user, responses] = leaves as [number, number, number, number];
  const definitionTokens = leaves.slice(4, 4 + definitions.length);
  const resultTokens = leaves.slice(4 + definitions.length);
  const tools = new Map<string, { name: string; definition: number; results: number }>();
  const tool = (name: string) => {
    let entry = tools.get(name);
    if (!entry) tools.set(name, entry = { name, definition: 0, results: 0 });
    return entry;
  };
  definitions.forEach((item, index) => { tool(item.name).definition += definitionTokens[index] ?? 0; });
  resultNames.forEach((name, index) => { tool(name).results += resultTokens[index] ?? 0; });
  const sum = (values: readonly number[]) => values.reduce((acc, value) => acc + value, 0);
  const values: Record<ContextCategoryID, number> = {
    system, tools: sum(definitionTokens), skills, user, responses, results: sum(resultTokens),
  };
  const categories = (Object.keys(LABELS) as ContextCategoryID[]).map((id) => ({ id, label: LABELS[id], tokens: values[id] }));
  return {
    categories,
    tools: [...tools.values()],
    total: sum(leaves),
    ...(typeof input.realTotal === "number" && input.realTotal > 0 ? { realTotal: input.realTotal } : {}),
  };
}
