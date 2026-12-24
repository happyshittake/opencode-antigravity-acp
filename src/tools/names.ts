import { createHash } from "node:crypto"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { ACP_PROVIDER_ID } from "../history-sanitizer.js"
import type { McpToolDescriptor } from "./mcp-relay.js"
import { normalizeMcpInputSchema } from "./mcp-relay.js"

export const MCP_SERVER_NAME = "oc"
export const MCP_TOOL_PREFIX = "mcp_oc_"
const SAFE_NAME_BUDGET = 64 - MCP_TOOL_PREFIX.length

export const NATIVE_SHADOWED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "bash",
  "shell",
  "grep",
  "glob",
  "ls",
  "list",
  "question",
])

export function shortToolName(name: string): string {
  if (/^[a-zA-Z0-9_-]+$/.test(name) && name.length <= SAFE_NAME_BUDGET) return name

  let cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (!cleaned) cleaned = "tool"
  const hash = createHash("sha256").update(name).digest("hex")
  return `${cleaned.slice(0, SAFE_NAME_BUDGET - 11)}_${hash.slice(0, 10)}`
}

export interface RelayCatalog {
  readonly descriptors: McpToolDescriptor[]
  readonly safeToOriginal: Map<string, string>
  readonly hash: string
}

export function enrichMcpToolDescription(toolName: string, rawDescription: string): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "subagent") {
    return `${base}\n\nOpenCode agents include "explore" (read-only search/review), "general", "build", and "plan". Optional \`model\` uses "<provider>/<modelID>" (run \`opencode models\` only if you need to look up an exact model ID).`
  }
  if (toolName === "execute") {
    return `${base}\n\nOpenCode Code Mode JavaScript runtime: call \`await tools.<namespace>.<tool>(...)\` or \`await search({ query })\` to inspect hidden MCP and workspace tool namespaces.`
  }
  return base
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

export function buildRelayCatalog(tools: readonly LanguageModelV3FunctionTool[]): RelayCatalog {
  const used = new Set<string>()
  const safeToOriginal = new Map<string, string>()
  const descriptors: McpToolDescriptor[] = []

  for (const tool of tools) {
    if (tool.type !== "function") continue
    if (tool.name === ACP_PROVIDER_ID || NATIVE_SHADOWED_TOOLS.has(tool.name)) continue

    const baseName = shortToolName(tool.name)
    let descriptorName = baseName
    let suffix = 2
    while (used.has(descriptorName)) {
      const collisionSuffix = `_${suffix++}`
      descriptorName = `${baseName.slice(0, SAFE_NAME_BUDGET - collisionSuffix.length)}${collisionSuffix}`
    }
    used.add(descriptorName)
    safeToOriginal.set(descriptorName, tool.name)
    descriptors.push({
      name: descriptorName,
      description: enrichMcpToolDescription(tool.name, tool.description || ""),
      inputSchema: normalizeMcpInputSchema(tool.inputSchema),
    })
  }

  const canonical = [...descriptors]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ description, inputSchema, name }) => ({ description, inputSchema, name }))
  const hash = createHash("sha256").update(stableStringify(canonical)).digest("hex")
  return { descriptors, safeToOriginal, hash }
}
