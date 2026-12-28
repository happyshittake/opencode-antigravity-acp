import type { Connection, Plugin } from "@opencode/plugin/effect"
import { Effect, Stream, SubscriptionRef, type Scope } from "effect"
import type { AcpStatusService, AcpStatusState } from "./acp/status.js"
import { ACP_PROVIDER_ID } from "./provider.js"

export const INTEGRATION_METHOD_ID = "antigravity-login"

function toConnectionStatus(state: AcpStatusState): Connection.Status | undefined {
  if (state.type === "missing") {
    return {
      status: "needs_auth",
      message: "Antigravity CLI (`agy`) is not installed. Install it, then run `agy login` or `/connect`.",
      url: "https://antigravity.google/docs/cli/reference",
    }
  }
  if (state.type === "failed") {
    return { status: "needs_auth", message: state.message }
  }
  return undefined
}

export function registerIntegration(
  ctx: Plugin.Context,
  status: AcpStatusService,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.integration.transform((editor) => {
      if (typeof editor.get === "function" && editor.get(ACP_PROVIDER_ID)) {
        editor.update(ACP_PROVIDER_ID, (integration) => {
          integration.name = "Antigravity (ACP)"
        })
      }
      editor.method.update({
        integrationID: ACP_PROVIDER_ID,
        method: {
          id: INTEGRATION_METHOD_ID,
          type: "external",
          label: "Sign in with Antigravity CLI (agy)",
        },
      })
    })

    yield* SubscriptionRef.changes(status.state).pipe(
      Stream.runForEach((state) =>
        Effect.gen(function* () {
          if (state.type === "checking") return
          const connection = yield* Effect.suspend(() =>
            ctx.integration.connection.active(ACP_PROVIDER_ID),
          ).pipe(
            Effect.catch(() => Effect.succeed(undefined)),
            Effect.catchCause(() => Effect.succeed(undefined)),
          )
          if (!connection) return
          yield* Effect.suspend(() =>
            ctx.integration.connection.status({
              integrationID: ACP_PROVIDER_ID,
              connection,
              status: toConnectionStatus(state),
            }),
          ).pipe(
            Effect.catch(() => Effect.void),
            Effect.catchCause(() => Effect.void),
          )
        }),
      ),
      Effect.catch(() => Effect.void),
      Effect.catchCause(() => Effect.void),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.event
      .subscribe({ types: ["credential.switched"] })
      .pipe(
        Stream.runForEach((evt) => {
          if (evt?.data?.integrationID !== ACP_PROVIDER_ID) return Effect.void
          return status.refresh().pipe(
            Effect.asVoid,
            Effect.catch(() => Effect.void),
            Effect.catchCause(() => Effect.void),
          )
        }),
        Effect.catch(() => Effect.void),
        Effect.catchCause(() => Effect.void),
        Effect.forkScoped({ startImmediately: true }),
      )
  })
}
