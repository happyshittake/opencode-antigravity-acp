import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import type { AcpConnectionSettings } from "./acp/options.js"
import type { AcpRunRequest, AcpSessionManager } from "./acp/sessions.js"
import {
  ACP_AGENT_OPTION,
  ACP_INSTRUCTIONS_OPTION,
  ACP_SYSTEM_SEEN_COUNT_OPTION,
  ACP_SYSTEM_SNAPSHOT_OPTION,
  composeSystemPromptAppend,
  extractLateSystemAppend,
  extractLateSystemTexts,
} from "./instructions.js"
import { readAcpPreamble } from "./preamble.js"
import { ACP_PROVIDER_ID } from "./provider.js"

function lowerHeaders(headers: Readonly<Record<string, string | undefined>> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (v !== undefined) out[k.toLowerCase()] = String(v)
  }
  return out
}

export class AcpLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const
  readonly provider = ACP_PROVIDER_ID
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    private readonly sessions: AcpSessionManager,
    private readonly getSettings:
      | (() => Effect.Effect<AcpConnectionSettings> | AcpConnectionSettings)
      | AcpConnectionSettings,
  ) {}

  private async resolveSettings(): Promise<AcpConnectionSettings> {
    const s = typeof this.getSettings === "function" ? this.getSettings() : this.getSettings
    return Effect.isEffect(s) ? Effect.runPromise(s) : s
  }

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Antigravity ACP models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
    options.abortSignal?.throwIfAborted()
    const settings = await this.resolveSettings()

    const hdrs = lowerHeaders(options.headers)
    const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__")
    const rawKind = String(hdrs["x-opencode-request-kind"] ?? "primary")
    const kind = (
      rawKind === "compaction" || rawKind === "title" || rawKind === "generate" ? rawKind : "primary"
    ) as SessionRequestKind
    const agentId = String(hdrs["x-opencode-agent"] ?? "") || undefined
    const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
    const forkSourceId = String(hdrs["x-opencode-fork-source"] ?? "") || undefined

    const po = (options.providerOptions?.[ACP_PROVIDER_ID] ?? {}) as Record<string, unknown>
    const role = typeof po[ACP_AGENT_OPTION] === "string" ? (po[ACP_AGENT_OPTION] as string) : undefined
    const instructions =
      typeof po[ACP_INSTRUCTIONS_OPTION] === "string" ? (po[ACP_INSTRUCTIONS_OPTION] as string) : undefined
    const snapshot =
      typeof po[ACP_SYSTEM_SNAPSHOT_OPTION] === "string" ? (po[ACP_SYSTEM_SNAPSHOT_OPTION] as string) : ""
    const seenCount =
      typeof po[ACP_SYSTEM_SEEN_COUNT_OPTION] === "number" ? (po[ACP_SYSTEM_SEEN_COUNT_OPTION] as number) : undefined
    const effort = typeof po.effort === "string" && po.effort.trim() ? po.effort : undefined

    const finalSystemText = options.prompt
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n")

    let lateSystemTexts: string[]
    if (snapshot) {
      const late = extractLateSystemAppend(finalSystemText, snapshot)
      lateSystemTexts = late.trim() ? [late] : []
    } else if (instructions !== undefined) {
      lateSystemTexts = extractLateSystemTexts(options.prompt, seenCount)
    } else {
      lateSystemTexts = finalSystemText.trim() ? [finalSystemText] : extractLateSystemTexts(options.prompt)
    }

    const sourceID =
      kind === "primary"
        ? forkSourceId
        : kind === "compaction" || kind === "generate"
          ? (forkSourceId ?? sessionID)
          : undefined
    const isPrimaryOrBranch = kind === "primary" || sourceID !== undefined

    const directory =
      (this.sessions as { readonly directory?: string }).directory ?? process.cwd()
    const preamble = readAcpPreamble(sessionID, directory)
    const systemPromptAppend = composeSystemPromptAppend({
      isPrimaryOrBranch,
      role,
      instructions,
      lateSystemTexts,
      preamble,
      prompt: options.prompt,
    })

    const tools: LanguageModelV3FunctionTool[] =
      options.toolChoice?.type === "none"
        ? []
        : (options.tools ?? []).filter((t): t is LanguageModelV3FunctionTool => t.type === "function")

    const req: AcpRunRequest = {
      sessionID: kind === "primary" ? sessionID : undefined,
      sourceID,
      kind,
      agent: agentId,
      modelId: this.modelId,
      variant,
      ...(effort !== undefined ? { effort } : {}),
      systemPromptAppend,
      prompt: options.prompt,
      tools,
      settings,
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    }

    const stream = await this.sessions.runStream(req)
    return { stream }
  }
}
