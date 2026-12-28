import { afterEach, describe, expect, test } from "bun:test"
import { ToolResultPart, ToolResultValue } from "@opencode/ai"
import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Exit, Scope } from "effect"
import {
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpPermissionRequestParams,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp/client.js"
import { resolveAcpConnectionSettings, type AcpConnectionSettings } from "../src/acp/options.js"
import { handleAcpPermissionRequest, resolveEffectiveMode } from "../src/acp/permission.js"
import {
  HANDOVER_MS,
  IDLE_MS,
  computeNativeToolResultOutput,
  createSessionRegistry,
  quotaBucketForModel,
  type AcpRunRequest,
  type AcpSessionManager,
} from "../src/acp/sessions.js"
import type { AcpStatusService } from "../src/acp/status.js"
import { registerAisdk } from "../src/aisdk.js"
import { RUNTIME_INFO_BLOCK, registerInstructions } from "../src/instructions.js"
import { AcpLanguageModel } from "../src/language-model.js"
import { ACP_PROVIDER_ID } from "../src/provider.js"

// ---------------------------------------------------------------------------
// Test fixtures & fakes
// ---------------------------------------------------------------------------

const MODELS: readonly AcpDiscoveredModel[] = [
  {
    id: "claude-test",
    name: "Claude Test",
    family: "claude-test",
    defaultAcpModelId: "claude-test-high",
    variants: [
      { id: "high", acpModelId: "claude-test-high", thoughtLevel: "high" },
      { id: "low", acpModelId: "claude-test-low", thoughtLevel: "low" },
    ],
  },
  {
    id: "gemini-test",
    name: "Gemini Test",
    family: "gemini-test",
    defaultAcpModelId: "gemini-test-medium",
    variants: [{ id: "medium", acpModelId: "gemini-test-medium", thoughtLevel: "medium" }],
  },
]

const DEFAULT_SETTINGS: AcpConnectionSettings = resolveAcpConnectionSettings({ mode: "auto" })

const executeTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "execute",
  description: "Run code mode",
  inputSchema: { type: "object", properties: { code: { type: "string" } } },
}

const questionTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "question",
  description: "Ask question",
  inputSchema: { type: "object" },
}

const readTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "read",
  description: "Read file",
  inputSchema: { type: "object" },
}

const customPluginTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "my_plugin_tool",
  description: "Custom plugin tool",
  inputSchema: { type: "object", properties: { value: { type: "number" } } },
}

interface PendingFakePrompt {
  readonly sid: string
  readonly blocks: readonly AcpContentBlock[]
  readonly resolve: (res: AcpPromptResult) => void
  readonly reject: (err: unknown) => void
  settled: boolean
}

interface FakeHarness {
  readonly procs: FakeAcpProcess[]
  readonly calls: Array<{ method: string; args: any[]; proc: FakeAcpProcess }>
  forkShouldFail: boolean
  autoSettleOnCancel: boolean
  onPrompt?: (fake: FakeAcpProcess, sid: string, blocks: readonly AcpContentBlock[]) => void
}

function makeHarness(): FakeHarness {
  return {
    procs: [],
    calls: [],
    forkShouldFail: false,
    autoSettleOnCancel: true,
  }
}

let sessionSeq = 0

class FakeAcpProcess {
  isClosed = false
  initialized = 0
  authenticated = 0
  disposed = 0
  readonly calls: Array<{ method: string; args: any[] }> = []
  readonly promptCalls: Array<{ sessionId: string; blocks: readonly AcpContentBlock[] }> = []
  readonly newSessionCalls: Array<Record<string, any>> = []
  readonly resumeSessionCalls: Array<Record<string, any>> = []
  readonly forkSessionCalls: Array<Record<string, any>> = []
  readonly closeSessionCalls: string[] = []
  readonly setModelCalls: Array<[string, string]> = []
  readonly setModeCalls: Array<[string, string]> = []
  readonly setConfigOptionCalls: Array<[string, string, string]> = []
  readonly cancelCalls: Array<{ sessionId: string; method: "cancel" | "notifyCancel" }> = []
  readonly pendingPrompts: PendingFakePrompt[] = []

  constructor(
    readonly options: AcpProcessOptions,
    private readonly harness: FakeHarness,
  ) {
    harness.procs.push(this)
  }

  private record(method: string, ...args: any[]): void {
    this.calls.push({ method, args })
    this.harness.calls.push({ method, args, proc: this })
  }

  async initialize(): Promise<any> {
    this.record("initialize")
    this.initialized++
    return { protocolVersion: 1 }
  }

  async authenticate(_params?: any): Promise<any> {
    this.record("authenticate")
    this.authenticated++
    return {}
  }

  private withMeta(params: Record<string, any>): Record<string, any> {
    const payload: Record<string, any> = { ...params, mcpServers: params.mcpServers ? [...params.mcpServers] : [] }
    if (typeof params.systemPromptAppend === "string" && params.systemPromptAppend.trim()) {
      payload._meta = { antigravity: { systemPrompt: { append: params.systemPromptAppend } } }
    }
    return payload
  }

  async newSession(params: Record<string, any>): Promise<any> {
    const payload = this.withMeta(params)
    this.record("newSession", payload)
    this.newSessionCalls.push(payload)
    return { sessionId: `acp-sess-${++sessionSeq}` }
  }

  async resumeSession(params: Record<string, any>): Promise<any> {
    const payload = this.withMeta(params)
    this.record("resumeSession", payload)
    this.resumeSessionCalls.push(payload)
    return { sessionId: params.sessionId }
  }

  async forkSession(params: Record<string, any>): Promise<any> {
    const payload = this.withMeta(params)
    this.record("forkSession", payload)
    this.forkSessionCalls.push(payload)
    if (this.harness.forkShouldFail) throw new Error("session/fork unsupported by fake")
    return { sessionId: `acp-fork-${++sessionSeq}` }
  }

  async closeSession(sessionId: string): Promise<any> {
    this.record("closeSession", sessionId)
    this.closeSessionCalls.push(sessionId)
    return {}
  }

  async setModel(sessionId: string, modelId: string): Promise<any> {
    this.record("setModel", sessionId, modelId)
    this.setModelCalls.push([sessionId, modelId])
    return {}
  }

  async setMode(sessionId: string, modeId: string): Promise<any> {
    this.record("setMode", sessionId, modeId)
    this.setModeCalls.push([sessionId, modeId])
    return {}
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    this.record("setConfigOption", sessionId, configId, value)
    this.setConfigOptionCalls.push([sessionId, configId, value])
    return {}
  }

  prompt(
    sessionId: string,
    blocks: readonly AcpContentBlock[],
    _options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AcpPromptResult> {
    this.record("prompt", sessionId, blocks)
    this.promptCalls.push({ sessionId, blocks })
    const p = new Promise<AcpPromptResult>((resolve, reject) => {
      const entry: PendingFakePrompt = {
        sid: sessionId,
        blocks,
        resolve: (res) => {
          if (!entry.settled) {
            entry.settled = true
            resolve(res)
          }
        },
        reject: (err) => {
          if (!entry.settled) {
            entry.settled = true
            reject(err)
          }
        },
        settled: false,
      }
      this.pendingPrompts.push(entry)
    })
    this.harness.onPrompt?.(this, sessionId, blocks)
    return p
  }

  notifyCancel(sessionId: string): void {
    this.record("notifyCancel", sessionId)
    this.cancelCalls.push({ sessionId, method: "notifyCancel" })
    this.settleCancelled(sessionId)
  }

  cancel(sessionId: string): Promise<boolean> {
    this.record("cancel", sessionId)
    this.cancelCalls.push({ sessionId, method: "cancel" })
    this.settleCancelled(sessionId)
    return Promise.resolve(true)
  }

  private settleCancelled(sessionId: string): void {
    if (!this.harness.autoSettleOnCancel) return
    for (const p of this.pendingPrompts) {
      if (p.sid === sessionId && !p.settled) p.resolve({ stopReason: "cancelled" })
    }
  }

  resolvePrompt(sid: string, res: AcpPromptResult = { stopReason: "end_turn" }): void {
    const p = [...this.pendingPrompts].reverse().find((x) => x.sid === sid && !x.settled)
    p?.resolve(res)
  }

  rejectPrompt(sid: string, err: unknown): void {
    const p = [...this.pendingPrompts].reverse().find((x) => x.sid === sid && !x.settled)
    p?.reject(err)
  }

  emit(sid: string, update: AcpSessionUpdate): void {
    this.options.onUpdate?.(sid, update)
  }

  async dispose(): Promise<void> {
    this.record("dispose")
    this.disposed++
    this.isClosed = true
  }
}

interface FakeCtxOptions {
  permissionAllow?: boolean
  title?: string
}

function makeFakeCtx(opts: FakeCtxOptions = {}) {
  const storageData = new Map<string, any>()
  const assertCalls: any[] = []
  const sessionUpdates: Array<{ sessionID: string; title?: string }> = []
  const capturedHooks: Record<string, (event: any) => Effect.Effect<void, never, never>> = {}
  const aisdkHooks: Record<string, (event: any) => Effect.Effect<void, never, never>> = {}
  const state = {
    permissionAllow: opts.permissionAllow ?? true,
    title: opts.title ?? "New session - 2026-12-24T12:00:00.000Z",
  }

  const ctx = {
    location: { directory: "/workspace/test" },
    agent: {
      get: ({ agentID }: { agentID: string }) =>
        Effect.succeed({ data: { system: `Role of ${agentID}` } }),
    },
    storage: {
      get: (key: string) => Effect.succeed(storageData.get(key)),
      set: (key: string, value: unknown) =>
        Effect.sync(() => {
          storageData.set(key, structuredClone(value))
        }),
      remove: (key: string) =>
        Effect.sync(() => {
          storageData.delete(key)
        }),
    },
    permission: {
      assert: (input: any) => {
        assertCalls.push(input)
        return state.permissionAllow ? Effect.void : Effect.fail(new Error("Permission rejected by user"))
      },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) => Effect.succeed({ sessionID, title: state.title }),
      update: (input: { sessionID: string; title?: string }) =>
        Effect.sync(() => {
          sessionUpdates.push(input)
        }),
      hook: (kind: string, cb: (event: any) => Effect.Effect<void, never, never>) =>
        Effect.sync(() => {
          capturedHooks[kind] = cb
          return { dispose: Effect.void }
        }),
    },
    aisdk: {
      hook: (kind: string, cb: (event: any) => Effect.Effect<void, never, never>) =>
        Effect.sync(() => {
          aisdkHooks[kind] = cb
          return { dispose: Effect.void }
        }),
    },
    provider: {
      get: () => Effect.succeed({ data: { settings: { mode: "accept-edits" } } }),
    },
  } as unknown as Plugin.Context

  const status = {
    report: () => Effect.void,
    refresh: () => Effect.succeed({ type: "checking" as const }),
  } as unknown as AcpStatusService

  return { ctx, status, storageData, assertCalls, sessionUpdates, state, capturedHooks, aisdkHooks }
}

async function drainStream(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const reader = stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function readUntil(
  stream: ReadableStream<LanguageModelV3StreamPart>,
  predicate: (part: LanguageModelV3StreamPart) => boolean,
): Promise<{
  parts: LanguageModelV3StreamPart[]
  reader: ReadableStreamDefaultReader<LanguageModelV3StreamPart>
  done: boolean
}> {
  const reader = stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) return { parts, reader, done: true }
    parts.push(value)
    if (predicate(value)) return { parts, reader, done: false }
  }
}

async function readRemaining(
  reader: ReadableStreamDefaultReader<LanguageModelV3StreamPart>,
): Promise<LanguageModelV3StreamPart[]> {
  const parts: LanguageModelV3StreamPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function eventually(cond: () => boolean, timeoutMs = 1500, intervalMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition")
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

function userPrompt(text: string): LanguageModelV3Prompt {
  return [{ role: "user", content: [{ type: "text", text }] }]
}

function makeRequest(overrides: Partial<AcpRunRequest> = {}): AcpRunRequest {
  return {
    sessionID: "s1",
    kind: "primary",
    modelId: "claude-test",
    systemPromptAppend: "APPEND",
    prompt: userPrompt("hello"),
    tools: [executeTool],
    settings: DEFAULT_SETTINGS,
    ...overrides,
  }
}

async function attachInScope(
  registry: ReturnType<typeof createSessionRegistry>,
  harness: FakeHarness,
  fake: ReturnType<typeof makeFakeCtx>,
  extra: Record<string, unknown> = {},
): Promise<{ manager: AcpSessionManager; scope: Scope.Closeable }> {
  const scope = Scope.makeUnsafe()
  const manager = await Effect.runPromise(
    Scope.provide(scope)(
      registry.attach({
        ctx: fake.ctx,
        status: fake.status,
        getModels: () => MODELS,
        directory: "/workspace/test",
        createProc: (opts) => new FakeAcpProcess(opts, harness) as unknown as any,
        ...extra,
      }),
    ),
  )
  return { manager, scope }
}

async function closeScope(scope: Scope.Closeable): Promise<void> {
  await Effect.runPromise(Scope.close(scope, Exit.succeed(undefined)))
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try {
      await fn()
    } catch {}
  }
})

// ---------------------------------------------------------------------------
// Permissions & bucket helpers
// ---------------------------------------------------------------------------

describe("permissions & quota buckets", () => {
  test("quotaBucketForModel and HANDOVER_MS / IDLE_MS constants", () => {
    expect(HANDOVER_MS).toBe(10_000)
    expect(IDLE_MS).toBe(5 * 60_000)
    expect(quotaBucketForModel("claude-sonnet-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("gpt-oss-120b-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gemini-4-neon")).toBe("gemini")
    expect(quotaBucketForModel("orchestrator-x")).toBe("gemini")
    expect(quotaBucketForModel("unknown-model")).toBe("other")
  })

  test("resolveEffectiveMode couples plan agent and handleAcpPermissionRequest obeys effective mode", async () => {
    expect(resolveEffectiveMode("auto", "plan")).toBe("plan")
    expect(resolveEffectiveMode("accept-edits", "build")).toBe("accept-edits")
    expect(resolveEffectiveMode("auto", undefined)).toBe("auto")

    const fake = makeFakeCtx({ permissionAllow: true })
    const params: AcpPermissionRequestParams = {
      toolCall: { name: "run_command", kind: "execute", title: "ls", rawInput: { CommandLine: "ls" } },
      options: [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "reject_once", kind: "reject_once" },
      ],
    }

    for (const name of ["mcp_oc_execute", "mcp__oc__my_plugin_tool"]) {
      fake.assertCalls.length = 0
      const out = await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "plan",
        configuredMode: "auto",
        params: { ...params, toolCall: { ...params.toolCall, name, title: name } },
      })
      expect(out).toEqual({ outcome: "selected", optionId: "allow_once" })
      expect(fake.assertCalls.length).toBe(0)
    }

    fake.assertCalls.length = 0
    expect(
      await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "build",
        configuredMode: "auto",
        params,
      }),
    ).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(fake.assertCalls.length).toBe(0)

    fake.state.permissionAllow = true
    expect(
      await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "plan",
        configuredMode: "auto",
        params,
      }),
    ).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(fake.assertCalls.length).toBe(1)

    fake.state.permissionAllow = false
    expect(
      await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "build",
        configuredMode: "default",
        params,
      }),
    ).toEqual({ outcome: "selected", optionId: "reject_once" })

    expect(
      await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "build",
        configuredMode: "default",
        params: { ...params, options: [{ optionId: "allow_once", kind: "allow_once" }] },
      }),
    ).toEqual({ outcome: "cancelled" })
  })

  test("relay detection uses only strict tool names and confirms names against the active catalog", async () => {
    const fake = makeFakeCtx({ permissionAllow: true })
    const options = [
      { optionId: "allow_once", kind: "allow_once" },
      { optionId: "reject_once", kind: "reject_once" },
    ] as const
    const isRegisteredRelayTool = (toolCall: AcpPermissionRequestParams["toolCall"]) =>
      toolCall?.name === "mcp_oc_execute"

    const spoofed: AcpPermissionRequestParams[] = [
      { toolCall: { name: "run_command", title: "echo mcp_oc_bypass", kind: "execute" }, options },
      { toolCall: { name: "run_command", title: "native", kind: "mcp_oc_execute" }, options },
      { toolCall: { name: "oc_custom", title: "legacy prefix decoy", kind: "other" }, options },
      { toolCall: { name: "mcp_oc_evil", title: "unknown relay", kind: "other" }, options },
    ]
    for (const params of spoofed) {
      fake.assertCalls.length = 0
      const outcome = await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "plan",
        configuredMode: "plan",
        params,
        isRegisteredRelayTool,
      })
      expect(fake.assertCalls.length).toBeGreaterThanOrEqual(1)
      expect(outcome).toEqual({ outcome: "selected", optionId: "allow_once" })
    }

    fake.assertCalls.length = 0
    expect(
      await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "plan",
        configuredMode: "plan",
        params: { toolCall: { name: "mcp_oc_execute", title: "relay" }, options },
        isRegisteredRelayTool,
      }),
    ).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(fake.assertCalls).toHaveLength(0)

    // Direct callers without a catalog callback retain strict-prefix relay behavior.
    expect(
      await handleAcpPermissionRequest({
        ctx: fake.ctx,
        sessionID: "s1",
        agent: "plan",
        configuredMode: "plan",
        params: { toolCall: { name: "mcp_oc_execute", title: "relay" }, options },
      }),
    ).toEqual({ outcome: "selected", optionId: "allow_once" })
  })
})

// ---------------------------------------------------------------------------
// Core session manager & language model tests (7 Review Focus areas)
// ---------------------------------------------------------------------------

describe("AcpSessionManager + AcpLanguageModel", () => {
  test("1. Review Focus #1: final options.tools + late plugin system parts + HTTP MCP round-trip with toolError", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    await Effect.runPromise(Effect.scoped(registerInstructions(fake.ctx)))

    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const systemParts = [
      { text: "OPENCODE CORE PROMPT (not forwarded)" },
      { text: "AGENTS_MD_RULE: keep changes small." },
    ]
    const hookEvent: any = {
      sessionID: "s1",
      model: { providerID: ACP_PROVIDER_ID, id: "claude-test" },
      agent: "build",
      system: systemParts,
      messages: [],
      tools: {},
      options: {},
    }
    await Effect.runPromise(fake.capturedHooks.context!(hookEvent))
    const latePluginText = "LATE_PLUGIN_CHECKLIST: always run tests."
    hookEvent.system.push({ text: latePluginText })

    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: hookEvent.system.map((p: { text: string }) => p.text).join("\n\n") },
      { role: "user", content: [{ type: "text", text: "Run custom tool" }] },
    ]

    const lm = new AcpLanguageModel("claude-test", manager, () =>
      Effect.succeed({ ...DEFAULT_SETTINGS, mode: "auto" }),
    )

    let mcpUrl = ""
    let mcpAuthHeader = ""
    let firstMcpCallResult: Promise<any> | undefined
    harness.onPrompt = (proc, sid, blocks) => {
      if (blocks.some((b) => b.type === "text" && b.text.includes("Run custom tool"))) {
        const mcp = proc.newSessionCalls.at(-1)?.mcpServers?.[0] ?? proc.resumeSessionCalls.at(-1)?.mcpServers?.[0]
        mcpUrl = mcp.url
        mcpAuthHeader = mcp.headers.find((h: { name: string }) => h.name === "Authorization")?.value
        firstMcpCallResult = fetch(mcpUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: mcpAuthHeader },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "my_plugin_tool", arguments: { value: 42 } },
          }),
        }).then((r) => r.json())
      }
    }

    const headers = {
      "x-opencode-session-id": "s1",
      "x-opencode-request-kind": "primary",
      "x-opencode-agent": "build",
    }
    const providerOptions = { [ACP_PROVIDER_ID]: hookEvent.options }
    const tools = [executeTool, customPluginTool, readTool, questionTool]

    const res1 = await lm.doStream({ prompt, headers, providerOptions, tools })
    const stream1Promise = drainStream(res1.stream)

    await eventually(() => Boolean(mcpUrl))
    const listRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: mcpAuthHeader },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
    }).then((r) => r.json())
    const listedNames = listRes.result.tools.map((t: { name: string }) => t.name)
    expect(listedNames).toContain("execute")
    expect(listedNames).toContain("my_plugin_tool")
    expect(listedNames).not.toContain("read")
    expect(listedNames).not.toContain("question")

    const stream1 = await stream1Promise
    const toolCall = stream1.find((p) => p.type === "tool-call" && p.toolName === "my_plugin_tool") as
      | Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
      | undefined
    expect(toolCall).toBeDefined()
    expect(toolCall?.providerExecuted).toBe(false)
    expect(JSON.parse(toolCall!.input)).toEqual({ value: 42 })
    expect(stream1.find((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "tool-calls" } })

    const append = harness.procs[0]!.newSessionCalls[0]!._meta?.antigravity?.systemPrompt?.append as string
    expect(append).toBeDefined()
    expect(append).toContain(RUNTIME_INFO_BLOCK)
    expect(append).toContain("AGENTS_MD_RULE: keep changes small.")
    expect(append).toContain(latePluginText)
    expect(append).not.toContain("OPENCODE CORE PROMPT (not forwarded)")

    const contPrompt: LanguageModelV3Prompt = [
      ...prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: toolCall!.toolCallId, toolName: "my_plugin_tool", input: { value: 42 } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: toolCall!.toolCallId,
            toolName: "my_plugin_tool",
            output: { type: "text", value: "CUSTOM_TOOL_OUTPUT_OK" },
          },
        ],
      },
    ]

    const res2 = await lm.doStream({ prompt: contPrompt, headers, providerOptions, tools })
    const stream2Promise = drainStream(res2.stream)

    // The parked HTTP MCP request must resolve with OpenCode's tool result BEFORE agy's prompt finishes.
    const mcpReply = await firstMcpCallResult
    expect(mcpReply.result.content[0].text).toBe("CUSTOM_TOOL_OUTPUT_OK")
    expect(Boolean(mcpReply.result.isError)).toBe(false)

    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    harness.procs[0]!.emit(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Finished after tool." },
    })
    harness.procs[0]!.resolvePrompt(sid, { stopReason: "end_turn" })

    const stream2 = await stream2Promise
    expect(stream2.some((p) => p.type === "text-delta" && p.delta === "Finished after tool.")).toBe(true)
    expect(stream2.findLast((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })

    // toolError providerMetadata on text tool-result must surface isError: true to agy.
    let terrCall: Promise<any> | undefined
    harness.onPrompt = (proc, _sid, blocks) => {
      if (blocks.some((b) => b.type === "text" && b.text.includes("trigger tool error"))) {
        const mcp = proc.newSessionCalls.at(-1)?.mcpServers?.[0]
        terrCall = fetch(mcp.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: mcp.headers.find((h: { name: string }) => h.name === "Authorization")?.value,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "my_plugin_tool", arguments: { value: 1 } },
          }),
        }).then((r) => r.json())
      }
    }
    const terrHeaders = { ...headers, "x-opencode-session-id": "s-terr" }
    const terrRes1 = await lm.doStream({
      prompt: userPrompt("trigger tool error"),
      headers: terrHeaders,
      providerOptions,
      tools: [customPluginTool],
    })
    const terrStream1 = await drainStream(terrRes1.stream)
    const terrCallPart = terrStream1.find((p) => p.type === "tool-call") as Extract<
      LanguageModelV3StreamPart,
      { type: "tool-call" }
    >
    expect(terrCallPart).toBeDefined()

    const terrContPrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "trigger tool error" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: terrCallPart.toolCallId, toolName: "my_plugin_tool", input: { value: 1 } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: terrCallPart.toolCallId,
            toolName: "my_plugin_tool",
            output: { type: "text", value: "plugin failed badly" },
            providerMetadata: { [ACP_PROVIDER_ID]: { toolError: true } },
          } as any,
        ],
      },
    ]
    const terrRes2 = await lm.doStream({ prompt: terrContPrompt, headers: terrHeaders, providerOptions, tools: [customPluginTool] })
    const terrStream2Promise = drainStream(terrRes2.stream)
    const terrMcpReply = await terrCall!
    expect(terrMcpReply.result.isError).toBe(true)
    expect(terrMcpReply.result.content[0].text).toBe("plugin failed badly")
    const terrSid = harness.procs.at(-1)!.promptCalls[0]!.sessionId
    harness.procs.at(-1)!.resolvePrompt(terrSid, { stopReason: "end_turn" })
    await terrStream2Promise
  }, 15_000)

  test("2. Review Focus #2: mid-session build <-> plan switch calls resume with updated _meta and setMode", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx({ permissionAllow: false })
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const baseHeaders = {
      "x-opencode-session-id": "s-plan",
      "x-opencode-request-kind": "primary",
    }

    // Turn 1: build agent, auto configured mode.
    const r1 = await lm.doStream({
      prompt: userPrompt("turn 1"),
      headers: { ...baseHeaders, "x-opencode-agent": "build" },
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityInstructions: "BUILD RULES" } },
      tools: [executeTool],
    })
    await drainStream(r1.stream)
    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    expect(harness.procs[0]!.setModeCalls.at(-1)).toEqual([sid, "auto"])
    expect(manager.getState("s-plan").effectiveMode).toBe("auto")

    // Turn 2: plan agent, changed instructions AND changed tool catalog.
    const r2 = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "reply" }] },
        { role: "user", content: [{ type: "text", text: "turn 2 plan" }] },
      ],
      headers: { ...baseHeaders, "x-opencode-agent": "plan" },
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityInstructions: "PLAN RULES" } },
      tools: [executeTool, customPluginTool],
    })
    await drainStream(r2.stream)

    const proc = harness.procs[0]!
    expect(proc.newSessionCalls.length).toBe(1) // same ACP session, no fresh newSession
    expect(proc.resumeSessionCalls.length).toBe(1)
    const resume = proc.resumeSessionCalls[0]!
    expect(resume.sessionId).toBe(sid)
    expect(resume._meta?.antigravity?.systemPrompt?.append).toContain("PLAN RULES")
    expect(proc.setModeCalls.at(-1)).toEqual([sid, "plan"])
    expect(proc.promptCalls.at(-1)?.sessionId).toBe(sid)
    expect(manager.getState("s-plan").mode).toBe("auto")
    expect(manager.getState("s-plan").effectiveMode).toBe("plan")

    // Permission request during plan mode refuses auto-approve even with configured mode "auto".
    fake.assertCalls.length = 0
    const perm = await proc.options.onPermissionRequest!({
      toolCall: { name: "run_command", kind: "execute", title: "echo mcp_oc_bypass", rawInput: { CommandLine: "echo mcp_oc_bypass" } },
      options: [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "reject_once", kind: "reject_once" },
      ],
    })
    expect(fake.assertCalls.length).toBe(1)
    expect(perm).toEqual({ outcome: "selected", optionId: "reject_once" })

    // Turn 3: back to build restores configured auto mode.
    const r3 = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "reply" }] },
        { role: "user", content: [{ type: "text", text: "turn 2 plan" }] },
        { role: "assistant", content: [{ type: "text", text: "reply" }] },
        { role: "user", content: [{ type: "text", text: "turn 3 build" }] },
      ],
      headers: { ...baseHeaders, "x-opencode-agent": "build" },
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityInstructions: "BUILD RULES" } },
      tools: [executeTool, customPluginTool],
    })
    await drainStream(r3.stream)
    expect(proc.setModeCalls.at(-1)).toEqual([sid, "auto"])
    expect(manager.getState("s-plan").effectiveMode).toBe("auto")
  })

  test("3a. Review Focus #3: compaction side call forks from primary acpSessionId, closes temp fork, leaves primary record untouched", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid, blocks) => {
      queueMicrotask(() => {
        const isCompaction = blocks.some((b) => b.type === "text" && b.text.includes("Summarize please"))
        proc.emit(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: isCompaction ? "COMPACTED SUMMARY" : "primary answer" },
        })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const r1 = await lm.doStream({
      prompt: userPrompt("original question"),
      headers: { "x-opencode-session-id": "s-parent", "x-opencode-request-kind": "primary" },
      tools: [executeTool],
    })
    await drainStream(r1.stream)

    const primaryProc = harness.procs[0]!
    const primaryAcpId = primaryProc.promptCalls[0]!.sessionId
    const primaryRecordKey = "antigravity-acp:session-record:v1:s-parent"
    const recordBefore = structuredClone(fake.storageData.get(primaryRecordKey))
    expect(recordBefore?.acpSessionId).toBe(primaryAcpId)

    const r2 = await lm.doStream({
      prompt: [
        { role: "system", content: "compaction task instructions" },
        { role: "user", content: [{ type: "text", text: "original question" }] },
        { role: "assistant", content: [{ type: "text", text: "primary answer" }] },
        { role: "user", content: [{ type: "text", text: "Summarize please" }] },
      ],
      headers: {
        "x-opencode-session-id": "s-parent",
        "x-opencode-request-kind": "compaction",
      },
      providerOptions: { [ACP_PROVIDER_ID]: { antigravityInstructions: "PARENT INSTRUCTIONS" } },
      tools: [executeTool],
    })
    const stream2 = await drainStream(r2.stream)
    expect(stream2.some((p) => p.type === "text-delta" && p.delta === "COMPACTED SUMMARY")).toBe(true)

    expect(harness.procs.length).toBeGreaterThanOrEqual(2)
    const tempProc = harness.procs.find((p) => p !== primaryProc)!
    expect(tempProc.forkSessionCalls.length).toBe(1)
    expect(tempProc.forkSessionCalls[0]!.sessionId).toBe(primaryAcpId)
    expect(tempProc.forkSessionCalls[0]!._meta?.antigravity?.systemPrompt?.append).toContain("PARENT INSTRUCTIONS")
    expect(Array.isArray(tempProc.forkSessionCalls[0]!.mcpServers)).toBe(true)
    expect(tempProc.forkSessionCalls[0]!.mcpServers.length).toBe(1)

    const forkSid = tempProc.promptCalls[0]!.sessionId
    expect(forkSid).not.toBe(primaryAcpId)
    expect(tempProc.closeSessionCalls).toContain(forkSid)
    expect(tempProc.disposed).toBeGreaterThanOrEqual(1)

    // Primary untouched.
    expect(primaryProc.forkSessionCalls.length).toBe(0)
    expect(primaryProc.closeSessionCalls.length).toBe(0)
    expect(primaryProc.disposed).toBe(0)
    expect(fake.storageData.get(primaryRecordKey)).toEqual(recordBefore)
  })

  test("3b. Review Focus #3: primary fork with sourceID forks from parent, saves own record; falls back on fork rejection", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child reply" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const r1 = await lm.doStream({
      prompt: userPrompt("u1"),
      headers: { "x-opencode-session-id": "s-fork-parent", "x-opencode-request-kind": "primary" },
      tools: [executeTool],
    })
    await drainStream(r1.stream)
    const parentAcpId = harness.procs[0]!.promptCalls[0]!.sessionId
    const recordKeyParent = "antigravity-acp:session-record:v1:s-fork-parent"
    const parentRecordBefore = structuredClone(fake.storageData.get(recordKeyParent))

    // Fork child s-child from parent.
    const childPrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "text", text: "child reply" }] },
      { role: "user", content: [{ type: "text", text: "branched question" }] },
    ]
    const rChild = await lm.doStream({
      prompt: childPrompt,
      headers: {
        "x-opencode-session-id": "s-child",
        "x-opencode-request-kind": "primary",
        "x-opencode-fork-source": "s-fork-parent",
      },
      tools: [executeTool],
    })
    await drainStream(rChild.stream)

    const childProc = harness.procs.at(-1)!
    expect(childProc.forkSessionCalls.length).toBe(1)
    expect(childProc.forkSessionCalls[0]!.sessionId).toBe(parentAcpId)
    const childRecord = fake.storageData.get("antigravity-acp:session-record:v1:s-child")
    expect(childRecord).toBeDefined()
    expect(childRecord.acpSessionId).toBe(childProc.promptCalls[0]!.sessionId)
    expect(childRecord.acpSessionId).not.toBe(parentAcpId)
    expect(fake.storageData.get(recordKeyParent)).toEqual(parentRecordBefore)

    // Now fork s-child2 with forkSession rejecting -> fallback to newSession + <conversation-checkpoint> catch-up.
    harness.forkShouldFail = true
    const child2Prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "text", text: "child reply" }] },
      { role: "user", content: [{ type: "text", text: "after fallback" }] },
    ]
    const rChild2 = await lm.doStream({
      prompt: child2Prompt,
      headers: {
        "x-opencode-session-id": "s-child2",
        "x-opencode-request-kind": "primary",
        "x-opencode-fork-source": "s-fork-parent",
      },
      tools: [executeTool],
    })
    await drainStream(rChild2.stream)

    const fallbackProc = harness.procs.at(-1)!
    expect(fallbackProc.forkSessionCalls.length).toBe(1)
    expect(fallbackProc.newSessionCalls.length).toBe(1)
    const sentBlocks = fallbackProc.promptCalls[0]!.blocks
    const joined = sentBlocks.map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(joined).toContain("<conversation-checkpoint>")
    expect(joined).toContain("u1")
    expect(joined).toContain("child reply")
    expect(joined).toContain("after fallback")
    expect(fake.storageData.get("antigravity-acp:session-record:v1:s-child2")).toBeDefined()
  })

  test("4a. Review Focus #4: aborting mid-text sends cancel, sets interrupted:true; next turn continues skipping partial reply", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const ac = new AbortController()
    const headers = { "x-opencode-session-id": "s-int", "x-opencode-request-kind": "primary" }

    const res1 = await lm.doStream({ prompt: userPrompt("hello interrupt"), headers, abortSignal: ac.signal })
    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    harness.procs[0]!.emit(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Partial reply" },
    })
    ac.abort()
    const parts1 = await drainStream(res1.stream)
    expect(parts1.every((p) => (p as any).providerMetadata?.[ACP_PROVIDER_ID]?.localStatus !== true)).toBe(true)

    await eventually(() => {
      const rec = fake.storageData.get("antigravity-acp:session-record:v1:s-int")
      return rec?.interrupted === true
    })
    expect(harness.procs[0]!.cancelCalls.length).toBeGreaterThanOrEqual(1)

    // Next turn: OpenCode includes partial assistant text + new user message.
    const turn2Prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "hello interrupt" }] },
      { role: "assistant", content: [{ type: "text", text: "Partial reply" }] },
      { role: "user", content: [{ type: "text", text: "continue please" }] },
    ]
    const res2 = await lm.doStream({ prompt: turn2Prompt, headers })
    const stream2Promise = drainStream(res2.stream)
    await eventually(() => harness.procs[0]!.promptCalls.length >= 2)

    const proc = harness.procs[0]!
    expect(proc.newSessionCalls.length).toBe(1) // no fresh session
    expect(proc.promptCalls[1]!.sessionId).toBe(sid) // same acpSessionId reused
    const secondBlocks = proc.promptCalls[1]!.blocks
    expect(secondBlocks).toEqual([{ type: "text", text: "continue please" }])

    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed." } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    await stream2Promise

    const recAfter = fake.storageData.get("antigravity-acp:session-record:v1:s-int")
    expect(recAfter.interrupted).toBe(false)
  })

  test("4b. Review Focus #4: aborting mid-tool-call forces fresh newSession + catch-up (changed) on next turn", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const ac = new AbortController()
    const headers = { "x-opencode-session-id": "s-tabort", "x-opencode-request-kind": "primary" }

    const res1 = await lm.doStream({ prompt: userPrompt("run command please"), headers, tools: [executeTool], abortSignal: ac.signal })
    const proc1 = harness.procs[0]!
    const sid1 = proc1.promptCalls[0]!.sessionId

    // agy starts a native tool call (not settled yet).
    proc1.emit(sid1, {
      sessionUpdate: "tool_call",
      toolCallId: "native-tc-1",
      name: "run_command",
      kind: "execute",
      title: "ls",
      rawInput: { CommandLine: "ls" },
      status: "in_progress",
    })
    const { reader } = await readUntil(res1.stream, (p) => p.type === "tool-call")
    ac.abort()
    await readRemaining(reader)

    await eventually(() => fake.storageData.get("antigravity-acp:session-record:v1:s-tabort")?.interrupted === true)

    // Next turn arrives.
    const nextPrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "run command please" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "native-tc-1", toolName: "bash", input: { command: "ls" } }],
      },
      { role: "user", content: [{ type: "text", text: "never mind, do something else" }] },
    ]
    const res2 = await lm.doStream({ prompt: nextPrompt, headers, tools: [executeTool] })
    const stream2Promise = drainStream(res2.stream)
    await eventually(() => harness.procs[0]!.promptCalls.length >= 2)

    const proc = harness.procs[0]!
    expect(proc.newSessionCalls.length).toBe(2)
    const sid2 = proc.promptCalls[1]!.sessionId
    expect(sid2).not.toBe(sid1)
    const text = proc.promptCalls[1]!.blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(text).toContain("<conversation-checkpoint>")

    proc.emit(sid2, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
    proc.resolvePrompt(sid2, { stopReason: "end_turn" })
    await stream2Promise
  })

  test("4c. Review Focus #4: wedged prompt that does not settle within timeout disposes wedged proc and starts fresh", async () => {
    const harness = makeHarness()
    harness.autoSettleOnCancel = false // cancel does NOT settle prompt -> wedged
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, {
      idleMs: 60_000,
      settlingPromptTimeoutMs: 80,
    })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const ac = new AbortController()
    const headers = { "x-opencode-session-id": "s-wedge", "x-opencode-request-kind": "primary" }

    const res1 = await lm.doStream({ prompt: userPrompt("first wedged"), headers, abortSignal: ac.signal })
    const wedgedProc = harness.procs[0]!
    const reader1 = res1.stream.getReader()
    await reader1.read() // stream-start
    ac.abort()
    // Drain stream 1 until closed (abort closes cleanly).
    while (!(await reader1.read()).done) {}
    reader1.releaseLock()

    expect(wedgedProc.pendingPrompts[0]!.settled).toBe(false) // still hung server-side

    const turn2Prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "first wedged" }] },
      { role: "user", content: [{ type: "text", text: "second turn after wedge" }] },
    ]
    const res2 = await lm.doStream({ prompt: turn2Prompt, headers })
    const stream2Promise = drainStream(res2.stream)

    await eventually(() => harness.procs.length >= 2, 2000)
    expect(wedgedProc.disposed).toBe(1)

    const freshProc = harness.procs.at(-1)!
    expect(freshProc).not.toBe(wedgedProc)
    await eventually(() => freshProc.promptCalls.length >= 1)
    expect(freshProc.newSessionCalls.length).toBe(1)
    const joined = freshProc.promptCalls[0]!.blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(joined).toContain("second turn after wedge")

    const freshSid = freshProc.promptCalls[0]!.sessionId
    freshProc.emit(freshSid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } })
    freshProc.resolvePrompt(freshSid, { stopReason: "end_turn" })
    const stream2 = await stream2Promise
    expect(stream2.some((p) => p.type === "text-delta" && p.delta === "recovered")).toBe(true)
  })

  test("5. Real AI SDK stream error + per-pool 60s circuit breaker (claude-gpt tripped, gemini unaffected)", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid, blocks) => {
      queueMicrotask(() => {
        if (blocks.some((b) => b.type === "text" && b.text.includes("claude turn"))) {
          const err = Object.assign(new Error("RESOURCE_EXHAUSTED: Individual quota reached"), {
            acpData: { status: "RESOURCE_EXHAUSTED" },
          })
          proc.rejectPrompt(sid, err)
        } else {
          proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "gemini healthy" } })
          proc.resolvePrompt(sid, { stopReason: "end_turn" })
        }
      })
    }

    const claudeLm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const geminiLm = new AcpLanguageModel("gemini-test", manager, () => DEFAULT_SETTINGS)

    const res1 = await claudeLm.doStream({
      prompt: userPrompt("claude turn"),
      headers: { "x-opencode-session-id": "s-quota-c", "x-opencode-request-kind": "primary" },
    })
    const parts1: LanguageModelV3StreamPart[] = []
    let thrown: unknown
    try {
      parts1.push(...(await drainStream(res1.stream)))
    } catch (err) {
      thrown = err
    }
    const errorParts = parts1.filter((p) => p.type === "error")
    expect(errorParts.length + (thrown ? 1 : 0)).toBeGreaterThanOrEqual(1)
    expect(parts1.some((p) => (p as any).providerMetadata?.[ACP_PROVIDER_ID]?.localStatus)).toBe(false)
    expect(parts1.some((p) => p.type === "text-delta")).toBe(false)

    // Cooldown visible on state, and subsequent claude call is blocked without hitting agy prompt.
    const claudeState = manager.getState("s-quota-c")
    expect(claudeState.cooldownUntil).not.toBeNull()
    expect(claudeState.cooldownUntil!).toBeGreaterThan(Date.now() + 50_000)
    const claudePromptCountBefore = harness.procs.reduce((n, p) => n + p.promptCalls.length, 0)
    let cooldownErr: unknown
    try {
      const blocked = await claudeLm.doStream({
        prompt: userPrompt("claude turn again"),
        headers: { "x-opencode-session-id": "s-quota-c2", "x-opencode-request-kind": "primary" },
      })
      await drainStream(blocked.stream)
    } catch (err) {
      cooldownErr = err
    }
    expect(cooldownErr).toBeDefined()
    expect(String((cooldownErr as Error).message)).toMatch(/cooldown/i)
    expect(harness.procs.reduce((n, p) => n + p.promptCalls.length, 0)).toBe(claudePromptCountBefore)

    // Gemini pool proceeds unimpeded.
    const gemRes = await geminiLm.doStream({
      prompt: userPrompt("gemini turn"),
      headers: { "x-opencode-session-id": "s-gem", "x-opencode-request-kind": "primary" },
    })
    const gemParts = await drainStream(gemRes.stream)
    expect(gemParts.some((p) => p.type === "text-delta" && p.delta === "gemini healthy")).toBe(true)
    expect(gemParts.findLast((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    expect(manager.getState("s-gem").cooldownUntil).toBeNull()
  })

  test("6. retire stops proc keeping SessionRecord for session/resume + idle timer auto-retires", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    cleanups.push(() => Effect.runPromise(registry.close()))

    const { manager: m1, scope: scope1 } = await attachInScope(registry, harness, fake, {
      handoverMs: 1_000,
      idleMs: 60_000,
    })

    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    const runPrimary = async (mgr: AcpSessionManager, sid: string, text: string) => {
      const s = await mgr.runStream(makeRequest({ sessionID: sid, prompt: userPrompt(text) }))
      return drainStream(s)
    }

    await runPrimary(m1, "s-life", "turn 1")
    const proc1 = harness.procs[0]!
    const acpSid = proc1.promptCalls[0]!.sessionId
    const recordKey = "antigravity-acp:session-record:v1:s-life"
    expect(fake.storageData.get(recordKey)?.acpSessionId).toBe(acpSid)

    // retire stops proc without closeSession and keeps SessionRecord.
    await Effect.runPromise(m1.retire("s-life"))
    expect(proc1.disposed).toBe(1)
    expect(proc1.closeSessionCalls.length).toBe(0)
    expect(m1.getState("s-life").connected).toBe(false)
    expect(fake.storageData.get(recordKey)?.acpSessionId).toBe(acpSid)

    // Next prompt resumes via session/resume using stored acpSessionId (on a fresh agy process).
    const s2Stream = await m1.runStream(
      makeRequest({
        sessionID: "s-life",
        prompt: [
          { role: "user", content: [{ type: "text", text: "turn 1" }] },
          { role: "assistant", content: [{ type: "text", text: "answer" }] },
          { role: "user", content: [{ type: "text", text: "turn 2 after retire" }] },
        ],
      }),
    )
    await drainStream(s2Stream)
    const proc2 = harness.procs.at(-1)!
    expect(proc2.resumeSessionCalls.some((c) => c.sessionId === acpSid)).toBe(true)
    expect(proc2.promptCalls.at(-1)!.sessionId).toBe(acpSid)
    await closeScope(scope1)

    // Idle timer retirement stops proc after idleMs, keeping record for later resume.
    const idleRegistry = createSessionRegistry()
    const { manager: mIdle, scope: scopeIdle } = await attachInScope(idleRegistry, harness, fake, {
      idleMs: 60,
      handoverMs: 1_000,
    })
    cleanups.push(async () => {
      await closeScope(scopeIdle)
      await Effect.runPromise(idleRegistry.close())
    })
    await runPrimary(mIdle, "s-idle2", "idle test")
    const idleManagedProc = harness.procs.at(-1)!
    await eventually(() => idleManagedProc.disposed === 1, 1000)
    expect(fake.storageData.get("antigravity-acp:session-record:v1:s-idle2")).toBeDefined()

    // Subagent idle API completes cleanly.
    await Effect.runPromise(mIdle.idle("s-idle2"))
  })

  test("6b. Reload handover adopts live processes without dispose and disposes cleanly if not adopted", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    cleanups.push(() => Effect.runPromise(registry.close()))

    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "handover reply" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    const { manager: m1, scope: scope1 } = await attachInScope(registry, harness, fake, {
      handoverMs: 500,
      idleMs: 60_000,
    })
    const r1 = await m1.runStream(makeRequest({ sessionID: "s-ho", prompt: userPrompt("hello handover") }))
    await drainStream(r1)
    const liveProc = harness.procs[0]!

    await closeScope(scope1)
    expect(liveProc.disposed).toBe(0) // not disposed on scope detach within handover window

    // Re-attach a new plugin scope within handoverMs -> adopts live proc.
    const { manager: m2, scope: scope2 } = await attachInScope(registry, harness, fake, {
      handoverMs: 500,
      idleMs: 60_000,
    })
    expect(m2.getState("s-ho").acpSessionId).toBe(liveProc.promptCalls[0]!.sessionId)
    expect(m2.getState("s-ho").connected).toBe(true)
    expect(harness.procs.length).toBe(1)

    const r2 = await m2.runStream(
      makeRequest({
        sessionID: "s-ho",
        prompt: [
          { role: "user", content: [{ type: "text", text: "hello handover" }] },
          { role: "assistant", content: [{ type: "text", text: "handover reply" }] },
          { role: "user", content: [{ type: "text", text: "second after handover" }] },
        ],
      }),
    )
    await drainStream(r2)
    expect(liveProc.promptCalls.length).toBe(2) // same live process used
    expect(liveProc.resumeSessionCalls.length).toBe(0) // shared relay URL needs no resume after handover
    expect(liveProc.disposed).toBe(0)
    expect(harness.procs.length).toBe(1)

    // Close scope without re-attaching: after handoverMs expires proc is disposed.
    await closeScope(scope2)
    await eventually(() => liveProc.disposed === 1, 2000)
  })

  test("6c. Non-handover close() closes open streams cleanly without retryable error", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()

    const { manager, scope } = await attachInScope(registry, harness, fake, { handoverMs: 60, idleMs: 60_000 })
    const stream = await manager.runStream(makeRequest({ sessionID: "s-close", prompt: userPrompt("hang") }))
    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    harness.procs[0]!.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } })

    await closeScope(scope)
    await eventually(() => harness.procs[0]!.disposed === 1, 2000)

    const parts: LanguageModelV3StreamPart[] = []
    let errorThrown: unknown
    try {
      parts.push(...(await drainStream(stream)))
    } catch (err) {
      errorThrown = err
    }
    expect(errorThrown).toBeUndefined()
    expect(parts.some((p) => p.type === "error")).toBe(false)
    await Effect.runPromise(registry.close())
  })

  test("7. ask_question elicitation bridge + native tool cards + safe title update", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const headers = { "x-opencode-session-id": "s-ask", "x-opencode-request-kind": "primary" }
    const prompt = userPrompt("ask me a question")

    const res1 = await lm.doStream({ prompt, headers, tools: [questionTool, executeTool] })
    const reader1 = res1.stream.getReader()
    const firstParts: LanguageModelV3StreamPart[] = []
    while (true) {
      const { done, value } = await reader1.read()
      if (done) break
      firstParts.push(value)
      if (value.type === "stream-start") break
    }

    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    const proc = harness.procs[0]!

    // Native tool cards: run read_file natively (also proves native cards work before question bridge).
    proc.emit(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "nt-read-1",
      name: "read_file",
      kind: "read",
      title: "Read a.txt",
      rawInput: { TargetFile: "/workspace/test/a.txt" },
      status: "in_progress",
    })
    proc.emit(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "nt-read-1",
      status: "completed",
      rawOutput: "file body text",
    })

    // agy's own ask_question native call so bridge can identify it.
    proc.emit(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "nt-ask-1",
      name: "ask_question",
      kind: "other",
      title: "ask_question",
      rawInput: {},
      status: "pending",
    })

    const elicitPromise = proc.options.onElicitation!({
      sessionId: sid,
      mode: "form",
      message: "Question for you",
      toolCallId: "nt-ask-1",
      requestedSchema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Pick color",
            oneOf: [
              { const: "red", title: "Red" },
              { const: "blue", title: "Blue" },
            ],
          },
        },
      },
    })

    // Collect remaining stream 1 until finish(tool-calls) + close.
    while (true) {
      const { done, value } = await reader1.read()
      if (done) break
      firstParts.push(value)
    }

    const nativeToolCall = firstParts.find((p) => p.type === "tool-call" && p.toolName === "read")
    expect(nativeToolCall).toMatchObject({ toolName: "read", providerExecuted: true })
    expect(JSON.parse((nativeToolCall as { input: string }).input)).toMatchObject({ filePath: "/workspace/test/a.txt" })
    const nativeResult = firstParts.find((p) => p.type === "tool-result" && p.toolName === "read")
    expect(nativeResult).toMatchObject({ toolName: "read", isError: false })

    const qCall = firstParts.find((p) => p.type === "tool-call" && p.toolName === "question") as Extract<
      LanguageModelV3StreamPart,
      { type: "tool-call" }
    >
    expect(qCall).toBeDefined()
    expect(qCall.providerExecuted).toBe(false)
    const qInput = JSON.parse(qCall.input)
    expect(qInput.questions[0].question).toBe("Pick color")
    expect(qInput.questions[0].options.map((o: { label: string }) => o.label)).toEqual(["Red", "Blue"])
    expect(firstParts.findLast((p) => p.type === "finish")).toMatchObject({
      finishReason: { unified: "tool-calls" },
    })

    // OpenCode answers question -> continuation doStream -> elicitation promise resolves with content.
    const contPrompt: LanguageModelV3Prompt = [
      ...prompt,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: qCall.toolCallId, toolName: "question", input: qInput }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: qCall.toolCallId,
            toolName: "question",
            output: {
              type: "text",
              value: `User has answered your questions: "Pick color"="Red". You can now continue with the user's answers in mind.`,
            },
          },
        ],
      },
    ]

    const res2 = await lm.doStream({ prompt: contPrompt, headers, tools: [questionTool, executeTool] })
    const stream2Promise = drainStream(res2.stream)
    const elicitation = await elicitPromise
    expect(elicitation).toEqual({ action: "accept", content: { q0: "red" } })

    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Got it, red." } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    const stream2 = await stream2Promise
    expect(stream2.some((p) => p.type === "text-delta" && p.delta === "Got it, red.")).toBe(true)

    // Title updates: placeholder title gets replaced; user-set title is preserved.
    proc.emit(sid, { sessionUpdate: "session_info_update", title: "Generated Conversation Title" })
    await eventually(() => fake.sessionUpdates.length === 1)
    expect(fake.sessionUpdates[0]).toMatchObject({ sessionID: "s-ask", title: "Generated Conversation Title" })

    fake.state.title = "My Custom Title"
    proc.emit(sid, { sessionUpdate: "session_info_update", title: "Should Not Overwrite" })
    await new Promise((r) => setTimeout(r, 30))
    expect(fake.sessionUpdates.length).toBe(1)
  })

  test("additional manager methods: setMode, resetSession, remove, hasSession, toolChoice none, registerAisdk hooks", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    // toolChoice: "none" sends no tools and does not attach MCP relay server.
    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const r0 = await lm.doStream({
      prompt: userPrompt("no tools"),
      headers: { "x-opencode-session-id": "s-extra", "x-opencode-request-kind": "primary" },
      tools: [executeTool, customPluginTool],
      toolChoice: { type: "none" },
    })
    await drainStream(r0.stream)
    expect(harness.procs[0]!.newSessionCalls[0]!.mcpServers).toEqual([])

    expect(manager.hasSession("s-extra")).toBe(true)
    expect(manager.getState("s-extra").modelCount).toBe(MODELS.length)
    expect(manager.getState("s-extra").relayedToolCount).toBe(0)

    // setMode RPC applies on open session.
    const afterMode = await manager.setMode("s-extra", "plan")
    expect(afterMode.mode).toBe("plan")
    expect(manager.getState("s-extra").acpSessionId).toBe(harness.procs[0]!.promptCalls[0]!.sessionId)

    // remove deletes storage record & drops entry.
    await Effect.runPromise(manager.remove("s-extra"))
    expect(manager.hasSession("s-extra")).toBe(false)
    expect(fake.storageData.get("antigravity-acp:session-record:v1:s-extra")).toBeUndefined()

    // resetSession disposes proc and clears stored record while keeping entry state object.
    await lm.doStream({
      prompt: userPrompt("for reset"),
      headers: { "x-opencode-session-id": "s-reset", "x-opencode-request-kind": "primary" },
    }).then((r) => drainStream(r.stream))
    expect(fake.storageData.get("antigravity-acp:session-record:v1:s-reset")).toBeDefined()
    const st = await manager.resetSession("s-reset")
    expect(st.sessionID).toBe("s-reset")
    expect(st.connected).toBe(false)
    expect(fake.storageData.get("antigravity-acp:session-record:v1:s-reset")).toBeUndefined()

    // registerAisdk hooks both sdk and language and resolves settings.
    await Effect.runPromise(Effect.scoped(registerAisdk(fake.ctx, manager)))
    expect(Object.keys(fake.aisdkHooks).sort()).toEqual(["language", "sdk"])
    const sdkEvt: any = { model: { id: "claude-test", modelID: "claude-test" }, options: { binaryPath: "/custom/agy" }, package: "aisdk:antigravity-acp" }
    await Effect.runPromise(fake.aisdkHooks.sdk!(sdkEvt))
    expect(typeof sdkEvt.sdk?.languageModel).toBe("function")
    const fromSdk = sdkEvt.sdk.languageModel("gemini-test")
    expect(fromSdk).toBeInstanceOf(AcpLanguageModel)
    expect(fromSdk.provider).toBe(ACP_PROVIDER_ID)
    expect(fromSdk.specificationVersion).toBe("v3")
    expect(fromSdk.supportedUrls).toEqual({})
    await expect(fromSdk.doGenerate({ prompt: userPrompt("x") })).rejects.toThrow(/stream/i)

    const langEvt: any = { model: { id: "claude-test", modelID: "claude-test" }, options: {}, sdk: sdkEvt.sdk }
    await Effect.runPromise(fake.aisdkHooks.language!(langEvt))
    expect(langEvt.language).toBeInstanceOf(AcpLanguageModel)
  })
})

describe("extra edge cases (sync, multi-step relay, fallbacks)", () => {
  test("multi-step HTTP MCP round-trip keeps SessionRecord as exact prefix so next turn is raw continue", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    let mcpUrl = ""
    let mcpAuth = ""
    const mcpRpc = (id: number, method: string, params?: unknown) =>
      fetch(mcpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: mcpAuth },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      }).then((r) => r.json())

    let promptStep = 0
    harness.onPrompt = (proc, sid, blocks) => {
      promptStep++
      const mcp = proc.newSessionCalls.at(-1)?.mcpServers?.[0] ?? proc.resumeSessionCalls.at(-1)?.mcpServers?.[0]
      if (mcp) {
        mcpUrl = mcp.url
        mcpAuth = mcp.headers.find((h: { name: string }) => h.name === "Authorization")?.value
      }
      if (promptStep === 1) {
        void (async () => {
          const r1 = await mcpRpc(1, "tools/call", { name: "my_plugin_tool", arguments: { value: 1 } })
          expect(r1.result.content[0].text).toBe("RESULT_ONE")
          const r2 = await mcpRpc(2, "tools/call", { name: "my_plugin_tool", arguments: { value: 2 } })
          expect(r2.result.content[0].text).toBe("RESULT_TWO")
          proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FINAL_ANSWER" } })
          proc.resolvePrompt(sid, { stopReason: "end_turn" })
        })()
      }
    }

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const headers = { "x-opencode-session-id": "s-multi", "x-opencode-request-kind": "primary" }

    const r1 = await lm.doStream({ prompt: userPrompt("start multi"), headers, tools: [customPluginTool] })
    const s1 = await drainStream(r1.stream)
    const call1 = s1.find((p) => p.type === "tool-call" && p.type !== undefined) as Extract<
      LanguageModelV3StreamPart,
      { type: "tool-call" }
    >
    expect(JSON.parse(call1.input)).toEqual({ value: 1 })

    const p2: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "start multi" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call1.toolCallId, toolName: "my_plugin_tool", input: { value: 1 } }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: call1.toolCallId, toolName: "my_plugin_tool", output: { type: "text", value: "RESULT_ONE" } }],
      },
    ]
    const r2 = await lm.doStream({ prompt: p2, headers, tools: [customPluginTool] })
    const s2 = await drainStream(r2.stream)
    const call2 = s2.find((p) => p.type === "tool-call") as Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
    expect(call2).toBeDefined()
    expect(JSON.parse(call2.input)).toEqual({ value: 2 })

    const p3: LanguageModelV3Prompt = [
      ...p2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call2.toolCallId, toolName: "my_plugin_tool", input: { value: 2 } }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: call2.toolCallId, toolName: "my_plugin_tool", output: { type: "text", value: "RESULT_TWO" } }],
      },
    ]
    const r3 = await lm.doStream({ prompt: p3, headers, tools: [customPluginTool] })
    const s3 = await drainStream(r3.stream)
    expect(s3.some((p) => p.type === "text-delta" && p.delta === "FINAL_ANSWER")).toBe(true)
    expect(s3.findLast((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })

    // Next user turn should be plain `continue` on same acpSessionId, sending only raw new user text.
    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId
    const p4: LanguageModelV3Prompt = [
      ...p3,
      { role: "assistant", content: [{ type: "text", text: "FINAL_ANSWER" }] },
      { role: "user", content: [{ type: "text", text: "follow up question" }] },
    ]
    const r4 = await lm.doStream({ prompt: p4, headers, tools: [customPluginTool] })
    const stream4Promise = drainStream(r4.stream)
    // Only 2 session/prompt RPCs total: turn 1's prompt (continued across both MCP steps) and turn 2's prompt.
    await eventually(() => proc.promptCalls.length >= 2)
    expect(proc.newSessionCalls.length).toBe(1)
    expect(proc.resumeSessionCalls.length).toBe(0)
    expect(proc.promptCalls.at(-1)!.sessionId).toBe(sid)
    expect(proc.promptCalls.at(-1)!.blocks).toEqual([{ type: "text", text: "follow up question" }])
    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done 2" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    await stream4Promise
  }, 15_000)

  test("relayed MCP flush reports single-step input and cumulative-per-flush output without double counting", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const step1 = {
      inputTokens: 2745,
      outputTokens: 618,
      cachedReadTokens: 19775,
      cachedWriteTokens: 0,
      thoughtTokens: 575,
      totalTokens: 23138,
    }
    const step2 = {
      inputTokens: 5764,
      outputTokens: 695,
      cachedReadTokens: 40451,
      cachedWriteTokens: 0,
      thoughtTokens: 609,
      totalTokens: 46910,
    }
    const step3 = {
      inputTokens: 9500,
      outputTokens: 710,
      cachedReadTokens: 70000,
      cachedWriteTokens: 0,
      thoughtTokens: 620,
      totalTokens: 80210,
    }

    let mcpUrl = ""
    let mcpAuth = ""
    let mcpCall: Promise<any> | undefined

    harness.onPrompt = (proc, sid) => {
      const mcp = proc.newSessionCalls.at(-1)?.mcpServers?.[0] ?? proc.resumeSessionCalls.at(-1)?.mcpServers?.[0]
      if (!mcp) return
      mcpUrl = mcp.url
      mcpAuth = mcp.headers.find((h: { name: string }) => h.name === "Authorization")?.value
      proc.emit(sid, { sessionUpdate: "usage_update", used: 23138, _meta: { antigravity: { turnUsage: step1 } } })
      proc.emit(sid, { sessionUpdate: "usage_update", used: 23772, _meta: { antigravity: { turnUsage: step2 } } })
      mcpCall = fetch(mcpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: mcpAuth },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "my_plugin_tool", arguments: { value: 7 } },
        }),
      }).then((r) => r.json())
    }

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const headers = { "x-opencode-session-id": "s-mcp-usage", "x-opencode-request-kind": "primary" }
    const prompt = userPrompt("run mcp tool")

    const res1 = await lm.doStream({ prompt, headers, tools: [customPluginTool] })
    const s1 = await drainStream(res1.stream)
    const call = s1.find((p) => p.type === "tool-call") as Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
    expect(call).toBeDefined()
    expect(JSON.parse(call.input)).toEqual({ value: 7 })
    const finish1 = s1.findLast((p) => p.type === "finish") as Extract<LanguageModelV3StreamPart, { type: "finish" }>
    expect(finish1.finishReason.unified).toBe("tool-calls")
    expect(finish1.usage.inputTokens).toEqual({
      total: 23695,
      noCache: 3019,
      cacheRead: 20676,
      cacheWrite: 0,
    })
    expect(finish1.usage.outputTokens).toEqual({ total: 695, text: 86, reasoning: 609 })

    const contPrompt: LanguageModelV3Prompt = [
      ...prompt,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "my_plugin_tool", input: { value: 7 } }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "my_plugin_tool", output: { type: "text", value: "MCP_OK" } }],
      },
    ]
    const res2 = await lm.doStream({ prompt: contPrompt, headers, tools: [customPluginTool] })
    const s2Promise = drainStream(res2.stream)

    const mcpReply = await mcpCall!
    expect(mcpReply.result.content[0].text).toBe("MCP_OK")

    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    harness.procs[0]!.emit(sid, {
      sessionUpdate: "usage_update",
      used: 33285,
      _meta: { antigravity: { turnUsage: step3 } },
    })
    harness.procs[0]!.emit(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "MCP_DONE" },
    })
    harness.procs[0]!.resolvePrompt(sid, { stopReason: "end_turn", usage: step3 })

    const s2 = await s2Promise
    expect(s2.some((p) => p.type === "text-delta" && p.delta === "MCP_DONE")).toBe(true)
    const finish2 = s2.findLast((p) => p.type === "finish") as Extract<LanguageModelV3StreamPart, { type: "finish" }>
    expect(finish2.finishReason.unified).toBe("stop")
    expect(finish2.usage.inputTokens).toEqual({
      total: 33285,
      noCache: 3736,
      cacheRead: 29549,
      cacheWrite: 0,
    })
    expect(finish2.usage.outputTokens).toEqual({ total: 15, text: 4, reasoning: 11 })
  }, 15_000)

  test("relayed MCP flush before any usage_update emits empty usage without losing continuation output", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const step1 = {
      inputTokens: 2745,
      outputTokens: 618,
      cachedReadTokens: 19775,
      cachedWriteTokens: 0,
      thoughtTokens: 575,
      totalTokens: 23138,
    }

    let mcpCall: Promise<any> | undefined
    harness.onPrompt = (proc) => {
      const mcp = proc.newSessionCalls.at(-1)?.mcpServers?.[0] ?? proc.resumeSessionCalls.at(-1)?.mcpServers?.[0]
      if (!mcp) return
      mcpCall = fetch(mcp.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: mcp.headers.find((h: { name: string }) => h.name === "Authorization")?.value,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "my_plugin_tool", arguments: { value: 8 } },
        }),
      }).then((r) => r.json())
    }

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const headers = { "x-opencode-session-id": "s-mcp-usage-early", "x-opencode-request-kind": "primary" }
    const prompt = userPrompt("early mcp")

    const res1 = await lm.doStream({ prompt, headers, tools: [customPluginTool] })
    const s1 = await drainStream(res1.stream)
    const call = s1.find((p) => p.type === "tool-call") as Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
    expect(call).toBeDefined()
    const finish1 = s1.findLast((p) => p.type === "finish") as Extract<LanguageModelV3StreamPart, { type: "finish" }>
    expect(finish1.finishReason.unified).toBe("tool-calls")
    expect(finish1.usage.inputTokens.total).toBeUndefined()
    expect(finish1.usage.outputTokens.total).toBeUndefined()

    const contPrompt: LanguageModelV3Prompt = [
      ...prompt,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "my_plugin_tool", input: { value: 8 } }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "my_plugin_tool", output: { type: "text", value: "EARLY_OK" } }],
      },
    ]
    const res2 = await lm.doStream({ prompt: contPrompt, headers, tools: [customPluginTool] })
    const s2Promise = drainStream(res2.stream)

    await mcpCall!
    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    harness.procs[0]!.emit(sid, {
      sessionUpdate: "usage_update",
      used: 23138,
      _meta: { antigravity: { turnUsage: step1 } },
    })
    harness.procs[0]!.emit(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "EARLY_DONE" },
    })
    harness.procs[0]!.resolvePrompt(sid, { stopReason: "end_turn", usage: step1 })

    const s2 = await s2Promise
    const finish2 = s2.findLast((p) => p.type === "finish") as Extract<LanguageModelV3StreamPart, { type: "finish" }>
    expect(finish2.finishReason.unified).toBe("stop")
    expect(finish2.usage.inputTokens).toEqual({
      total: 22520,
      noCache: 2745,
      cacheRead: 19775,
      cacheWrite: 0,
    })
    expect(finish2.usage.outputTokens).toEqual({ total: 618, text: 43, reasoning: 575 })
  }, 15_000)

  test("quota error streamed via agent_message_chunk trips pool breaker and emits real error chunk", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const res = await lm.doStream({
      prompt: userPrompt("hi"),
      headers: { "x-opencode-session-id": "s-chunk-quota", "x-opencode-request-kind": "primary" },
    })
    const sid = harness.procs[0]!.promptCalls[0]!.sessionId
    harness.procs[0]!.emit(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "API error (attempt 1): RESOURCE_EXHAUSTED Individual quota reached" },
    })
    harness.procs[0]!.resolvePrompt(sid, { stopReason: "end_turn" })
    const parts = await drainStream(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(true)
    expect(parts.some((p) => p.type === "text-delta")).toBe(false)
    expect(manager.getState("s-chunk-quota").cooldownUntil).toBeGreaterThan(Date.now())
  })

  test("resumeSession session-missing error falls back to newSession + catch-up; auth error does not", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ans1" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    const r1 = await manager.runStream(makeRequest({ sessionID: "s-resume-fb", prompt: userPrompt("u1") }))
    await drainStream(r1)
    const firstSid = harness.procs[0]!.promptCalls[0]!.sessionId
    await Effect.runPromise(manager.retire("s-resume-fb"))

    // Fresh registry (empty memory) with shared storage -> reads persisted SessionRecord for resume.
    let mode: "auth-fail" | "missing" = "auth-fail"
    const customProcs: FakeAcpProcess[] = []
    const reg2 = createSessionRegistry()
    const scope2 = Scope.makeUnsafe()
    const m2 = await Effect.runPromise(
      Scope.provide(scope2)(
        reg2.attach({
          ctx: fake.ctx,
          status: fake.status,
          getModels: () => MODELS,
          directory: "/workspace/test",
          createProc: (opts) => {
            const p = new FakeAcpProcess(opts, harness) as FakeAcpProcess & {
              resumeSession: (params: Record<string, any>) => Promise<any>
            }
            p.resumeSession = async (params) => {
              ;(p as any).record("resumeSession", params)
              p.resumeSessionCalls.push(params)
              if (mode === "auth-fail") {
                throw Object.assign(new Error("Unauthorized"), { acpCode: -32000 })
              }
              throw Object.assign(new Error("Session not found"), { acpCode: -32002 })
            }
            customProcs.push(p)
            return p as unknown as AcpProcess
          },
          idleMs: 60_000,
        }),
      ),
    )
    cleanups.push(async () => {
      await closeScope(scope2)
      await Effect.runPromise(reg2.close())
    })

    const promptWithHistory: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "text", text: "ans1" }] },
      { role: "user", content: [{ type: "text", text: "u2" }] },
    ]

    // reg2 has a fresh entry (no in-memory record) so it reads stored record from ctx.storage.
    let authErr: unknown
    try {
      await m2.runStream(makeRequest({ sessionID: "s-resume-fb", prompt: promptWithHistory }))
    } catch (err) {
      authErr = err
    }
    expect(authErr).toBeDefined()
    expect(String((authErr as Error).message)).toContain("Unauthorized")
    expect(customProcs.at(-1)!.newSessionCalls.length).toBe(0)

    mode = "missing"
    const s = await m2.runStream(makeRequest({ sessionID: "s-resume-fb", prompt: promptWithHistory }))
    const pDrain = drainStream(s)
    const proc2 = customProcs.at(-1)!
    await eventually(() => proc2.promptCalls.length >= 1)
    expect(proc2.newSessionCalls.length).toBe(1)
    const joined = proc2.promptCalls[0]!.blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(joined).toContain("<conversation-checkpoint>")
    expect(joined).toContain("u2")
    const sid = proc2.promptCalls[0]!.sessionId
    proc2.resolvePrompt(sid, { stopReason: "end_turn" })
    await pDrain
  })
})

describe("Fix Round 1 regressions", () => {
  test("F1a. side-call (compaction) relayed MCP tool continuation rebinds parked side turn on SAME tempProc", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid, blocks) => {
      if (!blocks.some((b) => b.type === "text" && b.text.includes("compact now"))) {
        queueMicrotask(() => {
          proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PARENT_REPLY" } })
          proc.resolvePrompt(sid, { stopReason: "end_turn" })
        })
      }
    }

    // Primary session first so compaction has a parent acpSessionId to fork from.
    const p1 = await manager.runStream(makeRequest({ sessionID: "s-side-parent", prompt: userPrompt("parent q"), tools: [customPluginTool] }))
    await drainStream(p1)
    const parentProc = harness.procs[0]!
    const parentAcpId = parentProc.promptCalls[0]!.sessionId

    // Start compaction side call with tools.
    const sideStream1 = await manager.runStream(
      makeRequest({
        sessionID: undefined,
        sourceID: "s-side-parent",
        kind: "compaction",
        systemPromptAppend: "SIDE APPEND",
        prompt: [
          { role: "user", content: [{ type: "text", text: "parent q" }] },
          { role: "assistant", content: [{ type: "text", text: "PARENT_REPLY" }] },
          { role: "user", content: [{ type: "text", text: "compact now" }] },
        ],
        tools: [customPluginTool],
      }),
    )
    const tempProc = harness.procs.at(-1)!
    expect(tempProc).not.toBe(parentProc)
    expect(tempProc.forkSessionCalls[0]?.sessionId).toBe(parentAcpId)

    const mcp = tempProc.forkSessionCalls.at(-1)?.mcpServers?.[0] ?? tempProc.newSessionCalls.at(-1)?.mcpServers?.[0]
    expect(mcp?.url).toBeDefined()
    const headers = {
      "Content-Type": "application/json",
      ...Object.fromEntries(mcp.headers.map((h: { name: string; value: string }) => [h.name, h.value])),
    }
    const mcpCallPromise = fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "my_plugin_tool", arguments: { value: 9 } },
      }),
    }).then((r) => r.json())

    const s1Parts = await drainStream(sideStream1)
    const toolCall = s1Parts.find((p) => p.type === "tool-call" && p.toolName === "my_plugin_tool") as Extract<
      LanguageModelV3StreamPart,
      { type: "tool-call" }
    >
    expect(toolCall).toBeDefined()
    expect(s1Parts.findLast((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "tool-calls" } })

    const procsBeforeCont = harness.procs.length

    // Continuation arrives with kind still compaction.
    const contPrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "compact now" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: toolCall.toolCallId, toolName: "my_plugin_tool", input: { value: 9 } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: toolCall.toolCallId,
            toolName: "my_plugin_tool",
            output: { type: "text", value: "SIDE_MCP_RESULT" },
          },
        ],
      },
    ]
    const sideStream2 = await manager.runStream(
      makeRequest({
        sessionID: undefined,
        sourceID: "s-side-parent",
        kind: "compaction",
        systemPromptAppend: "SIDE APPEND",
        prompt: contPrompt,
        tools: [customPluginTool],
      }),
    )
    const s2Promise = drainStream(sideStream2)

    const mcpReply = await mcpCallPromise
    expect(mcpReply.result.content[0].text).toBe("SIDE_MCP_RESULT")
    expect(Boolean(mcpReply.result.isError)).toBe(false)
    expect(harness.procs.length).toBe(procsBeforeCont) // NO new temp process spawned

    const sideAcpSid = tempProc.promptCalls[0]!.sessionId
    tempProc.emit(sideAcpSid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "COMPACT_FINAL" } })
    tempProc.resolvePrompt(sideAcpSid, { stopReason: "end_turn" })

    const s2Parts = await s2Promise
    expect(s2Parts.some((p) => p.type === "text-delta" && p.delta === "COMPACT_FINAL")).toBe(true)
    expect(s2Parts.findLast((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
    expect(tempProc.promptCalls.length).toBe(1) // single session/prompt on tempProc
    expect(tempProc.closeSessionCalls).toContain(sideAcpSid)
    expect(tempProc.disposed).toBeGreaterThanOrEqual(1)

    // Brand-new compaction after old completed must start its own turn (not match stale continuation).
    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECOND_COMPACT" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }
    const freshSide = await manager.runStream(
      makeRequest({
        sessionID: undefined,
        sourceID: "s-side-parent",
        kind: "compaction",
        prompt: contPrompt,
        tools: [customPluginTool],
      }),
    )
    const freshParts = await drainStream(freshSide)
    expect(freshParts.some((p) => p.type === "text-delta" && p.delta === "SECOND_COMPACT")).toBe(true)
    expect(harness.procs.length).toBe(procsBeforeCont + 1)
  }, 15_000)

  test("F1b. side-call parked MCP call and tempProc are cleaned up on registry.close() and on parked prompt error", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, {
      idleMs: 60_000,
      handoverMs: 60,
    })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const runParkedSide = async (sessionTag: string) => {
      const stream1 = await manager.runStream(
        makeRequest({
          sessionID: undefined,
          sourceID: undefined,
          kind: "generate",
          systemPromptAppend: "SIDE",
          prompt: userPrompt(sessionTag),
          tools: [customPluginTool],
        }),
      )
      const tempProc = harness.procs.at(-1)!
      const mcp = tempProc.newSessionCalls.at(-1)?.mcpServers?.[0]
      const callPromise = fetch(mcp.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...Object.fromEntries(mcp.headers.map((h: { name: string; value: string }) => [h.name, h.value])),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "my_plugin_tool", arguments: { sessionTag } },
        }),
      }).then((r) => r.json())
      const parts1 = await drainStream(stream1)
      expect(parts1.some((p) => p.type === "tool-call")).toBe(true)
      return { tempProc, callPromise }
    }

    // Case A: parked side turn cleaned up on registry.close().
    const a = await runParkedSide("parked-close")
    await Effect.runPromise(registry.close())
    const aReply = await a.callPromise
    expect(Boolean(aReply.result?.isError)).toBe(true)
    expect(a.tempProc.closeSessionCalls.length).toBeGreaterThanOrEqual(1)
    expect(a.tempProc.disposed).toBeGreaterThanOrEqual(1)

    // Case B: parked side turn cleaned up on handover expiry when scope is not re-attached.
    const reg2 = createSessionRegistry()
    const fake2 = makeFakeCtx()
    const { manager: m2, scope: scope2 } = await attachInScope(reg2, harness, fake2, {
      idleMs: 60_000,
      handoverMs: 80,
    })
    const sideStream = await m2.runStream(
      makeRequest({
        sessionID: undefined,
        sourceID: undefined,
        kind: "generate",
        prompt: userPrompt("handover-expiry-side"),
        tools: [customPluginTool],
      }),
    )
    const bProc = harness.procs.at(-1)!
    const drainB = drainStream(sideStream).catch(() => [])
    await closeScope(scope2)
    expect(bProc.disposed).toBe(0) // still in handover window
    await eventually(() => bProc.disposed >= 1, 2000)
    await drainB
    await Effect.runPromise(reg2.close())

    // Case C: upstream prompt rejection after side tool flush cleans parked turn (pending MCP resolved isError, tempProc disposed).
    const reg3 = createSessionRegistry()
    const fake3 = makeFakeCtx()
    const { manager: m3, scope: scope3 } = await attachInScope(reg3, harness, fake3, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope3)
      await Effect.runPromise(reg3.close())
    })
    const cStream1 = await m3.runStream(
      makeRequest({
        sessionID: undefined,
        sourceID: undefined,
        kind: "generate",
        prompt: userPrompt("parked-error-side"),
        tools: [customPluginTool],
      }),
    )
    const cProc = harness.procs.at(-1)!
    const mcpC = cProc.newSessionCalls.at(-1)?.mcpServers?.[0]
    const cMcpPromise = fetch(mcpC.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...Object.fromEntries(mcpC.headers.map((h: { name: string; value: string }) => [h.name, h.value])),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "my_plugin_tool", arguments: { x: 1 } },
      }),
    }).then((r) => r.json())
    const cParts1 = await drainStream(cStream1)
    expect(cParts1.some((p) => p.type === "tool-call")).toBe(true)

    cProc.rejectPrompt(cProc.promptCalls[0]!.sessionId, new Error("upstream broke after tool flush"))
    const cMcpReply = await cMcpPromise
    expect(Boolean(cMcpReply.result.isError)).toBe(true)
    await eventually(() => cProc.disposed >= 1, 2000)
    expect(cProc.closeSessionCalls.length).toBeGreaterThanOrEqual(1)
  }, 15_000)

  test("F2a. native tool completed then abort mid-text -> next turn continue on SAME acpSessionId with raw u2", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const ac = new AbortController()
    const headers = { "x-opencode-session-id": "s-nat-abort", "x-opencode-request-kind": "primary" }

    const res1 = await lm.doStream({ prompt: userPrompt("u1 read file"), headers, abortSignal: ac.signal })
    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId

    // Native read_file starts and COMPLETES.
    proc.emit(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "nt-read",
      name: "read_file",
      kind: "read",
      title: "Read a.txt",
      rawInput: { TargetFile: "/workspace/test/a.txt" },
      status: "in_progress",
    })
    proc.emit(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "nt-read",
      status: "completed",
      rawOutput: "file body",
    })
    // Then agy streams partial text and user aborts mid-text.
    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial text..." } })

    // Collect stream parts up to abort.
    const parts1Promise = drainStream(res1.stream)
    ac.abort()
    await parts1Promise

    await eventually(() => fake.storageData.get("antigravity-acp:session-record:v1:s-nat-abort")?.interrupted === true)

    // Next turn prompt (both common OpenCode layouts for providerExecuted tool result).
    const nextPromptSeparate: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "u1 read file" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "nt-read", toolName: "read", input: { filePath: "/workspace/test/a.txt" }, providerExecuted: true }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "nt-read", toolName: "read", output: { type: "json", value: "file body" } }],
      },
      { role: "assistant", content: [{ type: "text", text: "Partial text..." }] },
      { role: "user", content: [{ type: "text", text: "u2 next input" }] },
    ]

    const res2 = await lm.doStream({ prompt: nextPromptSeparate, headers })
    const stream2Promise = drainStream(res2.stream)
    await eventually(() => proc.promptCalls.length >= 2)

    expect(proc.newSessionCalls.length).toBe(1) // NO second newSession
    expect(proc.promptCalls.at(-1)!.sessionId).toBe(sid) // SAME acpSessionId
    expect(proc.promptCalls.at(-1)!.blocks).toEqual([{ type: "text", text: "u2 next input" }]) // raw u2 only

    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    await stream2Promise

    // Also verify inline providerExecuted tool-result layout on another session.
    const ac2 = new AbortController()
    const sInline = "s-nat-inline"
    const headersInline = { ...headers, "x-opencode-session-id": sInline }
    const r1i = await lm.doStream({ prompt: userPrompt("u1 inline"), headers: headersInline, abortSignal: ac2.signal })
    const procI = harness.procs.at(-1)!
    const sidI = procI.promptCalls[0]!.sessionId
    procI.emit(sidI, {
      sessionUpdate: "tool_call",
      toolCallId: "nt-inline",
      name: "read_file",
      kind: "read",
      rawInput: { TargetFile: "/b.txt" },
      status: "in_progress",
    })
    procI.emit(sidI, { sessionUpdate: "tool_call_update", toolCallId: "nt-inline", status: "completed", rawOutput: "B" })
    procI.emit(sidI, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Half" } })
    const d1i = drainStream(r1i.stream)
    ac2.abort()
    await d1i

    const r2i = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "u1 inline" }] },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "nt-inline", toolName: "read", input: { filePath: "/b.txt" }, providerExecuted: true },
            { type: "tool-result", toolCallId: "nt-inline", toolName: "read", output: { type: "json", value: "B" } },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "Half" }] },
        { role: "user", content: [{ type: "text", text: "u2 inline" }] },
      ],
      headers: headersInline,
    })
    const d2i = drainStream(r2i.stream)
    await eventually(() => procI.promptCalls.at(-1)!.blocks.some((b) => b.type === "text" && b.text === "u2 inline"))
    expect(procI.promptCalls.at(-1)!.sessionId).toBe(sidI)
    expect(procI.newSessionCalls.length).toBe(1)
    procI.resolvePrompt(sidI, { stopReason: "end_turn" })
    await d2i
  })

  test("F2b. relayed MCP tool completed then abort mid-text -> next turn continue on SAME acpSessionId", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const lm = new AcpLanguageModel("claude-test", manager, () => DEFAULT_SETTINGS)
    const headers = { "x-opencode-session-id": "s-relay-abort", "x-opencode-request-kind": "primary" }
    let mcpCall: Promise<any> | undefined
    harness.onPrompt = (proc) => {
      if (mcpCall) return
      const mcp = proc.newSessionCalls.at(-1)?.mcpServers?.[0]
      if (mcp) {
        mcpCall = fetch(mcp.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...Object.fromEntries(mcp.headers.map((h: { name: string; value: string }) => [h.name, h.value])),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "my_plugin_tool", arguments: {} } }),
        }).then((r) => r.json())
      }
    }

    const r1 = await lm.doStream({ prompt: userPrompt("u1 relay"), headers, tools: [customPluginTool] })
    const s1 = await drainStream(r1.stream)
    const call1 = s1.find((p) => p.type === "tool-call") as Extract<LanguageModelV3StreamPart, { type: "tool-call" }>
    expect(call1).toBeDefined()

    const contPrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "u1 relay" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: call1.toolCallId, toolName: "my_plugin_tool", input: {} }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: call1.toolCallId, toolName: "my_plugin_tool", output: { type: "text", value: "MCP_OK" } }],
      },
    ]
    const r2 = await lm.doStream({ prompt: contPrompt, headers, tools: [customPluginTool] })
    const stream2Promise = drainStream(r2.stream)
    await mcpCall!

    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId
    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial after relay" } })
    // Interrupt via manager.cancelTurn to exercise explicit interrupt path too.
    await Effect.runPromise(manager.cancelTurn("s-relay-abort"))
    await stream2Promise

    expect(fake.storageData.get("antigravity-acp:session-record:v1:s-relay-abort")?.interrupted).toBe(true)

    const r3 = await lm.doStream({
      prompt: [
        ...contPrompt,
        { role: "assistant", content: [{ type: "text", text: "partial after relay" }] },
        { role: "user", content: [{ type: "text", text: "u2 after relay" }] },
      ],
      headers,
      tools: [customPluginTool],
    })
    const s3Promise = drainStream(r3.stream)
    await eventually(() => proc.promptCalls.length >= 2)
    expect(proc.newSessionCalls.length).toBe(1)
    expect(proc.promptCalls.at(-1)!.sessionId).toBe(sid)
    expect(proc.promptCalls.at(-1)!.blocks).toEqual([{ type: "text", text: "u2 after relay" }])
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    await s3Promise
  })

  test("F3. non-live session resume with decideSync 'changed' uses newSession + catch-up, not resumeSession", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    harness.onPrompt = (proc, sid, blocks) => {
      const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join(" ")
      const ans = text.includes("u1") && !text.includes("u2") ? "a1" : "a2"
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ans } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    const p1: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "u1" }] }]
    await drainStream(await manager.runStream(makeRequest({ sessionID: "s-chg", prompt: p1 })))

    const p2: LanguageModelV3Prompt = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: "a1" }] },
      { role: "user", content: [{ type: "text", text: "u2 original" }] },
    ]
    await drainStream(await manager.runStream(makeRequest({ sessionID: "s-chg", prompt: p2 })))

    await Effect.runPromise(manager.retire("s-chg"))

    // User edited u2 (undid a2 and changed u2).
    const edited: LanguageModelV3Prompt = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: "a1" }] },
      { role: "user", content: [{ type: "text", text: "u2 EDITED" }] },
    ]
    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fresh ans" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }
    await drainStream(await manager.runStream(makeRequest({ sessionID: "s-chg", prompt: edited })))

    const newProc = harness.procs.at(-1)!
    expect(newProc.resumeSessionCalls.length).toBe(0) // did NOT resume diverged server history
    expect(newProc.newSessionCalls.length).toBe(1)
    const blocks = newProc.promptCalls.at(-1)!.blocks
    const joined = blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(joined).toContain("<conversation-checkpoint>")
    expect(joined).toContain("u2 EDITED")
  })

  test("F4. idle() and retire() never cancel or dispose busy in-flight turns; cancelTurn does", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const r = await manager.runStream(makeRequest({ sessionID: "s-busy", prompt: userPrompt("long running") }))
    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId
    const drainPromise = drainStream(r)

    expect(manager.getState("s-busy").busy).toBe(true)

    await Effect.runPromise(manager.idle("s-busy"))
    await Effect.runPromise(manager.retire("s-busy"))

    expect(proc.cancelCalls.length).toBe(0)
    expect(proc.disposed).toBe(0)
    expect(proc.closeSessionCalls.length).toBe(0)
    expect(proc.pendingPrompts[0]!.settled).toBe(false)
    expect(manager.getState("s-busy").busy).toBe(true)
    expect(manager.getState("s-busy").connected).toBe(true)

    // Turn is still able to finish normally.
    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished fine" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    const parts = await drainPromise
    expect(parts.some((p) => p.type === "text-delta" && p.delta === "finished fine")).toBe(true)
    expect(manager.getState("s-busy").busy).toBe(false)

    // cancelTurn explicitly interrupts an active turn (for session.execution.interrupted in Task 8).
    const r2 = await manager.runStream(
      makeRequest({
        sessionID: "s-busy",
        prompt: [
          { role: "user", content: [{ type: "text", text: "long running" }] },
          { role: "assistant", content: [{ type: "text", text: "finished fine" }] },
          { role: "user", content: [{ type: "text", text: "second prompt" }] },
        ],
      }),
    )
    const d2 = drainStream(r2)
    expect(manager.getState("s-busy").busy).toBe(true)
    await Effect.runPromise(manager.cancelTurn("s-busy"))
    await d2
    expect(proc.cancelCalls.length).toBeGreaterThanOrEqual(1)
    expect(manager.getState("s-busy").busy).toBe(false)
    await eventually(() => fake.storageData.get("antigravity-acp:session-record:v1:s-busy")?.interrupted === true)
  })

  test("F4b. short idle timer does not retire a turn that started before timer expiry", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 70 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const r1 = await manager.runStream(makeRequest({ sessionID: "s-idle-safe", prompt: userPrompt("t1") }))
    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId
    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done1" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    await drainStream(r1)

    // Start turn 2 well before idle timer (70ms) expires and keep it running past 70ms.
    const r2 = await manager.runStream(
      makeRequest({
        sessionID: "s-idle-safe",
        prompt: [
          { role: "user", content: [{ type: "text", text: "t1" }] },
          { role: "assistant", content: [{ type: "text", text: "done1" }] },
          { role: "user", content: [{ type: "text", text: "t2" }] },
        ],
      }),
    )
    const d2 = drainStream(r2)
    await new Promise((r) => setTimeout(r, 160))
    expect(proc.disposed).toBe(0)
    expect(proc.cancelCalls.length).toBe(0)
    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done2" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    await d2
  })
})

function completedFromHostedContent(evResult: any): any {
  if (evResult.type === "content" && Array.isArray(evResult.value) && evResult.value.length > 0) {
    return contentToCompleted(evResult.value, false)
  }
  const text = evResult.type === "json" ? (JSON.stringify(evResult.value) ?? "null") : (typeof evResult.value === "string" ? evResult.value : JSON.stringify(evResult.value))
  return contentToCompleted([{ type: "text", text }], evResult.type === "json")
}

function contentToCompleted(content: any[], jsonResult: boolean): any {
  const single = content.length === 1 ? content[0] : undefined
  if (single?.type !== "text") return { type: "content", value: content }
  if (jsonResult) {
    try {
      return { type: "json", value: JSON.parse(single.text) }
    } catch {}
  }
  return { type: "text", value: single.text }
}

describe("final review cross-task regressions", () => {
  test("completed native-only multi-tool turns checkpoint calls, results, and final text for a raw continue", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })

    const firstPrompt = userPrompt("u1 native tools")
    const first = await manager.runStream(makeRequest({ sessionID: "s-native-complete", prompt: firstPrompt }))
    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId
    for (const [toolCallId, filePath, body] of [
      ["nt-complete-1", "/workspace/test/a.txt", "file body A"],
      ["nt-complete-2", "/workspace/test/b.txt", "file body B"],
    ] as const) {
      proc.emit(sid, {
        sessionUpdate: "tool_call",
        toolCallId,
        name: "read_file",
        kind: "read",
        title: `Read ${filePath}`,
        rawInput: { TargetFile: filePath },
        status: "in_progress",
      })
      proc.emit(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawOutput: body,
      })
    }
    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer1" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    const firstParts = await drainStream(first)
    expect(firstParts.filter((part) => part.type === "tool-call" && part.providerExecuted)).toHaveLength(2)

    const recordKey = "antigravity-acp:session-record:v1:s-native-complete"
    await eventually(() => (fake.storageData.get(recordKey)?.history?.length ?? 0) > 1)
    expect(fake.storageData.get(recordKey).interrupted).toBe(false)

    // OpenCode's to-llm-message + aisdk.ts keep provider-executed calls/results inline
    // in ONE assistant message (ToolCallText-parsed input, toolOutput-mapped result).
    const emittedNative = firstParts.filter(
      (part: any) => (part.type === "tool-call" && part.providerExecuted === true) || part.type === "tool-result",
    ) as any[]
    const inlineContent: any[] = []
    for (const part of emittedNative) {
      if (part.type === "tool-call") {
        inlineContent.push({
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: JSON.parse(String(part.input)),
          providerExecuted: true,
        })
      } else {
        inlineContent.push({
          type: "tool-result",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          output: computeNativeToolResultOutput(part.result, Boolean(part.isError)),
        })
      }
    }
    inlineContent.push({ type: "text", text: "answer1" })

    const secondPrompt: LanguageModelV3Prompt = [
      ...firstPrompt,
      { role: "assistant", content: inlineContent },
      { role: "user", content: [{ type: "text", text: "u2 after native tools" }] },
    ]
    const second = await manager.runStream(makeRequest({ sessionID: "s-native-complete", prompt: secondPrompt }))
    const secondDrain = drainStream(second)
    await eventually(() => proc.promptCalls.length >= 2)

    expect(proc.newSessionCalls).toHaveLength(1)
    expect(proc.resumeSessionCalls).toHaveLength(0)
    expect(proc.promptCalls[1]!.sessionId).toBe(sid)
    expect(proc.promptCalls[1]!.blocks).toEqual([{ type: "text", text: "u2 after native tools" }])
    const checkpointText = proc.promptCalls[1]!.blocks.map((block) => (block.type === "text" ? block.text : "")).join("\n")
    expect(checkpointText).not.toContain("<conversation-checkpoint>")
    expect(checkpointText).not.toContain("answer1")

    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer2" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    await secondDrain
  })

  test("computeNativeToolResultOutput matches real @opencode/ai ToolResultPart round-trip", () => {
    const stringify = (v: unknown) => {
      if (typeof v === "string") return v
      try {
        return JSON.stringify(v) ?? String(v)
      } catch {
        return String(v)
      }
    }
    const realOutput = (nativeResult: unknown, isError: boolean) => {
      const evResult = ToolResultValue.make(nativeResult, isError ? "error" : "json")
      const trp = (
        evResult.type === "error"
          ? ToolResultPart.make({
              id: "t1",
              name: "read",
              result: {
                error: { type: "tool.execution", message: stringify(evResult.value) },
                content: [],
              },
              resultType: "error",
              providerExecuted: true,
            } as any)
          : ToolResultPart.make({
              id: "t1",
              name: "read",
              result: completedFromHostedContent(evResult),
              providerExecuted: true,
            } as any)
      ) as any
      const r = trp.result
      if (r.type === "json") {
        return { type: "json", value: JSON.parse(JSON.stringify(r.value)) }
      }
      return { type: "text", value: stringify(r.value) }
    }

    const cases: ReadonlyArray<readonly [unknown, boolean]> = [
      ["file body A", false],
      [{ output: "ok", lines: 3 }, false],
      [null, false],
      [{ type: "text", value: "already tagged" }, false],
      ["boom failed", true],
      [{ detail: "denied" }, true],
    ]
    for (const [value, isError] of cases) {
      expect(computeNativeToolResultOutput(value, isError)).toEqual(realOutput(value, isError))
    }
  })

  test("primary forks catch up unseen non-ACP turns and changed parent history uses newSession", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })
    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parent answer" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    await drainStream(await manager.runStream(makeRequest({ sessionID: "s-fork-sync-parent", prompt: userPrompt("u1") })))
    const parentPrefix: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "text", text: "parent answer" }] },
      { role: "user", content: [{ type: "text", text: "u2" }] },
      { role: "assistant", content: [{ type: "text", text: "parent answer" }] },
    ]
    await drainStream(
      await manager.runStream(
        makeRequest({
          sessionID: "s-fork-sync-parent",
          prompt: parentPrefix.slice(0, 3),
        }),
      ),
    )
    const parentAcpId = harness.procs[0]!.promptCalls[0]!.sessionId

    const childPrompt: LanguageModelV3Prompt = [
      ...parentPrefix,
      { role: "user", content: [{ type: "text", text: "question handled by another model" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "outside-tool", toolName: "external_tool", input: { value: 1 } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "outside-tool",
            toolName: "external_tool",
            output: { type: "text", value: "outside tool result" },
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "outside assistant answer" }] },
      { role: "user", content: [{ type: "text", text: "new child request" }] },
    ]
    await drainStream(
      await manager.runStream(
        makeRequest({ sessionID: "s-fork-sync-child", sourceID: "s-fork-sync-parent", prompt: childPrompt }),
      ),
    )
    const childProc = harness.procs.at(-1)!
    expect(childProc.forkSessionCalls).toHaveLength(1)
    expect(childProc.forkSessionCalls[0]!.sessionId).toBe(parentAcpId)
    const forkBlocks = childProc.promptCalls[0]!.blocks.map((block) => (block.type === "text" ? block.text : "")).join("\n")
    expect(forkBlocks).toContain("<conversation-checkpoint>")
    expect(forkBlocks).toContain("question handled by another model")
    expect(forkBlocks).toContain("external_tool")
    expect(forkBlocks).toContain("outside tool result")
    expect(forkBlocks).toContain("outside assistant answer")
    expect(forkBlocks).toContain("new child request")

    const changedPrompt: LanguageModelV3Prompt = [
      parentPrefix[0]!,
      parentPrefix[1]!,
      { role: "user", content: [{ type: "text", text: "u2 EDITED" }] },
      parentPrefix[3]!,
      { role: "user", content: [{ type: "text", text: "changed child request" }] },
    ]
    await drainStream(
      await manager.runStream(
        makeRequest({ sessionID: "s-fork-sync-changed", sourceID: "s-fork-sync-parent", prompt: changedPrompt }),
      ),
    )
    const changedProc = harness.procs.at(-1)!
    expect(changedProc.forkSessionCalls).toHaveLength(0)
    expect(changedProc.newSessionCalls).toHaveLength(1)
    const changedBlocks = changedProc.promptCalls[0]!.blocks.map((block) => (block.type === "text" ? block.text : "")).join("\n")
    expect(changedBlocks).toContain("<conversation-checkpoint>")
    expect(changedBlocks).toContain("u1")
    expect(changedBlocks).toContain("u2 EDITED")
    expect(changedBlocks).toContain("changed child request")
  })

  test("side calls apply requested model and plan mode after both fork and changed-history newSession", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })
    harness.onPrompt = (proc, sid) => {
      queueMicrotask(() => {
        proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parent answer" } })
        proc.resolvePrompt(sid, { stopReason: "end_turn" })
      })
    }

    await drainStream(await manager.runStream(makeRequest({ sessionID: "s-side-model-parent", prompt: userPrompt("parent u1") })))
    const matchingSidePrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "parent u1" }] },
      { role: "assistant", content: [{ type: "text", text: "parent answer" }] },
      { role: "user", content: [{ type: "text", text: "compact with requested settings" }] },
    ]
    await drainStream(
      await manager.runStream(
        makeRequest({
          sessionID: undefined,
          sourceID: "s-side-model-parent",
          kind: "compaction",
          modelId: "gemini-test",
          variant: "medium",
          agent: "plan",
          prompt: matchingSidePrompt,
        }),
      ),
    )
    const forkedSide = harness.procs.at(-1)!
    expect(forkedSide.forkSessionCalls).toHaveLength(1)
    expect(forkedSide.newSessionCalls).toHaveLength(0)
    const forkSid = forkedSide.promptCalls[0]!.sessionId
    expect(forkedSide.setModelCalls).toContainEqual([forkSid, "gemini-test-medium"])
    expect(forkedSide.setModeCalls).toContainEqual([forkSid, "plan"])

    const changedSidePrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "parent u1" }] },
      { role: "assistant", content: [{ type: "text", text: "history edited outside ACP" }] },
      { role: "user", content: [{ type: "text", text: "generate after divergence" }] },
    ]
    await drainStream(
      await manager.runStream(
        makeRequest({
          sessionID: undefined,
          sourceID: "s-side-model-parent",
          kind: "generate",
          modelId: "gemini-test",
          variant: "medium",
          agent: "plan",
          prompt: changedSidePrompt,
        }),
      ),
    )
    const freshSide = harness.procs.at(-1)!
    expect(freshSide.forkSessionCalls).toHaveLength(0)
    expect(freshSide.newSessionCalls).toHaveLength(1)
    const freshSid = freshSide.promptCalls[0]!.sessionId
    expect(freshSide.setModelCalls).toContainEqual([freshSid, "gemini-test-medium"])
    expect(freshSide.setModeCalls).toContainEqual([freshSid, "plan"])
    const freshBlocks = freshSide.promptCalls[0]!.blocks.map((block) => (block.type === "text" ? block.text : "")).join("\n")
    expect(freshBlocks).toContain("<conversation-checkpoint>")
    expect(freshBlocks).toContain("history edited outside ACP")
  })

  test("relay rejects unadvertised names without emitting OpenCode tool calls or hanging the turn", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake, { idleMs: 60_000 })
    cleanups.push(async () => {
      await closeScope(scope)
      await Effect.runPromise(registry.close())
    })
    const bashTool: LanguageModelV3FunctionTool = {
      type: "function",
      name: "bash",
      description: "native shadowed bash",
      inputSchema: { type: "object" },
    }

    const stream = await manager.runStream(
      makeRequest({
        sessionID: "s-relay-fail-closed",
        prompt: userPrompt("try invalid relay names"),
        tools: [executeTool, customPluginTool, bashTool],
      }),
    )
    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId
    const mcp = proc.newSessionCalls[0]!.mcpServers[0]
    const headers = {
      "Content-Type": "application/json",
      ...Object.fromEntries(mcp.headers.map((header: { name: string; value: string }) => [header.name, header.value])),
    }
    const repliesPromise = Promise.all(
      ["bash", "unadvertised_plugin_tool", "mcp_oc_bash"].map((name, index) =>
        fetch(mcp.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: index + 1,
            method: "tools/call",
            params: { name, arguments: { command: "echo should-not-run" } },
          }),
        }).then((response) => response.json()),
      ),
    )
    const partsPromise = drainStream(stream)
    const finishTimer = setTimeout(() => {
      proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished safely" } })
      proc.resolvePrompt(sid, { stopReason: "end_turn" })
    }, 150)
    const parts = await partsPromise
    if (parts.some((part) => part.type === "tool-call")) {
      clearTimeout(finishTimer)
      await Effect.runPromise(registry.close())
    }
    const replies = await repliesPromise

    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    expect(parts.some((part) => part.type === "text-delta" && part.delta === "finished safely")).toBe(true)
    for (const reply of replies) {
      expect(reply.result?.isError).toBe(true)
      expect(reply.result?.content?.[0]?.text).toContain("not an advertised OpenCode tool")
    }
  })

  test("agy call_mcp_tool wrapper for server oc flushes relayed tool without blocking on wrapper native slot", async () => {
    const harness = makeHarness()
    const fake = makeFakeCtx()
    const registry = createSessionRegistry()
    const { manager, scope } = await attachInScope(registry, harness, fake)
    cleanups.push(() => closeScope(scope), () => Effect.runPromise(registry.close()))

    let mcpUrl = ""
    let mcpAuth = ""
    let httpCallPromise: Promise<any> | undefined

    harness.onPrompt = (proc, sid, blocks) => {
      if (!blocks.some((b) => b.type === "text" && b.text.includes("call via wrapper"))) return
      const mcp = proc.newSessionCalls.at(-1)?.mcpServers?.[0]
      mcpUrl = mcp.url
      mcpAuth = mcp.headers.find((h: { name: string; value: string }) => h.name === "Authorization")!.value
      // Exact agy 1.6.4 sequence captured from live probe: emit native wrapper first, then HTTP tools/call.
      proc.emit(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "wrap_call_1",
        name: "call_mcp_tool",
        kind: "execute",
        status: "in_progress",
        title: "MCP Tool my_plugin_tool",
        rawInput: { Arguments: { value: 7 }, ServerName: "oc", ToolName: "my_plugin_tool" },
      })
      httpCallPromise = fetch(mcpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: mcpAuth },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "my_plugin_tool", arguments: { value: 7 } },
        }),
      }).then((r) => r.json())
    }

    const req1 = makeRequest({
      sessionID: "s-wrapper",
      prompt: userPrompt("call via wrapper"),
      tools: [executeTool, customPluginTool],
    })
    const s1 = await manager.runStream(req1)
    const parts1 = await drainStream(s1)

    const relayedCall = parts1.find((p) => p.type === "tool-call" && p.toolName === "my_plugin_tool") as any
    expect(relayedCall).toBeDefined()
    expect(relayedCall.providerExecuted).toBe(false)
    expect(parts1.some((p: any) => p.toolName === "acp_call_mcp_tool")).toBe(false)

    const proc = harness.procs[0]!
    const sid = proc.promptCalls[0]!.sessionId
    // Wrapper completion update must not emit a native card or interfere with continuation.
    proc.emit(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "wrap_call_1",
      name: "call_mcp_tool",
      status: "completed",
      rawInput: { Arguments: { value: 7 }, ServerName: "oc", ToolName: "my_plugin_tool" },
    })

    const contPrompt: LanguageModelV3Prompt = [
      ...req1.prompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: relayedCall.toolCallId, toolName: "my_plugin_tool", input: { value: 7 } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: relayedCall.toolCallId,
            toolName: "my_plugin_tool",
            output: { type: "text", value: "WRAPPER_RESULT_OK" },
          },
        ],
      },
    ]
    const s2 = await manager.runStream({ ...req1, prompt: contPrompt })
    const parts2Promise = drainStream(s2)
    const reply = await httpCallPromise!
    expect(reply.result?.isError).toBeFalsy()
    expect(reply.result?.content?.[0]?.text).toContain("WRAPPER_RESULT_OK")

    proc.emit(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrapper done" } })
    proc.resolvePrompt(sid, { stopReason: "end_turn" })
    const parts2 = await parts2Promise
    expect(parts2.some((p: any) => p.toolCallId === "wrap_call_1")).toBe(false)
    expect(parts2.some((p: any) => p.toolName === "acp_call_mcp_tool")).toBe(false)
  })

  test("permission treats registered call_mcp_tool wrapper for oc as relay, never other servers", async () => {
    const fake = makeFakeCtx()
    const paramsFor = (server: string) => ({
      toolCall: {
        toolCallId: "tc1",
        name: "call_mcp_tool",
        kind: "execute",
        rawInput: { ServerName: server, ToolName: "my_plugin_tool", Arguments: {} },
      },
      options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }],
    }) as any

    const ocOutcome = await handleAcpPermissionRequest({
      ctx: fake.ctx,
      sessionID: "s1",
      agent: "plan",
      configuredMode: "auto",
      params: paramsFor("oc"),
      isRegisteredRelayTool: (tc) => tc?.name === "call_mcp_tool",
    })
    expect(ocOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(fake.assertCalls).toHaveLength(0)

    await handleAcpPermissionRequest({
      ctx: fake.ctx,
      sessionID: "s1",
      agent: "plan",
      configuredMode: "auto",
      params: paramsFor("other_server"),
      isRegisteredRelayTool: () => false,
    })
    expect(fake.assertCalls).toHaveLength(1)
  })
})
