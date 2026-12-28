import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import {
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildAgySpawnEnv,
  buildAgySpawnOptions,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  resolveAcpAuthMethod,
  resolveAcpModelTarget,
  resolveAgyBinary,
  type AcpDiscoveredModel,
  type AcpProcess,
} from "../src/acp/client.js"
import { elicitationToQuestions, parseQuestionToolAnswers } from "../src/acp/question-bridge.js"
import {
  createSessionRegistry,
  extractToolResultsFromPrompt,
  quotaBucketForModel,
  type AcpSessionManager,
  type AcpSessionPublicState,
} from "../src/acp/sessions.js"
import { ACP_PROVIDER_ID, API_ERROR_ABORT_PATTERN, sanitizeForAcpModel, sanitizeForNonAcpModel } from "../src/history-sanitizer.js"
import defaultPlugin, { defaultRegistry, makePlugin } from "../src/index.js"
import { AcpLanguageModel } from "../src/language-model.js"
import { ACP_AGENT_OPTION, ACP_INSTRUCTIONS_OPTION } from "../src/instructions.js"
import { AcpRpc } from "../src/rpc.js"
import { FORK_SOURCE_HEADER } from "../src/session-hooks.js"

// ---------------------------------------------------------------------------
// Env hygiene & real registry cleanup
// ---------------------------------------------------------------------------

const trackedEnv = ["ANTIGRAVITY_ACP_PREAMBLE", "ANTIGRAVITY_ACP_PREAMBLE_FILE"] as const
let previousEnv: Record<string, string | undefined> = {}
const realRegistries: Array<ReturnType<typeof createSessionRegistry>> = []

beforeEach(() => {
  previousEnv = {}
  for (const key of trackedEnv) {
    previousEnv[key] = process.env[key]
    delete process.env[key]
  }
  // Never read the developer's real ~/.config/opencode preamble during plugin tests.
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
})

afterEach(async () => {
  for (const r of realRegistries.splice(0)) {
    await Effect.runPromise(r.close())
  }
  for (const key of trackedEnv) {
    const v = previousEnv[key]
    if (v === undefined) delete process.env[key]
    else process.env[key] = v
  }
})

// ---------------------------------------------------------------------------
// Fake Plugin.Context & session manager fixtures
// ---------------------------------------------------------------------------

const TEST_MODEL: AcpDiscoveredModel = {
  id: "gemini-test",
  name: "Gemini Test",
  family: "gemini-test",
  defaultAcpModelId: "gemini-test-high",
  variants: [{ id: "high", acpModelId: "gemini-test-high", thoughtLevel: "high" }],
}

const CATALOG_KEY = "antigravity-acp:model-catalog:v2"

interface HookReg {
  name: string
  fn: (input: any) => Effect.Effect<void, unknown>
  opts?: { providerID?: string }
}

function makeFakePluginCtx(opts: {
  events?: any[]
  initialStorage?: Record<string, unknown>
  sessionsById?: Record<string, any>
  failSessionGetFor?: ReadonlySet<string>
  providerSettings?: Record<string, unknown>
} = {}) {
  const storageData = new Map<string, unknown>(Object.entries(opts.initialStorage ?? {}))
  const providerRecords = new Map<string, { info: any; models: any[] }>()
  const providerTransforms: Array<(editor: any) => void> = []
  const integrationItems = new Map<string, { id: string; name: string }>([
    [ACP_PROVIDER_ID, { id: ACP_PROVIDER_ID, name: "Antigravity" }],
  ])
  const integrationMethods: any[] = []
  const aisdkHooks: Array<{ kind: string; fn: (evt: any) => Effect.Effect<void>; opts?: any }> = []
  const sessionHooks: HookReg[] = []
  const rpcRegistrations: Array<{
    definition: any
    handlers: Record<string, (input: any) => Effect.Effect<unknown>>
  }> = []
  const sessionGetCalls: string[] = []
  const eventSubscribeTypes: Array<readonly string[] | undefined> = []
  const sessionsById = opts.sessionsById ?? {}
  let reloads = 0

  const providerEditor = {
    list: () =>
      Array.from(providerRecords.values()).map((r) => ({
        provider: r.info,
        models: new Map(r.models.map((m) => [String(m.id), m])),
      })),
    get: (id: string) => {
      const r = providerRecords.get(String(id))
      return r ? { provider: r.info, models: new Map(r.models.map((m) => [String(m.id), m])) } : undefined
    },
    add: (input: { info: any; models: readonly any[] }) => {
      providerRecords.set(String(input.info.id), { info: input.info, models: [...input.models] })
    },
    update: (id: string, fn: (p: any) => void) => {
      const r = providerRecords.get(String(id))
      if (r) fn(r.info)
    },
    remove: (id: string) => {
      providerRecords.delete(String(id))
    },
    models: {
      set: (id: string, models: readonly any[]) => {
        const r = providerRecords.get(String(id))
        if (r) r.models = [...models]
      },
      update: () => {},
      remove: () => {},
    },
  }

  const integrationEditor = {
    list: () => Array.from(integrationItems.values()),
    get: (id: string) => integrationItems.get(String(id)),
    update: (id: string, fn: (i: { id: string; name: string }) => void) => {
      const item = integrationItems.get(String(id))
      if (item) fn(item)
    },
    remove: (id: string) => {
      integrationItems.delete(String(id))
    },
    method: {
      list: (integrationID: string) =>
        integrationMethods.filter((m) => m.integrationID === integrationID).map((m) => m.method),
      update: (input: any) => {
        const idx = integrationMethods.findIndex(
          (m) => m.integrationID === input.integrationID && m.method?.id === input.method?.id,
        )
        if (idx >= 0) integrationMethods[idx] = input
        else integrationMethods.push(input)
      },
      remove: () => {},
    },
  }

  const allEvents = opts.events ?? []

  const ctx = {
    location: { directory: "/workspace/plugin-test" },
    storage: {
      get: (key: string) => Effect.sync(() => storageData.get(key)),
      set: (key: string, value: unknown) =>
        Effect.sync(() => {
          storageData.set(key, structuredClone(value))
        }),
      remove: (key: string) =>
        Effect.sync(() => {
          storageData.delete(key)
        }),
    },
    agent: {
      get: ({ agentID }: { agentID: string }) => Effect.succeed({ data: { system: `Role of ${agentID}` } }),
    },
    provider: {
      get: () =>
        Effect.succeed({
          data: {
            settings: opts.providerSettings ?? { binaryPath: "/nonexistent/agy-plugin-test-missing-binary" },
          },
        }),
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          providerTransforms.push(cb)
          cb(providerEditor)
          return { dispose: Effect.void }
        }),
      reload: () =>
        Effect.sync(() => {
          reloads++
          for (const cb of providerTransforms) cb(providerEditor)
        }),
    },
    integration: {
      transform: (cb: (editor: any) => void) =>
        Effect.sync(() => {
          cb(integrationEditor)
          return { dispose: Effect.void }
        }),
      connection: {
        active: () => Effect.succeed(undefined),
        status: () => Effect.void,
      },
    },
    aisdk: {
      hook: (kind: string, fn: (evt: any) => Effect.Effect<void>, hookOpts?: any) =>
        Effect.sync(() => {
          aisdkHooks.push({ kind, fn, opts: hookOpts })
          return { dispose: Effect.void }
        }),
    },
    session: {
      get: (input: { sessionID: string }) => {
        sessionGetCalls.push(input.sessionID)
        if (opts.failSessionGetFor?.has(input.sessionID)) {
          return Effect.fail(new Error(`session lookup failed: ${input.sessionID}`))
        }
        return Effect.succeed(sessionsById[input.sessionID] ?? { sessionID: input.sessionID, title: "Test session" })
      },
      update: () => Effect.void,
      hook: (name: string, fn: (input: any) => Effect.Effect<void>, hookOpts?: any) =>
        Effect.sync(() => {
          sessionHooks.push({ name, fn, opts: hookOpts })
          return { dispose: Effect.void }
        }),
    },
    permission: {
      assert: () => Effect.void,
    },
    event: {
      subscribe: (input?: { types?: readonly string[] }) => {
        eventSubscribeTypes.push(input?.types)
        return Stream.fromIterable(
          allEvents.filter((e) => !input?.types || input.types.includes(e.type)),
        )
      },
    },
    rpc: {
      register: (definition: any, handlers: any) =>
        Effect.sync(() => {
          rpcRegistrations.push({ definition, handlers })
          return { dispose: Effect.void, events: { emit: () => Effect.void } }
        }),
    },
  } as unknown as Plugin.Context

  return {
    ctx,
    storageData,
    providerRecords,
    integrationItems,
    integrationMethods,
    aisdkHooks,
    sessionHooks,
    rpcRegistrations,
    sessionGetCalls,
    eventSubscribeTypes,
    reloadCount: () => reloads,
  }
}

function getSessionHook(h: ReturnType<typeof makeFakePluginCtx>, name: string, scope?: string | null): HookReg {
  const matches = h.sessionHooks.filter((r) => {
    if (r.name !== name) return false
    if (scope === undefined) return true
    if (scope === null) return !r.opts?.providerID
    return r.opts?.providerID === scope
  })
  expect(matches.length, `expected hook ${name} (scope=${String(scope)})`).toBeGreaterThan(0)
  return matches[0]!
}

function makeMockSessions(overrides: Partial<AcpSessionManager> = {}) {
  const calls = {
    retire: [] as string[],
    cancelTurn: [] as string[],
    idle: [] as string[],
    remove: [] as string[],
    setMode: [] as Array<[string, string]>,
    resetSession: [] as string[],
    hasSession: [] as string[],
  }
  const modes: Record<string, AcpSessionPublicState["mode"]> = {}
  const knownSessions = new Set<string>()
  const publicState = (sessionID: string): AcpSessionPublicState => ({
    sessionID,
    mode: modes[sessionID] ?? "auto",
    effectiveMode: modes[sessionID] ?? "auto",
    starting: false,
    acpSessionId: "acp-mock-1",
    connected: true,
    busy: false,
    modelCount: 2,
    relayedToolCount: 3,
    lastError: null,
    cooldownUntil: null,
  })

  const sessions: AcpSessionManager = {
    directory: "/workspace/plugin-test",
    runStream: async () => new ReadableStream({ start: (c) => c.close() }),
    idle: (sid) =>
      Effect.sync(() => {
        calls.idle.push(sid)
      }),
    cancelTurn: (sid) =>
      Effect.sync(() => {
        calls.cancelTurn.push(sid)
      }),
    retire: (sid) =>
      Effect.sync(() => {
        calls.retire.push(sid)
      }),
    remove: (sid) =>
      Effect.sync(() => {
        calls.remove.push(sid)
      }),
    hasSession: (sid) => {
      calls.hasSession.push(sid)
      return knownSessions.has(sid)
    },
    getState: (sid) => publicState(sid),
    setMode: async (sid, mode) => {
      calls.setMode.push([sid, mode])
      modes[sid] = mode
      return publicState(sid)
    },
    resetSession: async (sid) => {
      calls.resetSession.push(sid)
      return publicState(sid)
    },
    ...overrides,
  }

  return { sessions, calls, knownSessions }
}

function makeMockRegistry(sessions: AcpSessionManager) {
  const attachInputs: any[] = []
  const registry = {
    attach: (input: any) => {
      attachInputs.push(input)
      return Effect.succeed(sessions)
    },
    close: () => Effect.void,
  }
  return { registry, attachInputs }
}

function drainStream(stream: ReadableStream<any>): Promise<any[]> {
  return (async () => {
    const reader = stream.getReader()
    const out: any[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      out.push(value)
    }
    return out
  })()
}

async function eventually(cond: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition")
    await new Promise((r) => setTimeout(r, 10))
  }
}

function runPluginStream(
  plugin: ReturnType<typeof makePlugin>,
  sessionID: string,
  prompt: any[],
  modelID = "gemini-test",
): Promise<any[]> {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = makeFakePluginCtx()
        yield* plugin.effect(h.ctx)
        const langHook = h.aisdkHooks.find((x) => x.kind === "language")!
        const evt: any = { model: { id: modelID, modelID, providerID: ACP_PROVIDER_ID }, sdk: {}, options: {} }
        yield* langHook.fn(evt)
        const lm = evt.language as AcpLanguageModel
        return yield* Effect.promise(async () => {
          const { stream } = await lm.doStream({
            prompt,
            headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
          })
          return drainStream(stream)
        })
      }),
    ),
  )
}

function makeUsageFakeProcFactory(
  onPrompt: (
    onUpdate: ((sid: string, update: any) => void) | undefined,
    callIndex: number,
    sid: string,
  ) => Promise<any>,
) {
  let sessionSeq = 0
  let promptCalls = 0
  const createProc = (opts: any): AcpProcess =>
    ({
      isClosed: false,
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: `acp-usage-${++sessionSeq}` }),
      resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
      setModel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => true,
      dispose: async () => {},
      prompt: async (sid: string) => {
        promptCalls++
        return onPrompt(opts?.onUpdate, promptCalls, sid)
      },
    }) as unknown as AcpProcess
  return { createProc }
}

// ---------------------------------------------------------------------------
// Plugin surface & session hooks
// ---------------------------------------------------------------------------

describe("makePlugin wiring and session hooks", () => {
  test("default export and defaultRegistry share ACP_PROVIDER_ID and expose expected interfaces", () => {
    expect(defaultPlugin.id).toBe(ACP_PROVIDER_ID)
    expect(defaultPlugin.id).toBe("antigravity-acp")
    expect(typeof defaultRegistry.attach).toBe("function")
    expect(typeof defaultRegistry.close).toBe("function")
    expect(typeof makePlugin).toBe("function")
  })

  test("registers provider (activation auto + effort variants), integration, aisdk hooks, instructions and RPC without clearing system or tools", async () => {
    const { sessions } = makeMockSessions()
    const { registry, attachInputs } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx({
            initialStorage: {
              [CATALOG_KEY]: { models: [TEST_MODEL], updatedAt: Date.now() },
            },
          })
          const plugin = makePlugin({ registry, handoverMs: 1234, idleMs: 5678 })
          yield* plugin.effect(h.ctx)

          // attach receives session scope settings and createProc passthrough slot
          expect(attachInputs).toHaveLength(1)
          expect(attachInputs[0].handoverMs).toBe(1234)
          expect(attachInputs[0].idleMs).toBe(5678)
          expect(attachInputs[0].directory).toBe("/workspace/plugin-test")

          // provider.transform
          const record = h.providerRecords.get(ACP_PROVIDER_ID)!
          expect(record).toBeDefined()
          expect(record.info.id).toBe(ACP_PROVIDER_ID)
          expect(record.info.activation).toBe("auto")
          expect(record.info.package).toBe("aisdk:antigravity-acp")
          expect(record.models).toHaveLength(1)
          expect(record.models[0].id).toBe("gemini-test")
          expect(record.models[0].variants).toEqual([{ id: "high", settings: { effort: "high" } }])

          // integration.transform -> antigravity-login external method
          const loginMethod = h.integrationMethods.find(
            (m) => m.integrationID === ACP_PROVIDER_ID && m.method?.id === "antigravity-login",
          )
          expect(loginMethod).toBeDefined()
          expect(loginMethod.method.type).toBe("external")

          // aisdk hooks sdk & language produce AcpLanguageModel for ACP models
          const sdkHook = h.aisdkHooks.find((x) => x.kind === "sdk")!
          const langHook = h.aisdkHooks.find((x) => x.kind === "language")!
          expect(sdkHook.opts?.providerID).toBe(ACP_PROVIDER_ID)
          expect(langHook.opts?.providerID).toBe(ACP_PROVIDER_ID)
          const sdkEvt: any = { model: record.models[0], package: "aisdk:antigravity-acp", options: {} }
          yield* sdkHook.fn(sdkEvt)
          expect(sdkEvt.sdk.languageModel("gemini-test")).toBeInstanceOf(AcpLanguageModel)
          const langEvt: any = { model: record.models[0], sdk: {}, options: {} }
          yield* langHook.fn(langEvt)
          expect(langEvt.language).toBeInstanceOf(AcpLanguageModel)

          // instructions context hook (ACP-scoped) leaves event.system and event.tools intact and sets options
          const scopedCtx = getSessionHook(h, "context", ACP_PROVIDER_ID)
          const system = [
            { text: "OpenCode base prompt" },
            {
              text: "Repo rules",
              metadata: { experimental: { instructions: [{ key: "core/instructions", text: "Repo AGENTS.md rule" }] } },
            },
          ]
          const tools = { read: { description: "read files", input: { type: "object" } } }
          const ctxEvent: any = {
            sessionID: "s1",
            agent: "build",
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-test" },
            system: structuredClone(system),
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            options: {},
            tools: structuredClone(tools),
          }
          const systemSnapshot = structuredClone(ctxEvent.system)
          const toolsSnapshot = structuredClone(ctxEvent.tools)
          yield* scopedCtx.fn(ctxEvent)
          expect(ctxEvent.system).toEqual(systemSnapshot)
          expect(ctxEvent.tools).toEqual(toolsSnapshot)
          expect(ctxEvent.options[ACP_AGENT_OPTION]).toBe("Role of build")
          expect(ctxEvent.options[ACP_INSTRUCTIONS_OPTION]).toContain("Repo AGENTS.md rule")

          // AcpRpc registered once
          expect(h.rpcRegistrations).toHaveLength(1)
          expect(h.rpcRegistrations[0].definition).toBe(AcpRpc)
        }),
      ),
    )
  })

  test("model.request sets session/kind/agent/variant headers and fork-source header on primary forks", async () => {
    const { sessions } = makeMockSessions()
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx({
            sessionsById: {
              child1: { sessionID: "child1", fork: { sessionID: "ses_parent", boundary: { type: "before", messageID: "m1" } } },
            },
            failSessionGetFor: new Set(["err1"]),
          })
          yield* makePlugin({ registry }).effect(h.ctx)
          const hook = getSessionHook(h, "model.request", ACP_PROVIDER_ID)

          expect(FORK_SOURCE_HEADER).toBe("x-opencode-fork-source")

          const forkEvt: any = {
            sessionID: "child1",
            agent: "build",
            kind: "primary",
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-test", variant: "high" },
            headers: {},
          }
          yield* hook.fn(forkEvt)
          expect(forkEvt.headers).toEqual({
            "x-opencode-session-id": "child1",
            "x-opencode-request-kind": "primary",
            "x-opencode-agent": "build",
            "x-opencode-variant": "high",
            [FORK_SOURCE_HEADER]: "ses_parent",
          })

          // Non-primary kind: no fork lookup / header, empty variant string when unset
          const beforeCalls = h.sessionGetCalls.length
          const titleEvt: any = {
            sessionID: "child1",
            agent: "build",
            kind: "title",
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-test" },
            headers: {},
          }
          yield* hook.fn(titleEvt)
          expect(titleEvt.headers).toEqual({
            "x-opencode-session-id": "child1",
            "x-opencode-request-kind": "title",
            "x-opencode-agent": "build",
            "x-opencode-variant": "",
          })
          expect(h.sessionGetCalls.length).toBe(beforeCalls)

          // Missing session / get failure never fails the hook
          const errEvt: any = {
            sessionID: "err1",
            agent: "plan",
            kind: "primary",
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-test", variant: "low" },
            headers: {},
          }
          yield* hook.fn(errEvt)
          expect(errEvt.headers["x-opencode-session-id"]).toBe("err1")
          expect(errEvt.headers["x-opencode-variant"]).toBe("low")
          expect(errEvt.headers[FORK_SOURCE_HEADER]).toBeUndefined()
        }),
      ),
    )
  })

  test("retry disables retries and title derives heuristic without overwriting existing result", async () => {
    const { sessions } = makeMockSessions()
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx()
          yield* makePlugin({ registry }).effect(h.ctx)

          const retryHook = getSessionHook(h, "retry", ACP_PROVIDER_ID)
          const retryEvt: any = { decision: { retry: true, delay: 5000 } }
          yield* retryHook.fn(retryEvt)
          expect(retryEvt.decision).toEqual({ retry: false })

          const titleHook = getSessionHook(h, "title", ACP_PROVIDER_ID)
          const t1: any = {
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-test" },
            messages: [{ role: "user", content: [{ type: "text", text: "  Hello   world " }] }],
          }
          yield* titleHook.fn(t1)
          expect(t1.result).toBe("Hello world")

          const long = "a".repeat(90)
          const tLong: any = {
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-test" },
            messages: [{ role: "user", content: [{ type: "text", text: long }] }],
          }
          yield* titleHook.fn(tLong)
          expect(tLong.result).toBe(`${"a".repeat(57)}...`)
          expect(tLong.result).toHaveLength(60)

          const tKeep: any = { result: "Existing title", model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [{ type: "text", text: "new" }] }] }
          yield* titleHook.fn(tKeep)
          expect(tKeep.result).toBe("Existing title")

          const tImg: any = {
            model: { providerID: ACP_PROVIDER_ID },
            messages: [{ role: "user", content: [{ type: "file", mediaType: "image/png", data: "QUFBQQ==" }] }],
          }
          yield* titleHook.fn(tImg)
          expect(tImg.result).toBe("Attachment")

          const tBlank: any = {
            model: { providerID: ACP_PROVIDER_ID },
            messages: [{ role: "user", content: [{ type: "text", text: "   " }] }],
          }
          yield* titleHook.fn(tBlank)
          expect(tBlank.result).toBeUndefined()
        }),
      ),
    )
  })

  test("title unwraps OpenCode messagePrompt and conversationPrompt framing and never emits wrapper text", async () => {
    const { sessions } = makeMockSessions()
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx()
          yield* makePlugin({ registry }).effect(h.ctx)
          const titleHook = getSessionHook(h, "title", ACP_PROVIDER_ID)
          const runTitle = (text: string) => {
            const evt: any = {
              model: { providerID: ACP_PROVIDER_ID, id: "gemini-test" },
              messages: [{ role: "user", content: [{ type: "text", text }] }],
            }
            return titleHook.fn(evt).pipe(Effect.map(() => evt.result))
          }

          // Exact OpenCode messagePrompt framing (packages/core/src/session/title.ts)
          expect(
            yield* runTitle(
              "Here is the first message of the conversation:\n\n<message>\nFix the login bug\n</message>\n\nReply with only the title.",
            ),
          ).toBe("Fix the login bug")

          // messagePrompt with currentTitle variant
          expect(
            yield* runTitle(
              "Here is the first message of the conversation:\n\n<message>\nFix the login bug\n</message>\n\nCurrent title: New session\nReply with only a different title.",
            ),
          ).toBe("Fix the login bug")

          // Multi-line user prompt inside wrapper -> clean single-line title
          expect(
            yield* runTitle(
              "Here is the first message of the conversation:\n\n<message>\nFix the login bug\nso users can sign in again\n</message>\n\nReply with only the title.",
            ),
          ).toBe("Fix the login bug so users can sign in again")

          // Long prompt inside wrapper caps cleanly at <=60 chars without wrapper leakage or dangling space
          const longTitle: any = yield* runTitle(
            `Here is the first message of the conversation:\n\n<message>\n${"Please investigate why the authentication token refresh fails after expiry and breaks sessions ".repeat(3)}\n</message>\n\nReply with only the title.`,
          )
          expect(longTitle.length).toBeLessThanOrEqual(60)
          expect(longTitle.endsWith("...")).toBe(true)
          expect(longTitle).not.toMatch(/\s\.\.\.$/)
          expect(longTitle).not.toContain("Here is")
          expect(longTitle).not.toContain("message")

          // Plain non-wrapper message (defensive) still summarized cleanly; quotes/trailing period stripped
          expect(yield* runTitle("  Refactor   auth\nmodule  ")).toBe("Refactor auth module")
          expect(yield* runTitle('"Fix the login bug."')).toBe("Fix the login bug")

          // Non-text / image-only first message still gets local Attachment title
          const imgEvt: any = {
            model: { providerID: ACP_PROVIDER_ID },
            messages: [{ role: "user", content: [{ type: "file", mediaType: "image/png", data: "QUFBQQ==" }] }],
          }
          yield* titleHook.fn(imgEvt)
          expect(imgEvt.result).toBe("Attachment")

          // Wrapper with empty inner <message> -> leaves event.result unset
          expect(
            yield* runTitle(
              "Here is the first message of the conversation:\n\n<message>\n\n</message>\n\nReply with only the title.",
            ),
          ).toBeUndefined()

          // conversationPrompt regeneration framing with Original request + Recent conversation
          const convWrapped =
            "Here is the conversation so far:\n\n<conversation>\n" +
            "Original request:\nFix the login bug and add tests\n\n" +
            "Recent conversation:\nUser: also update docs\n\nAssistant: Sure, working on it\n" +
            "</conversation>\n\nCurrent title: New session - 2026-12-24T12:00:00.000Z\nReply with only a different title."
          expect(yield* runTitle(convWrapped)).toBe("Fix the login bug and add tests")

          // conversationPrompt with Original request only
          expect(
            yield* runTitle(
              "Here is the conversation so far:\n\n<conversation>\nOriginal request:\nRefactor auth middleware\n</conversation>\n\nCurrent title: Old\nReply with only a different title.",
            ),
          ).toBe("Refactor auth middleware")

          // conversationPrompt containing <user> tag instead of Original request
          expect(
            yield* runTitle(
              "Here is the conversation so far:\n\n<conversation>\n<user>\nRefactor the session hook\n</user>\n</conversation>\n\nCurrent title: Old\nReply with only a different title.",
            ),
          ).toBe("Refactor the session hook")

          // conversationPrompt with empty/unusable inner content -> undefined, never wrapper text
          expect(
            yield* runTitle(
              "Here is the conversation so far:\n\n<conversation>\n\n</conversation>\n\nCurrent title: Old\nReply with only a different title.",
            ),
          ).toBeUndefined()
        }),
      ),
    )
  })

  test("ACP context hook flags tool-result errors in providerMetadata and native and reaches extractToolResultsFromPrompt", async () => {
    const { sessions } = makeMockSessions()
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx()
          yield* makePlugin({ registry }).effect(h.ctx)
          const unscopedCtx = getSessionHook(h, "context", null)

          const system = [{ text: "Keep system" }]
          const tools = { question: { description: "q", input: {} }, execute: { description: "e", input: {} } }
          const errorPart = {
            type: "tool-result",
            id: "call-err",
            name: "execute",
            result: { type: "error", value: { error: { type: "aborted" } } },
            native: { otherProv: { keep: 1 }, [ACP_PROVIDER_ID]: { prior: 2 } },
          }
          const okPart = {
            type: "tool-result",
            id: "call-ok",
            name: "execute",
            result: { type: "text", value: "fine" },
          }
          const assistantErrPart = {
            type: "tool-result",
            id: "call-asst",
            name: "execute",
            result: { type: "error", value: "plain failure" },
          }
          const evt: any = {
            sessionID: "s1",
            agent: "build",
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-test" },
            system,
            tools,
            options: {},
            messages: [
              { role: "tool", content: [errorPart, okPart] },
              { role: "assistant", content: [assistantErrPart] },
            ],
          }
          yield* unscopedCtx.fn(evt)

          // system and tools references are literally untouched
          expect(evt.system).toBe(system)
          expect(evt.tools).toBe(tools)

          const p0 = evt.messages[0].content[0]
          expect(p0.providerMetadata[ACP_PROVIDER_ID]).toMatchObject({ toolError: true, toolAborted: true })
          expect(p0.native[ACP_PROVIDER_ID]).toMatchObject({ toolError: true, toolAborted: true })
          expect(p0.native.otherProv).toEqual({ keep: 1 })
          expect(p0.native[ACP_PROVIDER_ID].prior).toBe(2)
          expect(p0.providerMetadata[ACP_PROVIDER_ID].prior).toBe(2)

          // Non-error result is not flagged
          expect(evt.messages[0].content[1].providerMetadata?.[ACP_PROVIDER_ID]?.toolError).toBeUndefined()

          const pa = evt.messages[1].content[0]
          expect(pa.providerMetadata[ACP_PROVIDER_ID]).toMatchObject({ toolError: true, toolAborted: false })
          expect(pa.native[ACP_PROVIDER_ID]).toMatchObject({ toolError: true, toolAborted: false })

          // Simulate OpenCode's AI SDK lowering (native -> providerOptions, result -> output)
          // and confirm Task 7's extractToolResultsFromPrompt observes isError.
          const lowered = evt.messages.map((m: any) => ({
            role: m.role,
            content: m.content.map((p: any) => ({
              type: "tool-result",
              toolCallId: p.id,
              toolName: p.name,
              output:
                p.result.type === "error"
                  ? { type: "error-text", value: typeof p.result.value === "string" ? p.result.value : "error" }
                  : { type: "text", value: String(p.result.value) },
              providerOptions: p.native,
            })),
          }))
          const extracted = extractToolResultsFromPrompt(lowered as any, new Set(["call-err", "call-ok", "call-asst"]))
          expect(extracted.get("call-err")?.isError).toBe(true)
          expect(extracted.get("call-asst")?.isError).toBe(true)
          expect(extracted.get("call-ok")?.isError).toBe(false)
        }),
      ),
    )
  })

  test("experimental.idle retires finished subagents only and never throws on lookup errors", async () => {
    const { sessions, calls, knownSessions } = makeMockSessions()
    knownSessions.add("sub1").add("main1").add("busySub").add("errSub")
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx({
            sessionsById: {
              sub1: { sessionID: "sub1", parentID: "main1" },
              main1: { sessionID: "main1" },
              busySub: { sessionID: "busySub", parentID: "main1" },
            },
            failSessionGetFor: new Set(["errSub"]),
          })
          yield* makePlugin({ registry }).effect(h.ctx)
          const idleHook = getSessionHook(h, "experimental.idle", null)

          yield* idleHook.fn({ sessionID: "sub1", background: [] })
          yield* idleHook.fn({
            sessionID: "busySub",
            background: [{ kind: "shell", sessionID: "busySub", shellID: "sh1", command: "sleep 10" }],
          })
          yield* idleHook.fn({ sessionID: "main1", background: [] })
          yield* idleHook.fn({ sessionID: "unknown", background: [] })
          yield* idleHook.fn({ sessionID: "errSub", background: [] })

          expect(calls.retire).toEqual(["sub1"])
        }),
      ),
    )
  })

  test("lifecycle event subscription maps interrupted/succeeded/failed/deleted to session manager methods", async () => {
    const { sessions, calls } = makeMockSessions()
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx({
            events: [
              { type: "session.execution.interrupted", data: { sessionID: "s1" } },
              { type: "session.execution.succeeded", data: { sessionID: "s2" } },
              { type: "session.execution.failed", data: { sessionID: "s4" } },
              { type: "session.deleted", data: { sessionID: "s3" } },
              { type: "session.deleted", data: {} },
            ],
          })
          yield* makePlugin({ registry }).effect(h.ctx)
          yield* Effect.sleep("30 millis")
        }),
      ),
    )
    expect(calls.cancelTurn).toEqual(["s1"])
    expect(calls.idle).toEqual(["s2", "s4"])
    expect(calls.remove).toEqual(["s3"])
  })

  test("AcpRpc schema exposes only the slimmed 4 methods with effectiveMode and no codeModeEnabled", () => {
    expect(Object.keys(AcpRpc.methods)).toEqual([
      "getState",
      "setMode",
      "resetSession",
      "reloadModels",
    ])

    const getStateOut = AcpRpc.methods.getState.output as any
    expect(Object.keys(getStateOut.properties)).toContain("effectiveMode")
    expect(Object.keys(getStateOut.properties)).not.toContain("codeModeEnabled")
    expect(getStateOut.properties.effectiveMode).toEqual({
      type: "string",
      enum: ["auto", "accept-edits", "default", "plan"],
    })
    expect(getStateOut.required).toContain("effectiveMode")
    expect(getStateOut.required).not.toContain("codeModeEnabled")

    for (const method of ["setMode", "resetSession"] as const) {
      const out = AcpRpc.methods[method].output as any
      expect(out).toBe(getStateOut)
    }
    expect((AcpRpc.methods.setMode.input as any).required).toEqual(["sessionID", "mode"])
    expect((AcpRpc.methods.resetSession.input as any).required).toEqual(["sessionID"])
    expect((AcpRpc.methods.reloadModels.output as any).required).toEqual(["modelCount"])
  })

  test("AcpRpc handlers return slimmed session state with effectiveMode and reload models", async () => {
    const { sessions, calls } = makeMockSessions()
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx({
            initialStorage: {
              [CATALOG_KEY]: { models: [TEST_MODEL], updatedAt: Date.now() },
            },
          })
          yield* makePlugin({ registry }).effect(h.ctx)
          const handlers = h.rpcRegistrations[0]!.handlers

          expect(Object.keys(handlers).sort()).toEqual([
            "getState",
            "reloadModels",
            "resetSession",
            "setMode",
          ])
          expect("setCodeMode" in handlers).toBe(false)
          expect("warmSession" in handlers).toBe(false)

          const expectedKeys = [
            "sessionID",
            "mode",
            "effectiveMode",
            "starting",
            "acpSessionId",
            "connected",
            "busy",
            "modelCount",
            "relayedToolCount",
            "lastError",
            "cooldownUntil",
          ].sort()

          const assertPublicState = (st: any, sid: string) => {
            expect(st.sessionID).toBe(sid)
            expect(Object.keys(st).sort()).toEqual(expectedKeys)
            expect("codeModeEnabled" in st).toBe(false)
            expect(["auto", "accept-edits", "default", "plan"]).toContain(st.mode)
            expect(["auto", "accept-edits", "default", "plan"]).toContain(st.effectiveMode)
            expect(typeof st.starting).toBe("boolean")
            expect(st.acpSessionId === null || typeof st.acpSessionId === "string").toBe(true)
            expect(typeof st.connected).toBe("boolean")
            expect(typeof st.busy).toBe("boolean")
            expect(typeof st.modelCount).toBe("number")
            expect(typeof st.relayedToolCount).toBe("number")
          }

          const s1 = yield* handlers.getState({ sessionID: "s1" })
          assertPublicState(s1, "s1")
          expect(s1).toEqual(sessions.getState("s1"))

          const s2 = yield* handlers.setMode({ sessionID: "s1", mode: "plan" })
          assertPublicState(s2, "s1")
          expect(s2.mode).toBe("plan")
          expect(s2.effectiveMode).toBe("plan")
          expect(calls.setMode).toEqual([["s1", "plan"]])

          const s3 = yield* handlers.resetSession({ sessionID: "s1" })
          assertPublicState(s3, "s1")
          expect(calls.resetSession).toEqual(["s1"])

          const beforeReloads = h.reloadCount()
          const reloaded = yield* handlers.reloadModels({})
          expect(reloaded).toEqual({ modelCount: 1 })
          expect(h.reloadCount()).toBeGreaterThan(beforeReloads)
        }),
      ),
    )
  })

  test("getState RPC reports effectiveMode 'plan' when OpenCode primary turn uses the plan agent", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory(() =>
      Promise.resolve({
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx({
            initialStorage: {
              [CATALOG_KEY]: { models: [TEST_MODEL], updatedAt: Date.now() },
            },
          })
          yield* makePlugin({ registry, createProc }).effect(h.ctx)
          const handlers = h.rpcRegistrations[0]!.handlers
          const langHook = h.aisdkHooks.find((x) => x.kind === "language")!
          const evt: any = {
            model: { id: "gemini-test", modelID: "gemini-test", providerID: ACP_PROVIDER_ID },
            sdk: {},
            options: {},
          }
          yield* langHook.fn(evt)
          const lm = evt.language as AcpLanguageModel

          const before = (yield* handlers.getState({ sessionID: "ses-plan-rpc" })) as any
          expect(before.mode).toBe("auto")
          expect(before.effectiveMode).toBe("auto")

          const runTurn = (agent: string, text: string) =>
            Effect.promise(async () => {
              const { stream } = await lm.doStream({
                prompt: [{ role: "user", content: [{ type: "text", text }] }],
                headers: {
                  "x-opencode-session-id": "ses-plan-rpc",
                  "x-opencode-request-kind": "primary",
                  "x-opencode-agent": agent,
                },
              })
              return drainStream(stream)
            })

          const planParts = yield* runTurn("plan", "Plan the refactor")
          expect(planParts.some((p: any) => p.type === "finish")).toBe(true)

          const planState = (yield* handlers.getState({ sessionID: "ses-plan-rpc" })) as any
          expect(planState.mode).toBe("auto")
          expect(planState.effectiveMode).toBe("plan")
          expect(planState.connected).toBe(true)
          expect("codeModeEnabled" in planState).toBe(false)

          const buildParts = yield* runTurn("build", "Now implement it")
          expect(buildParts.some((p: any) => p.type === "finish")).toBe(true)
          const buildState = (yield* handlers.getState({ sessionID: "ses-plan-rpc" })) as any
          expect(buildState.mode).toBe("auto")
          expect(buildState.effectiveMode).toBe("auto")
        }),
      ),
    )
  })
})

// ---------------------------------------------------------------------------
// Review Focus #5: reload handover & cross-model sanitization
// ---------------------------------------------------------------------------

describe("Review Focus #5: hot-reload handover and cross-model sanitization", () => {
  test("cache-busted entry modules share the global registry and adopt the live process without a second newSession", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const moduleA = await import(`../src/index.ts?reload_test_a=${suffix}`)
    const moduleB = await import(`../src/index.ts?reload_test_b=${suffix}`)
    realRegistries.push(moduleB.defaultRegistry)
    if (moduleA.defaultRegistry !== moduleB.defaultRegistry) realRegistries.push(moduleA.defaultRegistry)

    expect(moduleA.makePlugin).not.toBe(moduleB.makePlugin)
    // Each cache-busted module keeps its own registry facade so reloaded code runs,
    // while the mutable handover state is shared across module evaluations.
    expect(moduleA.defaultRegistry).not.toBe(moduleB.defaultRegistry)
    expect((globalThis as any)[Symbol.for("opencode-antigravity-acp.sessionRegistry.state.v1")]).toBeDefined()
    expect((globalThis as any)[Symbol.for("opencode-antigravity-acp.sessionRegistry.v1")]).toBe(moduleB.defaultRegistry)

    const procs: any[] = []
    const createProc = (opts: any): AcpProcess => {
      const p: any = {
        isClosed: false,
        disposeCalls: 0,
        newSessionCalls: 0,
        promptCalls: 0,
        async initialize() {
          return { protocolVersion: 1 }
        },
        async authenticate() {
          return {}
        },
        async newSession() {
          p.newSessionCalls++
          return { sessionId: "acp-live-1", models: { availableModels: [] } }
        },
        async resumeSession(params: any) {
          return { sessionId: params.sessionId }
        },
        async closeSession() {
          return {}
        },
        async setModel() {
          return {}
        },
        async setMode() {
          return {}
        },
        async setConfigOption() {
          return {}
        },
        notifyCancel() {},
        async cancel() {
          return true
        },
        async prompt(sid: string) {
          p.promptCalls++
          opts?.onUpdate?.(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "reply one" },
          })
          return { stopReason: "end_turn" }
        },
        async dispose() {
          p.disposeCalls++
          p.isClosed = true
        },
      }
      procs.push(p)
      return p as AcpProcess
    }

    const plugin1 = moduleA.makePlugin({ createProc, handoverMs: 500 })
    const plugin2 = moduleB.makePlugin({ createProc, handoverMs: 500 })

    const turn1 = await runPluginStream(plugin1, "s1", [{ role: "user", content: [{ type: "text", text: "first" }] }])
    expect(turn1.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(procs).toHaveLength(1)
    const proc = procs[0]
    expect(proc.disposeCalls).toBe(0)
    expect(proc.newSessionCalls).toBe(1)

    const turn2 = await runPluginStream(plugin2, "s1", [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "reply one" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
    ])
    expect(turn2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    // Same process adopted: no second spawn, no dispose, no newSession #2.
    expect(procs).toHaveLength(1)
    expect(proc.disposeCalls).toBe(0)
    expect(proc.isClosed).toBe(false)
    expect(proc.newSessionCalls).toBe(1)
    expect(proc.promptCalls).toBe(2)
  })

  test("disposing scope 1 without reload within handoverMs tears the process down after the window", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)

    const procs: any[] = []
    const createProc = (_opts: any): AcpProcess => {
      const p: any = {
        isClosed: false,
        disposeCalls: 0,
        async initialize() {
          return {}
        },
        async authenticate() {
          return {}
        },
        async newSession() {
          return { sessionId: "acp-nohandover-1" }
        },
        async resumeSession(params: any) {
          return { sessionId: params.sessionId }
        },
        async closeSession() {
          return {}
        },
        async setModel() {
          return {}
        },
        async setMode() {
          return {}
        },
        async setConfigOption() {
          return {}
        },
        notifyCancel() {},
        async cancel() {
          return true
        },
        async prompt(sid: string) {
          _opts?.onUpdate?.(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" },
          })
          return { stopReason: "end_turn" }
        },
        async dispose() {
          p.disposeCalls++
          p.isClosed = true
        },
      }
      procs.push(p)
      return p as AcpProcess
    }

    const pluginA = makePlugin({ registry, createProc, handoverMs: 80 })
    await runPluginStream(pluginA, "s1", [{ role: "user", content: [{ type: "text", text: "hello" }] }])

    expect(procs).toHaveLength(1)
    expect(procs[0].disposeCalls).toBe(0)
    await eventually(() => procs[0].disposeCalls > 0, 2000)
    expect(procs[0].isClosed).toBe(true)
  })

  test("context, compaction, generate, title sanitize ACP-hosted parts for non-ACP models without touching native or relayed tools", async () => {
    const { sessions } = makeMockSessions()
    const { registry } = makeMockRegistry(sessions)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = makeFakePluginCtx()
          yield* makePlugin({ registry }).effect(h.ctx)

          const buildForeignMessages = () => {
            const nativeOc = {
              type: "tool-call",
              toolCallId: "nat1",
              toolName: "bash",
              name: "bash",
              input: { command: "ls" },
              providerExecuted: false,
            }
            const nativeServerExec = {
              type: "tool-call",
              providerExecuted: true,
              name: "bash",
              input: {},
            }
            const relayedMcp = {
              type: "tool-call",
              toolCallId: "rel1",
              toolName: "mcp_oc_execute",
              name: "mcp_oc_execute",
              input: { code: "1+1" },
              providerExecuted: false,
              providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
            }
            const messages: any[] = [
              { role: "user", content: [{ type: "text", text: "U" }] },
              {
                role: "assistant",
                content: [
                  {
                    type: "tool-call",
                    toolCallId: "a1",
                    toolName: "acp_bash",
                    name: "acp_bash",
                    input: { CommandLine: "echo CMD" },
                    providerExecuted: true,
                    providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                  },
                  {
                    type: "tool-result",
                    toolCallId: "a1",
                    toolName: "acp_bash",
                    name: "acp_bash",
                    result: { type: "text", value: "OUT" },
                    providerExecuted: true,
                    providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                  },
                  nativeOc,
                  nativeServerExec,
                  relayedMcp,
                ],
              },
            ]
            return { messages, nativeOc, nativeServerExec, relayedMcp }
          }

          for (const kind of ["context", "compaction", "generate", "title"] as const) {
            const hook = getSessionHook(h, kind, null)
            const { messages, nativeOc, nativeServerExec, relayedMcp } = buildForeignMessages()
            const system = [{ text: "Foreign system prompt" }]
            const tools = { bash: { description: "bash", input: {} } }
            const evt: any = { model: { providerID: "anthropic", id: "claude-sonnet" }, messages, system, tools, options: {} }
            yield* hook.fn(evt)

            const outContent = evt.messages[1].content
            const textJoined = outContent
              .filter((p: any) => p.type === "text")
              .map((p: any) => p.text)
              .join("\n")
            expect(textJoined).toContain("[Antigravity tool call `acp_bash`")
            expect(textJoined).toContain("OUT")
            expect(outContent.filter((p: any) => p.type === "tool-call" && p.toolCallId === "a1")).toHaveLength(0)
            expect(outContent).toContainEqual(nativeOc)
            expect(outContent).not.toContainEqual(nativeServerExec)
            expect(textJoined).toContain("[Antigravity tool call `bash`")
            expect(outContent).toContainEqual(relayedMcp)
            expect(evt.system).toBe(system)
            expect(evt.tools).toBe(tools)

            // On ACP models: ACP tool calls stay native, compaction parts become text, system/tools untouched
            const ownMessages: any[] = [
              {
                role: "assistant",
                content: [
                  { type: "compaction", text: "Prior summary" },
                  {
                    type: "tool-call",
                    toolCallId: "a2",
                    toolName: "acp_bash",
                    name: "acp_bash",
                    input: {},
                    providerExecuted: true,
                    providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
                  },
                ],
              },
            ]
            const ownEvt: any = {
              model: { providerID: ACP_PROVIDER_ID, id: "gemini-test" },
              messages: ownMessages,
              system,
              tools,
              options: {},
            }
            yield* hook.fn(ownEvt)
            expect(ownEvt.system).toBe(system)
            expect(ownEvt.tools).toBe(tools)
            expect(ownEvt.messages[0].content.some((p: any) => p.type === "compaction")).toBe(false)
            expect(ownEvt.messages[0].content.some((p: any) => p.type === "tool-call" && p.toolName === "acp_bash")).toBe(true)
          }
        }),
      ),
    )
  })
})

// ---------------------------------------------------------------------------
// Preserved unit regressions (ported off legacy bridge / acp-client)
// ---------------------------------------------------------------------------

describe("resolveAgyBinary & missing binary handling", () => {
  test("respects AGY_BIN env override", () => {
    expect(resolveAgyBinary({ AGY_BIN: " /custom/path/agy " })).toBe("/custom/path/agy")
  })

  test("finds executable agy on PATH when present", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-test-"))
    try {
      const fakeBin = path.join(tmpDir, process.platform === "win32" ? "agy.exe" : "agy")
      fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n")
      fs.chmodSync(fakeBin, 0o755)
      expect(resolveAgyBinary({ PATH: tmpDir })).toBe(fakeBin)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("discoverAcpModels throws AgyNotFoundError on missing binary", async () => {
    await expect(
      discoverAcpModels("/tmp", { binaryPath: "/nonexistent/path/agy-missing-bin" }),
    ).rejects.toBeInstanceOf(AgyNotFoundError)
  })

  test("discoverAcpModels returns no models, not the fallback list, when the session result advertises none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-discover-"))
    try {
      const bin = path.join(dir, "fake-agy.mjs")
      fs.writeFileSync(
        bin,
        `import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
rl.on("line", (line) => {
  const m = JSON.parse(line)
  if (m.method === "session/new") reply(m.id, { sessionId: "probe-1" })
  else reply(m.id, {})
})
`,
      )
      // The runtime that runs the tests runs the stub, so no `bun` or `node` on PATH is needed.
      const launcher = path.join(dir, "fake-agy")
      fs.writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin)}\n`, {
        mode: 0o755,
      })
      expect(await discoverAcpModels(dir, { binaryPath: launcher })).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Token/context window usage reporting (sessions.ts)", () => {
  test("session/prompt usage wins over usage_update (used:0 and used=input+output), camel & snake case", async () => {
    const fullUsage = {
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 300,
      cachedWriteTokens: 100,
      thoughtTokens: 50,
      totalTokens: 1200,
    }
    for (const used of [0, 1200]) {
      const registry = createSessionRegistry()
      realRegistries.push(registry)
      const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used })
        return Promise.resolve({ stopReason: "end_turn", usage: { ...fullUsage } })
      })
      const plugin = makePlugin({ registry, createProc })
      const parts = await runPluginStream(plugin, `ses-usage-a-${used}`, [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ])
      const finish = parts.find((p) => p.type === "finish")
      expect(finish).toBeDefined()
      expect(finish.usage.inputTokens.total).toBe(1000)
      expect(finish.usage.outputTokens.total).toBe(200)
      expect(finish.usage.outputTokens.text).toBe(150)
      expect(finish.usage.outputTokens.reasoning).toBe(50)
      expect(finish.usage.inputTokens.cacheRead).toBe(300)
      expect(finish.usage.inputTokens.cacheWrite).toBe(100)
      expect(finish.usage.inputTokens.noCache).toBe(600)
    }

    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
      return Promise.resolve({
        stopReason: "end_turn",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cached_read_tokens: 300,
          cached_write_tokens: 100,
          thought_tokens: 50,
          total_tokens: 1200,
        },
      })
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-a-snake", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens.total).toBe(1000)
    expect(finish.usage.outputTokens.text).toBe(150)
    expect(finish.usage.inputTokens.noCache).toBe(600)
  })

  test("exclusive inputTokens (agy acp 1.6.4): preserves noCache and cacheRead when cachedRead > inputTokens", async () => {
    const cases = [
      {
        id: "claude-turn-2",
        usage: {
          inputTokens: 1470,
          outputTokens: 5,
          cachedReadTokens: 30291,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 31766,
        },
        expected: { total: 31761, noCache: 1470, cacheRead: 30291, cacheWrite: 0, out: 5, text: 5, reasoning: 0 },
      },
      {
        id: "gemini-thought",
        usage: {
          inputTokens: 3102,
          outputTokens: 86,
          cachedReadTokens: 18625,
          cachedWriteTokens: 0,
          thoughtTokens: 82,
          totalTokens: 21813,
        },
        expected: { total: 21727, noCache: 3102, cacheRead: 18625, cacheWrite: 0, out: 86, text: 4, reasoning: 82 },
      },
    ]

    for (const c of cases) {
      const registry = createSessionRegistry()
      realRegistries.push(registry)
      const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: c.usage.totalTokens })
        return Promise.resolve({ stopReason: "end_turn", usage: c.usage })
      })
      const parts = await runPluginStream(makePlugin({ registry, createProc }), `ses-usage-excl-${c.id}`, [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ])
      const finish = parts.find((p) => p.type === "finish")
      expect(finish.usage.inputTokens).toEqual({
        total: c.expected.total,
        noCache: c.expected.noCache,
        cacheRead: c.expected.cacheRead,
        cacheWrite: c.expected.cacheWrite,
      })
      expect(finish.usage.outputTokens).toEqual({
        total: c.expected.out,
        text: c.expected.text,
        reasoning: c.expected.reasoning,
      })
    }
  })

  test("exclusive inputTokens (agy acp 1.6.4): detects exclusive accounting when inputTokens > cachedReadTokens", async () => {
    const cases = [
      {
        id: "claude-turn-1",
        usage: {
          inputTokens: 21995,
          outputTokens: 4,
          cachedReadTokens: 9672,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 31671,
        },
        expected: { total: 31667, noCache: 21995, cacheRead: 9672, cacheWrite: 0 },
      },
      {
        id: "read-and-write",
        usage: {
          inputTokens: 500,
          outputTokens: 100,
          cachedReadTokens: 1000,
          cachedWriteTokens: 200,
          totalTokens: 1800,
        },
        expected: { total: 1700, noCache: 500, cacheRead: 1000, cacheWrite: 200 },
      },
    ]

    for (const c of cases) {
      const registry = createSessionRegistry()
      realRegistries.push(registry)
      const { createProc } = makeUsageFakeProcFactory(() =>
        Promise.resolve({ stopReason: "end_turn", usage: c.usage }),
      )
      const parts = await runPluginStream(makePlugin({ registry, createProc }), `ses-usage-excl-gt-${c.id}`, [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ])
      expect(parts.find((p) => p.type === "finish")?.usage.inputTokens).toEqual(c.expected)
    }
  })

  test("exclusive inputTokens without totalTokens when cached tokens exceed inputTokens", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory(() =>
      Promise.resolve({
        stopReason: "end_turn",
        usage: { inputTokens: 1470, outputTokens: 5, cachedReadTokens: 30291 },
      }),
    )
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-excl-no-total", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    expect(parts.find((p) => p.type === "finish")?.usage.inputTokens).toEqual({
      total: 31761,
      noCache: 1470,
      cacheRead: 30291,
      cacheWrite: undefined,
    })
  })

  test("usage_update used as fallback when prompt omits usage; used:0 ignored", async () => {
    {
      const registry = createSessionRegistry()
      realRegistries.push(registry)
      const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 4567 })
        return Promise.resolve({ stopReason: "end_turn" })
      })
      const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-b-fallback", [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ])
      expect(parts.find((p) => p.type === "finish")?.usage.inputTokens.total).toBe(4567)
    }
    {
      const registry = createSessionRegistry()
      realRegistries.push(registry)
      const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
        return Promise.resolve({ stopReason: "end_turn" })
      })
      const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-b-zero", [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ])
      expect(parts.find((p) => p.type === "finish")?.usage.inputTokens.total).toBeUndefined()
    }
  })

  const step1TurnUsage = {
    inputTokens: 2745,
    outputTokens: 618,
    cachedReadTokens: 19775,
    cachedWriteTokens: 0,
    thoughtTokens: 575,
    totalTokens: 23138,
  }
  const step2TurnUsage = {
    inputTokens: 5764,
    outputTokens: 695,
    cachedReadTokens: 40451,
    cachedWriteTokens: 0,
    thoughtTokens: 609,
    totalTokens: 46910,
  }
  const step3TurnUsage = {
    inputTokens: 8027,
    outputTokens: 702,
    cachedReadTokens: 62097,
    cachedWriteTokens: 0,
    thoughtTokens: 614,
    totalTokens: 70826,
  }

  test("multi-step native tool turn reports final-step input and cumulative output from turnUsage", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, {
        sessionUpdate: "usage_update",
        used: 23138,
        _meta: { antigravity: { turnUsage: step1TurnUsage } },
      })
      onUpdate?.(sid, {
        sessionUpdate: "usage_update",
        used: 23772,
        _meta: { antigravity: { turnUsage: step2TurnUsage } },
      })
      onUpdate?.(sid, {
        sessionUpdate: "usage_update",
        used: 23916,
        _meta: { antigravity: { turnUsage: step3TurnUsage } },
      })
      return Promise.resolve({ stopReason: "end_turn", usage: step3TurnUsage })
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-multistep", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens).toEqual({
      total: 23909,
      noCache: 2263,
      cacheRead: 21646,
      cacheWrite: 0,
    })
    expect(finish.usage.outputTokens).toEqual({
      total: 702,
      text: 88,
      reasoning: 614,
    })
  })

  test("duplicate trailing usage_update does not zero the last step usage", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 23138, _meta: { antigravity: { turnUsage: step1TurnUsage } } })
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 23772, _meta: { antigravity: { turnUsage: step2TurnUsage } } })
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 23916, _meta: { antigravity: { turnUsage: step3TurnUsage } } })
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 23916, _meta: { antigravity: { turnUsage: step3TurnUsage } } })
      return Promise.resolve({ stopReason: "end_turn", usage: step3TurnUsage })
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-duplicate", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens.total).toBe(23909)
    expect(finish.usage.outputTokens.total).toBe(702)
  })

  test("final step without trailing usage_update is derived from promptResult delta", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 23138, _meta: { antigravity: { turnUsage: step1TurnUsage } } })
      return Promise.resolve({ stopReason: "end_turn", usage: step2TurnUsage })
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-no-trailing", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens).toEqual({
      total: 23695,
      noCache: 3019,
      cacheRead: 20676,
      cacheWrite: 0,
    })
    expect(finish.usage.outputTokens).toEqual({
      total: 695,
      text: 86,
      reasoning: 609,
    })
  })

  test("fallback scaling caps cumulative inputTokens to usage_update.used while preserving cache ratio", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 45000 })
      return Promise.resolve({
        stopReason: "end_turn",
        usage: {
          inputTokens: 200000,
          cachedReadTokens: 1800000,
          cachedWriteTokens: 0,
          outputTokens: 5000,
          thoughtTokens: 1000,
          totalTokens: 2005000,
        },
      })
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-scale", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens).toEqual({
      total: 45000,
      noCache: 4500,
      cacheRead: 40500,
      cacheWrite: 0,
    })
    expect(finish.usage.outputTokens).toEqual({
      total: 5000,
      text: 4000,
      reasoning: 1000,
    })
  })

  test("non-monotonic turnUsage reset rebases step usage instead of clamping to zero", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const firstStep = {
      inputTokens: 5000,
      outputTokens: 600,
      cachedReadTokens: 10000,
      cachedWriteTokens: 0,
      thoughtTokens: 400,
      totalTokens: 15600,
    }
    const resetStep = {
      inputTokens: 1000,
      outputTokens: 100,
      cachedReadTokens: 9000,
      cachedWriteTokens: 0,
      thoughtTokens: 40,
      totalTokens: 10100,
    }
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 15600, _meta: { antigravity: { turnUsage: firstStep } } })
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 10000, _meta: { antigravity: { turnUsage: resetStep } } })
      return Promise.resolve({ stopReason: "end_turn", usage: resetStep })
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-reset", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens).toEqual({
      total: 10000,
      noCache: 1000,
      cacheRead: 9000,
      cacheWrite: 0,
    })
    expect(finish.usage.outputTokens).toEqual({
      total: 100,
      text: 60,
      reasoning: 40,
    })
  })

  test("stale usage_update from a mismatched sessionId is ignored", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 23138, _meta: { antigravity: { turnUsage: step1TurnUsage } } })
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 23772, _meta: { antigravity: { turnUsage: step2TurnUsage } } })
      onUpdate?.("other-acp-session", {
        sessionUpdate: "usage_update",
        used: 23916,
        _meta: { antigravity: { turnUsage: step3TurnUsage } },
      })
      return Promise.resolve({ stopReason: "end_turn", usage: step2TurnUsage })
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-stale", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens).toEqual({
      total: 23695,
      noCache: 3019,
      cacheRead: 20676,
      cacheWrite: 0,
    })
    expect(finish.usage.outputTokens).toEqual({
      total: 695,
      text: 86,
      reasoning: 609,
    })
  })

  test("lastContextUsed cleared at start of new turn (no bleed into turn 2)", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    let calls = 0
    const createProc = (opts: any): AcpProcess =>
      ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-usage-c" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => true,
        dispose: async () => {},
        prompt: async (sid: string) => {
          calls++
          opts?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
          if (calls === 1) opts?.onUpdate?.(sid, { sessionUpdate: "usage_update", used: 9999 })
          return { stopReason: "end_turn" }
        },
      }) as unknown as AcpProcess
    const plugin = makePlugin({ registry, createProc, idleMs: 60_000 })
    const parts1 = await runPluginStream(plugin, "ses-usage-c", [
      { role: "user", content: [{ type: "text", text: "turn one" }] },
    ])
    expect(parts1.find((p) => p.type === "finish")?.usage.inputTokens.total).toBe(9999)

    const parts2 = await runPluginStream(plugin, "ses-usage-c", [
      { role: "user", content: [{ type: "text", text: "turn one" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "turn two" }] },
    ])
    expect(calls).toBe(2)
    expect(parts2.find((p) => p.type === "finish")?.usage.inputTokens.total).toBeUndefined()
  })

  test("quota error after usage_update surfaces a real stream error (no synthetic local status)", async () => {
    const registry = createSessionRegistry()
    realRegistries.push(registry)
    const { createProc } = makeUsageFakeProcFactory((onUpdate, _callIndex, sid) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 7777 })
      return Promise.reject(
        new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
      )
    })
    const parts = await runPluginStream(makePlugin({ registry, createProc }), "ses-usage-d", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ])
    const errorPart = parts.find((p) => p.type === "error")
    expect(errorPart).toBeDefined()
    expect(String(errorPart.error?.message ?? errorPart.error)).toContain("RESOURCE_EXHAUSTED")
  })
})

describe("buildAgySpawnOptions & buildAgySpawnEnv", () => {
  test("hides the Windows console window and keeps stdio piped", () => {
    const opts = buildAgySpawnOptions({ cwd: "/tmp/acp-test-dir" }, "win32")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(false)
    expect(opts.stdio).toEqual(["pipe", "pipe", "pipe"])
  })

  test("keeps detached on non-Windows platforms", () => {
    const opts = buildAgySpawnOptions({ cwd: "/tmp/acp-test-dir" }, "linux")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(true)
  })

  test("buildAgySpawnEnv scrubs ambient keys only for oauth-personal", () => {
    const oauthEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
      OTHER: "keep",
    } as any)
    expect(oauthEnv.GEMINI_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    expect(oauthEnv.OTHER).toBe("keep")

    const keyEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
    } as any)
    expect(keyEnv.GEMINI_API_KEY).toBe("k")
    expect(keyEnv.GOOGLE_API_KEY).toBe("g")

    const platformEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(platformEnv.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json")

    const businessEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-business",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(businessEnv.GEMINI_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
  })

  test("buildAgySpawnEnv scrubs case-insensitively on win32 only", () => {
    const src = {
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      gemini_api_key: "k",
      GOOGLE_api_KEY: "g",
      OTHER: "x",
    } as any
    const win = buildAgySpawnEnv(src, "win32")
    expect(win.gemini_api_key).toBeUndefined()
    expect(win["GOOGLE_api_KEY"]).toBeUndefined()
    expect(win.OTHER).toBe("x")
    const nix = buildAgySpawnEnv(src, "linux")
    expect(nix.gemini_api_key).toBe("k")
    expect(nix["GOOGLE_api_KEY"]).toBe("g")
    const keyWin = buildAgySpawnEnv(
      { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", gemini_api_key: "k" } as any,
      "win32",
    )
    expect(keyWin.gemini_api_key).toBe("k")
  })

  test("resolveAcpAuthMethod honors override, GEMINI_API_KEY, and oauth-personal default", () => {
    expect(resolveAcpAuthMethod({ ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform" } as any)).toBe("agent-platform")
    expect(resolveAcpAuthMethod({ GEMINI_API_KEY: "key-123" } as any)).toBe("gemini-api-key")
    expect(
      resolveAcpAuthMethod({
        ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
        GEMINI_API_KEY: "key-123",
      } as any),
    ).toBe("gemini-api-key")
    expect(resolveAcpAuthMethod({} as any)).toBe("oauth-personal")
  })
})

describe("Model catalog, model target resolution & quota buckets", () => {
  test("FALLBACK_MODELS has 9 distinct families and all 23 (model, variant) targets", () => {
    expect(FALLBACK_MODELS).toHaveLength(9)
    const families = new Set<string>()
    let totalTargets = 0
    for (const m of FALLBACK_MODELS) {
      expect(m.name).not.toContain("(ACP)")
      expect(m.family).toBe(m.id)
      expect(families.has(m.family!)).toBe(false)
      families.add(m.family!)
      totalTargets += m.variants.length > 0 ? m.variants.length : 1
    }
    expect(totalTargets).toBe(23)
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-neon")?.name).toBe(
      "Orchestrator (Neon)",
    )
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-g1-pro")?.name).toBe(
      "Orchestrator (Argon)",
    )
  })

  test("buildModelCatalog strips (ACP), discovers extra suffixes and standalone models", () => {
    const cat1 = buildModelCatalog({
      models: {
        availableModels: [{ modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }],
      },
      configOptions: [
        { id: "model", options: [{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }] },
      ],
    })
    expect(cat1[0].name).toBe("GPT-OSS 120B (Medium)")
    expect(cat1[0].family).toBe("gpt-oss-120b-medium")

    const cat2 = buildModelCatalog({
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-minimal", name: "Gemini 4 Neon (Minimal)" },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
      configOptions: [
        { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
      ],
    })
    expect(cat2).toHaveLength(2)
    expect(cat2[0].variants.map((v) => v.id)).toEqual(["low", "minimal"])
    expect(cat2[0].family).toBe("gemini-4-neon")
    expect(cat2[1].id).toBe("gemini-4-carbon")
    expect(cat2[1].family).toBe("gemini-4-carbon")
  })

  test("hasLiveModelCatalog is true only for an advertised model list", () => {
    expect(hasLiveModelCatalog(undefined)).toBe(false)
    expect(hasLiveModelCatalog({})).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [] } })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "mode", options: [{ value: "x" }] }] })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [] }] })).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [{ modelId: "m1" }] } })).toBe(true)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [{ value: "m1" }] }] })).toBe(true)
  })

  test("resolveAcpModelTarget resolves variants, defaults, and unknown model fallbacks", () => {
    const models: AcpDiscoveredModel[] = [TEST_MODEL]
    expect(resolveAcpModelTarget(models, "gemini-test", "high")).toEqual({
      baseModelId: "gemini-test",
      acpModelId: "gemini-test-high",
      thoughtLevel: "high",
    })
    expect(resolveAcpModelTarget(models, "gemini-test", "unknown-variant")).toEqual({
      baseModelId: "gemini-test",
      acpModelId: "gemini-test-high",
      thoughtLevel: "high",
    })
    expect(resolveAcpModelTarget(models, "gemini-test")).toEqual({
      baseModelId: "gemini-test",
      acpModelId: "gemini-test-high",
      thoughtLevel: "high",
    })
    expect(resolveAcpModelTarget(models, "claude-new", "max")).toEqual({
      baseModelId: "claude-new",
      acpModelId: "claude-new-max",
      thoughtLevel: "max",
    })
    expect(resolveAcpModelTarget(models, "claude-new")).toEqual({
      baseModelId: "claude-new",
      acpModelId: "claude-new",
      thoughtLevel: undefined,
    })
  })

  test("quotaBucketForModel maps models to their upstream quota pools", () => {
    expect(quotaBucketForModel("claude-opus-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-sonnet-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-opus-5-5-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gpt-oss-120b-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gemini-4-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-4-hydrogen-high")).toBe("gemini")
    expect(quotaBucketForModel("gemini-pro-orchestrator-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-3.8-flash")).toBe("gemini")
    expect(quotaBucketForModel("some-future-model")).toBe("other")
    expect(quotaBucketForModel("")).toBe("other")
  })
})

describe("Slim history sanitizer & API_ERROR_ABORT_PATTERN", () => {
  test("API_ERROR_ABORT_PATTERN matches upstream quota/api errors and ignores normal text", () => {
    expect(API_ERROR_ABORT_PATTERN.test("⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)")).toBe(true)
    expect(API_ERROR_ABORT_PATTERN.test("Individual quota reached")).toBe(true)
    expect(API_ERROR_ABORT_PATTERN.test("PERMISSION_DENIED")).toBe(true)
    expect(API_ERROR_ABORT_PATTERN.test("Normal response chunk")).toBe(false)
  })

  test("sanitizeForNonAcpModel and sanitizeForAcpModel rewrite cross-provider and compaction parts", () => {
    const nonAcpMsgs = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            name: "acp_bash",
            input: { command: "ls" },
            providerExecuted: true,
            providerMetadata: { "antigravity-acp": { acp: true } },
          },
        ],
      },
    ]
    sanitizeForNonAcpModel(nonAcpMsgs)
    expect(nonAcpMsgs[0].content[0].type).toBe("text")

    const acpMsgs = [
      {
        role: "assistant",
        content: [
          { type: "compaction", text: "Summary" },
          { type: "effort", value: "high" },
        ],
      },
    ]
    sanitizeForAcpModel(acpMsgs)
    expect(acpMsgs[0].content).toHaveLength(1)
    expect(acpMsgs[0].content[0].type).toBe("text")
  })
})

describe("Antigravity questions pure bridge helpers", () => {
  const agyForm = {
    mode: "form",
    message: "The agent has 3 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "What is your favorite color?",
          oneOf: [
            { const: "1", title: "(Recommended) Blue" },
            { const: "2", title: "Red" },
          ],
        },
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: What is your favorite color?",
        },
        q10_other: { type: "string", title: "Anything else?" },
        q2: {
          type: "array",
          title: "Which pets?",
          items: {
            anyOf: [
              { const: "1", title: "Cat" },
              { const: "2", title: "Dog, small" },
            ],
          },
        },
        q2_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Which pets?",
        },
      },
    },
  }

  test("maps agy ask_question forms to OpenCode questions and answers back", () => {
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.questions).toEqual([
      {
        header: "Question 1",
        question: "What is your favorite color?",
        options: [
          { label: "(Recommended) Blue", description: "" },
          { label: "Red", description: "" },
        ],
      },
      {
        header: "Question 2",
        question: "Which pets?",
        options: [
          { label: "Cat", description: "" },
          { label: "Dog, small", description: "" },
        ],
        multiple: true,
      },
      { header: "Question 3", question: "Anything else?", options: [] },
    ])
    expect(bridged.respond([["Red"], ["Cat", "Dog, small", "a fish"], ["no"]])).toEqual({
      q1: "2",
      q2: ["1", "2"],
      q2_other: "a fish",
      q10_other: "no",
    })
    expect(bridged.respond([["Purple"], [], []])).toEqual({ q1_other: "Purple" })
  })

  test("declines forms it cannot ask", () => {
    expect(elicitationToQuestions({ mode: "url", url: "https://example.com" })).toBeUndefined()
    expect(
      elicitationToQuestions({ requestedSchema: { type: "object", properties: { x: { type: "object" } } } }),
    ).toBeUndefined()
  })

  test("parses OpenCode question tool output with labels that contain commas", () => {
    const questions = elicitationToQuestions(agyForm)!.questions
    const text =
      'User has answered your questions: "What is your favorite color?"="Unanswered", ' +
      '"Which pets?"="Dog, small, a fish, really", "Anything else?"="yes, \\"quoted\\"". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([
      [],
      ["Dog, small", "a fish, really"],
      ['yes, \\"quoted\\"'],
    ])
    expect(parseQuestionToolAnswers("something else", questions)).toBeUndefined()
  })

  test("parses answers when a question title contains quotes", () => {
    const questions = [
      { header: "Q", question: 'What does "foo" mean?', options: [{ label: "A", description: "" }] },
      { header: "Q", question: "Second?", options: [{ label: "B", description: "" }] },
    ]
    const text =
      'User has answered your questions: "What does "foo" mean?"="A", "Second?"="B". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([["A"], ["B"]])
  })

  test("respond refuses to accept an empty answer set", () => {
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.respond([[], [], []])).toBeUndefined()
  })
})
