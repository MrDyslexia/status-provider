# status-provider

```text
   ┌──────────────────────────────────────┐
   │            status-provider            │
   │   quota gauges for your AI providers  │
   └──────────────────────────────────────┘
        Copilot   [██████████    ]  72%
        OpenAI    [███████       ]  54%
        Google    [███           ]  23%
             — right inside OpenCode —
```

OpenCode plugin and CLI that shows how much quota/usage you have left across
**18 AI providers** — without leaving the terminal.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

> [!IMPORTANT]
> **This branch (`main`) targets OpenCode V2** (tested with **2.6.7**).
>
> - **OpenCode v1 users:** use the [`status-provider-v1`](https://github.com/MrDyslexia/status-provider/tree/status-provider-v1)
>   branch or the `0.3.x` releases on npm.
> - **V2 is not on npm yet.** The `status-provider` package on npm is still the
>   V1 line. Until a V2 release is published, install V2 from a local clone
>   ([Install from a local clone](#install-from-a-local-clone-works-today)).

## Table of contents

- [What it does](#what-it-does)
- [Installation](#installation)
- [Inside OpenCode](#inside-opencode)
- [Authentication on V2](#authentication-on-v2)
- [Supported providers](#supported-providers)
- [Provider quick setup](#provider-quick-setup)
- [CLI reference](#cli-reference)
- [Configuration](#configuration)
- [Display variants](#display-variants)
- [Known V2 limitations](#known-v2-limitations)
- [Development](#development)
- [Contributing](#contributing)
- [Status & lineage](#status--lineage)
- [License](#license)

## What it does

If you use OpenCode with several AI providers, you usually find out you are
out of quota when a request fails. Each provider resets its limits on its own
schedule, and checking each dashboard breaks your flow.

`status-provider` reads usage/quota data for the providers you have
configured and shows it inside OpenCode:

| Surface | What you get |
|---|---|
| **Sidebar status panel** | Always-visible quota rows for the current session (`tuiSidebarPanel.enabled`, on by default). |
| **Prompt and home lines** | Opt-in one-line status beside the prompt and on the home screen (`tuiCompactStatus`, off by default). |
| **Session context panel** | For local models only: how much of the context window the session uses, split by category or by tool. |
| **Toasts** | A status popup after the session goes idle, after compaction, or after a `question` tool call. |
| **Private report panel** | `/status-provider`, `/tokens_*` and other reports, shown in a TUI panel. Reports are **never sent to the model**. |
| **Model tool** | `status_provider_info`: the model can request diagnostics; the report opens in the private panel and the tool returns an empty result to the model. |
| **CLI** | `status-provider init`, `show`, `config`, `update` from your terminal. |

Status is computed **locally and deterministically** from data OpenCode and
your providers already expose. No LLM call is used to compute it.

## Installation

### Requirements

- OpenCode **V2** (`opencode --version` → `2.6.7` is the tested version).
- For a local clone: [Bun](https://bun.sh) `1.3.4` (the repo's `packageManager`).
- The CLI runs on Node.js `>=18`.

### Install from a local clone (works today)

1. Clone and build:

   ```bash
   git clone https://github.com/MrDyslexia/status-provider.git
   cd status-provider
   bun install
   bun run build
   ```

2. Add the **absolute path** of the clone to `plugins` in your global
   `opencode.json` or `opencode.jsonc`:

   ```jsonc
   {
     "plugins": ["/absolute/path/to/status-provider"]
   }
   ```

   One entry loads both parts: OpenCode reads the package `exports`
   (`./server` → `dist/server-v2.js`, `./tui` → `dist/tui-v2.js`).
   You do **not** need a `tui.json` or `cli.json` entry.

3. Restart OpenCode's background service so it picks up the new config:

   ```bash
   opencode service restart
   ```

4. Open a session. The sidebar shows a **Status** heading with your provider
   rows.

Run `bun run build` again after every `git pull`; OpenCode loads the built
`dist/` files.

### Install from npm (after the V2 release)

Once a V2 version is published, register it with OpenCode's own command:

```bash
opencode plugin add status-provider
```

`status-provider init` runs that command for you (see [CLI reference](#cli-reference)).
Today this command installs the npm package, which is still the V1 line.

### Try it in isolation

To test without touching your real OpenCode setup, point OpenCode at a
separate config directory and run a private server instead of the
background service:

```bash
# bash / zsh
export OPENCODE_CONFIG_DIR=/tmp/sp-v2-config   # contains opencode.json with the "plugins" entry above
opencode --standalone
```

```powershell
# PowerShell
$env:OPENCODE_CONFIG_DIR = "$env:TEMP\sp-v2-config"
opencode --standalone
```

`status-provider/config.json` is then read from that directory too
(see [Configuration](#configuration)). Add `--print-logs` to see server logs.

### Updating

| Install | How to update |
|---|---|
| Local clone | `git pull`, `bun run build`, `opencode service restart`. |
| npm (after V2 release) | `status-provider update` (runs `opencode plugin update status-provider`), or run that command directly. Restart OpenCode afterwards. |

`opencode plugin check` lists package plugins with available updates.

## Inside OpenCode

### Sidebar and prompt line

- **Sidebar:** a bold `Status` heading (with the session timer right-aligned
  when `showSessionTimer` is on) and one row per provider; the session-token
  heading uses the normal text colour, the other rows the muted one, and rows
  never wrap. The server computes the rows and sends them to the TUI over the
  plugin's private RPC. If loading fails, the panel shows `Error: <message>`
  instead of hiding the problem. Hidden when `tuiSidebarPanel.enabled` is
  `false`.
- **Prompt line / home line:** a compact one-line status, only when
  `tuiCompactStatus.enabled` is `true` (off by default); `sessionPrompt` and
  `homeBottom` pick the prompt line and the home screen line. Both are
  computed by the server (the home line over the `home` RPC), so V2 logins
  are visible there too. When OpenCode itself shows usage limits
  (`client.experimental.usage.limits`, present in 2.6.x),
  `tuiCompactStatus.suppressWhenNativeProviderStatus` (default `true`) hides
  both lines; set it to `false` to keep them.
- **When surfaces register:** read once when the TUI loads the plugin, as in
  V1. Restart OpenCode after changing `tuiSidebarPanel` or
  `tuiCompactStatus`. If the config cannot be read, only the sidebar is shown.
- **Refresh:** at once when the session goes idle, after compaction, when you
  switch model, and when a provider or integration changes (for example after
  logging in); 150 ms and 600 ms after a step finishes, usage is recorded, a
  message is sent or reverted, the agent or session metadata changes, or you
  open the session again; 0.5, 1.5 and 4 s after the panel first appears; and
  every 60 seconds. Only events of the open session (or, on the home screen,
  of the same directory) count.

![Sidebar default variant, classic layout](docs/images/sidebar-variant-a-classic.png)

*Sidebar with `textVariant: "default"`, `providerNameVariant: "full"`,
`percentVariant: "both"`. Captured with the V1 plugin; V2 renders the rows
with the same formatter.*

### Session context panel (local models)

Below the status panel, the sidebar shows **Contexto de sesión** when the
session's selected model is **local**: its provider (or model) base URL points
to a loopback host — `localhost`, `127.0.0.0/8` or `::1`. For example, an
OpenAI-compatible provider at `http://127.0.0.1:8080/v1`. For any other model
the panel is hidden.

```
▼ Contexto de sesión        [Cat|Tool]
  71.2k / 131k  █████░░░░░  54%
  Resultados tool ████████ ~31.9k  45%
  System prompt   ███░░░░░ ~12.4k  17%
  Tools / MCPs    ██░░░░░░  ~9.8k  14%
  Respuestas      ██░░░░░░  ~8.7k  12%
  Skills          ██░░░░░░  ~6.1k   9%
  Otros (1)                 ~2.3k   3%
```

- **Summary line:** the real context in use against the model's window
  (`limit.context`). The total comes from OpenCode's context usage for the
  session, or else from the last assistant message (input + cache read +
  cache write).
- **Categories** (`Cat`): system prompt, tool/MCP definitions, skills, user
  messages, model responses (including reasoning) and tool results. The top 5
  are shown; the rest are folded into `Otros (N)`.
- **Tools** (`Tool`): one line per tool with its total, and nested
  `definición` / `resultados` lines. Top 5 plus `Otros (N)`.
- **Estimates:** numbers with `~` are estimates. Each part is approximated at
  about 4 characters per token and then scaled so the parts add up to the real
  total. The real total has no `~`.
- **Interaction:** click `Cat` or `Tool` to switch views. Click the title to
  collapse the panel; collapsed, it keeps only the summary line (used / window,
  bar and percent). The panel starts expanded.
- **Scope and refresh:** only the current session (subagents are not
  included). It updates while a response streams (at most every 0.75 s) and
  right after each response.
- **How the data flows:** the TUI estimates messages and tool results. The
  server estimates the system prompt, skills listing and tool definitions from
  each outgoing request (`session.hook("context")`) and sends only token
  counts to the TUI over the private RPC. No prompt text is stored or logged.

### Slash commands (private report panel)

Each command below opens the **Status Provider report panel** in the current
session. You can also find them in the command palette under
**Status Provider**. The output stays in the TUI; it is never added to the
chat or sent to the model.

| Command | Report |
|---|---|
| `/status-provider` (or `/status`) | Current quota/usage for every enabled provider. |
| `/status-provider-info` | Diagnostics for toasts, the `plugins` entry in `opencode.json(c)` (`plugins:` section), pricing and local storage (`session_v2` / `session_message`). Optional JSON, e.g. `{"refreshGoogleTokens": true}`. |
| `/status_config` | Show the current config, or set `enabledProviders` / `providerOrder` with JSON, e.g. `/status_config {"enabledProviders":["copilot","openai"]}`. |
| `/pricing_refresh` | Refresh the local pricing snapshot from models.dev (no arguments). |
| `/tokens_today` | Token + cost summary for today (local calendar day). |
| `/tokens_daily` | Last 24 hours (rolling). |
| `/tokens_weekly` | Last 7 days (rolling). |
| `/tokens_monthly` | Last 30 days (rolling). |
| `/tokens_all` | All locally saved OpenCode history. |
| `/tokens_session` | Current session only. |
| `/tokens_session_all` | Current session plus its child/subagent sessions. |
| `/tokens_between` | Between two `YYYY-MM-DD` dates (local timezone, inclusive). |

Token reports, the sidebar session tokens and the `/status-provider-info`
storage counts read OpenCode's V2 database (`opencode.db`, tables
`session_message` and `session_v2`) read-only. Usage comes from assistant
messages and completed compaction summaries; cost is computed from the pricing
snapshot. Session tokens appear in the sidebar together with at least one
active provider.

One command shows a toast instead of a report:

| Command | What it does |
|---|---|
| `/status-provider-toast` | Fetch fresh status now and show it as a toast, bypassing the cache and `minIntervalMs`. |

### Automatic toasts

Toasts appear in the session they belong to, after:

| Trigger | Config switch |
|---|---|
| Session goes idle | `showOnIdle` |
| Session compaction ends | `showOnCompact` |
| A `question` tool call completes | `showOnQuestion` |

All of them respect `enabled`, `enableToast`, `minIntervalMs` and
`toastDurationMs`.

## Authentication on V2

OpenCode V2 stores credentials in its own database (integrations and
connections), not in the V1 auth file. Provider support for that new store
is being migrated one provider at a time.

| Provider | Where V2 status reads credentials | State |
|---|---|---|
| Anthropic (`anthropic`) | The active Anthropic connection created with **Claude Pro/Max (browser)**. Otherwise falls back to the V1 sources (local Claude CLI, OpenCode v1 auth file). | Verified on a real 2.6.7 host. |
| OpenAI (`openai`) | The active `openai` connection when it is a Codex OAuth login (method `chatgpt-browser`, labelled **Codex browser (legacy)**, or `chatgpt-headless`, **Codex device code (legacy)**; V1 ChatGPT logins migrate to `chatgpt-browser`). **Sign in with ChatGPT** (`chatgpt-token-sharing`) shows `Unsupported OpenAI login method`; API keys show no row (as on V1). With no active `openai` connection, falls back to the OpenCode v1 auth file. | Unit-tested; not yet checked on a real host. |
| Gemini CLI (`google-gemini-cli`) | The active `google` connection with method `gemini-cli` (from `opencode-gemini-auth` 2.x). With no active `google` connection, falls back to the OpenCode v1 auth file. | Unit-tested; not yet checked on a real host. |
| Antigravity (`google-antigravity`) | `antigravity-accounts.json` from `opencode-antigravity-auth` 2.x (not V2 connections). | Unit-tested; not yet checked on a real host. |
| API-key providers: Z.ai, Zhipu, NanoGPT, MiniMax (global and CN), Kimi for Coding, Synthetic, Chutes, Alibaba Coding Plan | The API key of the active V2 connection for the provider's integration (see [API-key providers](#api-key-providers)). With no active connection, the V1 sources in their V1 order: environment variables, global config, OpenCode v1 auth file. | Unit-tested; not yet checked on a real host. |
| Copilot (`copilot`) | `copilot-status-token.json` (PAT) first, unchanged. Otherwise the active `github-copilot` connection created with **Login with GitHub Copilot** (github.com). With no active connection, falls back to the OpenCode v1 auth file. | Unit-tested; not yet checked on a real host. |
| Cursor, Qwen Code, OpenCode Go, Crof | V1 sources only: companion plugins, local files, environment variables, global config. | **Not migrated.** |

### Anthropic: Claude Pro/Max (browser)

The plugin adds a login method named **Claude Pro/Max (browser)** to
OpenCode's Anthropic integration.

1. Connect Anthropic in OpenCode and pick **Claude Pro/Max (browser)**.
2. Open the link, sign in, and paste the complete authorization code (code
   and state) back into OpenCode. A missing or mismatched state is rejected.
3. The sidebar shows the Anthropic rows.

What to expect:

- **Token refresh is owned by OpenCode.** The plugin gives OpenCode the
  refresh function; it never stores tokens itself.
- **Expired tokens are never sent.** A token within 60 seconds of expiry is
  treated as expired and the connection is marked as needing authentication.
  **Sign in again** if that happens.
- Requests made with this connection get the Claude OAuth request handling
  (tool-name prefixing, and removing that prefix from responses).
- Other Anthropic credentials (API keys, other login methods) are left
  untouched.

### OpenAI (ChatGPT/Codex)

- Connect OpenAI in OpenCode with a Codex login (**Codex browser (legacy)**
  or **Codex device code (legacy)**). The usage endpoint is on the ChatGPT
  backend, so only those tokens are sent to it.
- **Token refresh is owned by OpenCode.** A token within 60 seconds of expiry
  shows `Token expired` and is not sent; the plugin never refreshes or stores
  it. After a 401/403 the plugin reads the connection once more and retries
  if OpenCode already has a new token.
- **Sign in with ChatGPT** issues tokens for the OpenAI API, not the ChatGPT
  backend; that login shows `Unsupported OpenAI login method` instead of
  usage bars.

### API-key providers

Connect the provider in OpenCode with an API key (`opencode auth login`).
The plugin reads the key of the active connection of these integrations,
in this order. The first id is OpenCode's own id; later ids are V1 auth-file
keys that OpenCode keeps as integration ids when it imports a V1 auth file.

| Provider | V2 integration ids |
|---|---|
| Z.ai | `zai-coding-plan` |
| Zhipu | `zhipuai-coding-plan`, `zhipu-coding-plan` |
| NanoGPT | `nano-gpt`, `nanogpt` |
| MiniMax Coding Plan | `minimax-coding-plan` |
| MiniMax Coding Plan (CN) | `minimax-cn-coding-plan`, `minimax-china-coding-plan` |
| Kimi for Coding | `kimi-for-coding`, `kimi-code`, `kimi` |
| Synthetic | `synthetic` |
| Chutes | `chutes` |
| Alibaba Coding Plan | `alibaba-coding-plan`, `alibaba` |

- A V2 connection wins over environment variables, global config and the
  v1 auth file. A global MiniMax connection is never used for the CN plan,
  and the CN connection is never used for the global plan.
- An active connection that has no API key (for example an OAuth login) is
  reported as an error (Z.ai, Zhipu, MiniMax, Kimi, Alibaba) or shows no row
  (NanoGPT, Synthetic, Chutes). V1 sources are not used then.
- Alibaba keys from V2 use the `alibabaCodingPlanTier` setting (default
  `lite`), as keys from environment variables do.
- If OpenCode cannot be read, the V1 sources apply.

### GitHub Copilot

- A `copilot-status-token.json` PAT still wins and keeps the org/enterprise
  billing reports.
- Otherwise connect GitHub Copilot in OpenCode with **Login with GitHub
  Copilot** and pick **GitHub.com**. Its token is sent to
  `api.github.com/copilot_internal/user`, as the V1 OAuth token was.
- These connections are shown as an error and their token is never sent:
  - a **GitHub Enterprise** login (`GitHub Copilot Enterprise login (...)
    is not supported for usage status`);
  - another login method;
  - a token from `COPILOT_GITHUB_TOKEN` (`Unsupported GitHub Copilot
    credential type`).
- The plugin never refreshes or stores the token.

### Gemini and Antigravity

- **Gemini CLI:** install `opencode-gemini-auth` (2.0.1 tracked) and log in
  with its `gemini-cli` method. A project ID stored with the login is used
  first; otherwise the project comes from `OPENCODE_GEMINI_PROJECT_ID`, then
  `providers.google.settings.projectId`, then
  `GOOGLE_CLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT_ID`. Google only serves
  quota to Gemini Code Assist Standard/Enterprise accounts; consumer accounts
  show `Unsupported account tier`.
- **Antigravity:** install `opencode-antigravity-auth` (2.1.2 tracked). The
  plugin reads `antigravity-accounts.json` (honors `OPENCODE_CONFIG_DIR`) and
  skips accounts with `enabled: false`.
- Both companion plugins are also found in OpenCode V2's npm cache.

## Supported providers

18 providers are wired up. "V2 status" says how each one reads credentials on
this branch (see [Authentication on V2](#authentication-on-v2)).

| Provider id | Display name | Auth type | V2 status | Notes |
|---|---|---|---|---|
| `anthropic` | Anthropic | Local CLI auth / browser OAuth | V2 connection | Reads the **Claude Pro/Max (browser)** connection; otherwise the local Claude CLI (`anthropicBinaryPath`, default `claude`). Needs quick setup. |
| `copilot` | Copilot | GitHub OAuth or PAT | V2 connection | PAT config first (org/enterprise billing reports). Otherwise the `github-copilot` **Login with GitHub Copilot** connection (github.com), else the v1 auth file. Enterprise logins are not supported for usage. |
| `openai` | OpenAI | OpenCode OAuth token | V2 connection | Reads the active `openai` Codex OAuth connection (`chatgpt-browser`/`chatgpt-headless`); otherwise OpenCode's ChatGPT/Codex OAuth session from the v1 auth file. **Sign in with ChatGPT** is not supported for usage. |
| `cursor` | Cursor | OAuth via companion plugin | V1 sources | Needs a companion Cursor auth plugin plus local usage accounting; needs quick setup. |
| `qwen-code` | Qwen | OAuth via companion plugin | V1 sources | Needs a companion Qwen auth plugin; usage is locally estimated, not a remote quota API; needs quick setup. |
| `alibaba-coding-plan` | Alibaba Coding Plan | OpenCode-managed API key | V2 connection | `alibaba-coding-plan` connection, else env var, global config or v1 auth file; usage is locally estimated. |
| `synthetic` | Synthetic | OpenCode-managed API key | V2 connection | `synthetic` connection, else env var, global config or v1 auth file. |
| `chutes` | Chutes | OpenCode-managed API key | V2 connection | `chutes` connection, else env var, global config or v1 auth file. |
| `crof` | Crof | External API key | V1 sources | Requires `CROF_API_KEY` / `CROFAI_API_KEY` env var or trusted global config; not available through OpenCode `/connect`. |
| `google-antigravity` | Google | OAuth via companion plugin | Accounts file | Needs `opencode-antigravity-auth` (2.1.2 tracked; found in the OpenCode V2 npm cache too). Reads `antigravity-accounts.json` (honors `OPENCODE_CONFIG_DIR`, skips disabled accounts); needs quick setup. |
| `google-gemini-cli` | Gemini CLI | OAuth via companion plugin | V2 connection | Needs `opencode-gemini-auth` (2.0.1 tracked). On V2 reads the active `google` connection with method `gemini-cli` (else OpenCode auth.json); project from `OPENCODE_GEMINI_PROJECT_ID` or `providers.google.settings.projectId`. Google serves quota only to Gemini Code Assist Standard/Enterprise; consumer accounts show "Unsupported account tier". Needs quick setup. |
| `zai` | Z.ai | OpenCode-managed API key | V2 connection | `zai-coding-plan` connection, else env var, global config or v1 auth file. |
| `zhipu` | Zhipu | OpenCode-managed API key | V2 connection | `zhipuai-coding-plan` connection, else env var, global config or v1 auth file. |
| `nanogpt` | NanoGPT | OpenCode-managed API key | V2 connection | `nano-gpt` connection, else env var, global config or v1 auth file. |
| `minimax-coding-plan` | MiniMax Coding Plan | OpenCode-managed API key | V2 connection | `minimax-coding-plan` connection, else env var, global config or v1 auth file. |
| `minimax-china-coding-plan` | MiniMax Coding Plan (CN) | OpenCode-managed API key | V2 connection | China-region plan: `minimax-cn-coding-plan` connection, else the CN env var, global config or v1 auth file. |
| `kimi-for-coding` | Kimi Code | OpenCode-managed API key | V2 connection | `kimi-for-coding` connection, else env var, global config or v1 auth file. |
| `opencode-go` | OpenCode Go | Session state only | V1 sources | Scrapes the OpenCode Go dashboard; requires `workspaceId` and `authCookie`; needs quick setup. |

"V1 sources" providers still work on V2 when their key comes from an
environment variable, global config or local files. "V2 connection"
providers read OpenCode's connection first and keep their V1 sources as the
fallback.

## Provider quick setup

`status-provider init` checks each selected provider (manual mode) or every
provider with an OpenCode V2 integration (auto mode) with
`opencode auth list --format json`, shows `connected`, `not connected` or
`not applicable`, and offers to run the setup commands below for you. It links
here only for providers that are still not set up.

| Provider | V2 integration (`opencode auth login <id>`) | Method to pick | Companion plugin (`opencode plugin add`) |
|---|---|---|---|
| Anthropic | `anthropic` | **Claude Pro/Max (browser)** | — |
| OpenAI | `openai` | a Codex login (**Codex browser (legacy)** or **Codex device code (legacy)**) | — |
| Copilot | `github-copilot` | **Login with GitHub Copilot**, then GitHub.com | — |
| Gemini CLI | `google` | the Gemini CLI method | `opencode-gemini-auth` |
| Google Antigravity | `google` (status reads `antigravity-accounts.json`) | the Antigravity method | `opencode-antigravity-auth` |
| Z.ai, Zhipu, NanoGPT, MiniMax (global/CN), Kimi, Synthetic, Chutes, Alibaba | first id of [API-key providers](#api-key-providers) | your API key | — |
| Cursor | not applicable | — | `@playwo/opencode-cursor-oauth` |
| Qwen Code | not applicable | — | `opencode-qwencode-auth` |
| Crof, OpenCode Go | not applicable (environment variables or config) | — | — |

`opencode auth login` runs in your terminal (its prompts are OpenCode's; the
installer never reads or prints credentials). A failed login or plugin install
is reported with its exit code; you can still write the config or cancel.

### Anthropic quick setup

Run `opencode auth login anthropic` and pick **Claude Pro/Max (browser)**
([details](#anthropic-claude-promax-browser)). That method comes from this
plugin, so OpenCode must have loaded status-provider first. Without that
connection the plugin falls back to the local Claude CLI; set
`anthropicBinaryPath` if `claude` is not on your `PATH`.

### Cursor quick setup

Install a companion Cursor auth plugin (`init` offers
`opencode plugin add @playwo/opencode-cursor-oauth`). Usage is computed from
local usage accounting (`cursorPlan`, `cursorIncludedApiUsd`,
`cursorBillingCycleStartDay` in `config.json`). Cursor reads V1 sources only
(not migrated to V2 connections yet).

### Qwen Code quick setup

Install a companion Qwen auth plugin (`init` offers
`opencode plugin add opencode-qwencode-auth`). Usage is estimated locally.
Qwen reads V1 sources only (not migrated to V2 connections yet).

### Google Antigravity quick setup

Run `opencode plugin add opencode-antigravity-auth`, then
`opencode auth login google` and pick its Antigravity method
([details](#gemini-and-antigravity)). `googleModels` chooses which model
groups to show (default `["CLAUDE"]`).

### Google Gemini CLI quick setup

Run `opencode plugin add opencode-gemini-auth`, then
`opencode auth login google` and pick its Gemini CLI method, and set a project
([details](#gemini-and-antigravity)).

### OpenCode Go quick setup

Provide `workspaceId` and `authCookie`, either as `OPENCODE_GO_WORKSPACE_ID`
and `OPENCODE_GO_AUTH_COOKIE`, or in `<config-root>/status-provider/opencode-go.json`.
`opencodeGoWindows` picks the windows to show (default rolling, weekly, monthly).

## CLI reference

The CLI talks to OpenCode V2 through the `opencode` command, so `opencode`
must be on your `PATH`. Otherwise commands fail with
"OpenCode CLI (`opencode`) was not found on PATH. Install OpenCode V2 and try again."

```bash
status-provider --help
status-provider init [--dry-run]
status-provider show [--provider <integration-id>]
status-provider config [--dry-run]
status-provider update [--dry-run]
```

From a local clone, run `node dist/bin/status-provider.js <command>`.

| Command | Flags | What it does on V2 |
|---|---|---|
| `init` | `--dry-run` (`-n`) | Asks scope (project or global), status UI, provider mode and display choices. Then checks provider connections (`opencode auth list --format json`) and companion plugins (`opencode plugin list`) and asks which to set up ([quick setup](#provider-quick-setup)). Shows a summary with every command it will run and, after you confirm, runs `opencode plugin add status-provider` (global OpenCode config; a failure stops here and nothing is written), then `opencode plugin add <companion>` and `opencode auth login <integration>` (interactive) for your choices. Failures of those are reported with their exit code and you choose whether to still write `status-provider/config.json`. It never edits `opencode.json`. `--dry-run` runs only the two read-only checks and prints the commands and file changes without running or writing anything. Cancelling any prompt writes nothing. |
| `show` | `--provider <integration-id>` | Lists connected OpenCode integrations and their connection labels/types, from `opencode auth list --format json`. No secrets and no usage bars. |
| `config` | `--dry-run` (`-n`) | Interactive editor for `status-provider/config.json` with a live preview. `--dry-run` never saves. |
| `update` | `--dry-run` (`-n`) | Runs `opencode plugin update status-provider`; `--dry-run` prints the command instead. Restart OpenCode afterwards. |
| `--help` / `-h` / `help` | — | Prints usage. |

> `init` registers the **npm** package. Until V2 is published, use the
> [local clone install](#install-from-a-local-clone-works-today) and only use
> `status-provider config` to write the config file.

## Configuration

Config file:

```text
<config-root>/status-provider/config.json
```

`config-root` follows OpenCode config resolution. If `OPENCODE_CONFIG_DIR` is
set, that directory is the root. Global config provides defaults; a project
config overrides ordinary settings.

Change it in one of three ways:

| Way | Use it when |
|---|---|
| Edit `config.json` | You know the field you want. |
| `status-provider config` | You want a guided wizard with a live preview. |
| `/status_config {...}` | You are inside OpenCode and only change `enabledProviders` or `providerOrder`. |

### Editing `config.json`

Your file is merged on top of the defaults, so it can contain a single field:

```json
{
  "formatStyle": "allWindows"
}
```

Query only a chosen set of providers (use `providerOrder` to control order):

```json
{
  "enabledProviders": ["copilot", "openai", "anthropic"]
}
```

A fuller example:

```json
{
  "enabledProviders": "auto",
  "formatStyle": "allWindows",
  "percentDisplayMode": "used",
  "textVariant": "default",
  "providerNameVariant": "full",
  "percentVariant": "both",
  "colorVariant": "none",
  "alignmentVariant": "left",
  "toastTextVariant": "default",
  "toastProviderNameVariant": "full",
  "toastPercentVariant": "both",
  "toastColorVariant": "none",
  "toastAlignmentVariant": "left",
  "tuiSidebarPanel": {
    "enabled": true
  }
}
```

> `percentDisplayMode` defaults to `"remaining"` (percent *left*). The
> example uses `"used"` (percent *consumed*).

Key fields (`src/lib/types.ts` has the full list):

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Master on/off switch. |
| `enableToast` | `boolean` | `true` | If `false`, never show toasts (commands still work). |
| `showOnIdle` / `showOnCompact` / `showOnQuestion` | `boolean` | `true` | Which events trigger an automatic toast. |
| `formatStyle` | `"singleWindow" \| "allWindows"` | `"singleWindow"` | Row style for toasts and the sidebar. Legacy aliases `"classic"` and `"grouped"` are still accepted. |
| `percentDisplayMode` | `"remaining" \| "used"` | `"remaining"` | Percent meaning for toasts and the sidebar. |
| `enabledProviders` | `string[] \| "auto"` | `"auto"` | Provider ids to query. `"auto"` enables every provider detected at runtime. |
| `providerOrder` | `string[]` | `[]` | Display order. Unlisted providers are appended in default order; with `enabledProviders: "auto"`, a non-empty list also disables providers it omits. |
| `textVariant` / `toastTextVariant` | `"default" \| "minimal" \| "box" \| "emoji"` | `"default"` | Sidebar/CLI vs. toast row style. |
| `providerNameVariant` / `toastProviderNameVariant` | `"full" \| "short" \| "icon"` | `"full"` | Provider name rendering. |
| `percentVariant` / `toastPercentVariant` | `"number" \| "bar" \| "both"` | `"both"` | Percent rendering. |
| `colorVariant` / `toastColorVariant` | `"auto" \| "none"` | `"none"` | Color by remaining status, or no color. |
| `alignmentVariant` / `toastAlignmentVariant` | `"left" \| "right"` | `"left"` | Row alignment (only visible with `minimal`). |
| `debug` | `boolean` | `false` | Adds a debug footer to the toast, or a debug toast explaining why nothing rendered. |
| `minIntervalMs` | `number` | `300000` (5 min) | Minimum interval between automatic toasts. |
| `toastDurationMs` | `number` | `9000` | How long a toast stays visible. |
| `onlyCurrentModel` | `boolean` | `false` | Only show status for the current model. |
| `showSessionTokens` | `boolean` | `true` | Show session input/output tokens when available. |
| `showSessionTimer` | `boolean` | `true` | Show a session stopwatch (`HH:MM:SS`) next to the sidebar `Status` heading and in the prompt line. |
| `tuiSidebarPanel.enabled` | `boolean` | `true` | Show the sidebar panel. |
| `tuiCompactStatus.enabled` | `boolean` | `false` | Opt-in compact status on the prompt line and home screen. The prompt line narrows to the current model's provider. |
| `tuiCompactStatus.sessionPrompt` / `tuiCompactStatus.homeBottom` | `boolean` | `true` | Which compact lines to show when `tuiCompactStatus.enabled` is on. |
| `tuiCompactStatus.suppressWhenNativeProviderStatus` | `boolean` | `true` | Hide the compact lines when OpenCode shows usage limits itself (`client.experimental.usage.limits`). |
| `tuiCompactStatus.maxWidth` | `number` | `96` | Maximum width of the compact line. |
| `anthropicBinaryPath` | `string` | `"claude"` | Local Claude CLI used by the Anthropic fallback. |
| `pricingSnapshot.source` | `"auto" \| "bundled" \| "runtime"` | `"auto"` | Where pricing data comes from. |
| `requestTimeoutMs` | `number` | `5000` | Timeout for remote provider API calls. |

`status-provider` does **not** migrate legacy config automatically.

### Interactive wizard (`status-provider config`)

The wizard walks through every visual and behavioral setting, shows a boxed
preview of the sidebar and toast, and writes nothing until you confirm.
`--dry-run` never saves.

<details>
<summary>Full wizard transcript</summary>

```text
$ status-provider config

┌  Status Config
│
◆  How should providers be enabled?
│  ● Auto-detect      (enable providers that are available at runtime)
│  ○ Manual list       (choose exactly which providers to query)
└  Auto-detect

◆  Set provider display order?
│  ○ Default order     (use built-in order)
│  ● Custom order      (reorder providers; unlisted providers appended in default order)
└  Custom order

   Ordenar proveedores (space para seleccionar, ↑/↓ para mover, Enter para confirmar)
   > 1. Anthropic
     2. Copilot
     3. OpenAI
     4. Cursor
     ...
   Space: agarrar/soltar • ↑/↓: mover cursor • Enter: confirmar • Ctrl+C: cancelar
   (reordered: Copilot, OpenAI, Anthropic, ...)

◆  Format style for status rows?
│  ○ Single window     (collapse each provider to one row)
│  ● All windows       (show every status window)
└  All windows

◆  Percent display mode?
│  ● Remaining         (% left)
│  ○ Used              (% consumed)
└  Remaining

◆  Show popup toasts?
└  Yes

◆  Show session input/output tokens in displays?
└  Yes

◆  Only show status for the current model?
└  No

◆  Enable debug footer?
└  No

◆  Minimum interval between toasts (ms):
└  300000

◆  Toast duration (ms):
└  9000

Sidebar & CLI display
─────────────────────

◆  Text style for status rows (sidebar & CLI)?
│  ● Default   (name + bar + percent)
│  ○ Minimal   (single line per provider)
│  ○ Emoji     (status emoji prefix)
│  ○ Box       (box drawing framing)
└  Default

◆  Provider name style (sidebar & CLI)?
│  ● Full   (e.g. OpenAI)
│  ○ Short  (e.g. OpenAI)
│  ○ Icon   (symbol + short name)
└  Full

◆  Percent display style (sidebar & CLI)?
│  ○ Number  (percentage text only)
│  ○ Bar     (progress bar only)
│  ● Both    (bar + percentage)
└  Both

◆  Color mode (sidebar & CLI)?
│  ○ Auto  (color by remaining status)
│  ● None  (no colors)
└  None

◆  Row alignment (sidebar & CLI)?
│  ● Left
│  ○ Right
└  Left

┌────────────────────────────────────┐
│ Sidebar preview                     │
├────────────────────────────────────┤
│ Copilot  [██████████    ]  72%      │
│ OpenAI   [█████         ]  34%      │
└────────────────────────────────────┘

Toast popup display
───────────────────

◆  Copy sidebar settings as a starting point for the toast?
└  Yes

┌────────────────────────────────────┐
│ Toast preview                       │
├────────────────────────────────────┤
│ Copilot  [██████████    ]  72%      │
│ OpenAI   [█████         ]  34%      │
└────────────────────────────────────┘

Preview
───────
path: /home/you/.config/opencode/status-provider/config.json
dryRun: no

current:
  enabledProviders: auto
  providerOrder: (default)
  formatStyle: Single window
  ...

new:
  enabledProviders: auto
  providerOrder: copilot, openai, anthropic
  formatStyle: All windows
  ...

◆  Save these changes?
└  Yes

└  Saved.
```

Notes on the transcript above:

- The prompts, option labels, and hints shown are the real strings from
  `src/lib/cli-config.ts`; the `◆ / │ / ●` glyphs approximate the actual
  `@clack/prompts` rendering rather than reproducing it byte-for-byte.
- The provider-reorder step is a custom raw-keyboard prompt (arrow keys +
  space to grab/drop + Enter to confirm). Its title and footer hint are
  currently hard-coded in Spanish in this release ("Ordenar proveedores...",
  "Space: agarrar/soltar...") — everything else in the wizard is English.
- If you answer "No" to "Copy sidebar settings as a starting point for the
  toast?", the wizard repeats the same five style prompts (text/name/percent/
  color/alignment) again, labeled "(toast)" instead of "(sidebar & CLI)", so
  toast and sidebar can look completely different.
- Nothing is written to disk until you confirm "Save these changes?" — and
  with `status-provider config --dry-run`, that confirmation step is skipped
  entirely and no file is touched.

</details>

## Display variants

Every field below is defined in `StatusProviderConfig` (`src/lib/types.ts`)
and checked in [`validation/qa-matrix.md`](validation/qa-matrix.md).

| Field | Values | Default | What changes |
|---|---|---|---|
| `formatStyle` | `singleWindow`, `allWindows` | `singleWindow` | One row per provider, or every quota window (e.g. 5-hour + weekly). |
| `percentDisplayMode` | `remaining`, `used` | `remaining` | "% left" or "% consumed". |
| `textVariant` | `default`, `minimal`, `box`, `emoji` | `default` | Row layout style (mockups below). |
| `providerNameVariant` | `full`, `short`, `icon` | `full` | `Synthetic`, `Synth`, or `◇ Synth`. **Known quirk:** the Anthropic row always renders as `[Claude]`, whatever the variant. |
| `percentVariant` | `number`, `bar`, `both` | `both` | `72%`, a bar, or both. In the sidebar, `bar` and `both` currently look the same. |
| `colorVariant` | `auto`, `none` | `none` | Colors rows by remaining status. No visible effect in the sidebar (ANSI is stripped); affects toasts and CLI output. |
| `alignmentVariant` | `left`, `right` | `left` | Only affects the `minimal` text variant. |

Illustrative `textVariant` mockups (run `status-provider config` for the real
output):

```text
default   Copilot  [██████████    ]  72%
minimal   Copilot 72%
box       ┌ Copilot ────────── 72% ┐
emoji     🟢 Copilot  [██████████    ]  72%
```

`providerNameVariant` on the grouped header used by `formatStyle: allWindows`:

```text
full   [Synthetic]
short  [Synth]
icon   [◇ Synth]
```

## Known V2 limitations

| Area | Current state |
|---|---|
| npm release | Not published for V2; npm still serves the V1 line. |
| Provider credentials | Anthropic (browser OAuth), OpenAI (Codex OAuth), Gemini CLI, Copilot (GitHub.com login) and the API-key providers read V2 connections. Cursor, Qwen Code, OpenCode Go and Crof use V1 sources only; see [Authentication on V2](#authentication-on-v2). |
| API-key providers and Copilot | Integration ids come from OpenCode 2.6.7 strings and its V1 import (`nano-gpt` is assumed from models.dev). Not yet checked on a real host. `/status_status` diagnostics for these providers do not list the V2 connection as a checked path, and Copilot diagnostics still describe the v1 auth file. GitHub Enterprise Copilot logins and `COPILOT_GITHUB_TOKEN` connections are not supported for usage. |
| Anthropic | Only the plugin's own **Claude Pro/Max (browser)** method is handled. Other V1 Anthropic credential paths (Claude Code auto login, CCS OAuth) do not get the OAuth request handling, and failed requests are not retried after a 401/403. |
| Surface toggles | `tuiSidebarPanel` / `tuiCompactStatus` are read once at TUI start (V1 behaviour); changes need a restart. The session context panel is not affected by these toggles. |
| Native usage detection | Unit-tested against the 2.6.7 client shape; whether the host actually renders usage limits for your providers is not checked, so with the default `suppressWhenNativeProviderStatus: true` the compact lines stay hidden on 2.6.x. |
| Model tool | `status_provider_info` is registered with `tool.transform`; its report opens in the private panel of that session (V1 put it in the transcript). Not yet checked on a real host. |
| Workspaces | Reports and status are scoped by directory; workspace identity is not checked yet. |
| OpenAI | Only Codex OAuth logins (`chatgpt-browser`, `chatgpt-headless`) report usage; **Sign in with ChatGPT** (`chatgpt-token-sharing`) shows `Unsupported OpenAI login method`. `/status_status` diagnostics still describe the v1 auth file. |
| Real-host checks | OpenAI, Gemini and Antigravity are unit-tested but not yet checked on a real 2.6.7 host. Token reports and session tokens were checked against a real 2.6.7 database, not yet through the report panel of a running host. |
| Session context panel | Unit-tested, not yet checked on a real host. The split is an estimate (about 4 characters per token). Until the server has seen a request for the session (for example right after a restart), system prompt, skills and tool definitions are missing from the split. |

## Development

```bash
bun install
bun run typecheck
bun run build
bun run test
```

| Script | Purpose |
|---|---|
| `bun run test` | Vitest suite. Do not use Bun's built-in test runner. |
| `bun run test:watch` | Vitest in watch mode. |
| `bun run build:check` | Build plus `bun pm pack --dry-run`. |
| `bun run upstream:check` | Check tracked companion plugins for npm updates. |
| `bun run pricing:refresh` | Refresh the bundled models.dev pricing snapshot. |

Entry points: `src/server-v2.ts` (server), `src/tui-v2.tsx` (TUI),
`src/rpc.ts` (private RPC contract), `src/bin/status-provider.ts` (CLI).

CI (`.github/workflows/ci.yml`) runs on Linux (`ubuntu-latest`): typecheck,
build, test and pack with Bun 1.3.4, then a smoke test of the packed package
on Node 18.x, 20.x and 22.x that imports the `.`, `./server` and `./tui`
entry points and runs `status-provider --help`.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the
issue-first policy, local quality gates, CI checks, the provider-template
process for new providers, and the validation sandbox.

- V2 work goes to `main`.
- V1 fixes go to the `status-provider-v1` branch.

## Status & lineage

| Line | Branch | npm |
|---|---|---|
| V1 (OpenCode v1) | `status-provider-v1` (frozen) | `0.1.x` – `0.3.x` |
| V2 (OpenCode V2) | `main` | Not published yet |

`status-provider` is a clean-history successor derived from prior fork work,
maintained as an independent project with its own package identity, config
path, commands, docs and release policy. Upstream changes may be reviewed
manually, but are not merged automatically. See [LINEAGE.md](LINEAGE.md).

Friendly credit where it is due: this plugin started from
[`slkiser/opencode-quota`](https://github.com/slkiser/opencode-quota), created
by `slkiser` and released under the MIT License. `status-provider` simply grew
from that foundation into the shape I needed for my own OpenCode workflow.

## License

MIT
