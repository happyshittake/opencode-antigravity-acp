import { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, type Scope, Stream } from "effect"
import type { AcpProcess, AcpProcessOptions } from "./acp/client.js"
import {
  type AcpSessionManager,
  type SessionAttachInput,
  createSessionRegistry,
} from "./acp/sessions.js"
import { makeAcpStatus } from "./acp/status.js"
import { registerAisdk } from "./aisdk.js"
import { registerInstructions } from "./instructions.js"
import { registerIntegration } from "./integration.js"
import {
  ACP_PROVIDER_ID,
  getProviderSettings,
  mergeCatalogModels,
  registerProvider,
} from "./provider.js"
import { AcpRpc } from "./rpc.js"
import { registerSessionHooks } from "./session-hooks.js"

// Module-level registry so hot reloads within the handover window adopt live `agy acp` processes.
export const defaultRegistry = createSessionRegistry()

export interface SessionRegistryLike {
  readonly attach: (input: SessionAttachInput) => Effect.Effect<AcpSessionManager, never, Scope.Scope>
  readonly close?: () => Effect.Effect<void>
}

export interface MakePluginOptions {
  readonly registry?: SessionRegistryLike
  readonly createProc?: (opts: AcpProcessOptions) => AcpProcess
  readonly handoverMs?: number
  readonly idleMs?: number
}

export function makePlugin(options?: MakePluginOptions) {
  return Plugin.define({
    id: ACP_PROVIDER_ID,
    effect: (ctx) =>
      Effect.gen(function* () {
        const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
        const status = yield* makeAcpStatus({
          cwd: ctx.location.directory,
          getSettings: () => getProviderSettings(ctx),
        })
        const { getModels } = yield* registerProvider(ctx, status, bridgeGeneration)
        yield* registerIntegration(ctx, status)

        const registry = options?.registry ?? defaultRegistry
        const sessions = yield* registry.attach({
          ctx,
          status,
          getModels,
          directory: ctx.location.directory,
          ...(options?.createProc ? { createProc: options.createProc } : {}),
          ...(options?.handoverMs !== undefined ? { handoverMs: options.handoverMs } : {}),
          ...(options?.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
        })

        yield* registerInstructions(ctx)
        yield* registerSessionHooks(ctx)
        yield* registerAisdk(ctx, sessions)

        yield* ctx.session.hook("experimental.idle", (event) =>
          Effect.gen(function* () {
            if (event.background.length > 0) return
            if (!sessions.hasSession(event.sessionID)) return
            const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
            if (Option.isSome(session) && session.value.parentID) {
              yield* sessions.retire(event.sessionID)
            }
          }).pipe(Effect.catchCause(() => Effect.void)),
        )

        // Lifecycle: interrupt user-cancels, arm idle retirement on completion/failure, dispose on delete.
        yield* ctx.event
          .subscribe({
            types: [
              "session.execution.succeeded",
              "session.execution.failed",
              "session.execution.interrupted",
              "session.deleted",
            ],
          })
          .pipe(
            Stream.runForEach((evt) => {
              const sid = (evt as any)?.data?.sessionID
              if (typeof sid !== "string" || sid.length === 0) return Effect.void
              if (evt.type === "session.deleted") return sessions.remove(sid)
              if (evt.type === "session.execution.interrupted") return sessions.cancelTurn(sid)
              return sessions.idle(sid)
            }),
            Effect.catch(() => Effect.void),
            Effect.forkScoped({ startImmediately: true }),
          )

        yield* ctx.rpc.register(AcpRpc, {
          getState: (input) =>
            Effect.sync(() => sessions.getState(String((input as any).sessionID))),
          setMode: (input) =>
            Effect.promise(() =>
              sessions.setMode(String((input as any).sessionID), (input as any).mode),
            ).pipe(Effect.orDie),
          resetSession: (input) =>
            Effect.promise(() => sessions.resetSession(String((input as any).sessionID))).pipe(
              Effect.orDie,
            ),
          reloadModels: () =>
            Effect.gen(function* () {
              const refreshed = yield* status.refresh()
              yield* ctx.provider.reload()
              // currentModels updates asynchronously from status.updates on a background fiber;
              // merge the fresh probe result directly so modelCount is not stale.
              const models =
                refreshed.type === "ready"
                  ? mergeCatalogModels(refreshed.probe.models, getModels())
                  : getModels()
              return { modelCount: models.length }
            }).pipe(Effect.orDie),
        })
      }).pipe(Effect.orDie),
  })
}

export default makePlugin()
