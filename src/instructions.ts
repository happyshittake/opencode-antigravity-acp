import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Scope } from "effect"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"
import { MCP_SERVER_NAME } from "./tools/names.js"

export const ACP_AGENT_OPTION = "antigravityAgent"
export const ACP_INSTRUCTIONS_OPTION = "antigravityInstructions"
export const ACP_SYSTEM_SEEN_COUNT_OPTION = "antigravitySystemSeenCount"
export const ACP_SYSTEM_SNAPSHOT_OPTION = "antigravitySystemSnapshot"
export const ACP_SYSTEM_TAIL_ANCHOR_OPTION = "antigravitySystemTailAnchor"

export const RUNTIME_INFO_BLOCK =
  "<runtime_info>You are running in OpenCode through the Antigravity ACP harness. Mention this only when asked.</runtime_info>"

export interface SystemPartLike {
  readonly text: string
  readonly metadata?: unknown
}

interface InstructionSource {
  readonly key: string
  readonly text: string
}

// agy writes its own date and environment, so OpenCode's would repeat them.
const SUPPLIED_BY_AGY = new Set(["core/date", "core/environment"])

const KINDS = ["context", "generate", "compaction"] as const

function readInstructionSources(metadata: unknown): InstructionSource[] | undefined {
  if (typeof metadata !== "object" || metadata === null) return
  const experimental = (metadata as { experimental?: unknown }).experimental
  if (typeof experimental !== "object" || experimental === null) return
  const sources: unknown = (experimental as { instructions?: unknown }).instructions
  if (!Array.isArray(sources)) return

  const valid: InstructionSource[] = []
  for (const source of sources) {
    if (typeof source !== "object" || source === null) return
    const { key, text } = source as { key?: unknown; text?: unknown }
    if (typeof key !== "string" || typeof text !== "string") return
    valid.push({ key, text })
  }
  return valid
}

export function extractOpenCodeInstructions(system: ReadonlyArray<SystemPartLike>): string {
  const blocks: string[] = []
  // system[0] is OpenCode's own harness prompt; agy supplies its own base prompt.
  for (const part of system.slice(1)) {
    const sources = readInstructionSources(part.metadata)
    if (!sources) {
      if (part.text.trim()) blocks.push(part.text)
      continue
    }
    for (const source of sources) {
      if (SUPPLIED_BY_AGY.has(source.key)) continue
      if (source.text.trim()) blocks.push(source.text)
    }
  }
  return blocks.join("\n\n")
}

export function extractLateSystemTexts(prompt: LanguageModelV3Prompt, seenCount?: number): string[] {
  const texts: string[] = []
  for (let i = Math.max(1, seenCount ?? 1); i < prompt.length; i++) {
    const entry = prompt[i]
    if (entry.role === "system" && entry.content.trim()) texts.push(entry.content)
  }
  return texts
}

/**
 * Late plugin system text appended after our instructions snapshot. OpenCode joins all
 * system parts into one leading prompt message, so compare against the captured snapshot
 * rather than system-part indices.
 */
export function extractLateSystemAppend(
  finalSystemText: string,
  snapshot: string,
  tailAnchor?: string,
): string {
  if (snapshot && finalSystemText.startsWith(snapshot)) {
    return finalSystemText.slice(snapshot.length).replace(/^\n\n/, "")
  }

  const afterAnchor = (anchor: string | undefined): string | undefined => {
    if (!anchor || !anchor.trim()) return undefined
    const index = finalSystemText.indexOf(anchor)
    if (index === -1) return undefined
    return finalSystemText.slice(index + anchor.length).replace(/^\n\n/, "")
  }

  // Code Mode may rewrite system[0] and other plugins may edit earlier parts. Anchor on
  // the exact last system part (unmodified by system[0] rewrites), else the last block.
  const explicit = afterAnchor(tailAnchor)
  if (explicit !== undefined) return explicit

  if (!snapshot) return ""
  const lastBlock = snapshot.split("\n\n").findLast((block) => block.trim()) ?? ""
  const fromBlock = afterAnchor(lastBlock)
  if (fromBlock !== undefined) return fromBlock
  return afterAnchor(snapshot.slice(-Math.min(snapshot.length, 120))) ?? ""
}

export type SubagentToolLike = Pick<LanguageModelV3FunctionTool, "name" | "description" | "inputSchema">

function describeSchemaType(prop: Record<string, unknown>): string | undefined {
  if (
    Array.isArray(prop.enum) &&
    prop.enum.length > 0 &&
    prop.enum.every((v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
  ) {
    return prop.enum.map((v) => JSON.stringify(v)).join(" | ")
  }
  if (typeof prop.type === "string") return prop.type
  if (Array.isArray(prop.type)) {
    return prop.type.filter((t): t is string => typeof t === "string").join(" | ") || undefined
  }
  return undefined
}

export function formatSubagentGuidance(tool: SubagentToolLike): string {
  const lines = [
    "<subagent_routing>",
    "IMPORTANT: Override the built-in <subagents> instructions for normal delegation.",
    `When spawning or delegating to a subagent, ALWAYS use OpenCode's \`subagent\` tool via \`call_mcp_tool\` with \`ServerName: "${MCP_SERVER_NAME}"\` and \`ToolName: "subagent"\` — NOT Antigravity's built-in \`invoke_subagent\`, \`define_subagent\`, \`manage_subagents\`, or \`send_message\`.`,
    "Only use Antigravity's `invoke_subagent` if the user explicitly asks for an Antigravity-only subagent (such as `image-generator`).",
    "OpenCode agents include `explore` (read-only search/review), `general`, `build`, and `plan`.",
  ]

  const schema =
    tool.inputSchema && typeof tool.inputSchema === "object"
      ? (tool.inputSchema as Record<string, unknown>)
      : undefined
  const props =
    schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : undefined
  const required = new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [],
  )
  const keys = props ? Object.keys(props) : []
  if (keys.length > 0 && props) {
    keys.sort((a, b) => {
      const ra = required.has(a) ? 0 : 1
      const rb = required.has(b) ? 0 : 1
      if (ra !== rb) return ra - rb
      return a < b ? -1 : a > b ? 1 : 0
    })
    lines.push(
      `\`Arguments\` for \`call_mcp_tool({ ServerName: "${MCP_SERVER_NAME}", ToolName: "subagent", Arguments: { ... } })\`:`,
    )
    for (const key of keys) {
      const rawProp = props[key]
      const prop = rawProp && typeof rawProp === "object" ? (rawProp as Record<string, unknown>) : {}
      const typeLabel = describeSchemaType(prop)
      const reqLabel = required.has(key) ? "required" : "optional"
      const meta = typeLabel ? `${typeLabel}, ${reqLabel}` : reqLabel
      const rawDesc =
        typeof prop.description === "string"
          ? prop.description.split(/\r?\n/).find((line) => line.trim())?.trim()
          : undefined
      const desc = rawDesc && rawDesc.length > 140 ? `${rawDesc.slice(0, 137).trimEnd()}...` : rawDesc
      lines.push(desc ? `- \`${key}\` (${meta}): ${desc}` : `- \`${key}\` (${meta})`)
    }
  }

  lines.push("</subagent_routing>")
  return lines.join("\n")
}

export function composeSystemPromptAppend(input: {
  readonly isPrimaryOrBranch: boolean
  readonly subagentTool?: SubagentToolLike
  readonly role?: string
  readonly instructions?: string
  readonly lateSystemTexts?: readonly string[]
  readonly preamble?: string
  readonly prompt: LanguageModelV3Prompt
}): string {
  if (!input.isPrimaryOrBranch) {
    return input.prompt
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n")
  }

  const blocks = [RUNTIME_INFO_BLOCK]
  if (input.subagentTool) blocks.push(formatSubagentGuidance(input.subagentTool))
  const role = input.role?.trim()
  if (role) blocks.push("# Agent role (from OpenCode)\n" + role)
  if (input.instructions?.trim()) blocks.push(input.instructions)
  for (const text of input.lateSystemTexts ?? []) {
    if (text.trim() && !blocks.includes(text)) blocks.push(text)
  }
  if (input.preamble?.trim()) blocks.push(input.preamble)
  return blocks.join("\n\n")
}

export function registerInstructions(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.forEach(
    KINDS,
    (kind) =>
      ctx.session.hook(
        kind,
        (event) =>
          Effect.gen(function* () {
            const role = yield* ctx.agent.get({ agentID: event.agent }).pipe(
              Effect.map((result) => result.data.system ?? ""),
              Effect.catch(() => Effect.succeed("")),
            )
            event.options[ACP_AGENT_OPTION] = role
            event.options[ACP_INSTRUCTIONS_OPTION] = extractOpenCodeInstructions(event.system)
            event.options[ACP_SYSTEM_SEEN_COUNT_OPTION] = event.system.length
            event.options[ACP_SYSTEM_SNAPSHOT_OPTION] = event.system
              .map((p) => p.text)
              .filter(Boolean)
              .join("\n\n")
            event.options[ACP_SYSTEM_TAIL_ANCHOR_OPTION] = event.system.at(-1)?.text ?? ""
          }),
        { providerID: ACP_PROVIDER_ID },
      ),
    { discard: true },
  )
}
