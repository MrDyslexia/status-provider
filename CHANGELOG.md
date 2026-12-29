# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] - 2026-12-28

First release for **OpenCode V2** (tested with 2.6.7). OpenCode v1 users stay
on `0.3.x` (branch `status-provider-v1`).

### Breaking

- The package exports `.`, `./server` and `./tui` now load only in OpenCode V2;
  `@opencode/plugin` 2.6.7 is a peer dependency and the V1
  `@opencode-ai/plugin` peer was removed.
- `init` registers the plugin with `opencode plugin add status-provider` and no
  longer edits `opencode.json` or `tui.json`; `update` runs
  `opencode plugin update status-provider` and drops `--global`, `--project`
  and npm version pinning; `show` lists connected OpenCode integrations.
- Reports (`/status`, `/tokens_*`, `/status-provider-info`, …) open in a
  private TUI panel and are never sent to the model.

### Added

- V2 server and TUI entrypoints with a private RPC for reports, sidebar status
  and toasts.
- Anthropic "Claude Pro/Max (browser)" OAuth method with HTTP hooks for the
  plugin's own connection (expired tokens are never sent).
- Usage status from V2 connections for Anthropic, OpenAI (Codex logins),
  Gemini CLI (`opencode-gemini-auth` 2.x), GitHub Copilot (GitHub.com login)
  and the API-key providers (Z.ai, Zhipu, NanoGPT, MiniMax global/CN, Kimi,
  Synthetic, Chutes, Alibaba).
- "Contexto de sesión" sidebar panel for local models: context used against
  the model window and an estimated breakdown by category or by tool.
- `init` checks provider connections, offers `opencode auth login` and
  companion plugin installs, and supports `--dry-run`.

### Changed

- Session tokens, `/tokens_*` reports and storage stats read OpenCode V2
  storage (`session_message`, `session_v2`).
- Antigravity (`opencode-antigravity-auth` 2.x) uses the daily quota host,
  honors `OPENCODE_CONFIG_DIR` and skips disabled accounts; Gemini CLI queries
  `retrieveUserQuota`.

## [0.3.0] - 2026-10-07

### Fixed

- Anthropic status polling is now read-only, preventing TUI and server processes
  from concurrently rotating the same OAuth refresh token.
- Anthropic token refresh now persists exclusively through OpenCode's auth API,
  avoiding full-file `auth.json` writes that could restore stale OpenAI tokens.
- Expired Anthropic OAuth is reported as reauthentication required instead of
  incorrectly appearing as an undetected provider.
- Claude CLI refresh fallback no longer pins the obsolete `claude-haiku-4`
  model.
- Anthropic token requests (code exchange and refresh) now send a `User-Agent`.
  Anthropic's token endpoint answers `429 rate_limit_error` to requests without
  one, which broke browser login and could break token refresh.
- Anthropic browser login aligned with Claude Code 2.1.287: adds the
  `user:plugins` scope, posts the code exchange as JSON, and uses a `state`
  separate from the PKCE verifier.
- Anthropic browser login (`/connect`) now sends `code=true` and `state` in the
  authorization URL, parses Anthropic's `code#state` paste format before the
  token exchange, and logs the HTTP error body when the exchange fails.

## [0.2.2] - 2026-08-12

### Fixed

- Compact session status (input prompt and home screen) now always shows the
  reset countdown, orders each window as `percent reset window`, and uses the
  same `Session`/`Weekly` window vocabulary as the toast and sidebar surfaces.
  Previously the countdown was hidden whenever a window was untouched
  (`0% used`), which is the common case.
- Sidebar and toast rows now show the reset countdown for untouched windows
  too, instead of only when some usage had already occurred.
- TUI now reads the session's current model synchronously from TUI state
  instead of an async client call using a stale response shape, fixing
  compact status provider matching for the active session.

## [0.2.1] - 2026-08-02

### Fixed

- Compact session status now shows reset countdowns with days, hours, and
  minutes instead of rounding to the largest unit.

## [0.2.0] - 2026-08-02

### Added

- Added `status-provider update` to pin configured OpenCode server and TUI
  plugin entries to the latest exact npm version, bypassing stale plugin cache
  entries while preserving tuple options and JSONC comments.

### Fixed

- Compact session status now matches OpenCode's active provider for unqualified
  model IDs and renders only current-provider quota/reset data.
- OpenAI quota windows are classified by their actual duration instead of
  positional API fields.

## [0.1.0] - Initial release

### Added

- OpenCode plugin and CLI (`status-provider`) for provider usage status, quota windows, and runtime diagnostics.
- Sidebar and TUI panels with configurable display previews across AI providers.
- Interactive config wizard (`status-provider config`) for enabling/ordering providers, format style, percent mode, toast settings, and color/alignment variants.
- `/status-provider`, `/status-provider-info`, and `/status-provider-toast` commands.
- Provider status resolution for Anthropic, GitHub Copilot, Google, OpenAI, MiniMax, Kimi, and Ollama Cloud.

### Fixed

- Prioritize OpenCode `auth.json` over Claude CLI status for the Anthropic provider.
- Stabilized OpenCode validation and sidebar status layout.
- Cleaned up status-provider identity and plugin command registration.

[0.2.1]: https://github.com/MrDyslexia/status-provider/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MrDyslexia/status-provider/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MrDyslexia/status-provider/releases/tag/v0.1.0
