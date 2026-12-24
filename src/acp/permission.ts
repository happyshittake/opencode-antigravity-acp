import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type {
  AcpPermissionOption,
  AcpPermissionOutcome,
  AcpPermissionRequestParams,
} from "./client.js"
import type { AcpMode } from "./options.js"

export function resolveEffectiveMode(configuredMode: AcpMode, agent?: string): AcpMode {
  return agent === "plan" ? "plan" : configuredMode
}

function pickAllowOptionId(opts: ReadonlyArray<AcpPermissionOption>): string {
  const allow =
    opts.find((o) => (o.kind ?? "").toLowerCase().startsWith("allow")) ??
    opts.find((o) => /allow/i.test(o.optionId))
  return allow?.optionId ?? opts[0]?.optionId ?? "allow_once"
}

function pickRejectOptionId(opts: ReadonlyArray<AcpPermissionOption>): string | undefined {
  const reject =
    opts.find((o) => (o.kind ?? "").toLowerCase().startsWith("reject")) ??
    opts.find((o) => /reject|deny/i.test(o.optionId))
  return reject?.optionId
}

function allowOutcome(opts: ReadonlyArray<AcpPermissionOption>): AcpPermissionOutcome {
  return { outcome: "selected", optionId: pickAllowOptionId(opts) }
}

function denyOutcome(opts: ReadonlyArray<AcpPermissionOption>): AcpPermissionOutcome {
  const optionId = pickRejectOptionId(opts)
  return optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" }
}

function isRelayTool(params: AcpPermissionRequestParams): boolean {
  for (const raw of [params.toolCall?.name, params.toolCall?.title, params.toolCall?.kind]) {
    if (typeof raw !== "string" || !raw) continue
    if (raw.startsWith("mcp_oc_") || raw.startsWith("oc_") || raw.startsWith("mcp__oc__")) return true
    if (raw.includes("mcp_oc_") || raw.includes("mcp__oc__")) return true
  }
  return false
}

const BASH_NAMES = new Set(["execute", "bash", "run_command", "shell"])
const EDIT_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "apply_patch",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
])
const READ_NAMES = new Set(["read", "read_file", "view_file"])
const WEB_NAMES = new Set(["fetch", "web", "webfetch", "web_search", "websearch", "read_url_content", "search_web"])

function mapPermissionAction(params: AcpPermissionRequestParams): string {
  const kind = (params.toolCall?.kind ?? "").toLowerCase()
  const name = (params.toolCall?.name ?? params.toolCall?.title ?? "unknown").toLowerCase()
  for (const candidate of [kind, name]) {
    if (!candidate) continue
    if (BASH_NAMES.has(candidate)) return "bash"
    if (EDIT_NAMES.has(candidate)) return "edit"
    if (READ_NAMES.has(candidate)) return "read"
    if (WEB_NAMES.has(candidate)) return "webfetch"
  }
  return params.toolCall?.name ?? params.toolCall?.kind ?? "unknown"
}

function permissionResources(params: AcpPermissionRequestParams, action: string): string[] {
  const locations = Array.isArray(params.toolCall?.locations)
    ? params.toolCall.locations
        .map((l) => l?.path)
        .filter((p): p is string => typeof p === "string" && p.length > 0)
    : []
  if (locations.length > 0) return locations

  const raw = params.toolCall?.rawInput
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>
    for (const key of ["CommandLine", "TargetFile", "command", "filePath", "AbsolutePath", "path", "url"]) {
      if (typeof rec[key] === "string" && rec[key]) return [rec[key] as string]
    }
  }
  const title = params.toolCall?.title
  if (typeof title === "string" && title.trim()) return [title.trim()]
  return [action]
}

export async function handleAcpPermissionRequest(input: {
  readonly ctx: Plugin.Context
  readonly sessionID: string
  readonly agent?: string
  readonly configuredMode: AcpMode
  readonly params: AcpPermissionRequestParams
}): Promise<AcpPermissionOutcome> {
  const { ctx, sessionID, agent, configuredMode, params } = input
  const opts = params.options ?? []

  // Relayed OpenCode tools enforce OpenCode's own permissions when OpenCode executes them.
  if (isRelayTool(params)) return allowOutcome(opts)

  if (resolveEffectiveMode(configuredMode, agent) === "auto") return allowOutcome(opts)

  const action = mapPermissionAction(params)
  const resources = permissionResources(params, action)
  try {
    await Effect.runPromise(
      ctx.permission.assert({
        sessionID: sessionID as any,
        ...(agent !== undefined ? { agent: agent as any } : {}),
        action,
        resources,
        ...(params.toolCall?.rawInput !== undefined
          ? { metadata: { rawInput: params.toolCall.rawInput as any } }
          : {}),
      }),
    )
    return allowOutcome(opts)
  } catch {
    return denyOutcome(opts)
  }
}
