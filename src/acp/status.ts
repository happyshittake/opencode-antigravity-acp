import { Effect, Queue, Semaphore, Stream, SubscriptionRef } from "effect"
import { AgyNotFoundError, resolveAgyBinary } from "./client.js"
import { resolveAcpConnectionSettings, type AcpConnectionSettings } from "./options.js"
import { probeAcp, type AcpProbeResult } from "./probe.js"

export type AcpStatusState =
  | { readonly type: "checking" }
  | { readonly type: "missing"; readonly binary: string }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "ready"; readonly probe: AcpProbeResult; readonly fromChat?: boolean }

export interface AcpStatusService {
  readonly state: SubscriptionRef.SubscriptionRef<AcpStatusState>
  readonly updates: Stream.Stream<Extract<AcpStatusState, { readonly type: "ready" }>>
  readonly refresh: () => Effect.Effect<AcpStatusState>
  readonly report: (next: AcpStatusState) => Effect.Effect<void>
}

function failureState(err: unknown, binary: string): AcpStatusState {
  if (err instanceof AgyNotFoundError || (err as { name?: unknown } | null | undefined)?.name === "AgyNotFoundError") {
    return { type: "missing", binary }
  }
  return { type: "failed", message: err instanceof Error ? err.message : String(err) }
}

export function makeAcpStatus(input: {
  readonly cwd: string
  readonly getSettings: () => Effect.Effect<AcpConnectionSettings>
  readonly probe?: typeof probeAcp
}): Effect.Effect<AcpStatusService> {
  return Effect.gen(function* () {
    const state = yield* SubscriptionRef.make<AcpStatusState>({ type: "checking" })
    const queue = yield* Queue.unbounded<Extract<AcpStatusState, { type: "ready" }>>()
    const lock = yield* Semaphore.make(1)
    const runProbe = input.probe ?? probeAcp

    const report = (next: AcpStatusState): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* SubscriptionRef.set(state, next)
        if (next.type === "ready") {
          yield* Queue.offer(queue, next)
        }
      })

    const refresh = (): Effect.Effect<AcpStatusState> =>
      lock.withPermit(
        Effect.gen(function* () {
          const settings = yield* Effect.suspend(() => input.getSettings()).pipe(
            Effect.catch(() => Effect.succeed(resolveAcpConnectionSettings())),
          )
          const binary = settings.binaryPath || resolveAgyBinary()
          const next = yield* Effect.tryPromise({
            try: () => Promise.resolve().then(() => runProbe({ cwd: input.cwd, settings })),
            catch: (err) => err,
          }).pipe(
            Effect.map((probe): AcpStatusState => ({ type: "ready", probe })),
            Effect.catch((err) => Effect.succeed(failureState(err, binary))),
          )
          yield* report(next)
          return next
        }),
      )

    return {
      state,
      updates: Stream.fromQueue(queue),
      refresh,
      report,
    }
  })
}
