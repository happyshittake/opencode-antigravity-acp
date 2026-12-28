import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Queue, Stream, SubscriptionRef } from "effect"
import {
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildModelCatalog,
  type AcpDiscoveredModel,
  type AcpProcessOptions,
} from "../src/acp/client.js"
import { resolveAcpConnectionSettings } from "../src/acp/options.js"
import { probeAcp, type AcpProbeResult } from "../src/acp/probe.js"
import { makeAcpStatus, type AcpStatusService, type AcpStatusState } from "../src/acp/status.js"
import {
  ACP_PACKAGE,
  ACP_PROVIDER_ID,
  getProviderSettings,
  mergeCatalogModels,
  registerProvider,
} from "../src/provider.js"
import { INTEGRATION_METHOD_ID, registerIntegration } from "../src/integration.js"

function model(id: string, extra: Partial<AcpDiscoveredModel> = {}): AcpDiscoveredModel {
  return {
    id,
    name: `Model ${id}`,
    family: id,
    defaultAcpModelId: `${id}-low`,
    variants: [
      { id: "low", acpModelId: `${id}-low`, thoughtLevel: "low" },
      { id: "high", acpModelId: `${id}-high`, thoughtLevel: "high" },
    ],
    ...extra,
  }
}

function eventually(cond: () => boolean, timeoutMs = 2000): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs
    while (!cond()) {
      if (Date.now() > deadline) {
        return yield* Effect.fail(new Error("Timed out waiting for condition"))
      }
      yield* Effect.sleep("5 millis")
    }
  })
}

function makeFakeStatus(initial: AcpStatusState = { type: "checking" }) {
  return Effect.gen(function* () {
    const state = yield* SubscriptionRef.make<AcpStatusState>(initial)
    const queue = yield* Queue.unbounded<Extract<AcpStatusState, { type: "ready" }>>()
    let refreshCalls = 0
    let nextRefreshState: AcpStatusState = initial
    const report = (next: AcpStatusState): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* SubscriptionRef.set(state, next)
        if (next.type === "ready") yield* Queue.offer(queue, next)
      })
    const service: AcpStatusService = {
      state,
      updates: Stream.fromQueue(queue),
      refresh: () =>
        Effect.suspend(() => {
          refreshCalls++
          return report(nextRefreshState).pipe(Effect.as(nextRefreshState))
        }),
      report,
    }
    return {
      service,
      report,
      setNextRefresh: (s: AcpStatusState) => {
        nextRefreshState = s
      },
      refreshCalls: () => refreshCalls,
    }
  })
}

function makeFakeCtx(initialStorage: Record<string, unknown> = {}) {
  const storageData = new Map<string, unknown>(Object.entries(initialStorage))
  const providerRecords = new Map<string, { provider: any; models: Map<string, any> }>()
  const providerTransforms: Array<(editor: any) => void> = []
  const integrationItems = new Map<string, { id: string; name: string }>([
    [ACP_PROVIDER_ID, { id: ACP_PROVIDER_ID, name: "Antigravity (ACP)" }],
  ])
  const integrationMethods: any[] = []
  const connectionStatuses: Array<{ integrationID: string; connection: any; status: any }> = []
  const activeConnection: { current: any } = { current: undefined }
  const providerSettings: { current: Record<string, unknown> | undefined; failGet: boolean } = {
    current: undefined,
    failGet: false,
  }
  let reloads = 0

  const providerEditor = {
    list: () => Array.from(providerRecords.values()),
    get: (id: string) => providerRecords.get(String(id)),
    add: (input: { info: any; models: readonly any[] }) => {
      providerRecords.set(String(input.info.id), {
        provider: input.info,
        models: new Map(input.models.map((m) => [String(m.id), m])),
      })
    },
    update: (id: string, fn: (p: any) => void) => {
      const rec = providerRecords.get(String(id))
      if (rec) fn(rec.provider)
    },
    remove: (id: string) => {
      providerRecords.delete(String(id))
    },
    models: {
      set: (id: string, models: readonly any[]) => {
        const rec = providerRecords.get(String(id))
        if (rec) rec.models = new Map(models.map((m) => [String(m.id), m]))
      },
      update: () => {},
      remove: () => {},
    },
  }

  const integrationEditor = {
    list: () => Array.from(integrationItems.values()),
    get: (id: string) => integrationItems.get(String(id)),
    update: (id: string, fn: (i: { id: string; name: string }) => void) => {
      const key = String(id)
      let item = integrationItems.get(key)
      if (!item) {
        item = { id: key, name: key }
        integrationItems.set(key, item)
      }
      fn(item)
    },
    remove: (id: string) => {
      integrationItems.delete(String(id))
    },
    method: {
      list: (integrationID: string) =>
        integrationMethods.filter((m) => m.integrationID === integrationID).map((m) => m.method),
      update: (input: any) => {
        integrationMethods.push(input)
      },
      remove: () => {},
    },
  }

  const eventQueue = Effect.runSync(Queue.unbounded<any>())

  const ctx = {
    location: { directory: "/work/project" },
    storage: {
      get: (key: string) => Effect.sync(() => storageData.get(key)),
      set: (key: string, value: unknown) =>
        Effect.sync(() => {
          storageData.set(key, value)
        }),
      remove: (key: string) =>
        Effect.sync(() => {
          storageData.delete(key)
        }),
      scan: () => Effect.succeed({ entries: [], complete: true }),
    },
    provider: {
      get: (_input: { providerID: string }) =>
        Effect.suspend(() =>
          providerSettings.failGet
            ? Effect.fail(new Error("provider lookup failed"))
            : Effect.succeed({
                location: { directory: "/work/project" },
                data: {
                  id: ACP_PROVIDER_ID,
                  name: "Antigravity (ACP)",
                  activation: "auto",
                  package: ACP_PACKAGE,
                  ...(providerSettings.current ? { settings: providerSettings.current } : {}),
                },
              }),
        ),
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
        active: (_id: string) => Effect.succeed(activeConnection.current),
        status: (input: { integrationID: string; connection: any; status: any }) =>
          Effect.sync(() => {
            connectionStatuses.push(input)
          }),
      },
    },
    event: {
      subscribe: (input?: { types?: readonly string[] }) =>
        Stream.fromQueue(eventQueue).pipe(
          Stream.filter((evt: any) => !input?.types || input.types.includes(evt.type)),
        ),
    },
  } as unknown as Plugin.Context

  return {
    ctx,
    storageData,
    providerRecords,
    integrationItems,
    integrationMethods,
    connectionStatuses,
    activeConnection,
    providerSettings,
    reloadCount: () => reloads,
    pushEvent: (evt: any) => Effect.runPromise(Queue.offer(eventQueue, evt)).then(() => {}),
  }
}

describe("mergeCatalogModels", () => {
  test("keeps missing saved models at the end as hidden and un-hides reappearing ones", () => {
    const a = model("a")
    const b = model("b")
    const c = model("c")

    const merged1 = mergeCatalogModels([a], [a, b])
    expect(merged1.map((m) => m.id)).toEqual(["a", "b"])
    expect(merged1[0]!.hidden).toBeFalsy()
    expect(merged1[1]!.hidden).toBe(true)

    const merged2 = mergeCatalogModels([b, c], merged1)
    expect(merged2.map((m) => m.id)).toEqual(["b", "c", "a"])
    expect(merged2[0]!.hidden).toBeFalsy()
    expect(merged2[1]!.hidden).toBeFalsy()
    expect(merged2[2]!.hidden).toBe(true)
  })
})

describe("1. registerProvider provider catalog", () => {
  test("seeds stale fallback models when storage and the active integration connection are empty", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx()
          h.activeConnection.current = undefined

          const handle = yield* registerProvider(h.ctx, fakeStatus.service, "gen-fallback-empty")
          const registered = h.providerRecords.get(ACP_PROVIDER_ID)
          expect(registered?.provider.activation).toBe("auto")
          expect(handle.getModels().map((m) => m.id)).toEqual(FALLBACK_MODELS.map((m) => m.id))
          expect(registered?.models.size).toBe(FALLBACK_MODELS.length)
          expect(FALLBACK_MODELS.length).toBeGreaterThan(0)
          for (const fallback of FALLBACK_MODELS) {
            const emitted = registered?.models.get(fallback.id)
            expect(emitted?.status).toBe("active")
            expect(emitted?.variants).toEqual(
              fallback.variants.map((variant) => ({
                id: variant.id,
                settings: { effort: variant.thoughtLevel ?? variant.id },
              })),
            )
          }
          yield* Effect.sleep("20 millis")
          expect(fakeStatus.refreshCalls()).toBe(0)
          expect(h.storageData.has("antigravity-acp:model-catalog:v2")).toBe(false)
        }),
      ),
    )
  })

  test("registers antigravity-acp with activation auto, ACP package, and variant effort settings", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx()

          const handle = yield* registerProvider(h.ctx, fakeStatus.service, "gen-test-1")
          const live = model("gemini-neon", {
            variants: [
              { id: "low", acpModelId: "gemini-neon-low", thoughtLevel: "low" },
              { id: "custom-effort", acpModelId: "gemini-neon-ce", thoughtLevel: "ultra" },
              { id: "fallback-id", acpModelId: "gemini-neon-f" },
            ],
          })
          const claude = model("claude-sonnet-5-5")
          const gptOss = model("gpt-oss-120b-medium")
          yield* fakeStatus.report({ type: "ready", probe: { models: [live, claude, gptOss] } })
          yield* eventually(() => h.providerRecords.get(ACP_PROVIDER_ID)?.models.size === 3)

          const record = h.providerRecords.get(ACP_PROVIDER_ID)!
          expect(record.provider.id).toBe(ACP_PROVIDER_ID)
          expect(record.provider.activation).toBe("auto")
          expect(record.provider.package).toBe(ACP_PACKAGE)
          expect(record.provider.package).toBe("aisdk:antigravity-acp")

          const m = record.models.get("gemini-neon")!
          expect(m.id).toBe("gemini-neon")
          expect(m.modelID).toBe("gemini-neon")
          expect(m.providerID).toBe(ACP_PROVIDER_ID)
          expect(m.package).toBe(ACP_PACKAGE)
          expect(m.type).toBe("chat")
          expect(m.status).toBe("active")
          expect(m.enabled).toBe(true)
          expect(m.limit).toEqual({ context: 1048576, output: 65536 })
          expect(record.models.get("claude-sonnet-5-5")!.limit).toEqual({ context: 1000000, output: 128000 })
          expect(record.models.get("gpt-oss-120b-medium")!.limit).toEqual({ context: 131072, output: 131072 })
          expect(m.capabilities.tools).toBe(true)
          expect(m.variants).toEqual([
            { id: "low", settings: { effort: "low" } },
            { id: "custom-effort", settings: { effort: "ultra" } },
            { id: "fallback-id", settings: { effort: "fallback-id" } },
          ])

          expect(handle.getModels().map((x) => x.id)).toEqual([
            "gemini-neon",
            "claude-sonnet-5-5",
            "gpt-oss-120b-medium",
          ])
          const persisted = h.storageData.get("antigravity-acp:model-catalog:v2") as any
          expect(persisted).toBeDefined()
          expect(persisted.models.map((x: any) => x.id)).toEqual([
            "gemini-neon",
            "claude-sonnet-5-5",
            "gpt-oss-120b-medium",
          ])
        }),
      ),
    )
  })

  test("2. mergeCatalogModels hidden entries render as deprecated, reappearing models return to active", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx()
          yield* registerProvider(h.ctx, fakeStatus.service, "gen-2")

          const a = model("model-a")
          const b = model("model-b")
          yield* fakeStatus.report({ type: "ready", probe: { models: [a, b] } })
          yield* eventually(() => h.providerRecords.get(ACP_PROVIDER_ID)?.models.size === 2)
          const getModels = () => h.providerRecords.get(ACP_PROVIDER_ID)!.models
          expect(getModels().get("model-a")!.status).toBe("active")
          expect(getModels().get("model-b")!.status).toBe("active")

          // model-a disappears from live catalog -> kept as deprecated
          const prevReloads = h.reloadCount()
          yield* fakeStatus.report({ type: "ready", probe: { models: [b] } })
          yield* eventually(
            () =>
              h.reloadCount() > prevReloads &&
              getModels().size === 2 &&
              getModels().get("model-a")?.status === "deprecated",
          )
          expect(getModels().get("model-a")!.status).toBe("deprecated")
          expect(getModels().get("model-b")!.status).toBe("active")

          // model-a reappears -> un-hidden and active again
          yield* fakeStatus.report({ type: "ready", probe: { models: [a, b] } })
          yield* eventually(() => getModels().get("model-a")?.status === "active")
          expect(getModels().get("model-a")!.status).toBe("active")
        }),
      ),
    )
  })

  test("loads persisted v2 catalog and falls back to legacy v1 catalog when v2 is missing", async () => {
    const saved = model("saved-model")
    // v2 present: read v2 without touching v1
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx({
            "antigravity-acp:model-catalog:v2": { models: [saved], updatedAt: Date.now() },
            "antigravity-acp:model-catalog:v1": { models: [model("wrong-v1")] },
          })
          const handle = yield* registerProvider(h.ctx, fakeStatus.service, "gen-v2")
          expect(handle.getModels().map((m) => m.id)).toEqual(["saved-model"])
          expect(h.providerRecords.get(ACP_PROVIDER_ID)?.models.has("saved-model")).toBe(true)
        }),
      ),
    )

    // only legacy v1 present: migrate models
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx({
            "antigravity-acp:model-catalog:v1": {
              version: 1,
              updatedAt: Date.now(),
              models: [saved],
            },
          })
          const handle = yield* registerProvider(h.ctx, fakeStatus.service, "gen-v1")
          expect(handle.getModels().map((m) => m.id)).toEqual(["saved-model"])
          expect(h.providerRecords.get(ACP_PROVIDER_ID)?.models.has("saved-model")).toBe(true)
        }),
      ),
    )
  })

  test("refreshes in background when connected and catalog is empty", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx()
          h.activeConnection.current = {
            type: "credential",
            id: "cred_1",
            label: "agy",
            method: "external",
          }
          yield* registerProvider(h.ctx, fakeStatus.service, "gen-bg")
          yield* eventually(() => fakeStatus.refreshCalls() >= 1)
        }),
      ),
    )
  })
})

describe("getProviderSettings", () => {
  test("reads provider settings and falls back to defaults on lookup failure", async () => {
    const h = makeFakeCtx()
    h.providerSettings.current = { binaryPath: "/custom/bin/agy", mode: "plan", geminiDir: "~/custom-gemini" }
    const resolved = await Effect.runPromise(getProviderSettings(h.ctx))
    expect(resolved.binaryPath).toBe("/custom/bin/agy")
    expect(resolved.mode).toBe("plan")
    expect(resolved.geminiDir).toContain("custom-gemini")

    h.providerSettings.failGet = true
    const fallback = await Effect.runPromise(getProviderSettings(h.ctx))
    expect(fallback).toEqual(resolveAcpConnectionSettings())
  })
})

describe("3. registerIntegration", () => {
  test("registers external method and reports needs_auth / cleared status and refreshes on credential.switched", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx()

          yield* registerIntegration(h.ctx, fakeStatus.service)

          expect(h.integrationMethods).toHaveLength(1)
          expect(h.integrationMethods[0]!.integrationID).toBe(ACP_PROVIDER_ID)
          expect(h.integrationMethods[0]!.method).toEqual({
            id: INTEGRATION_METHOD_ID,
            type: "external",
            label: expect.any(String),
          })
          expect(INTEGRATION_METHOD_ID).toBe("antigravity-login")

          const conn = { type: "credential", id: "cred_1", label: "agy", method: "external" }
          h.activeConnection.current = conn

          // missing -> needs_auth with message and url
          yield* fakeStatus.report({ type: "missing", binary: "agy" })
          yield* eventually(() => h.connectionStatuses.length === 1)
          expect(h.connectionStatuses[0]!.integrationID).toBe(ACP_PROVIDER_ID)
          expect(h.connectionStatuses[0]!.connection).toEqual(conn)
          expect(h.connectionStatuses[0]!.status).toEqual({
            status: "needs_auth",
            message: expect.any(String),
            url: expect.stringMatching(/^https:\/\//),
          })
          expect(h.connectionStatuses[0]!.status.message).toContain("agy")

          // failed -> needs_auth with state.message
          yield* fakeStatus.report({ type: "failed", message: "login check exploded" })
          yield* eventually(() => h.connectionStatuses.length === 2)
          expect(h.connectionStatuses[1]!.status).toEqual({
            status: "needs_auth",
            message: "login check exploded",
          })

          // checking -> skipped (does not push a new connection status)
          yield* fakeStatus.report({ type: "checking" })
          yield* Effect.sleep("40 millis")
          expect(h.connectionStatuses.length).toBe(2)

          // ready -> clears problem status with undefined
          yield* fakeStatus.report({ type: "ready", probe: { models: [model("m")] } })
          yield* eventually(() => h.connectionStatuses.length === 3)
          expect(h.connectionStatuses[2]!.status).toBeUndefined()

          // credential.switched for another integration is ignored
          yield* Effect.promise(() =>
            h.pushEvent({ type: "credential.switched", data: { integrationID: "anthropic" } }),
          )
          yield* Effect.sleep("40 millis")
          expect(fakeStatus.refreshCalls()).toBe(0)

          // credential.switched for antigravity-acp triggers refresh
          yield* Effect.promise(() =>
            h.pushEvent({ type: "credential.switched", data: { integrationID: ACP_PROVIDER_ID } }),
          )
          yield* eventually(() => fakeStatus.refreshCalls() === 1)
        }),
      ),
    )
  })

  test("does not call connection.status when no connection is active and tolerates absent integration entry", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fakeStatus = yield* makeFakeStatus()
          const h = makeFakeCtx()
          h.integrationItems.clear()

          yield* registerIntegration(h.ctx, fakeStatus.service)
          expect(h.integrationMethods).toHaveLength(1)

          h.activeConnection.current = undefined
          yield* fakeStatus.report({ type: "missing", binary: "agy" })
          yield* Effect.sleep("40 millis")
          expect(h.connectionStatuses).toHaveLength(0)
        }),
      ),
    )
  })
})

describe("probeAcp", () => {
  function fakeProcess(overrides: Record<string, any> = {}) {
    const calls: Array<{ method: string; args: any[] }> = []
    const sessionResult =
      overrides.sessionResult ?? {
        sessionId: "sess-probe-1",
        models: {
          availableModels: [
            { modelId: "gemini-probe", name: "Gemini Probe" },
            { modelId: "gemini-probe-low", name: "Gemini Probe Low" },
            { modelId: "gemini-probe-high", name: "Gemini Probe High" },
          ],
        },
      }
    const proc = {
      initialize: async () => {
        calls.push({ method: "initialize", args: [] })
        return { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.25" } }
      },
      authenticate: async (params?: any) => {
        calls.push({ method: "authenticate", args: [params] })
        return {}
      },
      newSession: async (params: any) => {
        calls.push({ method: "newSession", args: [params] })
        return sessionResult
      },
      closeSession: async (sessionId: string) => {
        calls.push({ method: "closeSession", args: [sessionId] })
        return {}
      },
      dispose: async () => {
        calls.push({ method: "dispose", args: [] })
      },
      ...overrides,
    }
    return { proc: proc as unknown as AcpProcess, calls }
  }

  test("4a. returns live catalog models on success and runs initialize -> authenticate -> newSession -> close -> dispose", async () => {
    const { proc, calls } = fakeProcess()
    let receivedOpts: AcpProcessOptions | undefined
    const settings = resolveAcpConnectionSettings({
      binaryPath: process.execPath, // existing executable so binary check passes
      includeDefaultCustomizations: true,
      authMethod: "oauth-personal",
    })

    const result = await probeAcp({
      cwd: "/work/project",
      settings,
      createProc: (opts) => {
        receivedOpts = opts
        return proc
      },
    })

    expect(result.models).toEqual(buildModelCatalog({
      models: {
        availableModels: [
          { modelId: "gemini-probe", name: "Gemini Probe" },
          { modelId: "gemini-probe-low", name: "Gemini Probe Low" },
          { modelId: "gemini-probe-high", name: "Gemini Probe High" },
        ],
      },
    }))
    expect(result.models.length).toBeGreaterThan(0)
    expect(result.version).toBe("1.5.25")

    expect(calls.map((c) => c.method)).toEqual([
      "initialize",
      "authenticate",
      "newSession",
      "closeSession",
      "dispose",
    ])
    expect(calls[2]!.args[0]).toEqual({ cwd: "/work/project", mcpServers: [] })
    expect(calls[3]!.args[0]).toBe("sess-probe-1")
    expect(receivedOpts?.cwd).toBe("/work/project")
    expect(receivedOpts?.dangerouslySkipPermissions).toBe(false)
    expect(receivedOpts?.includeDefaultCustomizations).toBe(true)
  })

  test("probeAcp falls back to FALLBACK_MODELS when session advertises no live catalog", async () => {
    const { proc, calls } = fakeProcess({ sessionResult: { sessionId: "sess-empty" } })
    const settings = resolveAcpConnectionSettings({ binaryPath: process.execPath })
    const result = await probeAcp({
      cwd: "/work",
      settings,
      createProc: () => proc,
    })
    expect(result.models).toEqual(FALLBACK_MODELS)
    expect(calls.map((c) => c.method)).toEqual([
      "initialize",
      "authenticate",
      "newSession",
      "closeSession",
      "dispose",
    ])
  })

  test("4b. throws AgyNotFoundError when binary is missing", async () => {
    let created = false
    const missingPath = `/nonexistent-agc-test-dir-${Date.now()}/agy-missing`
    const settings = resolveAcpConnectionSettings({ binaryPath: missingPath })
    await expect(
      probeAcp({
        cwd: "/work",
        settings,
        createProc: () => {
          created = true
          return fakeProcess().proc
        },
      }),
    ).rejects.toBeInstanceOf(AgyNotFoundError)
    expect(created).toBe(false)
  })

  test("probeAcp propagates AgyNotFoundError from process startup and disposes process on failure", async () => {
    const { proc, calls } = fakeProcess({
      initialize: async () => {
        calls.push({ method: "initialize", args: [] })
        throw new AgyNotFoundError("agy")
      },
    })
    const settings = resolveAcpConnectionSettings({ binaryPath: process.execPath })
    await expect(
      probeAcp({ cwd: "/work", settings, createProc: () => proc }),
    ).rejects.toBeInstanceOf(AgyNotFoundError)
    expect(calls.map((c) => c.method)).toContain("dispose")
  })

  test("probeAcp throws generic Error (not AgyNotFoundError) for non-missing failures and still disposes", async () => {
    const { proc, calls } = fakeProcess({
      newSession: async () => {
        throw new Error("authentication required")
      },
    })
    const settings = resolveAcpConnectionSettings({ binaryPath: process.execPath })
    await expect(probeAcp({ cwd: "/work", settings, createProc: () => proc })).rejects.toThrow(
      "authentication required",
    )
    expect(calls.map((c) => c.method)).toContain("dispose")
  })
})

describe("makeAcpStatus", () => {
  test("transitions checking -> missing / failed / ready and emits ready states on updates", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const settings = resolveAcpConnectionSettings({ binaryPath: "/custom/agy" })
          let impl: () => Promise<AcpProbeResult> = () =>
            Promise.reject(new AgyNotFoundError("agy"))
          const service = yield* makeAcpStatus({
            cwd: "/work",
            getSettings: () => Effect.succeed(settings),
            probe: () => impl(),
          })

          const initial = yield* SubscriptionRef.get(service.state)
          expect(initial).toEqual({ type: "checking" })

          const s1 = yield* service.refresh()
          expect(s1).toEqual({ type: "missing", binary: "/custom/agy" })
          expect(yield* SubscriptionRef.get(service.state)).toEqual(s1)

          impl = () => Promise.reject(new Error("probe blew up"))
          const s2 = yield* service.refresh()
          expect(s2).toEqual({ type: "failed", message: "probe blew up" })

          // Direct report is also supported
          yield* service.report({ type: "checking" })
          expect(yield* SubscriptionRef.get(service.state)).toEqual({ type: "checking" })

          const probeResult: AcpProbeResult = { models: [model("ready-m")] }
          impl = () => Promise.resolve(probeResult)
          const s3 = yield* service.refresh()
          expect(s3).toEqual({ type: "ready", probe: probeResult })

          // Updates stream only carries ready states (the single ready emission above buffered in queue)
          const updates = yield* service.updates.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.timeout("2 seconds"),
          )
          expect(Array.from(updates)).toEqual([s3])
        }),
      ),
    )
  })

  test("serializes concurrent refresh calls with Semaphore(1)", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const settings = resolveAcpConnectionSettings()
          let active = 0
          let maxActive = 0
          let calls = 0
          const service = yield* makeAcpStatus({
            cwd: "/work",
            getSettings: () => Effect.succeed(settings),
            probe: async () => {
              calls++
              active++
              maxActive = Math.max(maxActive, active)
              await new Promise((r) => setTimeout(r, 25))
              active--
              return { models: [model("m")] }
            },
          })

          const results = yield* Effect.all([service.refresh(), service.refresh()], {
            concurrency: "unbounded",
          })
          expect(calls).toBe(2)
          expect(maxActive).toBe(1)
          expect(results[0]!.type).toBe("ready")
          expect(results[1]!.type).toBe("ready")
        }),
      ),
    )
  })

  test("classifies AgyNotFoundError named errors as missing and custom probe default is probeAcp", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const settings = resolveAcpConnectionSettings({ binaryPath: "/bin/custom-agy" })
          const namedErr = new Error("not found")
          namedErr.name = "AgyNotFoundError"
          const service = yield* makeAcpStatus({
            cwd: "/work",
            getSettings: () => Effect.succeed(settings),
            probe: () => Promise.reject(namedErr),
          })
          const s = yield* service.refresh()
          expect(s).toEqual({ type: "missing", binary: "/bin/custom-agy" })
        }),
      ),
    )
  })
})
