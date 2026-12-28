import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Scope } from "effect"
import type { AcpConnectionSettings } from "./acp/options.js"
import { resolveAcpConnectionSettings } from "./acp/options.js"
import type { AcpSessionManager } from "./acp/sessions.js"
import { AcpLanguageModel } from "./language-model.js"
import { ACP_PROVIDER_ID, getProviderSettings } from "./provider.js"

const CONNECTION_KEYS = [
  "binaryPath",
  "authMethod",
  "geminiDir",
  "appDataDir",
  "includeDefaultCustomizations",
  "mode",
] as const

function mergeModelOptions(
  base: AcpConnectionSettings,
  modelSettings: Record<string, unknown> | undefined,
  eventOptions: Record<string, unknown> | undefined,
): AcpConnectionSettings {
  const overrides: Record<string, unknown> = {}
  for (const source of [modelSettings, eventOptions]) {
    if (!source) continue
    for (const key of CONNECTION_KEYS) {
      if (source[key] !== undefined) overrides[key] = source[key]
    }
  }
  if (Object.keys(overrides).length === 0) return base
  return resolveAcpConnectionSettings({
    ...(base as unknown as Record<string, unknown>),
    ...overrides,
  })
}

export function registerAisdk(
  ctx: Plugin.Context,
  sessions: AcpSessionManager,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.aisdk.hook(
      "sdk",
      (evt) =>
        Effect.sync(() => {
          const modelSettings = (evt.model as { settings?: Record<string, unknown> }).settings
          evt.sdk = {
            languageModel: (modelID: string) =>
              new AcpLanguageModel(
                String(modelID),
                sessions,
                () =>
                  getProviderSettings(ctx).pipe(
                    Effect.map((base) => mergeModelOptions(base, modelSettings, evt.options)),
                  ),
              ),
          }
        }),
      { providerID: ACP_PROVIDER_ID },
    )

    yield* ctx.aisdk.hook(
      "language",
      (evt) =>
        Effect.sync(() => {
          const modelSettings = (evt.model as { settings?: Record<string, unknown> }).settings
          const modelId = String(evt.model.modelID ?? evt.model.id)
          evt.language = new AcpLanguageModel(modelId, sessions, () =>
            getProviderSettings(ctx).pipe(
              Effect.map((base) => mergeModelOptions(base, modelSettings, evt.options)),
            ),
          )
        }),
      { providerID: ACP_PROVIDER_ID },
    )
  })
}
