import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Scope } from "effect"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"

export const ACP_AGENT_OPTION = "antigravityAgent"
export const ACP_INSTRUCTIONS_OPTION = "antigravityInstructions"
export const ACP_SYSTEM_SEEN_COUNT_OPTION = "antigravitySystemSeenCount"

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

export function composeSystemPromptAppend(input: {
  readonly isPrimaryOrBranch: boolean
  readonly role?: string
  readonly instructions?: string
  readonly lateSystemTexts?: readonly string[]
  readonly preamble?: string
  readonly prompt: LanguageModelV3Prompt
}): string {
  if (!input.isPrimaryOrBranch) {
    const system = input.prompt
      .filter((message) => message.role === "system")
      .map((message) => message.content)
    if (system.length > 0) return system.join("\n\n")
    return [input.instructions, ...(input.lateSystemTexts ?? [])]
      .filter((text): text is string => Boolean(text?.trim()))
      .join("\n\n")
  }

  const blocks = [RUNTIME_INFO_BLOCK]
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
          }),
        { providerID: ACP_PROVIDER_ID },
      ),
    { discard: true },
  )
}
