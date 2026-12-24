# Contributing to `opencode-antigravity-acp`

Thanks for your interest in contributing!

## Development Setup

1. Clone the repository and install dependencies with [Bun](https://bun.sh):

   ```bash
   git clone https://github.com/system1970/opencode-antigravity-acp.git
   cd opencode-antigravity-acp
   bun install
   ```

2. Run checks:

   ```bash
   bun run typecheck
   bun test
   bun run build
   ```

   - `bun run typecheck` runs `tsc --noEmit` on the server plugin (`src/**/*.ts`).
   - `bun run build` runs **typechecks only** — `tsc --noEmit` for `src/` and `tsc --noEmit -p gui/tsconfig.json` for the Desktop GUI (`gui/init.ts` + `gui/model.ts`). There is **no bundling step**, no `dist/`, and no `.cjs` GUI bundle: OpenCode loads `src/index.ts` directly, and OpenCode Desktop 2.6+ strips types and loads `gui/plugin.toml` + `gui/init.ts` directly.
   - `gui/tsconfig.json` is standalone (do not extend `@opencode/plugin/gui-experimental/tsconfig.json`, whose `${configDir}` include points into `node_modules`). It maps `@opencode/plugin` and `@opencode/ui` to `@opencode/plugin/gui-experimental/types/*.d.ts` and includes `opencode.d.ts` with `skipLibCheck: true` while strictly typechecking `gui/*.ts`.

3. Test locally in OpenCode by placing or symlinking the repo into `~/.config/opencode/plugins/opencode-antigravity-acp` (or adding it via `opencode plugin add` / `opencode.json` `plugins`), then running:

   ```bash
   opencode service restart
   ```

   - Sign in via `/connect` (or `opencode auth login` → **Antigravity (ACP)** → **Sign in with Antigravity CLI (agy)**). You can pass `--plugin-dir <repo>/gui` to `opencode-desktop` to test the GUI folder directly for one launch, or run `opencode-desktop --plugin-index` to inspect discovered GUI plugins.
   - In OpenCode Desktop, use **Settings > Extensions > Plugins → Reload** next to the plugin (or `Ctrl+R` to reload the window) after editing `gui/`. Desktop ties GUI capability approval (`server-rpc`) to the SHA-256 hash of the plugin files, so editing files in `gui/` may prompt you to approve the plugin again.

## Non-Negotiable Architecture & Safety Rules

Pull requests **must** preserve these core invariants:

- **Official ACP only:** Never extract OAuth tokens from Antigravity storage, spoof client headers, or call private Cloud Code / Antigravity HTTP endpoints directly. Only spawn the official `agy acp` binary and use standard ACP methods (including Google's documented `_meta.antigravity.systemPrompt.append` metadata).
- **Preserve OpenCode context & permission boundaries:**
  - Forward OpenCode context (`AGENTS.md`, skills, active agent role via `ctx.agent.get`, MCP/Code Mode guidance, and other plugins' system prompt additions) via `_meta.antigravity.systemPrompt.append` without replacing `agy`'s core system prompt. Do not reintroduce `input.system = []` / "zero system injection".
  - Keep `--include-default-customizations=false` by default (opt-in via `includeDefaultCustomizations: true` or `ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS=1` only).
  - Keep `agy` spawned with `dangerouslySkipPermissions: false` (`--dangerously-skip-permissions` is never added). Route non-`auto` built-in permission requests through `ctx.permission.assert`, and keep OpenCode's `plan` agent forcing `effectiveMode: "plan"`.
- **Loopback MCP relay security:** Keep `McpRelayServer` bound strictly to `127.0.0.1` on an ephemeral port, protected by its per-process 24-byte random `Authorization: Bearer` token (reject anything else with `401`), and started lazily only when relayable tools exist. Relayed tools must execute through OpenCode's own tool loop (as `providerExecuted: false` tool calls) so OpenCode permissions and hooks apply.
- **Fail-fast on upstream errors:** Keep the `retry` hook returning `{ retry: false }`. Do not add automatic retry loops on `429` / quota / permission errors, keep the 60-second per-pool cooldown circuit breaker, and never emit retryable stream errors on plugin unload.
- **Zero overhead for non-ACP models:** Do not eagerly spawn `agy acp`, bind `McpRelayServer` when no relayable tools exist, or attach global SSE/event work for non-ACP providers. Keep provider-specific hooks scoped with `{ providerID: ACP_PROVIDER_ID }`.
- **Slimmed RPC contract:** `AcpRpc` exposes exactly `getState`, `setMode`, `resetSession`, and `reloadModels`. State returned by `getState`/`setMode`/`resetSession` must match `AcpSessionState` (including `effectiveMode`, no `codeModeEnabled`); do not add shim methods back. Keep `src/rpc.ts` and `gui/init.ts` in sync.
- **Psychoscript GUI rules:**
  - `gui/plugin.toml` (`contract = "1.22"`, `capabilities = ["server-rpc"]`) is loaded directly by OpenCode Desktop — never reintroduce `dist/gui-experimental.cjs` or a Vite build. `bun run build` stays typecheck-only.
  - `gui/init.ts` `show` must be synchronous and read cached values only. Do RPC calls in async handlers/background promises, cache results per session, and call `changed.Fire()` after cache updates to redraw.
  - Unwrap the `{ output: ... }` envelope from `Server.RpcAsync` responses (`res.json.output`) and pass `{ directory: props.directory }` in `ServerRequestOptions` so calls route to the session's workspace.
  - `gui/` runs in the Psychoscript VM, not Node: no `process`, no `node:*` imports, no `globalThis`/`Proxy` assumptions. Keep `gui/model.ts` pure with zero runtime imports so `bun test test/gui-model.test.ts` can test labels and menu callbacks deterministically.

## Submitting Changes

1. Fork the repository and create a topic branch (`git checkout -b fix/my-change`).
2. Add or update unit tests in `test/` for your changes (`test/gui-model.test.ts` for GUI model logic, `test/plugin.test.ts` for RPC/plugin wiring).
3. Ensure `bun run typecheck`, `bun test`, and `bun run build` all pass.
4. Open a pull request with a clear summary of what changed and how it was tested.

## Releasing

Releases publish to npm automatically — no tokens, no 2FA prompts:

1. Bump the version in all four places so they match:
   - `package.json` (`version`)
   - `gui/plugin.toml` (`version`)
   - `src/acp/client.ts` (`clientInfo.version` in `initialize`)
   - `src/tools/mcp-relay.ts` (`serverInfo.version` in MCP `initialize`)
2. Commit, then tag and push: `git tag vX.Y.Z && git push origin main vX.Y.Z` (the tag must equal `package.json` `version`, or CI fails loudly).
3. The `publish` workflow runs `typecheck` + `test` + `build`, then `npm publish --provenance` via OIDC trusted publishing.

One-time setup (repo owner only): on npmjs.com, open the package Settings → Trusted Publisher and add this GitHub repository. After that, publishing needs no stored secrets.
