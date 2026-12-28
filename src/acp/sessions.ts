import { createHash } from "node:crypto"
import type {
  LanguageModelV3FinishReason,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Effect, Semaphore, type Scope } from "effect"
import { API_ERROR_ABORT_PATTERN } from "../history-sanitizer.js"
import { buildPromptBlocksFromSlice } from "../sync/catch-up.js"
import { decideSync } from "../sync/decide.js"
import { groups } from "../sync/fingerprint.js"
import { buildCheckpoints, createSessionRecordStore, type SessionRecord } from "../sync/record.js"
import { McpRelayServer, type McpCallToolResult } from "../tools/mcp-relay.js"
import { MCP_SERVER_NAME, buildRelayCatalog, type RelayCatalog } from "../tools/names.js"
import { ACP_PROVIDER_ID } from "../provider.js"
import {
  AcpProcess,
  isStructuredQuotaError,
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AcpUsage,
} from "./client.js"
import { logNativeTool } from "./debug-tools-log.js"
import { mapNativeTool } from "./native-tool-map.js"
import { handleAcpPermissionRequest, relayToolLookupCandidates, resolveEffectiveMode } from "./permission.js"
import type { AcpConnectionSettings, AcpMode } from "./options.js"
import {
  elicitationToQuestions,
  parseQuestionToolAnswers,
  type BridgedQuestions,
  type OpenCodeQuestion,
} from "./question-bridge.js"
import type { AcpStatusService } from "./status.js"

export type { SessionRequestKind } from "@opencode/plugin/effect/session"

export const HANDOVER_MS = 10_000
export const IDLE_MS = 5 * 60_000

const SETTLING_PROMPT_TIMEOUT_MS = 2_000
const COOLDOWN_MS = 60_000
const OPENCODE_QUESTION_TOOL = "question"

export type QuotaBucket = "claude-gpt" | "gemini" | "other"
type CooldownBucket = QuotaBucket | "global"

export interface AcpRunRequest {
  readonly sessionID?: string
  readonly sourceID?: string
  readonly kind: SessionRequestKind
  readonly agent?: string
  readonly modelId: string
  readonly variant?: string
  readonly effort?: string
  readonly systemPromptAppend: string
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly settings: AcpConnectionSettings
  readonly abortSignal?: AbortSignal
}

export interface AcpSessionPublicState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly effectiveMode: AcpMode
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
}

export interface AcpSessionManager {
  readonly directory: string
  runStream(request: AcpRunRequest): Promise<ReadableStream<LanguageModelV3StreamPart>>
  idle(sessionID: string): Effect.Effect<void>
  cancelTurn(sessionID: string): Effect.Effect<void>
  retire(sessionID: string): Effect.Effect<void>
  remove(sessionID: string): Effect.Effect<void>
  getState(sessionID: string): AcpSessionPublicState
  setMode(sessionID: string, mode: AcpMode): Promise<AcpSessionPublicState>
  resetSession(sessionID: string): Promise<AcpSessionPublicState>
  hasSession(sessionID: string): boolean
}

export interface SessionAttachInput {
  readonly ctx: Plugin.Context
  readonly status: AcpStatusService
  readonly getModels: () => readonly AcpDiscoveredModel[]
  readonly directory: string
  readonly createProc?: (opts: AcpProcessOptions) => AcpProcess
  readonly handoverMs?: number
  readonly idleMs?: number
  readonly settlingPromptTimeoutMs?: number
}

// ---------------------------------------------------------------------------
// Helpers copied/adapted from proven legacy logic
// ---------------------------------------------------------------------------

export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt"
  if (id.includes("gemini") || id.includes("orchestrator")) return "gemini"
  return "other"
}

function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
}

function isQuotaOrApiError(err: unknown): boolean {
  if (isStructuredQuotaError(err)) return true
  const msg = err instanceof Error ? err.message : String(err)
  return API_ERROR_ABORT_PATTERN.test(msg)
}

const DEFAULT_SESSION_TITLE_RE =
  /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function isDefaultSessionTitle(title: unknown): boolean {
  return title === undefined || (typeof title === "string" && DEFAULT_SESSION_TITLE_RE.test(title))
}

function mayFallBackToNewSession(err: unknown): boolean {
  if (isStructuredQuotaError(err)) return false
  const e = err as { acpCode?: unknown; message?: unknown } | null | undefined
  if (e?.acpCode === -32002 || e?.acpCode === -32601) return true
  return e?.acpCode === -32603 && typeof e.message === "string" && /failed to read session/i.test(e.message)
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value)
    return raw.length > maxLen ? `${raw.slice(0, maxLen)}...` : raw
  } catch {
    return String(value)
  }
}

function formatToolResultOutput(output: LanguageModelV3ToolResultOutput): {
  text: string
  isError: boolean
} {
  switch (output?.type) {
    case "text":
      return { text: output.value, isError: false }
    case "json":
      return { text: JSON.stringify(output.value), isError: false }
    case "error-text":
      return { text: output.value, isError: true }
    case "error-json":
      return { text: JSON.stringify(output.value), isError: true }
    case "execution-denied":
      return {
        text: output.reason ? `Tool execution denied: ${output.reason}` : "Tool execution denied",
        isError: true,
      }
    case "content": {
      const text = output.value
        .map((c) => {
          if (c.type === "text") return c.text
          if (c.type === "file-data" || c.type === "image-data") {
            const fname = "filename" in c ? c.filename : undefined
            return `[Attachment ${c.mediaType}${fname ? `: ${fname}` : ""}]`
          }
          if (c.type === "file-url" || c.type === "image-url") {
            return `[Attachment URL: ${c.url}]`
          }
          return "[Attachment]"
        })
        .join("\n")
      return { text, isError: false }
    }
    default:
      return { text: stringifyCompact(output), isError: false }
  }
}

type NativePromptPart = Record<string, any>

function jsonStringify(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function isToolResultValue(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== "object") return false
  const type = (value as { type?: unknown }).type
  if (type === "content") return Array.isArray((value as { value?: unknown }).value)
  return (type === "json" || type === "text" || type === "error") && "value" in value
}

/**
 * Matches OpenCode v2.6.7's exact round-trip for a provider-executed tool-result stream part:
 * `aisdk.ts` (`ToolResultValue.make` + `toolOutput`), `publish-stream-event.ts` (`hostedContent`,
 * `HOSTED_JSON_RESULT_KEY`), and `to-llm-message.ts` (`completedResult`).
 */
export function computeNativeToolResultOutput(nativeResult: unknown, isError: boolean): Record<string, any> {
  const evResult: Record<string, any> = isToolResultValue(nativeResult)
    ? nativeResult
    : { type: isError ? "error" : "json", value: nativeResult }

  if (evResult.type === "error") {
    const value = {
      error: { type: "tool.execution", message: jsonStringify(evResult.value) },
      content: [],
    }
    return { type: "text", value: jsonStringify(value) }
  }

  const content: any[] =
    evResult.type === "content" && Array.isArray(evResult.value) && evResult.value.length > 0
      ? evResult.value
      : [
          {
            type: "text",
            text:
              evResult.type === "json"
                ? (JSON.stringify(evResult.value) ?? "null")
                : jsonStringify(evResult.value),
          },
        ]

  const single = content.length === 1 ? content[0] : undefined
  if (single?.type !== "text") {
    const mapped = content.map((item: any) => {
      if (item?.type === "text") return { type: "text", text: item.text }
      return item
    })
    return { type: "content", value: mapped }
  }
  if (evResult.type === "json") {
    try {
      const parsed = JSON.parse(single.text)
      return { type: "json", value: parsed }
    } catch {
      return { type: "text", value: single.text }
    }
  }
  return { type: "text", value: single.text }
}

export function extractToolResultsFromPrompt(
  prompt: LanguageModelV3Prompt,
  expectedCallIds: ReadonlySet<string>,
): Map<string, { text: string; isError: boolean }> {
  const results = new Map<string, { text: string; isError: boolean }>()
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (!msg || (msg.role !== "tool" && msg.role !== "assistant")) continue
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      if (!expectedCallIds.has(part.toolCallId) || results.has(part.toolCallId)) continue
      const formatted = formatToolResultOutput(part.output)
      const meta = (part as any).providerMetadata ?? (part as any).providerOptions
      const flagged = Boolean(meta?.[ACP_PROVIDER_ID]?.toolError)
      results.set(part.toolCallId, {
        text: formatted.text,
        isError: formatted.isError || flagged,
      })
    }
    if (results.size >= expectedCallIds.size) break
  }
  return results
}

interface NormalizedAcpUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
}

const USAGE_KEYS: ReadonlyArray<keyof NormalizedAcpUsage> = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
  "totalTokens",
]

function normalizeAcpUsage(raw?: AcpUsage): NormalizedAcpUsage | undefined {
  const r = raw as (AcpUsage & Record<string, unknown>) | undefined
  if (!r) return undefined
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined
  const normalized: NormalizedAcpUsage = {
    inputTokens: asNum(r.inputTokens) ?? asNum(r.input_tokens),
    outputTokens: asNum(r.outputTokens) ?? asNum(r.output_tokens),
    cachedReadTokens: asNum(r.cachedReadTokens) ?? asNum(r.cached_read_tokens),
    cachedWriteTokens: asNum(r.cachedWriteTokens) ?? asNum(r.cached_write_tokens),
    thoughtTokens: asNum(r.thoughtTokens) ?? asNum(r.thought_tokens),
    totalTokens: asNum(r.totalTokens) ?? asNum(r.total_tokens),
  }
  if (USAGE_KEYS.every((key) => normalized[key] === undefined)) return undefined
  return normalized
}

function isMonotonicCumulative(curr: NormalizedAcpUsage, prev: NormalizedAcpUsage): boolean {
  for (const key of USAGE_KEYS) {
    const c = curr[key]
    const p = prev[key]
    if (c !== undefined && p !== undefined && c < p) return false
  }
  return true
}

function hasPositiveDelta(curr: NormalizedAcpUsage, prev: NormalizedAcpUsage): boolean {
  if (!isMonotonicCumulative(curr, prev)) return false
  for (const key of USAGE_KEYS) {
    const c = curr[key]
    const p = prev[key]
    if (c === undefined) continue
    if (p === undefined ? c > 0 : c > p) return true
  }
  return false
}

function diffNormalizedUsage(curr: NormalizedAcpUsage, prev?: NormalizedAcpUsage): NormalizedAcpUsage {
  const out: Partial<Record<keyof NormalizedAcpUsage, number>> = {}
  for (const key of USAGE_KEYS) {
    const c = curr[key]
    if (c === undefined) continue
    out[key] = Math.max(0, c - (prev?.[key] ?? 0))
  }
  return out
}

function combineUsageParts(
  inputUsage: LanguageModelV3Usage,
  outputUsage: LanguageModelV3Usage,
): LanguageModelV3Usage {
  return {
    inputTokens: inputUsage.inputTokens,
    outputTokens: outputUsage.outputTokens,
  }
}

function buildUsage(
  raw?: AcpUsage,
  activeContextUsed?: number,
): LanguageModelV3Usage {
  const normalized = normalizeAcpUsage(raw)
  const rawInput = normalized?.inputTokens
  const rawOutput = normalized?.outputTokens
  const rawTotal = normalized?.totalTokens
  const rawCacheRead = normalized?.cachedReadTokens
  const rawCacheWrite = normalized?.cachedWriteTokens
  const reasoning = normalized?.thoughtTokens
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined
  const fallbackContext =
    typeof activeContextUsed === "number" && Number.isFinite(activeContextUsed) && activeContextUsed > 0
      ? activeContextUsed
      : undefined
  const cacheSum = Math.max(0, rawCacheRead ?? 0) + Math.max(0, rawCacheWrite ?? 0)
  // agy acp reports inputTokens exclusive of cachedRead/cachedWrite (total = input + cache + output),
  // whereas other ACP servers may report inclusive inputTokens (total = input + output).
  const inputIsExclusive =
    rawInput !== undefined &&
    cacheSum > 0 &&
    (derivedInputFromTotal !== undefined
      ? Math.abs(derivedInputFromTotal - (rawInput + cacheSum)) <
        Math.abs(derivedInputFromTotal - rawInput)
      : cacheSum > rawInput)
  let inputTotal = inputIsExclusive
    ? Math.max(0, rawInput) + cacheSum
    : (rawInput ?? derivedInputFromTotal ?? fallbackContext)
  let cacheRead =
    rawCacheRead !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheRead, inputTotal)
      : rawCacheRead
  let cacheWrite =
    rawCacheWrite !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
      : rawCacheWrite
  let noCache =
    inputTotal !== undefined
      ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined
  if (fallbackContext !== undefined && inputTotal !== undefined && inputTotal > fallbackContext) {
    const scale = fallbackContext / inputTotal
    inputTotal = fallbackContext
    cacheRead =
      rawCacheRead !== undefined
        ? Math.min(Math.round(rawCacheRead * scale), fallbackContext)
        : undefined
    cacheWrite =
      rawCacheWrite !== undefined
        ? Math.min(Math.round(rawCacheWrite * scale), Math.max(0, fallbackContext - (cacheRead ?? 0)))
        : undefined
    noCache = Math.max(0, fallbackContext - (cacheRead ?? 0) - (cacheWrite ?? 0))
  }
  const outputTotal = rawOutput
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined
  return {
    inputTokens: { total: inputTotal, noCache, cacheRead, cacheWrite },
    outputTokens: { total: outputTotal, text, reasoning },
  }
}

function recordTurnUsageUpdate(turn: ActiveTurn, update: AcpSessionUpdate): void {
  if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
    turn.lastContextUsed = update.used
  }
  const curr = normalizeAcpUsage(update._meta?.antigravity?.turnUsage)
  if (!curr) return
  const prev = turn.lastCumulativeTurnUsage
  if (!prev) {
    turn.lastStepUsage = curr
    turn.lastCumulativeTurnUsage = curr
    return
  }
  if (!isMonotonicCumulative(curr, prev)) {
    // Server reset / per-step usage mid-turn: rebase so neither input nor output clamps to 0.
    turn.lastStepUsage = curr
    turn.lastCumulativeTurnUsage = curr
    turn.flushedCumulativeTurnUsage = undefined
    return
  }
  if (!hasPositiveDelta(curr, prev)) {
    // Duplicate usage_update with identical cumulative values; keep the previous step usage.
    return
  }
  turn.lastStepUsage = diffNormalizedUsage(curr, prev)
  turn.lastCumulativeTurnUsage = curr
}

function resolveFlushUsage(turn: ActiveTurn): LanguageModelV3Usage {
  const stepUsage = turn.lastStepUsage
  if (!stepUsage) return buildUsage()
  const cumulative = turn.lastCumulativeTurnUsage
  const outputSource = cumulative
    ? diffNormalizedUsage(cumulative, turn.flushedCumulativeTurnUsage)
    : stepUsage
  const usage = combineUsageParts(
    buildUsage(stepUsage, turn.lastContextUsed),
    buildUsage(outputSource),
  )
  if (cumulative) turn.flushedCumulativeTurnUsage = cumulative
  turn.lastStepUsage = undefined
  return usage
}

function resolveStopUsage(turn: ActiveTurn): LanguageModelV3Usage {
  const promptUsage = normalizeAcpUsage(turn.promptResult?.usage)
  const lastCum = turn.lastCumulativeTurnUsage
  const lastStep = turn.lastStepUsage
  let finalStepUsage: NormalizedAcpUsage | undefined
  let outputSource: NormalizedAcpUsage | undefined

  if (promptUsage) {
    if (lastCum) {
      if (hasPositiveDelta(promptUsage, lastCum)) {
        finalStepUsage = diffNormalizedUsage(promptUsage, lastCum)
        outputSource = diffNormalizedUsage(promptUsage, turn.flushedCumulativeTurnUsage)
      } else if (isMonotonicCumulative(promptUsage, lastCum)) {
        finalStepUsage = lastStep
        outputSource = diffNormalizedUsage(promptUsage, turn.flushedCumulativeTurnUsage)
      } else {
        // Non-monotonic promptResult (server reset / single-step result): use it as-is.
        finalStepUsage = promptUsage
        outputSource = promptUsage
      }
    } else {
      // No usage_update turnUsage metadata arrived; promptResult usage is all we have.
      finalStepUsage = promptUsage
      outputSource = promptUsage
    }
  } else {
    finalStepUsage = lastStep
    outputSource = lastCum
      ? diffNormalizedUsage(lastCum, turn.flushedCumulativeTurnUsage)
      : lastStep
  }

  // usage_update.used is only a fallback cap for servers without turnUsage metadata.
  // When turnUsage is present, step deltas already describe the final step exactly,
  // and lastContextUsed can be stale (e.g. final step without a trailing usage_update).
  return combineUsageParts(
    buildUsage(finalStepUsage, lastCum ? undefined : turn.lastContextUsed),
    buildUsage(outputSource),
  )
}

function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return update.rawOutput
  if (Array.isArray(update.content)) {
    const texts: string[] = []
    for (const block of update.content as any[]) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
      else if (block?.content?.type === "text" && typeof block.content.text === "string") {
        texts.push(block.content.text)
      } else {
        texts.push(JSON.stringify(block))
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
}

// ---------------------------------------------------------------------------
// Internal state types
// ---------------------------------------------------------------------------

interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (res: McpCallToolResult) => void
  abortCleanup?: () => void
  readonly userQuestion?: boolean
  readonly nativeToolCallId?: string
  readonly bypassNativeTools?: boolean
}

interface ActiveTurn {
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  partSeq: number
  readonly activeNativeTools: Map<string, string>
  readonly nativeToolText: Map<string, string>
  readonly relayedUpdateIds: Set<string>
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  flushTimer?: ReturnType<typeof setTimeout>
  promptSettled: boolean
  promptResult?: AcpPromptResult
  promptError?: Error
  abortedOnApiError?: boolean
  interrupted?: boolean
  done: boolean
  proc?: AcpProcess
  acpSessionId?: string
  modelId: string
  agent?: string
  systemHash: string
  toolsHash: string
  lastContextUsed?: number
  lastCumulativeTurnUsage?: NormalizedAcpUsage
  lastStepUsage?: NormalizedAcpUsage
  flushedCumulativeTurnUsage?: NormalizedAcpUsage
  lastStepText: string
  lastStepHadNativeTools: boolean
  readonly nativePromptContent: NativePromptPart[]
  completedNativeToolIds: Set<string>
  prompt: LanguageModelV3Prompt
  openCodeToolNames: ReadonlySet<string>
  relayCatalog: RelayCatalog
  isSideCall: boolean
  entry?: Entry
  beforeClose?: () => Promise<void>
  onDone?: () => void
}

function closeTurnStreamCleanly(turn: ActiveTurn, message: string): void {
  if (turn.done) return
  turn.done = true
  turn.interrupted = true
  if (turn.flushTimer) {
    clearTimeout(turn.flushTimer)
    turn.flushTimer = undefined
  }
  for (const call of turn.pendingMcpCalls.values()) {
    if (!call.resolved) {
      call.resolved = true
      try {
        call.abortCleanup?.()
      } catch {}
      call.abortCleanup = undefined
      try {
        call.resolve({ content: [{ type: "text", text: message }], isError: true })
      } catch {}
    }
  }
  turn.pendingMcpCalls.clear()
  turn.dispatchedCallIds.clear()
  turn.activeNativeTools.clear()
  const ctrl = turn.controller
  turn.controller = undefined
  const cleanup = turn.controllerCleanup
  turn.controllerCleanup = undefined
  cleanup?.()
  turn.bufferedParts.length = 0
  try {
    ctrl?.close()
  } catch {}
}

interface RelayRoute {
  readonly getCatalog: () => RelayCatalog
  readonly getTurn: () => ActiveTurn | undefined
}

interface ModelModeTracking {
  lastBaseModelId?: string
  lastModelId?: string
  lastModeApplied?: AcpMode
}

interface Entry extends ModelModeTracking {
  readonly sessionID: string
  readonly lock: Semaphore.Semaphore
  configuredMode: AcpMode
  modeOverridden: boolean
  lastAgent?: string
  systemHash: string
  toolsHash: string
  process?: { proc: AcpProcess; acpSessionId: string }
  settlingPrompt?: Promise<void>
  settlingProc?: AcpProcess
  idleTimer?: ReturnType<typeof setTimeout>
  activeTurn?: ActiveTurn
  record?: SessionRecord
  recordWrite?: Promise<void>
  relayCatalog: RelayCatalog
  openCodeToolNames: ReadonlySet<string>
  lastContextUsed?: number
  lastError: string | null
  lastTitleSent?: string
  titleUpdating?: boolean
  starting: boolean
  interruptedCompletedToolIds?: Set<string>
  relayUrl?: string
  owner: SessionManagerImpl
}

interface RegistryState {
  readonly liveEntries: Map<string, Entry>
  readonly handoverEntries: Map<string, Entry>
  readonly relayRoutes: Map<string, RelayRoute>
  readonly activeSideTurns: Set<ActiveTurn>
  readonly sideProcs: Set<AcpProcess>
  readonly relayServers: Set<McpRelayServer>
  relayServer?: McpRelayServer
  relayStart?: Promise<McpRelayServer>
  readonly managers: Set<SessionManagerImpl>
  readonly cooldownsByBucket: Map<CooldownBucket, { until: number; reason: string }>
  readonly intentionallyDisposed: WeakSet<AcpProcess>
  handoverTimer?: ReturnType<typeof setTimeout>
  activeScopes: number
  handoverMs: number
  disposeEntry(entry: Entry, opts?: { closeStreamsOnly?: boolean }): Promise<void>
  disposeSideResources(): Promise<void>
  stopRelay(): Promise<void>
  detachManager(manager: SessionManagerImpl): Promise<void>
  closeAll(): Promise<void>
}

// ---------------------------------------------------------------------------
// Session manager implementation
// ---------------------------------------------------------------------------

class SessionManagerImpl implements AcpSessionManager {
  readonly directory: string
  private idleMs: number
  private readonly handoverMs: number
  private readonly settlingTimeoutMs: number
  private readonly store: ReturnType<typeof createSessionRecordStore>
  private readonly createProcFn: (opts: AcpProcessOptions) => AcpProcess
  detached = false

  constructor(
    private readonly registry: RegistryState,
    private readonly input: SessionAttachInput,
  ) {
    this.directory = input.directory
    this.idleMs = input.idleMs ?? IDLE_MS
    this.handoverMs = input.handoverMs ?? HANDOVER_MS
    this.settlingTimeoutMs = input.settlingPromptTimeoutMs ?? SETTLING_PROMPT_TIMEOUT_MS
    this.store = createSessionRecordStore(input.ctx.storage)
    this.createProcFn = input.createProc ?? ((opts) => new AcpProcess(opts))
  }

  private get ctx(): Plugin.Context {
    return this.input.ctx
  }

  private get relay(): Promise<McpRelayServer> {
    const registry = this.registry
    if (registry.relayServer && !registry.relayServers.has(registry.relayServer)) {
      registry.relayServer = undefined
      registry.relayStart = undefined
    }
    if (!registry.relayStart) {
      registry.relayStart = (async () => {
        if (!registry.relayServer) {
          const server = new McpRelayServer({
            getTools: (urlKey) => registry.relayRoutes.get(urlKey)?.getCatalog().descriptors ?? [],
            // The handler routes exclusively through shared registry state, so it remains
            // valid when a later plugin scope adopts this server and its live entries.
            callTool: (urlKey, toolName, args, signal) =>
              this.handleIncomingMcpCall(urlKey, toolName, args, signal),
          })
          registry.relayServer = server
          registry.relayServers.add(server)
        }
        await registry.relayServer.start()
        return registry.relayServer
      })().catch((err) => {
        registry.relayStart = undefined
        throw err
      })
    }
    return registry.relayStart
  }

  // ---- Public AcpSessionManager API -----------------------------------------

  async runStream(request: AcpRunRequest): Promise<ReadableStream<LanguageModelV3StreamPart>> {
    request.abortSignal?.throwIfAborted()

    // Side calls (compaction / generate / title) run on a dedicated temporary process fork,
    // unless this is a tool-result continuation for a parked side turn.
    if (request.kind !== "primary") {
      for (const sideTurn of this.registry.activeSideTurns) {
        if (sideTurn.done || sideTurn.dispatchedCallIds.size === 0) continue
        const matched = extractToolResultsFromPrompt(request.prompt, sideTurn.dispatchedCallIds)
        if (matched.size > 0) {
          return this.createStandaloneStream(sideTurn, request.abortSignal, (controller) => {
            this.onContinuationBound(sideTurn, request, matched, controller)
          })
        }
      }
      return this.runSideCall(request)
    }

    const sessionID = request.sessionID ?? "__default__"
    const entry = this.getOrCreateEntry(sessionID, request.settings.mode)

    // Continuation steps (tool results for parked relay calls) bypass decideSync and the setup lock.
    const existingTurn = entry.activeTurn
    if (existingTurn && !existingTurn.done && existingTurn.dispatchedCallIds.size > 0) {
      const matched = extractToolResultsFromPrompt(request.prompt, existingTurn.dispatchedCallIds)
      if (matched.size > 0) {
        this.clearIdleTimer(entry)
        return this.createBoundStream(entry, existingTurn, request.abortSignal, (controller) => {
          this.onContinuationBound(existingTurn, request, matched, controller)
        })
      }
      // Mismatched prompt (user sent new message while tools outstanding): supersede stale turn.
      await this.interruptTurn(entry, existingTurn, "Superseded by new prompt", true)
    } else if (existingTurn && !existingTurn.done) {
      await this.interruptTurn(entry, existingTurn, "Superseded by new prompt", true)
    }

    this.assertModelNotCoolingDown(request.modelId)

    // Serialize setup/prompt-dispatch state transitions only (never hold lock during streaming).
    return Effect.runPromise(
      entry.lock.withPermit(
        Effect.tryPromise({
          try: () => this.setupPrimaryTurn(entry, request),
          catch: (err) => err,
        }),
      ),
    )
  }

  idle(sessionID: string): Effect.Effect<void> {
    return Effect.promise(() =>
      this.doIdle(sessionID).catch(() => {}),
    )
  }

  cancelTurn(sessionID: string): Effect.Effect<void> {
    return Effect.promise(() =>
      this.doCancelTurn(sessionID).catch(() => {}),
    )
  }

  retire(sessionID: string): Effect.Effect<void> {
    return Effect.promise(() =>
      this.doRetire(sessionID).catch(() => {}),
    )
  }

  remove(sessionID: string): Effect.Effect<void> {
    return Effect.promise(() =>
      this.doRemove(sessionID).catch(() => {}),
    )
  }

  hasSession(sessionID: string): boolean {
    return this.registry.liveEntries.has(sessionID)
  }

  getState(sessionID: string): AcpSessionPublicState {
    const e = this.registry.liveEntries.get(sessionID)
    const mode = e?.configuredMode ?? ("auto" as AcpMode)
    const live = e?.process
    const connected = Boolean(live && !live.proc.isClosed && live.acpSessionId)
    const cd = this.cooldownForModel(e?.lastBaseModelId ?? "")
    return {
      sessionID,
      mode,
      effectiveMode: resolveEffectiveMode(mode, e?.lastAgent),
      starting: Boolean(e?.starting),
      acpSessionId: live?.acpSessionId ?? null,
      connected,
      busy: Boolean(e?.activeTurn && !e.activeTurn.done),
      modelCount: this.input.getModels().length,
      relayedToolCount: e?.relayCatalog.descriptors.length ?? 0,
      lastError: e?.lastError ?? null,
      cooldownUntil: cd?.until ?? null,
    }
  }

  async setMode(sessionID: string, mode: AcpMode): Promise<AcpSessionPublicState> {
    const e = this.getOrCreateEntry(sessionID)
    e.configuredMode = mode
    e.modeOverridden = true
    const effective = resolveEffectiveMode(mode, e.lastAgent)
    if (e.process && !e.process.proc.isClosed && e.process.acpSessionId) {
      try {
        await e.process.proc.setMode(e.process.acpSessionId, effective)
        e.lastModeApplied = effective
      } catch (err) {
        e.lastError = err instanceof Error ? err.message : String(err)
      }
    }
    return this.getState(sessionID)
  }

  async resetSession(sessionID: string): Promise<AcpSessionPublicState> {
    const e = this.registry.liveEntries.get(sessionID)
    if (e) {
      await Effect.runPromise(
        e.lock.withPermit(
          Effect.promise(async () => {
            this.clearIdleTimer(e)
            if (e.activeTurn && !e.activeTurn.done) {
              await this.interruptTurn(e, e.activeTurn, "Session reset by user", false)
            }
            await e.recordWrite?.catch(() => {})
            if (e.process) {
              const { proc, acpSessionId } = e.process
              this.registry.intentionallyDisposed.add(proc)
              e.process = undefined
              if (acpSessionId) await proc.closeSession(acpSessionId).catch(() => {})
              await proc.dispose().catch(() => {})
            }
            e.lastModelId = undefined
            e.lastModeApplied = undefined
            e.systemHash = ""
            e.toolsHash = ""
            e.settlingPrompt = undefined
            e.settlingProc = undefined
            e.lastError = null
            e.lastContextUsed = undefined
            e.lastTitleSent = undefined
            e.interruptedCompletedToolIds = undefined
            e.record = undefined
            await this.store.remove(sessionID).catch(() => {})
          }),
        ),
      )
      return this.getState(sessionID)
    }
    await this.store.remove(sessionID).catch(() => {})
    return this.getState(sessionID)
  }

  // ---- Entry lifecycle -----------------------------------------------------

  private getOrCreateEntry(sessionID: string, mode: AcpMode = "auto"): Entry {
    let e = this.registry.liveEntries.get(sessionID)
    if (!e) {
      const configured = mode
      e = {
        sessionID,
        lock: Effect.runSync(Semaphore.make(1)),
        configuredMode: configured,
        modeOverridden: false,
        systemHash: "",
        toolsHash: "",
        relayCatalog: { descriptors: [], safeToOriginal: new Map(), hash: "" },
        openCodeToolNames: new Set(),
        lastError: null,
        starting: false,
        owner: this,
      }
      this.registry.liveEntries.set(sessionID, e)
    } else {
      e.owner = this
      if (!e.modeOverridden) e.configuredMode = mode
    }
    return e
  }

  private clearIdleTimer(e: Entry): void {
    if (e.idleTimer) {
      clearTimeout(e.idleTimer)
      e.idleTimer = undefined
    }
  }

  private scheduleIdle(e: Entry): void {
    this.clearIdleTimer(e)
    if (e.owner !== this) return
    const timer = setTimeout(() => {
      e.idleTimer = undefined
      void this.doRetire(e.sessionID).catch(() => {})
    }, this.idleMs)
    timer.unref?.()
    e.idleTimer = timer
  }

  private async doIdle(sessionID: string): Promise<void> {
    const e = this.registry.liveEntries.get(sessionID)
    if (!e || (e.activeTurn && !e.activeTurn.done)) return
    this.scheduleIdle(e)
  }

  private async doCancelTurn(sessionID: string): Promise<void> {
    const e = this.registry.liveEntries.get(sessionID)
    if (!e || !e.activeTurn || e.activeTurn.done) return
    await this.interruptTurn(e, e.activeTurn, "Interrupted by user", true)
  }

  private async doRetire(sessionID: string): Promise<void> {
    const e = this.registry.liveEntries.get(sessionID)
    if (!e) return
    await Effect.runPromise(
      e.lock.withPermit(
        Effect.promise(async () => {
          // Never retire a busy session: idle timers and lifecycle calls leave active turns alone.
          if (e.activeTurn && !e.activeTurn.done) return
          this.clearIdleTimer(e)
          await e.recordWrite?.catch(() => {})
          if (e.process) {
            const { proc } = e.process
            this.registry.intentionallyDisposed.add(proc)
            e.process = undefined
            // Keep SessionRecord in storage and in entry.record for session/resume.
            await proc.dispose().catch(() => {})
          }
          e.lastModelId = undefined
          e.lastModeApplied = undefined
          e.settlingPrompt = undefined
          e.settlingProc = undefined
        }),
      ),
    )
  }

  private async doRemove(sessionID: string): Promise<void> {
    const e = this.registry.liveEntries.get(sessionID)
    if (e) {
      this.clearIdleTimer(e)
      if (e.activeTurn && !e.activeTurn.done) {
        await this.interruptTurn(e, e.activeTurn, "Session deleted", false)
      }
      await e.recordWrite?.catch(() => {})
      if (e.process) {
        const { proc, acpSessionId } = e.process
        this.registry.intentionallyDisposed.add(proc)
        e.process = undefined
        if (acpSessionId) await proc.closeSession(acpSessionId).catch(() => {})
        await proc.dispose().catch(() => {})
      }
      this.registry.liveEntries.delete(sessionID)
      this.registry.relayRoutes.delete(sessionID)
    }
    this.registry.handoverEntries.delete(sessionID)
    await this.store.remove(sessionID).catch(() => {})
  }

  // ---- Cooldown breaker ----------------------------------------------------

  private tripBreaker(reason: string, bucket: CooldownBucket): void {
    this.registry.cooldownsByBucket.set(bucket, {
      until: Date.now() + COOLDOWN_MS,
      reason: reason.trim().slice(0, 180),
    })
  }

  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.registry.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const b = this.registry.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (b && b.until > now) return b
    return undefined
  }

  private assertModelNotCoolingDown(modelID: string): void {
    const active = this.cooldownForModel(modelID)
    if (!active) return
    const secs = Math.ceil((active.until - Date.now()) / 1000)
    throw new Error(
      `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${active.reason})`,
    )
  }

  // ---- Primary turn setup & execution --------------------------------------

  private async setupPrimaryTurn(
    entry: Entry,
    request: AcpRunRequest,
  ): Promise<ReadableStream<LanguageModelV3StreamPart>> {
    entry.owner = this
    this.clearIdleTimer(entry)
    entry.starting = true
    let forceFreshSession = false
    try {
      await entry.recordWrite?.catch(() => {})

      // Settling barrier for a previously cancelled prompt.
      const settling = entry.settlingPrompt
      if (settling) {
        let settleTimer: ReturnType<typeof setTimeout> | undefined
        const hung = await Promise.race([
          settling.then(() => false, () => false),
          new Promise<true>((resolve) => {
            settleTimer = setTimeout(() => resolve(true), this.settlingTimeoutMs)
            settleTimer.unref?.()
          }),
        ])
        if (settleTimer) clearTimeout(settleTimer)
        if (hung) {
          const wedgedProc = entry.settlingProc ?? entry.process?.proc
          if (wedgedProc) {
            this.registry.intentionallyDisposed.add(wedgedProc)
            if (entry.activeTurn && !entry.activeTurn.done && entry.activeTurn.proc === wedgedProc) {
              await this.interruptTurn(entry, entry.activeTurn, "Wedged prompt superseded", false)
            }
            if (entry.process?.proc === wedgedProc) entry.process = undefined
            await wedgedProc.dispose().catch(() => {})
          }
          if (entry.settlingPrompt === settling) {
            entry.settlingPrompt = undefined
            entry.settlingProc = undefined
          }
          entry.lastModelId = undefined
          entry.lastModeApplied = undefined
          forceFreshSession = true
        }
      }

      // Re-check breaker after settling barrier (previous prompt may have tripped quota).
      this.assertModelNotCoolingDown(request.modelId)

      if (!entry.modeOverridden) {
        entry.configuredMode = request.settings.mode ?? entry.configuredMode
      }
      entry.lastAgent = request.agent

      const relayCatalog = buildRelayCatalog(request.tools)
      const openCodeToolNames = new Set(request.tools.map((t) => t.name))
      let mcpServers: Array<{
        type: "http"
        name: string
        url: string
        headers: ReadonlyArray<{ name: string; value: string }>
      }> = []
      let relayUrl: string | undefined
      if (relayCatalog.descriptors.length > 0) {
        const server = await this.relay
        relayUrl = server.urlForSession(entry.sessionID)
        mcpServers = [
          { type: "http", name: MCP_SERVER_NAME, url: relayUrl, headers: server.authHeaders() },
        ]
      }
      entry.relayCatalog = relayCatalog
      entry.openCodeToolNames = openCodeToolNames
      this.registry.relayRoutes.set(entry.sessionID, {
        getCatalog: () => entry.relayCatalog,
        getTurn: () => entry.activeTurn,
      })

      const systemHash = sha256(request.systemPromptAppend)
      const toolsHash = relayCatalog.hash
      const storedRecord = entry.record ?? (await this.store.get(entry.sessionID))
      if (!entry.record && storedRecord) entry.record = storedRecord

      const ensured = await this.ensurePrimarySession(
        entry,
        request,
        mcpServers,
        systemHash,
        toolsHash,
        storedRecord,
        forceFreshSession,
      )
      const { proc, acpSessionId, blocks } = ensured

      const turn = this.newTurn({
        modelId: request.modelId,
        agent: request.agent,
        systemHash,
        toolsHash,
        prompt: request.prompt,
        openCodeToolNames,
        relayCatalog,
        proc,
        acpSessionId,
        isSideCall: false,
      })
      turn.entry = entry
      entry.activeTurn = turn

      const stream = this.createBoundStream(entry, turn, request.abortSignal, () => {
        this.dispatchPrompt(turn, blocks, {
          onCompletedRecord: (replyText, hadNative) => {
            const history =
              hadNative && turn.nativePromptContent.length > 0
                ? groups([
                    ...turn.prompt,
                    { role: "assistant" as const, content: turn.nativePromptContent as any },
                  ]).map((group) => ({ hash: group.hash }))
                : buildCheckpoints(
                  turn.prompt,
                  replyText.trim().length > 0 ? [{ type: "text" as const, text: replyText }] : [],
                )
            const rec: SessionRecord = {
              acpSessionId,
              systemHash,
              toolsHash,
              history,
              interrupted: false,
            }
            entry.record = rec
            entry.interruptedCompletedToolIds = undefined
            entry.recordWrite = this.store.set(entry.sessionID, rec).catch(() => {})
          },
        })
      })
      return stream
    } finally {
      entry.starting = false
    }
  }

  private newTurn(init: {
    modelId: string
    agent?: string
    systemHash: string
    toolsHash: string
    prompt: LanguageModelV3Prompt
    openCodeToolNames: ReadonlySet<string>
    relayCatalog: RelayCatalog
    proc?: AcpProcess
    acpSessionId?: string
    isSideCall: boolean
  }): ActiveTurn {
    return {
      bufferedParts: [],
      partSeq: 0,
      activeNativeTools: new Map(),
      nativeToolText: new Map(),
      relayedUpdateIds: new Set(),
      pendingMcpCalls: new Map(),
      dispatchedCallIds: new Set(),
      promptSettled: false,
      done: false,
      lastStepText: "",
      lastStepHadNativeTools: false,
      nativePromptContent: [],
      completedNativeToolIds: new Set(),
      ...init,
    }
  }

  /**
   * Native tools that completed server-side are already in agy's transcript, so their
   * OpenCode prompt groups belong in the matched prefix rather than forcing `changed`.
   * OpenCode's partial text copy is left for decideSync's interrupted skip loop.
   */
  private recordForSyncDecision(
    entry: Entry,
    prompt: LanguageModelV3Prompt,
    record?: SessionRecord,
  ): SessionRecord | undefined {
    if (!record?.interrupted || !entry.interruptedCompletedToolIds?.size || record.history.length === 0) {
      return record
    }
    const completedIds = entry.interruptedCompletedToolIds
    const promptGroups = groups(prompt)
    let matched = 0
    while (
      matched < record.history.length &&
      matched < promptGroups.length &&
      record.history[matched]!.hash === promptGroups[matched]!.hash
    ) {
      matched++
    }
    if (matched < record.history.length) return record

    const history = record.history.map((c) => ({ hash: c.hash }))
    let i = matched
    while (i < promptGroups.length) {
      const grp = promptGroups[i]!
      if (grp.role === "assistant") {
        const ids = new Set<string>()
        let hasToolCall = false
        for (const msg of prompt.slice(grp.start, grp.end)) {
          if (msg.role !== "assistant") continue
          for (const part of msg.content) {
            if (part.type === "tool-call") {
              hasToolCall = true
              ids.add(part.toolCallId)
            } else if (part.type === "tool-result") {
              ids.add(part.toolCallId)
            }
          }
        }
        if (!hasToolCall || ![...ids].every((id) => completedIds.has(id))) break
        history.push({ hash: grp.hash })
        i++
        continue
      }
      if (grp.role === "tool") {
        const resultIds: string[] = []
        for (const msg of prompt.slice(grp.start, grp.end)) {
          if (msg.role !== "tool") continue
          for (const part of msg.content) {
            if (part.type === "tool-result") resultIds.push(part.toolCallId)
          }
        }
        if (resultIds.length === 0 || !resultIds.every((id) => completedIds.has(id))) break
        history.push({ hash: grp.hash })
        i++
        continue
      }
      break
    }
    return { ...record, history }
  }

  private async applyModelAndMode(
    proc: AcpProcess,
    sid: string,
    request: AcpRunRequest,
    effectiveMode: AcpMode,
    tracking: ModelModeTracking,
    freshSessionId: boolean,
  ): Promise<void> {
    const foundModel = this.input.getModels().find((m) => m.id === request.modelId)
    const variantForTarget =
      request.effort && foundModel?.variants.some((v) => v.id === request.effort)
        ? request.effort
        : (request.variant ?? request.effort)
    const target = resolveAcpModelTarget(this.input.getModels(), request.modelId, variantForTarget)

    if (freshSessionId || tracking.lastModelId !== target.acpModelId) {
      try {
        await proc.setModel(sid, target.acpModelId)
      } catch {
        await proc.setConfigOption(sid, "model", target.baseModelId).catch(() => {})
        if (target.thoughtLevel) {
          await proc.setConfigOption(sid, "thought_level", target.thoughtLevel).catch(() => {})
        }
      }
      if (request.effort && target.thoughtLevel !== request.effort) {
        await proc.setConfigOption(sid, "thought_level", request.effort).catch(() => {})
      }
      tracking.lastModelId = target.acpModelId
    }
    tracking.lastBaseModelId = request.modelId
    if (tracking.lastModeApplied !== effectiveMode) {
      try {
        await proc.setMode(sid, effectiveMode)
        tracking.lastModeApplied = effectiveMode
      } catch {}
    }
  }

  private async ensurePrimarySession(
    entry: Entry,
    request: AcpRunRequest,
    mcpServers: Array<{
      type: "http"
      name: string
      url: string
      headers: ReadonlyArray<{ name: string; value: string }>
    }>,
    systemHash: string,
    toolsHash: string,
    record: SessionRecord | undefined,
    forceFreshSession: boolean,
  ): Promise<{ proc: AcpProcess; acpSessionId: string; blocks: AcpContentBlock[] }> {
    const cwd = this.directory
    const effectiveMode = resolveEffectiveMode(entry.configuredMode, request.agent)

    // Case 1: live open ACP session on this entry.
    if (!forceFreshSession && entry.process && !entry.process.proc.isClosed && entry.process.acpSessionId) {
      const proc = entry.process.proc
      const sid = entry.process.acpSessionId
      const hashesChanged = entry.systemHash !== systemHash || entry.toolsHash !== toolsHash
      const decision = decideSync(request.prompt, this.recordForSyncDecision(entry, request.prompt, record))

      if (decision.kind === "changed" || decision.kind === "fresh") {
        const res = await proc.newSession({ cwd, mcpServers, systemPromptAppend: request.systemPromptAppend })
        const newSid = String(res?.sessionId ?? "")
        if (!newSid) throw new Error("session/new returned no sessionId")
        entry.process = { proc, acpSessionId: newSid }
        entry.systemHash = systemHash
        entry.toolsHash = toolsHash
        entry.lastModelId = undefined
        entry.lastModeApplied = undefined
        entry.relayUrl = mcpServers[0]?.url
        await this.applyModelAndMode(proc, newSid, request, effectiveMode, entry, true)
        return {
          proc,
          acpSessionId: newSid,
          blocks: buildPromptBlocksFromSlice(request.prompt, 0),
        }
      }

      let blocks = buildPromptBlocksFromSlice(request.prompt, decision.start)
      if (hashesChanged || entry.relayUrl !== mcpServers[0]?.url) {
        try {
          await proc.resumeSession({
            sessionId: sid,
            cwd,
            mcpServers,
            systemPromptAppend: request.systemPromptAppend,
          })
          entry.systemHash = systemHash
          entry.toolsHash = toolsHash
          entry.relayUrl = mcpServers[0]?.url
        } catch (err) {
          if (!mayFallBackToNewSession(err)) throw err
          const res = await proc.newSession({ cwd, mcpServers, systemPromptAppend: request.systemPromptAppend })
          const newSid = String(res?.sessionId ?? sid)
          entry.process = { proc, acpSessionId: newSid }
          entry.systemHash = systemHash
          entry.toolsHash = toolsHash
          entry.lastModelId = undefined
          entry.lastModeApplied = undefined
          entry.relayUrl = mcpServers[0]?.url
          await this.applyModelAndMode(proc, newSid, request, effectiveMode, entry, true)
          return { proc, acpSessionId: newSid, blocks: buildPromptBlocksFromSlice(request.prompt, 0) }
        }
      }
      await this.applyModelAndMode(proc, sid, request, effectiveMode, entry, false)
      return { proc, acpSessionId: entry.process!.acpSessionId, blocks }
    }

    // Case 2: no live session handle (fresh entry, retired, or evicted after handover).
    const proc = await this.spawnReadyProc(entry, request.settings)
    try {
      // Fork only when the parent's persisted ACP history is a usable prefix of
      // this prompt. Any missed non-user groups are caught up after the fork.
      if (request.sourceID && (!record || record.history.length === 0)) {
        const parentEntry = this.registry.liveEntries.get(request.sourceID)
        await parentEntry?.recordWrite?.catch(() => {})
        const parentRecord = parentEntry?.record ?? (await this.store.get(request.sourceID))
        const parentAcpId = parentEntry?.process?.acpSessionId ?? parentRecord?.acpSessionId
        const parentDecision = decideSync(
          request.prompt,
          parentEntry
            ? this.recordForSyncDecision(parentEntry, request.prompt, parentRecord)
            : parentRecord,
        )
        if (
          parentAcpId &&
          (parentDecision.kind === "continue" || parentDecision.kind === "catch-up")
        ) {
          try {
            const res = await proc.forkSession({
              sessionId: parentAcpId,
              cwd,
              mcpServers,
              systemPromptAppend: request.systemPromptAppend,
            })
            const forkSid = String(res?.sessionId ?? "")
            if (forkSid) {
              entry.process = { proc, acpSessionId: forkSid }
              entry.systemHash = systemHash
              entry.toolsHash = toolsHash
              entry.lastModelId = undefined
              entry.lastModeApplied = undefined
              entry.relayUrl = mcpServers[0]?.url
              await this.applyModelAndMode(proc, forkSid, request, effectiveMode, entry, true)
              return {
                proc,
                acpSessionId: forkSid,
                blocks: buildPromptBlocksFromSlice(request.prompt, parentDecision.start),
              }
            }
          } catch (err) {
            if (isQuotaOrApiError(err)) throw err
          }
        }
        // fresh/changed history and unsupported forks fall through to a new ACP
        // session with the full prompt catch-up below.
      }

      const decision = record
        ? decideSync(request.prompt, this.recordForSyncDecision(entry, request.prompt, record))
        : ({ kind: "fresh", start: 0 } as const)
      if (!forceFreshSession && record?.acpSessionId && decision.kind !== "fresh" && decision.kind !== "changed") {
        const storedId = record.acpSessionId
        try {
          const res = await proc.resumeSession({
            sessionId: storedId,
            cwd,
            mcpServers,
            systemPromptAppend: request.systemPromptAppend,
          })
          const sid = res && typeof res.sessionId === "string" && res.sessionId ? res.sessionId : storedId
          entry.process = { proc, acpSessionId: sid }
          entry.systemHash = systemHash
          entry.toolsHash = toolsHash
          entry.lastModelId = undefined
          entry.lastModeApplied = undefined
          entry.relayUrl = mcpServers[0]?.url
          await this.applyModelAndMode(proc, sid, request, effectiveMode, entry, true)
          return { proc, acpSessionId: sid, blocks: buildPromptBlocksFromSlice(request.prompt, decision.start) }
        } catch (err) {
          if (!mayFallBackToNewSession(err)) throw err
        }
      }

      const res = await proc.newSession({ cwd, mcpServers, systemPromptAppend: request.systemPromptAppend })
      const sid = String(res?.sessionId ?? "")
      if (!sid) throw new Error("session/new returned no sessionId")
      entry.process = { proc, acpSessionId: sid }
      entry.systemHash = systemHash
      entry.toolsHash = toolsHash
      entry.lastModelId = undefined
      entry.lastModeApplied = undefined
      entry.relayUrl = mcpServers[0]?.url
      await this.applyModelAndMode(proc, sid, request, effectiveMode, entry, true)
      return { proc, acpSessionId: sid, blocks: buildPromptBlocksFromSlice(request.prompt, 0) }
    } catch (err) {
      this.registry.intentionallyDisposed.add(proc)
      await proc.dispose().catch(() => {})
      throw err
    }
  }

  private async spawnReadyProc(
    entry: Entry,
    settings: AcpConnectionSettings,
  ): Promise<AcpProcess> {
    if (entry.process && !entry.process.proc.isClosed) {
      return entry.process.proc
    }
    const holder: { proc?: AcpProcess } = {}
    const proc = this.createProcFn({
      cwd: this.directory,
      binaryPath: settings.binaryPath,
      includeDefaultCustomizations: settings.includeDefaultCustomizations,
      geminiDir: settings.geminiDir,
      appDataDir: settings.appDataDir,
      dangerouslySkipPermissions: false,
      onUpdate: (sid, update) => entry.owner.handleAcpUpdate(entry, sid, update),
      onPermissionRequest: (params) =>
        handleAcpPermissionRequest({
          ctx: entry.owner.ctx,
          sessionID: entry.sessionID,
          agent: entry.activeTurn?.agent ?? entry.lastAgent,
          configuredMode: entry.configuredMode,
          params,
          isRegisteredRelayTool: (toolCall) => {
            const candidates = relayToolLookupCandidates(toolCall)
            if (!candidates) return false
            const catalog = entry.activeTurn?.relayCatalog ?? entry.relayCatalog
            return candidates.some((c) => catalog.safeToOriginal.has(c))
          },
        }),
      onElicitation: (params) => entry.owner.handleElicitation(entry, params),
      onExit: (code, signal, tail) => {
        if (holder.proc) entry.owner.handleProcExit(entry, holder.proc, code, signal, tail)
      },
    })
    holder.proc = proc
    try {
      await proc.initialize()
      try {
        await proc.authenticate(settings.authMethod ? { methodId: settings.authMethod } : undefined)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
      }
      return proc
    } catch (err) {
      this.registry.intentionallyDisposed.add(proc)
      await proc.dispose().catch(() => {})
      throw err
    }
  }

  // ---- Side calls (compaction / generate / title) --------------------------

  private async runSideCall(request: AcpRunRequest): Promise<ReadableStream<LanguageModelV3StreamPart>> {
    this.assertModelNotCoolingDown(request.modelId)
    const sourceID = request.sourceID ?? request.sessionID
    const parentEntry = sourceID ? this.registry.liveEntries.get(sourceID) : undefined
    await parentEntry?.recordWrite?.catch(() => {})
    const parentRecord = parentEntry?.record ?? (sourceID ? await this.store.get(sourceID) : undefined)
    const parentAcpId = parentEntry?.process?.acpSessionId ?? parentRecord?.acpSessionId
    const parentDecision = decideSync(
      request.prompt,
      parentEntry ? this.recordForSyncDecision(parentEntry, request.prompt, parentRecord) : parentRecord,
    )

    const relayCatalog = buildRelayCatalog(request.tools)
    const openCodeToolNames = new Set(request.tools.map((t) => t.name))
    const routeKey = `side:${++sideCallSeq}:${Math.random().toString(36).slice(2, 8)}`

    const holder: { turn?: ActiveTurn } = {}
    let sid = ""
    const tempProc = this.createProcFn({
      cwd: this.directory,
      binaryPath: request.settings.binaryPath,
      includeDefaultCustomizations: request.settings.includeDefaultCustomizations,
      geminiDir: request.settings.geminiDir,
      appDataDir: request.settings.appDataDir,
      dangerouslySkipPermissions: false,
      onUpdate: (_sid, update) => {
        if (holder.turn) this.handleTurnUpdate(holder.turn, update)
      },
      onPermissionRequest: (params) =>
        handleAcpPermissionRequest({
          ctx: this.ctx,
          sessionID: sourceID ?? "__default__",
          agent: holder.turn?.agent ?? request.agent,
          configuredMode: request.settings.mode,
          params,
          isRegisteredRelayTool: (toolCall) => {
            const candidates = relayToolLookupCandidates(toolCall)
            if (!candidates) return false
            const catalog = holder.turn?.relayCatalog ?? relayCatalog
            return candidates.some((c) => catalog.safeToOriginal.has(c))
          },
        }),
      onElicitation: (params) =>
        holder.turn ? this.handleElicitationForTurn(holder.turn, params) : Promise.resolve({ action: "decline" }),
    })
    this.registry.sideProcs.add(tempProc)

    try {
      await tempProc.initialize()
      try {
        await tempProc.authenticate(
          request.settings.authMethod ? { methodId: request.settings.authMethod } : undefined,
        )
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
      }

      let mcpServers: Array<{
        type: "http"
        name: string
        url: string
        headers: ReadonlyArray<{ name: string; value: string }>
      }> = []
      if (relayCatalog.descriptors.length > 0) {
        const server = await this.relay
        mcpServers = [
          {
            type: "http",
            name: MCP_SERVER_NAME,
            url: server.urlForSession(routeKey),
            headers: server.authHeaders(),
          },
        ]
      }

      const systemHash = sha256(request.systemPromptAppend)
      const toolsHash = relayCatalog.hash
      let blocks: AcpContentBlock[] = []

      if (
        parentAcpId &&
        (parentDecision.kind === "continue" || parentDecision.kind === "catch-up")
      ) {
        try {
          const res = await tempProc.forkSession({
            sessionId: parentAcpId,
            cwd: this.directory,
            mcpServers,
            systemPromptAppend: request.systemPromptAppend,
          })
          sid = String(res?.sessionId ?? "")
          if (sid) blocks = buildPromptBlocksFromSlice(request.prompt, parentDecision.start)
        } catch (err) {
          if (isQuotaOrApiError(err)) throw err
        }
      }

      if (!sid) {
        const res = await tempProc.newSession({
          cwd: this.directory,
          mcpServers,
          systemPromptAppend: request.systemPromptAppend,
        })
        sid = String(res?.sessionId ?? "")
        blocks = buildPromptBlocksFromSlice(request.prompt, 0)
      }
      if (!sid) throw new Error("side-call session setup returned no sessionId")

      const sideTracking: ModelModeTracking = {}
      await this.applyModelAndMode(
        tempProc,
        sid,
        request,
        resolveEffectiveMode(request.settings.mode, request.agent),
        sideTracking,
        true,
      )

      const turn = this.newTurn({
        modelId: request.modelId,
        agent: request.agent,
        systemHash,
        toolsHash,
        prompt: request.prompt,
        openCodeToolNames,
        relayCatalog,
        proc: tempProc,
        acpSessionId: sid,
        isSideCall: true,
      })
      holder.turn = turn
      this.registry.activeSideTurns.add(turn)

      let cleaned = false
      turn.beforeClose = async () => {
        if (cleaned) return
        cleaned = true
        this.registry.relayRoutes.delete(routeKey)
        await tempProc.closeSession(sid).catch(() => {})
        await tempProc.dispose().catch(() => {})
        this.registry.sideProcs.delete(tempProc)
        this.registry.activeSideTurns.delete(turn)
      }
      turn.onDone = () => {
        this.registry.activeSideTurns.delete(turn)
      }

      this.registry.relayRoutes.set(routeKey, {
        getCatalog: () => turn.relayCatalog,
        getTurn: () => (turn.done ? undefined : turn),
      })

      return this.createStandaloneStream(turn, request.abortSignal, () => {
        this.dispatchPrompt(turn, blocks, { onCompletedRecord: () => {} })
      })
    } catch (err) {
      this.registry.relayRoutes.delete(routeKey)
      if (holder.turn) this.registry.activeSideTurns.delete(holder.turn)
      this.registry.sideProcs.delete(tempProc)
      if (sid) await tempProc.closeSession(sid).catch(() => {})
      await tempProc.dispose().catch(() => {})
      throw err
    }
  }

  // ---- Streaming binding & prompt dispatch ---------------------------------

  private createBoundStream(
    entry: Entry,
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    return this.buildStream(
      turn,
      abortSignal,
      (stepController, cleanup) => {
        turn.controller = stepController
        turn.controllerCleanup = cleanup
      },
      onStart,
    )
  }

  private createStandaloneStream(
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    return this.buildStream(
      turn,
      abortSignal,
      (stepController, cleanup) => {
        turn.controller = stepController
        turn.controllerCleanup = cleanup
      },
      onStart,
    )
  }

  private buildStream(
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    attach: (
      controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
      cleanup: () => void,
    ) => void,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    let stepController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    let cleanupFn: (() => void) | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        stepController = controller
        const onAbort = () => {
          if (turn.done || turn.controller !== stepController) return
          if (turn.entry) {
            void this.interruptTurn(turn.entry, turn, "Aborted", true)
          } else {
            void this.interruptStandaloneTurn(turn, "Aborted")
          }
        }
        if (abortSignal) {
          if (abortSignal.aborted) {
            controller.enqueue({ type: "stream-start", warnings: [] })
            attach(controller, () => {})
            onAbort()
            return
          }
          abortSignal.addEventListener("abort", onAbort, { once: true })
          cleanupFn = () => abortSignal.removeEventListener("abort", onAbort)
        }
        attach(controller, () => {
          cleanupFn?.()
          cleanupFn = undefined
        })
        controller.enqueue({ type: "stream-start", warnings: [] })
        if (!turn.done) onStart(controller)
      },
      cancel: () => {
        if (turn.done || turn.controller !== stepController) return
        if (turn.entry) {
          void this.interruptTurn(turn.entry, turn, "Stream cancelled", true)
        } else {
          void this.interruptStandaloneTurn(turn, "Stream cancelled")
        }
      },
    })
  }

  private onContinuationBound(
    turn: ActiveTurn,
    request: AcpRunRequest,
    matchedResults: Map<string, { text: string; isError: boolean }>,
    controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
  ): void {
    const entry = turn.entry
    try {
      while (turn.bufferedParts.length > 0) {
        controller.enqueue(turn.bufferedParts.shift()!)
      }
    } catch {}

    turn.prompt = request.prompt
    turn.openCodeToolNames = new Set(request.tools.map((t) => t.name))

    for (const callId of [...turn.dispatchedCallIds]) {
      turn.dispatchedCallIds.delete(callId)
      const pending = turn.pendingMcpCalls.get(callId)
      if (!pending) continue
      turn.pendingMcpCalls.delete(callId)
      if (!pending.resolved) {
        pending.resolved = true
        try {
          pending.abortCleanup?.()
        } catch {}
        pending.abortCleanup = undefined
        const res = matchedResults.get(callId) ?? {
          text: "Tool result missing for " + callId,
          isError: true,
        }
        pending.resolve({
          content: [{ type: "text", text: res.text }],
          isError: res.isError,
        })
      }
    }

    if (turn.promptSettled) {
      if (turn.promptError) {
        void this.finishTurnError(turn, turn.promptError, entry)
      } else {
        void this.finalizeTurnStop(turn, entry)
      }
    } else if (!turn.flushTimer && turn.pendingMcpCalls.size > 0) {
      this.scheduleFlushToolCalls(turn)
    }
  }

  private dispatchPrompt(
    turn: ActiveTurn,
    blocks: AcpContentBlock[],
    hooks: { onCompletedRecord: (replyText: string, hadNative: boolean) => void },
  ): void {
    const { proc, acpSessionId } = turn
    if (!proc || !acpSessionId || turn.done) return

    if (turn.entry) {
      turn.entry.lastContextUsed = undefined
    }
    turn.lastContextUsed = undefined
    turn.lastCumulativeTurnUsage = undefined
    turn.lastStepUsage = undefined
    turn.flushedCumulativeTurnUsage = undefined

    let pending: Promise<AcpPromptResult>
    try {
      pending = proc.prompt(acpSessionId, blocks)
    } catch (err) {
      this.onPromptError(turn, err, hooks)
      return
    }

    // Track settling on the owning entry so a follow-up prompt never races a cancelled prompt.
    const entry = turn.entry
    const tracked: Promise<void> = pending.then(
      () => {
        if (entry && entry.settlingPrompt === tracked) {
          entry.settlingPrompt = undefined
          entry.settlingProc = undefined
        }
      },
      () => {
        if (entry && entry.settlingPrompt === tracked) {
          entry.settlingPrompt = undefined
          entry.settlingProc = undefined
        }
      },
    )
    if (entry) {
      entry.settlingPrompt = tracked
      entry.settlingProc = proc
    }

    pending.then(
      (res) => {
        this.onPromptSuccess(turn, res, hooks)
      },
      (err) => {
        this.onPromptError(turn, err, hooks)
      },
    )
  }

  private onPromptSuccess(
    turn: ActiveTurn,
    res: AcpPromptResult,
    hooks: { onCompletedRecord: (replyText: string, hadNative: boolean) => void },
  ): void {
    turn.promptSettled = true
    turn.promptResult = res
    if (turn.done || turn.interrupted || turn.abortedOnApiError) return

    const entry = turn.entry
    if (entry) entry.lastError = null

    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }

    if (res.stopReason === "cancelled") {
      if (entry) {
        void this.interruptTurn(entry, turn, "Cancelled", true)
      } else {
        void this.interruptStandaloneTurn(turn, "Cancelled")
      }
      return
    }

    // Resolve un-emitted non-question pending MCP calls that agy never waited on.
    for (const [id, call] of turn.pendingMcpCalls) {
      if (call.emittedToOpenCode || call.userQuestion) continue
      turn.pendingMcpCalls.delete(id)
      try {
        call.abortCleanup?.()
      } catch {}
      call.abortCleanup = undefined
      if (!call.resolved) {
        call.resolved = true
        call.resolve({
          content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
          isError: true,
        })
      }
    }

    hooks.onCompletedRecord(turn.lastStepText, turn.lastStepHadNativeTools)

    if (turn.dispatchedCallIds.size === 0 && turn.controller) {
      void this.finalizeTurnStop(turn, entry)
    }
  }

  private onPromptError(
    turn: ActiveTurn,
    err: unknown,
    _hooks: { onCompletedRecord: (replyText: string, hadNative: boolean) => void },
  ): void {
    if (turn.done || turn.interrupted) return
    const error = err instanceof Error ? err : new Error(String(err))
    turn.promptSettled = true

    // Ignore late rejections caused by our own dispose after abort/interrupt.
    if (turn.abortedOnApiError) return

    if (isQuotaOrApiError(error)) {
      turn.abortedOnApiError = true
      if (isGlobalBreakerError(error.message)) {
        this.tripBreaker(error.message, "global")
        const proc = turn.proc
        if (turn.entry && turn.entry.process?.proc === proc) {
          this.registry.intentionallyDisposed.add(proc!)
          turn.entry.process = undefined
          turn.entry.lastModelId = undefined
          turn.entry.lastModeApplied = undefined
        }
        if (proc && !proc.isClosed) void proc.dispose().catch(() => {})
      } else {
        const bucket = quotaBucketForModel(turn.modelId)
        this.tripBreaker(error.message, bucket)
        if (turn.proc && turn.acpSessionId && !turn.proc.isClosed) {
          try {
            turn.proc.notifyCancel(turn.acpSessionId)
          } catch {}
        }
      }
      if (turn.entry) turn.entry.lastError = error.message
      void this.finishTurnError(turn, error, turn.entry)
      return
    }

    if (turn.entry) turn.entry.lastError = error.message
    void this.finishTurnError(turn, error, turn.entry)
  }

  // ---- ACP update & tool routing -------------------------------------------

  private handleAcpUpdate(entry: Entry, sessionId: string, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (kind === "session_info_update") {
      if (
        typeof update.title === "string" &&
        update.title.trim() &&
        entry.sessionID !== "__default__"
      ) {
        const title = update.title.trim()
        if (entry.lastTitleSent !== title && !entry.titleUpdating) {
          entry.titleUpdating = true
          Effect.runFork(
            Effect.suspend(() =>
              typeof this.ctx.session?.get === "function"
                ? this.ctx.session.get({ sessionID: entry.sessionID as any })
                : Effect.succeed(undefined),
            ).pipe(
              Effect.flatMap((info) => {
                const currentTitle = (info as { title?: unknown } | undefined)?.title
                if (info !== undefined && !isDefaultSessionTitle(currentTitle)) return Effect.void
                return Effect.suspend(() =>
                  this.ctx.session.update({ sessionID: entry.sessionID as any, title }) ?? Effect.void,
                ).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      entry.lastTitleSent = title
                    }),
                  ),
                )
              }),
              Effect.catchCause(() => Effect.void),
              Effect.ensuring(
                Effect.sync(() => {
                  entry.titleUpdating = false
                }),
              ),
            ),
          )
        }
      }
      return
    }

    if (kind === "usage_update") {
      const turn = entry.activeTurn
      if (
        sessionId &&
        entry.process?.acpSessionId &&
        sessionId !== entry.process.acpSessionId &&
        sessionId !== turn?.acpSessionId
      ) {
        return
      }
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        entry.lastContextUsed = update.used
      }
      if (turn && !turn.done && !turn.abortedOnApiError) {
        recordTurnUsageUpdate(turn, update)
      }
      return
    }

    const turn = entry.activeTurn
    if (!turn || turn.done || turn.abortedOnApiError) return
    if (
      sessionId &&
      entry.process?.acpSessionId &&
      sessionId !== entry.process.acpSessionId &&
      sessionId !== turn.acpSessionId
    ) {
      return
    }
    this.handleTurnUpdate(turn, update)
  }

  private appendNativeReplayText(turn: ActiveTurn, text: string): void {
    const last = turn.nativePromptContent.at(-1)
    if (last?.type === "text") {
      last.text = String(last.text) + text
      return
    }
    turn.nativePromptContent.push({ type: "text", text })
  }

  private handleTurnUpdate(turn: ActiveTurn, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (turn.done || turn.abortedOnApiError) return

    if (kind === "usage_update") {
      recordTurnUsageUpdate(turn, update)
      return
    }

    if (kind === "agent_thought_chunk") {
      const text = (update.content as { text?: unknown } | undefined)?.text
      if (typeof text !== "string" || text.length === 0) return
      if (turn.openTextId) {
        const tid = turn.openTextId
        turn.openTextId = undefined
        this.emitPart(turn, {
          type: "text-end",
          id: tid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openReasoningId) {
        turn.openReasoningId = `r_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "reasoning-start",
          id: turn.openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, { type: "reasoning-delta", id: turn.openReasoningId, delta: text })
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as { text?: unknown } | undefined)?.text
      if (typeof text !== "string" || text.length === 0) return

      if (API_ERROR_ABORT_PATTERN.test(text)) {
        this.onPromptError(turn, new Error(text.trim()), { onCompletedRecord: () => {} })
        return
      }

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      turn.lastStepText += text
      this.appendNativeReplayText(turn, text)
      this.emitPart(turn, { type: "text-delta", id: turn.openTextId, delta: text })
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? "")
      if (!callId || turn.relayedUpdateIds.has(callId)) return

      const status = String(update.status ?? "")
      let displayName = turn.activeNativeTools.get(callId)
      if (displayName === undefined) {
        const name = String(update.name ?? update.kind ?? "tool")
        const raw = update.rawInput ?? update.args
        const rawRec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
        // agy wraps calls to our relay MCP server ("oc") in its internal call_mcp_tool
        // wrapper. Emitting it as a native tool would add it to activeNativeTools, which
        // blocks tryFlushToolCalls from releasing the HTTP MCP call that answers it.
        if (name === "call_mcp_tool" && rawRec?.ServerName === MCP_SERVER_NAME) {
          turn.relayedUpdateIds.add(callId)
          return
        }
        if (name.startsWith("mcp_oc_") || name.startsWith("mcp__oc__")) {
          turn.relayedUpdateIds.add(callId)
          return
        }
        if (kind !== "tool_call") return

        this.closeOpenBlocks(turn)
        const rawInput = update.rawInput ?? update.args ?? {}
        const { toolName, input } = mapNativeTool(name, update.kind, rawInput)
        displayName = toolName
        turn.activeNativeTools.set(callId, displayName)
        turn.lastStepHadNativeTools = true
        logNativeTool(name, update.kind, rawInput, displayName)
        const jsonInput = JSON.stringify(
          toolName === "bash" && typeof update.title === "string" && update.title.trim()
            ? { ...(input as Record<string, unknown>), description: update.title }
            : input,
        )
        turn.nativeToolText.set(callId, `${name}\n${update.title ?? ""}\n${JSON.stringify(rawInput)}`)
        let parsedInput: unknown = jsonInput
        try {
          parsedInput = JSON.parse(jsonInput)
        } catch {}
        turn.nativePromptContent.push({
          type: "tool-call",
          toolCallId: callId,
          toolName: displayName,
          input: parsedInput,
          providerExecuted: true,
        })
        this.emitPart(turn, {
          type: "tool-input-start",
          id: callId,
          toolName: displayName,
          providerExecuted: true,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        this.emitPart(turn, { type: "tool-input-delta", id: callId, delta: jsonInput })
        this.emitPart(turn, { type: "tool-input-end", id: callId })
        this.emitPart(turn, {
          type: "tool-call",
          toolCallId: callId,
          toolName: displayName,
          input: jsonInput,
          providerExecuted: true,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }

      if (status === "completed" || status === "failed" || status === "error" || status === "cancelled") {
        turn.activeNativeTools.delete(callId)
        if (status !== "cancelled") turn.completedNativeToolIds.add(callId)
        const isError = status !== "completed"
        const resultPayload = extractToolContentText(update)
        const nativeResult = (resultPayload ?? { status }) as any
        turn.nativePromptContent.push({
          type: "tool-result",
          toolCallId: callId,
          toolName: displayName,
          output: computeNativeToolResultOutput(nativeResult, isError),
        })
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: displayName,
          result: nativeResult,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })

        if (turn.pendingMcpCalls.size > 0) {
          this.tryFlushToolCalls(turn)
        }
      }
    }
  }

  private handleProcExit(entry: Entry, proc: AcpProcess, code: number | null, signal: NodeJS.Signals | null, tail: string): void {
    if (this.registry.intentionallyDisposed.has(proc)) return
    if (entry.process && entry.process.proc !== proc) return

    if (entry.process?.proc === proc) {
      entry.process = undefined
      entry.lastModelId = undefined
      entry.lastModeApplied = undefined
      entry.settlingPrompt = undefined
      entry.settlingProc = undefined
    }
    const msg = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`
    entry.lastError = msg
    const turn = entry.activeTurn
    if (turn && !turn.done && turn.proc === proc) {
      void this.finishTurnError(turn, new Error(msg), entry)
    }
  }

  // ---- Permission & elicitation --------------------------------------------

  private async handleElicitation(
    entry: Entry,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    const turn = entry.activeTurn
    if (!turn || turn.done) return { action: "decline" }
    return this.handleElicitationForTurn(turn, params)
  }

  private async handleElicitationForTurn(
    turn: ActiveTurn,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    let bridged: BridgedQuestions | undefined
    try {
      bridged = elicitationToQuestions(params)
    } catch {
      return { action: "cancel" }
    }
    if (!bridged) return { action: "decline" }

    const answers = await this.askOpenCodeQuestions(turn, bridged.questions, params.toolCallId)
    if (!answers) return { action: "cancel" }
    const content = bridged.respond(answers)
    if (!content) return { action: "cancel" }
    return { action: "accept", content }
  }

  private async askOpenCodeQuestions(
    turn: ActiveTurn,
    questions: readonly OpenCodeQuestion[],
    toolCallIdHint?: string,
  ): Promise<Array<string[] | undefined> | undefined> {
    if (!turn.openCodeToolNames.has(OPENCODE_QUESTION_TOOL) || turn.done) return undefined

    const nativeToolCallId = this.findNativeQuestionCall(turn, questions, toolCallIdHint)
    const toolCallId = `oc_question_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const result = await new Promise<McpCallToolResult>((resolve) => {
      turn.pendingMcpCalls.set(toolCallId, {
        toolCallId,
        mcpName: OPENCODE_QUESTION_TOOL,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        emittedToOpenCode: false,
        resolved: false,
        resolve,
        userQuestion: true,
        nativeToolCallId,
        bypassNativeTools: nativeToolCallId === undefined,
      })
      this.scheduleFlushToolCalls(turn)
    })
    if (result.isError) return undefined
    const parsed = parseQuestionToolAnswers(
      result.content.map((c) => c.text).join("\n"),
      questions,
    )
    return parsed
  }

  private findNativeQuestionCall(
    turn: ActiveTurn,
    questions: readonly OpenCodeQuestion[],
    hint?: string,
  ): string | undefined {
    if (hint && turn.activeNativeTools.has(hint)) return hint
    const open = [...turn.activeNativeTools.keys()]
    const firstQuestion = questions[0]?.question
    if (firstQuestion) {
      const byText = open.find((id) => turn.nativeToolText.get(id)?.includes(firstQuestion))
      if (byText) return byText
    }
    return open.find((id) => /ask_question/i.test(turn.nativeToolText.get(id) ?? ""))
  }

  private async handleIncomingMcpCall(
    urlKey: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const route = this.registry.relayRoutes.get(urlKey)
    const turn = route?.getTurn()
    if (!route || !turn || turn.done || turn.promptSettled || turn.interrupted) {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }

    const catalog = route.getCatalog()
    const openCodeToolName = catalog.safeToOriginal.get(mcpToolName)
    if (!openCodeToolName || !turn.openCodeToolNames.has(openCodeToolName)) {
      return {
        content: [
          {
            type: "text",
            text: `Relay tool ${mcpToolName} is not an advertised OpenCode tool in this session.`,
          },
        ],
        isError: true,
      }
    }
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`

    return new Promise<McpCallToolResult>((resolve) => {
      const pending: PendingMcpCall = {
        toolCallId,
        mcpName: mcpToolName,
        openCodeToolName,
        args,
        emittedToOpenCode: false,
        resolved: false,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, pending)

      const onAbort = () => {
        if (!pending.resolved) {
          pending.resolved = true
          pending.abortCleanup = undefined
          turn.pendingMcpCalls.delete(toolCallId)
          resolve({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
        }
      }
      signal.addEventListener("abort", onAbort, { once: true })
      pending.abortCleanup = () => signal.removeEventListener("abort", onAbort)

      this.scheduleFlushToolCalls(turn)
    })
  }

  private scheduleFlushToolCalls(turn: ActiveTurn): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(turn)
    }, 60)
    turn.flushTimer.unref?.()
  }

  private tryFlushToolCalls(turn: ActiveTurn): void {
    if (turn.done || !turn.controller) return
    const unsent = [...turn.pendingMcpCalls.values()].filter(
      (c) => !c.emittedToOpenCode && (!turn.promptSettled || c.userQuestion),
    )
    if (unsent.length === 0) return

    const settleIds = new Set<string>()
    for (const call of unsent) {
      if (call.nativeToolCallId) settleIds.add(call.nativeToolCallId)
    }
    const bypass = unsent.some((c) => c.bypassNativeTools)
    if (settleIds.size > 0) {
      this.closeOpenBlocks(turn)
      for (const id of settleIds) this.settleNativeToolForUserInput(turn, id)
    }
    if (turn.activeNativeTools.size > 0 && !bypass) return
    if (settleIds.size === 0) this.closeOpenBlocks(turn)

    for (const call of unsent) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
      const jsonInput = JSON.stringify(call.args ?? {})
      this.emitPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      this.emitPart(turn, { type: "tool-input-delta", id: call.toolCallId, delta: jsonInput })
      this.emitPart(turn, { type: "tool-input-end", id: call.toolCallId })
      this.emitPart(turn, {
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.openCodeToolName,
        input: jsonInput,
        providerExecuted: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }

    // Next assistant step begins after these relayed tool calls are answered. The
    // continuation prompt now owns any earlier native replay groups.
    turn.lastStepText = ""
    turn.lastStepHadNativeTools = false
    turn.nativePromptContent.length = 0

    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" } satisfies LanguageModelV3FinishReason,
      usage: resolveFlushUsage(turn),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private settleNativeToolForUserInput(turn: ActiveTurn, toolCallId: string): void {
    const toolName = turn.activeNativeTools.get(toolCallId)
    if (toolName === undefined) return
    turn.activeNativeTools.delete(toolCallId)
    turn.relayedUpdateIds.add(toolCallId)
    this.emitPart(turn, {
      type: "tool-result",
      toolCallId,
      toolName,
      result: { status: "asked", message: "Asked the user with OpenCode's question tool." },
      isError: false,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }

  private finishUnconfirmedNativeTools(turn: ActiveTurn): void {
    for (const [toolCallId, toolName] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName,
        result: {
          status: "unknown",
          message: "ACP did not report a final status for this tool call.",
        },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.activeNativeTools.clear()
  }

  // ---- Stream block / turn termination helpers -----------------------------

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    if (turn.openReasoningId) {
      const id = turn.openReasoningId
      turn.openReasoningId = undefined
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    if (turn.openTextId) {
      const id = turn.openTextId
      turn.openTextId = undefined
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    const ctrl = turn.controller
    turn.controller = undefined
    const cleanup = turn.controllerCleanup
    turn.controllerCleanup = undefined
    cleanup?.()
    return ctrl
  }

  private resolveAllPending(turn: ActiveTurn, message: string): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        try {
          call.resolve({ content: [{ type: "text", text: message }], isError: true })
        } catch {}
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()
  }

  private async finalizeTurnStop(turn: ActiveTurn, entry?: Entry): Promise<void> {
    if (turn.done) return
    turn.done = true
    this.resolveAllPending(turn, "Turn ended.")
    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)

    const stopReason = turn.promptResult?.stopReason
    const unified: LanguageModelV3FinishReason["unified"] = stopReason === "max_tokens" ? "length" : "stop"
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage: resolveStopUsage(turn),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })

    const ctrl = this.detachController(turn)
    turn.bufferedParts.length = 0
    if (entry && entry.activeTurn === turn) entry.activeTurn = undefined
    if (turn.beforeClose) await turn.beforeClose().catch(() => {})
    turn.onDone?.()
    if (entry) this.scheduleIdle(entry)
    try {
      ctrl?.close()
    } catch {}
  }

  private async finishTurnError(turn: ActiveTurn, error: Error, entry?: Entry): Promise<void> {
    if (turn.done) return
    const wasParked = !turn.controller
    turn.done = true
    turn.promptError = error
    this.resolveAllPending(turn, error.message)
    this.closeOpenBlocks(turn)

    if (turn.controller) {
      this.emitPart(turn, { type: "error", error })
    }
    const ctrl = this.detachController(turn)
    turn.bufferedParts.length = 0
    if (entry && entry.activeTurn === turn) entry.activeTurn = undefined
    if (turn.beforeClose) await turn.beforeClose().catch(() => {})
    turn.onDone?.()
    if (entry && !wasParked) this.scheduleIdle(entry)
    try {
      ctrl?.close()
    } catch {}
  }

  private async interruptTurn(
    entry: Entry,
    turn: ActiveTurn,
    reason: string,
    persistRecord: boolean,
  ): Promise<void> {
    if (turn.done) return

    if (turn.proc && turn.acpSessionId && !turn.proc.isClosed) {
      try {
        void turn.proc.cancel(turn.acpSessionId).catch(() => {})
      } catch {}
    } else if (entry.process && !entry.process.proc.isClosed) {
      try {
        entry.process.proc.notifyCancel(entry.process.acpSessionId)
      } catch {}
    }

    turn.interrupted = true
    turn.done = true
    this.resolveAllPending(turn, reason)
    turn.activeNativeTools.clear()
    this.closeOpenBlocks(turn)

    if (persistRecord && turn.acpSessionId) {
      const rec: SessionRecord = {
        acpSessionId: turn.acpSessionId,
        systemHash: turn.systemHash,
        toolsHash: turn.toolsHash,
        history: buildCheckpoints(turn.prompt, []),
        interrupted: true,
      }
      entry.record = rec
      entry.interruptedCompletedToolIds = new Set(turn.completedNativeToolIds)
      entry.recordWrite = (entry.recordWrite ?? Promise.resolve())
        .then(() => this.store.set(entry.sessionID, rec))
        .catch(() => {})
      void entry.recordWrite.catch(() => {})
    }

    if (turn.controller) {
      this.emitPart(turn, {
        type: "finish",
        finishReason: { unified: "other", raw: "cancelled" },
        usage: resolveStopUsage(turn),
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    const ctrl = this.detachController(turn)
    turn.bufferedParts.length = 0
    if (entry.activeTurn === turn) entry.activeTurn = undefined
    if (turn.beforeClose) await turn.beforeClose().catch(() => {})
    turn.onDone?.()
    if (entry.owner === this) this.scheduleIdle(entry)
    try {
      ctrl?.close()
    } catch {}
  }

  private async interruptStandaloneTurn(turn: ActiveTurn, reason: string): Promise<void> {
    if (turn.done) return
    if (turn.proc && turn.acpSessionId && !turn.proc.isClosed) {
      try {
        void turn.proc.cancel(turn.acpSessionId).catch(() => {})
      } catch {}
    }
    turn.interrupted = true
    turn.done = true
    this.resolveAllPending(turn, reason)
    this.closeOpenBlocks(turn)
    const ctrl = this.detachController(turn)
    turn.bufferedParts.length = 0
    if (turn.beforeClose) await turn.beforeClose().catch(() => {})
    turn.onDone?.()
    try {
      ctrl?.close()
    } catch {}
  }

  // Called via registry non-handover teardown to close open streams without error.
  closeEntryStreamsCleanly(entry: Entry, reason: string): void {
    const turn = entry.activeTurn
    if (!turn) return
    closeTurnStreamCleanly(turn, reason)
    if (entry.activeTurn === turn) entry.activeTurn = undefined
  }

  get idleMsValue(): number {
    return this.idleMs
  }

  get handoverMsValue(): number {
    return this.handoverMs
  }
}

let sideCallSeq = 0
const SHARED_SESSION_REGISTRY_SYMBOL = Symbol.for("opencode-antigravity-acp.sessionRegistry.v1")
const SHARED_SESSION_STATE_SYMBOL = Symbol.for("opencode-antigravity-acp.sessionRegistry.state.v1")

// ---------------------------------------------------------------------------
// Registry with module-instance reload handover
// ---------------------------------------------------------------------------

function createRegistryState(): RegistryState {
  const state: RegistryState = {
    liveEntries: new Map(),
    handoverEntries: new Map(),
    relayRoutes: new Map(),
    activeSideTurns: new Set(),
    sideProcs: new Set(),
    relayServers: new Set(),
    managers: new Set(),
    cooldownsByBucket: new Map(),
    intentionallyDisposed: new WeakSet(),
    activeScopes: 0,
    handoverMs: HANDOVER_MS,
    disposeEntry: async () => {},
    disposeSideResources: async () => {},
    stopRelay: async () => {},
    detachManager: async () => {},
    closeAll: async () => {},
  }
  bindRegistryState(state)
  return state
}

function bindRegistryState(state: RegistryState): void {
  state.disposeEntry = async (entry, opts) => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
    if (opts?.closeStreamsOnly) {
      entry.owner.closeEntryStreamsCleanly(entry, "Session closed")
    } else if (entry.activeTurn && !entry.activeTurn.done) {
      entry.owner.closeEntryStreamsCleanly(entry, "Session closed")
    }
    const proc = entry.process?.proc
    entry.process = undefined
    entry.lastModelId = undefined
    entry.lastModeApplied = undefined
    entry.settlingPrompt = undefined
    entry.settlingProc = undefined
    entry.activeTurn = undefined
    if (proc) {
      state.intentionallyDisposed.add(proc)
      await proc.dispose().catch(() => {})
    }
  }
  state.disposeSideResources = async () => {
    for (const turn of [...state.activeSideTurns]) {
      closeTurnStreamCleanly(turn, "Session closed")
      if (turn.beforeClose) await turn.beforeClose().catch(() => {})
      turn.onDone?.()
    }
    state.activeSideTurns.clear()
    for (const proc of [...state.sideProcs]) {
      state.intentionallyDisposed.add(proc)
      await proc.dispose().catch(() => {})
    }
    state.sideProcs.clear()
    // Allow MCP HTTP responses to flush before relay servers are stopped.
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  state.stopRelay = async () => {
    for (const server of [...state.relayServers]) {
      await server.stop().catch(() => {})
    }
    state.relayServers.clear()
    state.relayServer = undefined
    state.relayStart = undefined
    for (const entry of [...state.liveEntries.values(), ...state.handoverEntries.values()]) {
      entry.relayUrl = undefined
    }
  }
  state.detachManager = async (manager) => {
    if (manager.detached) return
    manager.detached = true
    state.managers.delete(manager)
    state.activeScopes = Math.max(0, state.activeScopes - 1)

    if (state.activeScopes === 0) {
      // Move live entries into handover holding map and arm ONE handover timer.
      for (const [id, entry] of state.liveEntries) {
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer)
          entry.idleTimer = undefined
        }
        state.handoverEntries.set(id, entry)
      }
      state.liveEntries.clear()
      if (state.handoverTimer) clearTimeout(state.handoverTimer)
      const timer = setTimeout(() => {
        if (state.handoverTimer === timer) state.handoverTimer = undefined
        void (async () => {
          const held = [...state.handoverEntries.values()]
          state.handoverEntries.clear()
          for (const entry of held) {
            await state.disposeEntry(entry)
          }
          await state.disposeSideResources()
          await state.stopRelay()
          state.relayRoutes.clear()
        })().catch(() => {})
      }, state.handoverMs)
      timer.unref?.()
      state.handoverTimer = timer
    } else {
      // Remaining attached managers take over ownership of surviving entries.
      const nextOwner = [...state.managers][0]
      if (nextOwner) {
        for (const entry of state.liveEntries.values()) {
          if (entry.owner === manager) entry.owner = nextOwner
        }
      }
    }
  }
  state.closeAll = async () => {
    if (state.handoverTimer) {
      clearTimeout(state.handoverTimer)
      state.handoverTimer = undefined
    }
    const all = new Set<Entry>([...state.liveEntries.values(), ...state.handoverEntries.values()])
    state.liveEntries.clear()
    state.handoverEntries.clear()
    for (const entry of all) {
      await state.disposeEntry(entry)
    }
    await state.disposeSideResources()
    await state.stopRelay()
    state.relayRoutes.clear()
    for (const m of state.managers) m.detached = true
    state.managers.clear()
    state.activeScopes = 0
  }
}

function registryFromState(state: RegistryState): {
  attach(input: SessionAttachInput): Effect.Effect<AcpSessionManager, never, Scope.Scope>
  close(): Effect.Effect<void>
} {
  return {
    attach(input) {
      return Effect.gen(function* () {
        const manager = new SessionManagerImpl(state, input)
        if (state.handoverTimer) {
          clearTimeout(state.handoverTimer)
          state.handoverTimer = undefined
        }
        for (const [id, entry] of state.handoverEntries) {
          entry.owner = manager
          state.liveEntries.set(id, entry)
        }
        state.handoverEntries.clear()

        // Track settings mode fallback for getState on unstarted sessions.
        state.managers.add(manager)
        state.activeScopes++
        state.handoverMs = input.handoverMs ?? HANDOVER_MS

        yield* Effect.addFinalizer(() =>
          Effect.promise(() => state.detachManager(manager)).pipe(Effect.catch(() => Effect.void)),
        )
        return manager as AcpSessionManager
      })
    },
    close() {
      return Effect.promise(() => state.closeAll())
    },
  }
}

export function createSessionRegistry(): {
  attach(input: SessionAttachInput): Effect.Effect<AcpSessionManager, never, Scope.Scope>
  close(): Effect.Effect<void>
} {
  return registryFromState(createRegistryState())
}

/**
 * Shared across cache-busted evaluations of the plugin entry module. Only the mutable
 * handover state is shared; each evaluation builds its own registry facade so managers
 * created after a reload use that reload's SessionManagerImpl instead of pinning the
 * classes/functions captured by the first module evaluation.
 */
export function getSharedSessionRegistry(): ReturnType<typeof createSessionRegistry> {
  let state = Reflect.get(globalThis, SHARED_SESSION_STATE_SYMBOL) as RegistryState | undefined
  if (state) {
    bindRegistryState(state)
  } else {
    state = createRegistryState()
    Reflect.set(globalThis, SHARED_SESSION_STATE_SYMBOL, state)
  }
  const registry = registryFromState(state)
  Reflect.set(globalThis, SHARED_SESSION_REGISTRY_SYMBOL, registry)
  return registry
}
