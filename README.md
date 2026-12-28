# opencode-antigravity-acp

[![npm](https://img.shields.io/npm/v/opencode-antigravity-acp.svg)](https://www.npmjs.com/package/opencode-antigravity-acp)
[![CI](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Use your **Antigravity subscription models** inside **OpenCode Desktop & CLI** through Google's official local `agy acp` stdio protocol — with your OpenCode context (`AGENTS.md`, agent role, skills, MCP/Code Mode guidance), OpenCode tool bridging alongside native `agy` tools, `claude-agent`-style fork/session sync, and `/connect` sign-in.

![Antigravity ACP running Gemini 4 Hydrogen in OpenCode Desktop](./assets/screenshot.jpg)

---

## Terms of Service & Compliance — Read First

This plugin drives **only** the official local `agy acp --stdio --process-per-session` Agent Client Protocol server installed by Google. It never extracts OAuth tokens, never spoofs IDE/API headers, and never replays private HTTP endpoints.

- Antigravity Terms: https://antigravity.google/terms
- Why third-party clients are restricted: https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login
- ACP authentication docs: https://antigravity.google/docs/ide/extensions/acp#authentication
- Community ToS clarification: https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2

### `/connect` sign-in and live connection status

The provider registers with `activation: "auto"` under **Antigravity (ACP)**, so it shows up in OpenCode without manual provider plumbing. It also registers an OpenCode integration with an external auth method `antigravity-login` (**Sign in with Antigravity CLI (agy)**):

- Run **`/connect`** in OpenCode (or `opencode auth login` and choose **Antigravity (ACP)**), or click **Connect** on the provider in Desktop.
- Selecting the external method refreshes the ACP probe; `credential.switched` events for `antigravity-acp` also trigger a live probe of your local `agy`.
- When `agy` is missing (`missing`) or the probe/authentication fails (`failed`), the plugin reports live **`needs_auth`** connection status to OpenCode — including a hint to install `agy` and run `agy login` or `/connect` when the binary is absent — instead of silently failing later mid-turn.

### Auth boundary: `oauth-personal` vs `GEMINI_API_KEY` vs `agent-platform`

- **Consumer default (`oauth-personal`):** personal Google sign-in via your local `agy` CLI. After `initialize`, the plugin calls official ACP `authenticate` with `{ methodId: "oauth-personal" }` (ignoring benign "already authenticated" responses). Use this for normal personal Antigravity usage.
- **`GEMINI_API_KEY` (`gemini-api-key`):** if `GEMINI_API_KEY` is set (or `ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`), the plugin authenticates with `{ methodId: "gemini-api-key" }` using the Developer API key path documented for ACP. `gemini-api-key` requires `GEMINI_API_KEY` to be set.
- **`agent-platform`:** set `ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` (with `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` + Application Default Credentials) for Gemini Enterprise Agent Platform usage.
- You can force a method explicitly with `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform`, or set `providers.antigravity-acp.settings.authMethod` in `opencode.jsonc` (explicit setting wins over env).
- **oauth env scrub:** when the environment-resolved auth method (`ANTIGRAVITY_ACP_AUTH_METHOD`, else `gemini-api-key` if `GEMINI_API_KEY` is set, else `oauth-personal`) is `oauth-personal` or `oauth-business`, ambient `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed from the child process environment so stray API keys never override your OAuth login (case-insensitively on Windows). They are kept for `gemini-api-key` / `agent-platform`.

You are responsible for complying with the Antigravity Terms of Service, quota limits, and any Google policy changes. Every request runs against your real Antigravity account and shares your quota.

---

## Why ACP instead of OAuth / API-proxy plugins?

Plugins like OAuth token extractors or local reverse proxies pull credentials out of local storage and replay private Cloud Code / Antigravity HTTP endpoints with spoofed headers. Combined with automated retry loops on `429` responses, that pattern routinely triggers abuse bans.

This plugin follows the official-harness architecture used by tools like **T3 Code**, **Zed**, and OpenCode's own **`claude-agent`** integration:

| Aspect | OAuth / Proxy Plugins | `opencode-antigravity-acp` (official `agy acp` + OpenCode context & tools) |
| :--- | :--- | :--- |
| **Auth & headers** | Extracts OAuth tokens; spoofs IDE/API headers | None — spawns your local signed-in `agy acp` binary directly + official `authenticate` |
| **Protocol** | Unofficial private HTTP API emulation | Official stdio JSON-RPC Agent Client Protocol (`agy acp --stdio --process-per-session --include-default-customizations=false`) |
| **OpenCode context** | Raw outer-harness prompt dumped or stripped | `AGENTS.md`, active agent role, skills, MCP & Code Mode guidance, and other plugins' system text forwarded via Google's advertised `_meta.antigravity.systemPrompt.append`; `agy`'s own core system prompt stays intact |
| **Tool bridging** | Injected `<workspace_tools_bridge>` schemas | Hybrid: `agy` runs its native built-in file/shell tools; OpenCode MCP/plugin tools, `execute` (Code Mode), and `subagent` are bridged over an authenticated loopback HTTP MCP server (`oc`) and executed by OpenCode |
| **Session & cross-model sync** | Replays foreign model turns or loses context | Fingerprint-based `SessionRecord` sync (`fresh` / `continue` / `catch-up` / `changed`), `session/resume` across idle/reload, `session/fork` for OpenCode forks and compaction/generate side calls, and `<conversation-checkpoint>` catch-up |
| **429 / Quota error handling** | Often retries repeatedly in tight loops | Fail-fast (`retry` hook returns `{ retry: false }`), real AI SDK errors, and a 60s per-quota-pool circuit breaker |

---

## Features

- **OpenCode context, delivered properly:** `AGENTS.md`, active agent system role (via `ctx.agent.get`), skills, MCP and Code Mode guidance, late system additions, and system prompts from other OpenCode plugins are captured in `context`/`generate`/`compaction` hooks and passed through `_meta.antigravity.systemPrompt.append` on `session/new`, `session/resume`, and `session/fork`. `agy` keeps its own base system prompt; OpenCode's outer harness prompt (`system[0]`) and `core/date` / `core/environment` blocks (which `agy` supplies itself) are excluded to avoid duplication.
- **Clean `agy` customization isolation by default:** `agy acp` is spawned with `--include-default-customizations=false` by default so `~/.gemini` global customizations (rules, MCP servers, custom prompts) don't collide with the context OpenCode already provides. Opt back in with `includeDefaultCustomizations: true` or `ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS=1`.
- **Always-on OpenCode tool relay (no Pure ACP toggle):** OpenCode MCP tools, plugin tools, `execute` (Code Mode), and `subagent` are exposed to `agy` through one loopback HTTP MCP server named `oc` whenever at least one relayable tool exists (`mcpServers` attaches it automatically). Built-in file/shell tools in `NATIVE_SHADOWED_TOOLS` run natively inside `agy` instead. Calls into the relay are executed by **OpenCode** (as `providerExecuted: false` tool calls in the stream), so OpenCode permissions, hooks, and UI cards apply. The old Pure ACP / Code Mode popover toggle is gone.
- **Native tool cards for `agy` built-ins:** known `agy` tools use [OpenCode display names and fields](#native-tool-names) and are streamed with `providerExecuted: true` — `agy` still executes them natively and OpenCode renders familiar cards.
- **Natural questions bridge:** `agy`'s `ask_question` arrives via ACP form elicitation (`elicitation/create`, advertised in `clientCapabilities`) and is translated into OpenCode's native `question` tool flow so you answer in OpenCode's question UI, then mapped back into the ACP elicitation response.
- **`claude-agent`-style session sync, forks & cross-model continuity:**
  - Persists a fingerprint-based `SessionRecord` per OpenCode session in `ctx.storage` and decides between `fresh`, `continue` (only new user turns), `catch-up` (missed non-user history wrapped in `<conversation-checkpoint>`), and `changed` (edited/diverged history or dangling post-interrupt tool state).
  - Resumes idle/restarted sessions via `session/resume`, refreshes system prompt or relay tool catalog changes on a live session via `session/resume` without losing conversation, and re-applies model (`session/set_model` or `session/set_config_option` fallback) and permission mode (`session/set_mode`) as needed.
  - OpenCode forks (`session.fork.sessionID`) use `session/fork` on `agy`, and `compaction` / `generate` side calls run on dedicated temporary forked `agy` processes (`session/fork` with `newSession` + `<conversation-checkpoint>` fallback) so side work never blocks or pollutes your primary thread.
  - Interrupted-turn recovery skips OpenCode's partial assistant text copy when `agy` already owns the interrupted reply server-side, and starts cleanly on dangling tool calls or resubmits. Error and abort status on tool results is preserved via `toolError` / `toolAborted` metadata on continuations.
  - Cross-model switches (switching from a non-ACP model back to Antigravity, or between Antigravity models with missed history) catch up unseen turns from OpenCode history in `<conversation-checkpoint>` blocks (capped at 24,000 characters) followed by your latest user message and image attachments.
  - Switching away from Antigravity to a non-ACP model rewrites ACP-hosted `providerExecuted` tool calls/results into plain text (`sanitizeForNonAcpModel`) across `context`, `compaction`, `generate`, and `title` hooks, and drops/compacts compaction & media-ref parts cleanly for ACP turns (`sanitizeForAcpModel`).
- **Plan-mode coupling & permission modes:** Approval modes `auto`, `accept-edits`, `default` (Ask), and `plan` are configurable via `providers.antigravity-acp.settings.mode`, the ACP composer popover, or RPC. OpenCode's **`plan` agent automatically forces ACP `"plan"` mode** (`effectiveMode: "plan"`) and prevents auto-approval of built-in tools while active. Built-in permission prompts outside `auto` go through OpenCode's permission system (`ctx.permission.assert`).
- **Fail-fast retries & per-pool circuit breaker:** The `retry` hook returns `{ retry: false }` so OpenCode surfaces real AI SDK errors instead of retrying. Upstream quota/API errors trip a 60-second in-memory cooldown per quota pool (`claude-gpt` for Claude/GPT models vs `gemini` for Gemini/orchestrator models, `other` for anything else, and a global breaker on 403 `PERMISSION_DENIED`), shared across hot reloads within the server process.
- **Local heuristic titles:** OpenCode `title` requests for Antigravity models derive a short title locally from the user's message (unwrapping OpenCode's title wrapper framing) instead of burning a billed ACP turn.
- **Accurate token & context usage reporting:** tracks live `usage_update` context size and per-turn `session/prompt` usage (preserving usage on interrupts, ignoring bogus `used: 0` updates, and resetting `lastContextUsed` between turns so usage never bleeds across turns).
- **Robust process & session lifecycle:**
  - Idle process retirement after 5 minutes (`IDLE_MS`) while keeping `SessionRecord` + `acpSessionId` for `session/resume` on the next turn.
  - Subagent processes retire when the `experimental.idle` hook reports a finished child session with no background work.
  - `session.deleted` cleans up session entries, relay routes, and stored records; `session.execution.interrupted` cancels the ACP turn; succeeded/failed turns arm idle retirement.
  - **10-second reload handover:** `createSessionRegistry()` (`defaultRegistry` is module-scoped) adopts live `agy acp` processes across plugin hot reloads within a 10s window instead of killing and respawning them.
  - Process-group teardown (`detached` on non-Windows, `windowsHide` on Windows), stdio guards, prompt deadlines, `AbortSignal` cancellation, and active-turn interruption.
- **Dynamic live model & reasoning-effort catalog:** probes `agy acp` (`session/new` `models.availableModels` + `configOptions`), caches the catalog in OpenCode plugin storage (6h TTL, preserving previously discovered models as `deprecated` when absent from a live probe), and exposes each model with its reasoning-effort variants (`low`, `medium`, `high`, `xhigh` where supported) plus `bridgeGeneration` cache-busting across plugin reloads. Refresh anytime from the popover's **Reload models** row.
- **Zero impact on normal OpenCode usage:** `agy acp` processes start lazily only for `antigravity-acp` models, and `McpRelayServer` starts lazily only when relayable tools exist. Instruction, `model.request`, and `retry` hooks are scoped to `providerID: "antigravity-acp"`; unscoped message hooks leave non-ACP messages untouched unless they contain prior Antigravity `providerExecuted` tool parts that must be converted to text.
- **Psychoscript Desktop popover (OpenCode Desktop 2.6+):** loaded directly from `./gui-experimental` → `./gui/plugin.toml` — no bundler, no `.cjs` build.

---

## Configuration (`opencode.jsonc`)

All settings live under `providers.antigravity-acp.settings` and are resolved by `resolveAcpConnectionSettings`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "antigravity-acp": {
      "settings": {
        // Path to the agy binary. Optional — defaults to AGY_BIN, then PATH, then common install dirs.
        "binaryPath": "/opt/homebrew/bin/agy",
        // oauth-personal | oauth-business | gemini-api-key | agent-platform
        // Optional — defaults to ANTIGRAVITY_ACP_AUTH_METHOD, else gemini-api-key when GEMINI_API_KEY is set, else oauth-personal.
        "authMethod": "oauth-personal",
        // Optional custom Gemini/Antigravity config directory (supports ~; passed as --gemini-dir).
        "geminiDir": "~/.gemini",
        // Optional app data directory (supports ~; passed as --app-data-dir).
        // "appDataDir": "~/Library/Application Support/Antigravity",
        // Default false → passes --include-default-customizations=false so ~/.gemini customizations
        // do not duplicate OpenCode context. Set true to opt back in.
        "includeDefaultCustomizations": false,
        // Default approval mode: auto | accept-edits | default (Ask) | plan (default: "auto").
        "mode": "auto"
      }
    }
  }
}
```

The same six keys (`binaryPath`, `authMethod`, `geminiDir`, `appDataDir`, `includeDefaultCustomizations`, `mode`) can also be overridden per model or per request via model `settings` / call `options` (merged by `registerAisdk`). Picking a mode in the Desktop popover sets `modeOverridden` for the live session so turns keep your chosen mode rather than resetting to the configured `mode` each turn.

### Environment variables

Set these in the environment of the process that loads the plugin (or in `agy`'s launch environment where noted).

| Variable | Behavior |
| :--- | :--- |
| `AGY_BIN` | Overrides the `agy` binary path (same as `settings.binaryPath` when set via settings). |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | Forces `oauth-personal` \| `oauth-business` \| `gemini-api-key` \| `agent-platform` (overridden by explicit `settings.authMethod`). |
| `GEMINI_API_KEY` | When present and no explicit auth override exists, selects `gemini-api-key` auth; scrubbed from `agy` env for `oauth-personal` / `oauth-business`. |
| `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` | Project/location used by `agent-platform` auth (with Application Default Credentials). |
| `ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS` | Set to `1` to include `~/.gemini` default customizations when `settings.includeDefaultCustomizations` is not explicitly set (default is `false`). |
| `ANTIGRAVITY_ACP_NATIVE_TOOLS` | On by default; `off` restores `acp_<name>` and raw inputs for native `agy` tool card display. |
| `ANTIGRAVITY_ACP_PREAMBLE` | `off` disables the [optional preamble](#optional-preamble), even if a file is configured. Otherwise a populated file is required. |
| `ANTIGRAVITY_ACP_PREAMBLE_FILE` | Overrides `~/.config/opencode/antigravity-acp-preamble.md`. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | Only `1` enables [native tool shape logging](#debugging-tool-shapes). |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | Overrides `antigravity-acp-toolcalls.jsonl` in the OS temporary directory. |

---

## Safety Guardrails & Honest Risks

### Built-in Guardrails

1. **Zero token extraction / zero spoofing:** Never reads Antigravity auth databases or modifies official `agy` headers or binaries, and never calls private Antigravity HTTP endpoints.
2. **Advertised context append, core prompt intact:** OpenCode instructions are appended via Google's documented `_meta.antigravity.systemPrompt.append` metadata field rather than replacing `agy`'s system prompt. `agy` runs with `--include-default-customizations=false` by default to avoid uncontrolled global rule injection from `~/.gemini`.
3. **Authenticated loopback-only tool relay:** The MCP relay binds strictly to `127.0.0.1` on an OS-assigned ephemeral port and rejects every request without the exact per-process 24-byte random `Authorization: Bearer <token>` (`401` otherwise). Relay calls execute inside OpenCode with OpenCode's own permissions.
4. **No `--dangerously-skip-permissions`:** `agy` is spawned with `dangerouslySkipPermissions: false`. Outside `auto` effective mode, built-in permission requests from `agy` go through `ctx.permission.assert` in OpenCode. OpenCode's `plan` agent forces `effectiveMode: "plan"`.
5. **Fail-fast attempt-1 circuit breaker:** Detects upstream API/quota errors (`RESOURCE_EXHAUSTED`, `Individual quota reached`, `code 429`, `code 403`, `PERMISSION_DENIED`, `API error (attempt N)`), terminates the turn/process, surfaces a real stream error, returns `{ retry: false }` from the `retry` hook, and trips a 60-second per-pool cooldown (global on 403/`PERMISSION_DENIED`).
6. **Clean plugin disable / reload:** Disposing mid-turn closes streams cleanly; hot reloads hand over live `agy acp` processes for 10 seconds via the shared session registry.

### Honest Risks to Know

- **Not zero-risk:** Every request runs against your real Antigravity account and shares your Antigravity usage quota. Upstream terms of service, rate limits, or `agy acp` flags can change at Google's discretion.
- **Local CLI requirement:** Requires `agy` installed and authenticated on your machine. `agy` must support `--include-default-customizations` and `_meta.antigravity.systemPrompt.append` (kept on a recent Antigravity CLI release).
- **Native tool execution boundary:** Built-in file/shell/search tools execute inside `agy` natively, not through OpenCode's local `read`/`edit`/`bash` tool implementations (see [Limitations](#limitations)).
- **GUI surface stability:** The Desktop popover uses OpenCode's Psychoscript `gui-experimental` API at `contract = "1.22"`, which OpenCode marks experimental and may evolve in future Desktop releases.

---

## Prerequisites

1. **OpenCode** `>= 2.6.0` (the server plugin targets `@opencode/plugin` `^2.6.0`).
2. **OpenCode Desktop** `2.6+` supporting Psychoscript `contract = "1.22"` for the composer popover (tested against `@opencode/plugin` `2.6.7` types). The server plugin and RPC work without Desktop.
3. **Antigravity CLI (`agy`)** installed and signed in (`agy --version` should work, `agy login` / `/connect` to authenticate).
   - If OpenCode Desktop launches from a GUI menu without `~/.local/bin` or `/opt/homebrew/bin` in `PATH`, the plugin probes `PATH` plus common install locations (`~/.local/bin/agy`, `~/bin/agy`, `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`, `/opt/Antigravity/bin/agy`, `/usr/bin/agy`, and Windows equivalents). You can also set `AGY_BIN=/path/to/agy` or `settings.binaryPath`.

---

## Installation

### Option 1: Install via OpenCode CLI (Recommended)

```bash
opencode plugin add opencode-antigravity-acp
opencode service restart
```

*(You can also install directly from GitHub via `opencode plugin add github:system1970/opencode-antigravity-acp`.)*

### Option 2: Clone into OpenCode's Auto-Discovered Plugin Folder

OpenCode v2 automatically discovers local plugins placed under `~/.config/opencode/plugins/` — no bundling or GUI build step is required because OpenCode loads `src/index.ts` directly and Desktop loads `gui/plugin.toml` directly from TypeScript source:

```bash
git clone https://github.com/system1970/opencode-antigravity-acp ~/.config/opencode/plugins/opencode-antigravity-acp
cd ~/.config/opencode/plugins/opencode-antigravity-acp && bun install
opencode service restart
```

After restarting the OpenCode service:

1. Run **`/connect`** (or `opencode auth login` → **Antigravity (ACP)**) if status shows `needs_auth`.
2. Press `Ctrl+R` in OpenCode Desktop (or use **Settings > Extensions > Plugins → Reload**) so Desktop picks up the GUI plugin, approve its `server-rpc` capability prompt if asked, and select any model under **Antigravity (ACP)** in the model picker.

---

## Controls & Desktop GUI

When an **Antigravity (ACP)** model is selected in the composer, an **`ACP: …`** pill (sliders icon) appears above the composer. When another provider's model is selected in the active composer, the pill hides itself.

The GUI is a **Psychoscript** plugin in `gui/`:

- `gui/plugin.toml` — `id = "antigravity-acp"`, `version = "0.2.2"`, `contract = "1.22"`, `entry = "init.ts"`, `capabilities = ["server-rpc"]`.
- `gui/init.ts` — `plugin.defineWindow` window half calling `ctx.AddComposerPill`. `show` is **synchronous** and reads a per-session in-memory cache; missing or stale (`> 2s`) entries trigger background `Server.RpcAsync` calls (passing `{ directory: props.directory }` so requests reach the right workspace server/directory) and redraw via `ctx.CreateSignal().Fire()`. RPC responses are read from their `{ output: ... }` envelope. Errors are caught so no unhandled rejection escapes `show`.
- `gui/model.ts` — pure label and menu-row builders (`MODE_LABELS`, `pillLabel`, `buildMenuRows`), unit-tested in `test/gui-model.test.ts`.
- OpenCode Desktop loads `plugin.toml` and type-strips/loads `init.ts` + `model.ts` directly. **There is no Vite build and no `dist/gui-experimental.cjs`** (legacy `@opencode/plugin/gui` SolidJS bundles were removed).

### Pill labels

| Situation | Pill label |
| :--- | :--- |
| State not loaded yet | `ACP` |
| Connected, `mode === effectiveMode` | `ACP: Auto` / `ACP: Accept edits` / `ACP: Ask` / `ACP: Plan` |
| `effectiveMode !== mode` (OpenCode `plan` agent overriding a non-plan configured mode) | `ACP: Plan (agent)` |
| Not connected and starting (`starting: true`) | `ACP: <Label>…` |
| Not connected and not starting | `ACP: <Label> (off)` |

### Popover rows

1. **`Auto`** (`mode-auto`) — Sets ACP mode `auto`. Auto-approves built-in permission requests unless overridden by an active `plan` agent.
2. **`Accept edits`** (`mode-accept-edits`) — Sets ACP mode `accept-edits`; built-in permission requests route to OpenCode permissions (`ctx.permission.assert`).
3. **`Ask`** (`mode-default`) — Sets ACP mode `default`; built-in permission requests route to OpenCode permissions.
4. **`Plan`** (`mode-plan`) — Sets ACP mode `plan` (creates a plan before making changes).
   - The row matching the configured `state.mode` shows `✓` in its detail.
5. **Status** (`status`, non-clickable) — Shows `Plan (OpenCode agent)` when `effectiveMode !== mode`, otherwise `Loading…`, `Starting…`, `Connected`, `Busy`, or `Disconnected`.
6. **Reset session** (`reset-session`) — Calls `resetSession` RPC: interrupts any active turn, disposes the current ACP session/process handle, and removes the stored `SessionRecord` (also clearing session error/usage/model tracking while keeping the configured mode). The next prompt starts a clean ACP session. Replaces the old `/agy-reset` slash command.
7. **Reload models** (`reload-models`) — Calls `reloadModels` RPC: runs a fresh live probe of `agy acp` and `ctx.provider.reload()`, returning the refreshed `modelCount` and updating OpenCode's provider model entries. Replaces the old `/agy-reload` slash command.

### RPC surface (`src/rpc.ts`)

`AcpRpc` (`id = "antigravity-acp"`, also exported from `"opencode-antigravity-acp/rpc"`) exposes exactly four methods:

| Method | Input | Output |
| :--- | :--- | :--- |
| `getState` | `{ sessionID }` | `AcpSessionState` |
| `setMode` | `{ sessionID, mode }` (`"auto"` \| `"accept-edits"` \| `"default"` \| `"plan"`) | `AcpSessionState` |
| `resetSession` | `{ sessionID }` | `AcpSessionState` |
| `reloadModels` | `{}` | `{ modelCount: number }` |

`AcpSessionState` fields: `sessionID`, `mode`, `effectiveMode`, `starting`, `acpSessionId`, `connected`, `busy`, `modelCount`, `relayedToolCount`, `lastError`, `cooldownUntil`.

The legacy `setCodeMode` and `warmSession` methods, `codeModeEnabled` state field, and pre-warming on model selection have been **removed**.

---

## How it works

### 1. Context pipeline (`src/instructions.ts`, `src/language-model.ts`)

- On `context`, `generate`, and `compaction` hooks scoped to `antigravity-acp`, the plugin reads the active agent's system role via `ctx.agent.get({ agentID })` and extracts OpenCode instruction blocks from `event.system` (skipping `system[0]`, OpenCode's own harness prompt, and the `core/date` / `core/environment` blocks `agy` writes itself).
- Late system text added after that snapshot (`extractLateSystemAppend` / `extractLateSystemTexts`) is also included so hooks that append late reminders or plugin instructions are not lost.
- For primary turns (and branch/side calls tied to a parent `sourceID`), `composeSystemPromptAppend` builds:
  1. `<runtime_info>` marker (tells the model it runs in OpenCode via ACP)
  2. `# Agent role (from OpenCode)` with the active agent's system prompt
  3. OpenCode instructions (`AGENTS.md`, skills, MCP & Code Mode guidance, other plugins' system text)
  4. Late system additions (deduplicated)
  5. Optional [owner preamble](#optional-preamble)
- That string is sent on `session/new`, `session/resume`, and `session/fork` as `_meta: { antigravity: { systemPrompt: { append } } }`. `agy` appends it to its own core system prompt.
- `title` side calls (no fork source) forward the prompt's `system` messages as their `systemPromptAppend`; `compaction` and `generate` fork from the current session when its `SessionRecord` is a matching usable prefix and use the composed context block. Fresh or diverged parent history falls back to `session/new` with full catch-up.

### 2. Hybrid tool execution (`src/tools/names.ts`, `src/tools/mcp-relay.ts`, `src/acp/sessions.ts`)

- **Native `agy` built-ins (Hybrid mode):** `NATIVE_SHADOWED_TOOLS` = `read`, `write`, `edit`, `multiedit`, `apply_patch`, `bash`, `shell`, `grep`, `glob`, `ls`, `list`, and `question`. These are omitted from the MCP relay so `agy` runs its own native built-in tools (`run_command`, `read_file`, `edit_file`, etc.). Their ACP `tool_call` updates are mapped with `mapNativeTool` and streamed with `providerExecuted: true` so OpenCode displays native cards while `agy` executes and reports results.
- **Relayed OpenCode tools:** Everything else in the turn's OpenCode tool catalog — external MCP tools, plugin-defined tools, `execute` (Code Mode), `subagent` — is published over one `McpRelayServer` instance (`http://127.0.0.1:<ephemeral>/mcp/<sessionID>`, MCP server name `oc`) and attached in `mcpServers` as `{ type: "http", name: "oc", url, headers: [Authorization: Bearer …] }`. If the relay catalog is empty, `mcpServers` is `[]` and the HTTP server never starts.
  - Long tool names are normalized to safe ≤64-char names with hash suffixes to avoid collisions, and descriptions for `execute` (Code Mode `tools.<namespace>.<tool>(...)` / `search(...)`) and `subagent` (agents `explore`, `general`, `build`, `plan`, optional `model`) are enriched so `agy` knows how to call them.
  - When `agy` calls a relayed MCP tool, the HTTP handler parks the request and emits `tool-call` stream parts to OpenCode with `providerExecuted: false` and the **original OpenCode tool name**. OpenCode then executes the tool through its normal pipeline (permissions, hooks, progress UI).
  - OpenCode's tool result arrives in the next continuation prompt, is matched to the parked call (`extractToolResultsFromPrompt` + `toolError`/`toolAborted` flags), and resolves the pending MCP HTTP response back to `agy` — then `agy` continues its native turn.

### 3. Permission modes & Plan coupling (`src/acp/permission.ts`, `src/acp/sessions.ts`)

- Configured `mode` defaults to `"auto"` (or `settings.mode`), and `effectiveMode = resolveEffectiveMode(configuredMode, lastAgent)` evaluates to `"plan"` whenever the active turn's agent is OpenCode's `plan` agent, otherwise `configuredMode`.
- `effectiveMode` is applied to `agy` via `session/set_mode` whenever it changes on a live session and after `session/new`/`resume`/`fork`.
- On `session/request_permission` from `agy`:
  - Relay-prefixed tools whose strict `name` (`mcp_oc_*` or `mcp__oc__*`) resolves to a registered tool in the active relay catalog are auto-acknowledged because OpenCode already enforces permissions when it executes them. Titles, kinds, substring matches, and unregistered lookalikes never grant relay trust.
  - Otherwise, if `effectiveMode === "auto"`, built-in requests are allowed.
  - Otherwise (any non-`auto` mode, **including when `plan` agent forces `effectiveMode: "plan"`**), the request's kind/name and file/command/url locations are mapped to an OpenCode permission `action` (`bash`, `edit`, `read`, `webfetch`, or tool name) and `resources`, and checked with `ctx.permission.assert({ sessionID, agent, action, resources, metadata })`. Approval selects `agy`'s allow option; rejection selects reject/cancel.
- Permission overrides from the popover call `setMode` RPC, which updates `configuredMode`, pins `modeOverridden = true`, applies `session/set_mode` to a live session immediately, and returns fresh `AcpSessionState`.

### 4. Session sync, forks & side calls (`src/sync/*`, `src/acp/sessions.ts`)

- **Fingerprints:** Conversation history is grouped into user/assistant turns and hashed (ignoring `reasoning` parts). Each session's `SessionRecord` (`acpSessionId`, hashed history groups, `interrupted` flag, delivered state) is persisted in `ctx.storage`.
- **`decideSync` decisions:**
  - `fresh` — no saved record, or nothing in the saved prefix matches: `session/new` with prompt blocks from index 0.
  - `continue` — all saved history matched and only new `user` messages follow: send only the tail from `decision.start` on the live (or `session/resume`d) ACP session.
  - `catch-up` — saved history matched, but non-user turns are missing (e.g., you ran turns on another model): send `<conversation-checkpoint>` containing prior missed messages (24k char budget) followed by the trailing user messages and images.
  - `changed` — saved history prefix diverged/edited, or an interrupted record has a dangling tool call or no new user message to send: fresh `session/new` with `<conversation-checkpoint>` context from the prompt so `agy` isn't stuck on mismatched tool state.
- **Resume & hash refresh:** When a process was idle-retired or no live session handle exists, the plugin calls `session/resume` with the stored `acpSessionId` (falling back to `session/new` only when `agy` reports the session cannot be resumed/read, or unsupported method codes). On a live session where only `systemPromptAppend` or the relay tool catalog changed (`systemHash`/`toolsHash`/`relayUrl` mismatch), it calls `session/resume` on the existing ACP session to apply the new suffix/tools without resetting conversation.
- **OpenCode forks & side calls:** OpenCode sessions created by forking carry `session.fork.sessionID`, forwarded via `x-opencode-fork-source`. Primary turns with a `sourceID` (and child sessions with no record yet) load the parent's `SessionRecord` and fork only when `decideSync` yields a usable `continue`/`catch-up` prefix. They send from that decision's `start`, including `<conversation-checkpoint>` for unseen non-ACP turns; fresh/changed history or an unsupported fork falls back to `newSession` + full catch-up. `compaction` and `generate` requests follow the same parent-sync rule on **separate temporary `agy` processes** (and temporary MCP relay routes) so summarization/generation never interleaves with or mutates the main thread's turn state. Both fork and new-session side paths apply the requested model/variant/effort and effective mode before prompting; tool calls made inside side calls are relayed and continued on that temporary process until it finishes.

### 5. Lifecycle & hot reload

- **Idle retirement:** 5 minutes after a turn finishes or fails, idle session processes are disposed while the stored `SessionRecord` and `acpSessionId` allow `session/resume` on the next prompt. `starting` is only true while a session is actively being established.
- **Subagent retirement:** `experimental.idle` retires sessions with `parentID` once they have no `background` tasks running.
- **Reload handover:** `defaultRegistry` is anchored on `globalThis` with `Symbol.for("opencode-antigravity-acp.sessionRegistry.v1")`, so cache-busted entry-module evaluations share it. When the plugin scope disposes (hot reload), entries move to `handoverEntries` for 10 seconds (`HANDOVER_MS`) with streams closed rather than processes killed; a new plugin instance attaching within that window adopts the live `agy` process without a second `session/new`. The registry-owned MCP relay server keeps the same URL across handover, avoiding an unnecessary resume when configuration is unchanged. If nothing reattaches within 10s, processes and the relay listener are disposed; relay state resets so a later attachment starts cleanly.
- **Event cleanup:** `session.execution.interrupted` cancels the ACP turn, `session.deleted` removes session state and stored records.

---

## Native tool names

Known `agy` tool calls show as native OpenCode cards by default (`providerExecuted: true` — `agy` still executes the tools and OpenCode renders native display). Only the displayed names and inputs change. Unknown names with no recognized kind — or recognized shapes missing a required field — fall back to `acp_<name>` with raw inputs unchanged. Set `ANTIGRAVITY_ACP_NATIVE_TOOLS=off` to use `acp_<name>` and raw inputs for all native calls.

| `agy` tool names | Fallback ACP kind | OpenCode name | Example fields |
| :--- | :--- | :--- | :--- |
| `run_command`, `execute` | `execute` | `bash` | `CommandLine` (also `command`/`cmd`/`commandLine`) → `command`, `title`/`toolSummary`/`summary` → `description` (defaults to short command excerpt), `Cwd`/`cwd` → `workdir` |
| `read_file`, `view_file` | `read` | `read` | `AbsolutePath` (also `TargetFile`/`path`/`file`/`filePath`) → `filePath`, `StartLine` → `offset`, `EndLine` → `limit` (computed as `EndLine - StartLine`) |
| `write_to_file` | `edit` (only with `content`/`CodeContent`) | `write` | `TargetFile`/`path` → `filePath`, `CodeContent`/`content` → `content` |
| `edit_file`, `replace_file_content`, `multi_replace_file_content` | `edit` | `edit` | `TargetFile`/`path` → `filePath`, `TargetContent` (or `old_string`/`Target`) → `oldString`, `ReplacementContent` (or `new_string`/`Replacement`) → `newString` |
| `grep_search`, `search` | `search` | `grep` | `Query` (also `query`/`pattern`) → `pattern`, `SearchPath`/`path` → `path` |
| `find_by_name` | — | `glob` | `Pattern`/`pattern` → `pattern`, `SearchDirectory`/`path` → `path` |
| `list_dir` | — | `list` | `DirectoryPath`/`path` → `path` (required) |
| `read_url_content`, `search_web` | `fetch` | `webfetch` | `Url`/`url` → `url` (required) |

Notes:

- Names take precedence over fallback kinds; field aliases are matched case-insensitively ignoring underscores (e.g. `target_file` matches `TargetFile`).
- Multi-edit cards map the first replacement chunk of `ReplacementChunks` / `chunks`.
- `list` requires a directory path and `webfetch` requires a URL; missing any required field falls back to `acp_<name>`.
- These calls are **display-only mappings**: OpenCode does not re-execute them locally. When you switch to a non-ACP model afterwards, they are converted to plain-text summaries by `sanitizeForNonAcpModel` so the next provider accepts the history.
- `agy`'s `ask_question` is handled separately over ACP elicitation and OpenCode's `question` tool (see [Features](#features)).

### Add support for another agy tool

1. Add one row to `toolMappings` in [`src/acp/native-tool-map.ts`](src/acp/native-tool-map.ts): list the `agy` `names`, the OpenCode `toolName`, and field aliases for each display field. Add a fallback `kind` (and `kindRequiresField` if needed) only if it reliably identifies that shape.
2. Add one case to `examples` in [`test/native-tool-map.test.ts`](test/native-tool-map.test.ts) with a representative, sanitized input and the expected display fields. Run `bun test test/native-tool-map.test.ts`.

---

## Optional preamble

You can append an optional owner preamble to the end of the `systemPromptAppend` suffix (after the runtime marker, agent role, OpenCode instructions, and late system text).

Create `~/.config/opencode/antigravity-acp-preamble.md` under your home directory or point `ANTIGRAVITY_ACP_PREAMBLE_FILE` to another file. `ANTIGRAVITY_ACP_PREAMBLE=off` disables both paths.

Behavior (`src/preamble.ts`):

- No preamble is included unless the selected file exists, is a regular file of at most **64 KiB**, and renders to nonblank text. If `ANTIGRAVITY_ACP_PREAMBLE_FILE` is set, that file alone is used — there is no fallback to the default path when the override is missing, unreadable, or blank.
- Substitutes `{{SESSION_ID}}` (the OpenCode session ID) and `{{DIRECTORY}}` (the session's working directory) and caps the rendered text at **4,000 characters**. File lines are otherwise preserved verbatim (no line filtering).
- The rendered text is included in `systemPromptAppend` and sent via `_meta.antigravity.systemPrompt.append` on `session/new`, `session/resume` (including automatic re-resume when the rendered preamble changes the system hash on a live session), and `session/fork`. It is not injected as a user message block.
- For non-branch side calls (`title` without `sourceID`, etc.) it is not appended.

The rendered text goes to the model, including any substituted values. Include only information you intend to share. See the [generic example](https://github.com/system1970/opencode-antigravity-acp/blob/main/examples/antigravity-acp-preamble.example.md).

---

## Debugging tool shapes

Set `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` to log native tool shapes as JSON Lines (`{ name, kind, rawInput, mappedTo }`). The plugin attempts one write per exact `agy` name/kind pair per plugin process and prints one warning to stderr when logging is enabled. Logged values are redacted (home directory path → `~`, email addresses → `<email>`, Bearer and common token patterns and long token-like strings → `<redacted>`) before individual strings are truncated to 300 characters. Logging is off unless explicitly enabled; the output path alone does not enable it.

Files are opened with `O_NOFOLLOW` and `0600` creation permissions and only appended when they are regular files with a single hard link owned by you (mode `0600`; ownership/mode checks skipped on Windows). Files failing those checks are skipped cleanly without interrupting the tool stream.

**Privacy:** Redaction is best-effort and the log can still contain command and file snippets. Keep it private and review it before sharing any excerpt.

---

## Limitations

- **Built-in file/shell tools run inside `agy`, not OpenCode's local tool hooks:** In Hybrid mode `agy` executes its native built-ins (`run_command`, `read_file`, `edit_file`, etc.) itself. OpenCode renders them as native display cards (`bash`, `read`, `edit`, … with `providerExecuted: true`), and non-`auto` permission prompts route through `ctx.permission.assert`, but OpenCode's local `read`/`edit`/`bash` tool implementations, file-state cache, and local tool-specific hooks do not run for them. Custom OpenCode MCP tools, plugin tools, `execute` (Code Mode), and `subagent` **do** execute in OpenCode via the relay loop. `question` is driven via OpenCode's `question` tool when `agy` sends an `ask_question` elicitation (and requires `question` to be in the turn's tool allowlist).
- **`providerExecuted` tool cards don't transfer natively to non-ACP models:** When switching from Antigravity to another provider mid-session, prior Antigravity native tool calls/results are converted to plain-text summaries rather than replayed as protocol-native tool calls.
- **Catch-up history budget:** Diverged (`changed`/`fresh` on an existing conversation) or cross-model `catch-up` sync serializes prior messages into `<conversation-checkpoint>` text capped at 24,000 characters (oldest checkpoint lines are dropped first; image parts inside checkpoint history become text placeholders, while trailing user images are sent as real image blocks).
- **In-memory cooldowns & mode overrides:** The 60s quota-pool circuit breakers live on the shared registry (surviving hot reload within the same server process, resetting on full service restart). Popover `setMode` overrides last for the live entry until reset/reload or another `setMode` call.
- **Desktop-only GUI, experimental contract:** The popover requires OpenCode Desktop with Psychoscript `contract "1.22"` support. CLI/TUI users can set `mode` in `opencode.jsonc` or call the `setMode` / `resetSession` RPC directly.

---

## Troubleshooting

- **`needs_auth` / "Antigravity CLI (`agy`) is not installed":**
  - Install the Antigravity CLI and run `agy login`, or run `/connect` and choose **Sign in with Antigravity CLI (agy)**.
  - If `agy` works in your terminal but Desktop reports `missing`, Desktop's GUI `PATH` likely lacks your shell's bin directory: set `AGY_BIN=/full/path/to/agy` or `providers.antigravity-acp.settings.binaryPath` (see [Prerequisites](#prerequisites)) and restart OpenCode (`opencode service restart`).
  - If `agy` is installed but status is `needs_auth` with an error message, run `agy` once in a terminal to complete sign-in, then `/connect` again to re-probe.
- **The `ACP` popover doesn't appear in Desktop:**
  - Confirm OpenCode Desktop is 2.6+ with Psychoscript `contract "1.22"` support and that you restarted after installing/updating the plugin.
  - Confirm the composer's selected model belongs to **Antigravity (ACP)** (`providerId === "antigravity-acp"`) — the pill intentionally hides for other providers' models.
  - Open **Settings > Extensions > Plugins** in Desktop and check that `Antigravity (ACP)` is enabled; click **Reload**, or reload the window (`Ctrl+R`).
  - If you cloned or edited `gui/` files locally, Desktop asks you to re-approve the plugin's capabilities (`server-rpc`) whenever its files' SHA-256 hash changes. Approve the prompt.
  - Run `opencode-desktop --plugin-index` to see how Desktop discovered the plugin and whether its manifest (`gui/plugin.toml`) reported an error. The server plugin logs warnings and ignores legacy `.cjs` bundles; this plugin ships `gui/plugin.toml` only.
- **429 / quota cooldown errors:** The plugin intentionally fails fast (`{ retry: false }`) and cools down the affected quota pool (`claude-gpt` or `gemini`) for 60s rather than hammering Google's API. Wait for the cooldown to expire (remaining seconds are in the error message and `cooldownUntil` in `getState`) or switch to a model in the other quota pool. Retrying immediately will not bypass the breaker.
- **Model list looks stale:** Use **Reload models** in the ACP popover (`reloadModels` RPC) to force a live probe of `agy acp` and provider reload. Previously discovered models missing from the probe remain listed as `deprecated` so existing sessions referencing them don't break.
- **Session state feels stuck or history diverged:** Use **Reset session** in the ACP popover (`resetSession` RPC) to dispose the current `agy` session handle and stored record; the next message starts a fresh session. Normal cross-model switches and forks should not need a manual reset — they catch up automatically.

---

## Development

```bash
bun install
bun run typecheck   # tsc --noEmit on src/**/*.ts
bun test            # unit & integration tests (bun:test)
bun run build       # tsc --noEmit && tsc --noEmit -p gui/tsconfig.json (typechecks only)
```

`bun run build` performs no bundling and writes no `dist/` artifacts. Both OpenCode server (`src/index.ts`) and Desktop Psychoscript GUI (`gui/plugin.toml` → `gui/init.ts` → `gui/model.ts`) load TypeScript source directly. See [CONTRIBUTING.md](./CONTRIBUTING.md) for local testing with OpenCode Desktop, GUI capability approvals, and safety invariants.

## Contributing & Security

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflow and safety invariants.
- See [SECURITY.md](./SECURITY.md) for the security model and reporting guidelines.

## License

[MIT](./LICENSE) © system1970
