import { Model, Provider, type Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Stream, SubscriptionRef, type Scope } from "effect"
import { FALLBACK_MODELS, type AcpDiscoveredModel } from "./acp/client.js"
import { resolveAcpConnectionSettings, type AcpConnectionSettings } from "./acp/options.js"
import type { AcpStatusService } from "./acp/status.js"

export const ACP_PROVIDER_ID = "antigravity-acp"
export const ACP_PACKAGE = "aisdk:antigravity-acp"

const CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v2"
const LEGACY_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000

type CatalogModel = AcpDiscoveredModel & { readonly hidden?: boolean }

export function getProviderSettings(ctx: Plugin.Context): Effect.Effect<AcpConnectionSettings> {
  return Effect.gen(function* () {
    const result = yield* ctx.provider
      .get({ providerID: Provider.ID.make(ACP_PROVIDER_ID) })
      .pipe(Effect.option)
    const raw = Option.isSome(result)
      ? ((result.value.data.settings ?? {}) as Record<string, unknown>)
      : {}
    return resolveAcpConnectionSettings(raw)
  }).pipe(Effect.catchCause(() => Effect.succeed(resolveAcpConnectionSettings())))
}

export function mergeCatalogModels(
  live: readonly AcpDiscoveredModel[],
  saved: readonly AcpDiscoveredModel[],
): Array<AcpDiscoveredModel & { readonly hidden?: boolean }> {
  const liveIds = new Set(live.map((m) => m.id))
  const result: CatalogModel[] = live.map((m) => {
    const { hidden: _hidden, ...rest } = m as CatalogModel
    return rest
  })
  for (const s of saved) {
    if (!liveIds.has(s.id)) {
      result.push({ ...s, hidden: true })
    }
  }
  return result
}

function isValidModelList(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw)) return false
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as { id?: unknown }).id === "string" &&
      typeof (item as { name?: unknown }).name === "string" &&
      typeof (item as { defaultAcpModelId?: unknown }).defaultAcpModelId === "string" &&
      Array.isArray((item as { variants?: unknown }).variants),
  )
}

function readStoredCatalog(raw: unknown): { models: CatalogModel[]; updatedAt: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const models = (raw as { models?: unknown }).models
  if (!isValidModelList(models)) return undefined
  const rawUpdatedAt = (raw as { updatedAt?: unknown }).updatedAt
  const updatedAt = typeof rawUpdatedAt === "number" ? rawUpdatedAt : Date.now()
  const normalized: CatalogModel[] = models.map((m) => ({
    ...m,
    family: m.family || m.id,
    ...((m as { hidden?: unknown }).hidden === true ? { hidden: true } : {}),
  }))
  return { models: normalized, updatedAt }
}

function catalogSignature(models: readonly CatalogModel[]): string {
  return JSON.stringify(
    models.map((m) => [
      m.id,
      m.name,
      m.family ?? m.id,
      m.defaultAcpModelId,
      m.variants,
      !!m.hidden,
    ]),
  )
}

function modelLimitsForModel(modelId: string): { readonly context: number; readonly output: number } {
  if (/^claude-/i.test(modelId)) return { context: 1_000_000, output: 128_000 }
  if (/^gpt-oss-/i.test(modelId)) return { context: 131_072, output: 131_072 }
  // Official Gemini API default synchronous output cap is 65,536 tokens.
  return { context: 1_048_576, output: 65_536 }
}

function buildModelEntries(models: readonly CatalogModel[], bridgeGeneration: string): Model.Info[] {
  const providerID = Provider.ID.make(ACP_PROVIDER_ID)
  return models.map((m) => ({
    id: Model.ID.make(m.id),
    modelID: Model.ID.make(m.id),
    providerID,
    type: "chat",
    family: Model.Family.make(m.family ?? m.id),
    name: m.name,
    package: ACP_PACKAGE,
    // Cache-bust OpenCode's LanguageModelV3 cache across plugin reloads (same key as legacy index.ts).
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({
      id: Model.VariantID.make(v.id),
      settings: { effort: v.thoughtLevel ?? v.id },
    })),
    time: { released: 0 },
    cost: [],
    status: m.hidden ? "deprecated" : "active",
    enabled: true,
    limit: modelLimitsForModel(m.id),
  }))
}

export function registerProvider(
  ctx: Plugin.Context,
  status: AcpStatusService,
  bridgeGeneration: string,
): Effect.Effect<{ readonly getModels: () => readonly AcpDiscoveredModel[] }, never, Scope.Scope> {
  return Effect.gen(function* () {
    const v2Raw = yield* Effect.suspend(() => ctx.storage.get(CATALOG_STORAGE_KEY)).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    )
    let stored = readStoredCatalog(v2Raw)
    if (!stored) {
      const v1Raw = yield* Effect.suspend(() => ctx.storage.get(LEGACY_CATALOG_STORAGE_KEY)).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      )
      stored = readStoredCatalog(v1Raw)
    }

    let currentModels: CatalogModel[] = stored?.models ?? []
    let updatedAt = stored?.updatedAt ?? 0
    let seededFromLive = false
    let seededFromFallback = false

    const initialState = yield* SubscriptionRef.get(status.state)
    if (initialState.type === "ready" && initialState.probe.models.length > 0) {
      currentModels = mergeCatalogModels(initialState.probe.models, currentModels)
      updatedAt = Date.now()
      seededFromLive = true
    }
    if (currentModels.length === 0) {
      currentModels = FALLBACK_MODELS.map((model) => ({ ...model }))
      updatedAt = 0
      seededFromFallback = true
    }

    yield* ctx.provider.transform((editor) => {
      if (editor.get(ACP_PROVIDER_ID)) {
        editor.remove(ACP_PROVIDER_ID)
      }
      editor.add({
        info: {
          id: Provider.ID.make(ACP_PROVIDER_ID),
          name: "Antigravity (ACP)",
          activation: "auto",
          package: ACP_PACKAGE,
        },
        models: buildModelEntries(currentModels, bridgeGeneration),
      })
    })

    yield* status.updates.pipe(
      Stream.runForEach((state) =>
        Effect.gen(function* () {
          // Fallback entries are a selectable placeholder, not previously discovered
          // models. The first non-empty live catalog replaces them instead of hiding them.
          if (seededFromFallback && state.probe.models.length === 0) return
          const next = seededFromFallback
            ? mergeCatalogModels(state.probe.models, [])
            : mergeCatalogModels(state.probe.models, currentModels)
          seededFromFallback = false
          const changed = catalogSignature(next) !== catalogSignature(currentModels)
          currentModels = next
          updatedAt = Date.now()
          if (!changed) return
          yield* Effect.suspend(() =>
            ctx.storage.set(CATALOG_STORAGE_KEY, {
              models: next.map((m) => ({ ...m })),
              updatedAt,
            }),
          ).pipe(
            Effect.catch(() => Effect.void),
            Effect.catchCause(() => Effect.void),
          )
          yield* Effect.suspend(() => ctx.provider.reload()).pipe(
            Effect.catch(() => Effect.void),
            Effect.catchCause(() => Effect.void),
          )
        }),
      ),
      Effect.catch(() => Effect.void),
      Effect.catchCause(() => Effect.void),
      Effect.forkScoped({ startImmediately: true }),
    )

    if (
      !seededFromLive &&
      (currentModels.length === 0 || Date.now() - updatedAt > CATALOG_TTL_MS)
    ) {
      const connected = yield* Effect.suspend(() =>
        ctx.integration.connection.active(ACP_PROVIDER_ID),
      ).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      if (connected) {
        yield* Effect.forkScoped(
          status.refresh().pipe(
            Effect.asVoid,
            Effect.catch(() => Effect.void),
            Effect.catchCause(() => Effect.void),
          ),
        )
      }
    }

    return { getModels: () => currentModels }
  })
}
