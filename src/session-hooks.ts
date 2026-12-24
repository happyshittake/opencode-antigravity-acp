import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Scope } from "effect"
import { sanitizeForAcpModel, sanitizeForNonAcpModel } from "./history-sanitizer.js"
import { ACP_PROVIDER_ID } from "./provider.js"

export const FORK_SOURCE_HEADER = "x-opencode-fork-source"

function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  let hasNonTextUserPart = false
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const text = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
    if (text) return text.length > 60 ? `${text.slice(0, 57)}...` : text
    if (msg.content.some((p: any) => p?.type !== "text")) hasNonTextUserPart = true
  }
  // An image- or file-only first message still gets a local title instead of an ACP turn.
  return hasNonTextUserPart ? "Attachment" : undefined
}

function flagToolResultError(part: any): any {
  if (!part || typeof part !== "object" || part.type !== "tool-result") return part
  const res = part.result ?? part.output
  const isError =
    res?.type === "error" ||
    res?.type === "error-text" ||
    res?.type === "error-json" ||
    res?.type === "execution-denied" ||
    part.isError === true

  const existingMeta =
    part.providerMetadata?.[ACP_PROVIDER_ID] ??
    part.native?.[ACP_PROVIDER_ID] ??
    part.providerOptions?.[ACP_PROVIDER_ID] ??
    {}
  const alreadyFlagged = Boolean(existingMeta.toolError || existingMeta.toolAborted)
  if (!isError && !alreadyFlagged) return part

  const toolAborted = Boolean(
    res?.value?.error?.type === "aborted" ||
      res?.error?.type === "aborted" ||
      part.native?.[ACP_PROVIDER_ID]?.toolAborted ||
      part.providerMetadata?.[ACP_PROVIDER_ID]?.toolAborted ||
      part.providerOptions?.[ACP_PROVIDER_ID]?.toolAborted ||
      existingMeta.toolAborted,
  )
  const flags = { ...existingMeta, toolError: true, toolAborted }
  const next: any = {
    ...part,
    providerMetadata: { ...(part.providerMetadata ?? {}), [ACP_PROVIDER_ID]: flags },
    native: { ...(part.native ?? {}), [ACP_PROVIDER_ID]: flags },
  }
  if (part.providerOptions) {
    next.providerOptions = { ...part.providerOptions, [ACP_PROVIDER_ID]: flags }
  }
  return next
}

export function registerSessionHooks(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.session.hook(
      "model.request",
      (event) =>
        Effect.gen(function* () {
          event.headers["x-opencode-session-id"] = String(event.sessionID)
          event.headers["x-opencode-request-kind"] = event.kind
          event.headers["x-opencode-agent"] = String(event.agent)
          event.headers["x-opencode-variant"] = event.model.variant ? String(event.model.variant) : ""
          if (event.kind === "primary") {
            const session = yield* ctx.session
              .get({ sessionID: event.sessionID })
              .pipe(Effect.catch(() => Effect.succeed(undefined)))
            if (session?.fork?.sessionID) {
              event.headers[FORK_SOURCE_HEADER] = String(session.fork.sessionID)
            }
          }
        }),
      { providerID: ACP_PROVIDER_ID },
    )

    yield* ctx.session.hook(
      "retry",
      (event) =>
        Effect.sync(() => {
          event.decision = { retry: false }
        }),
      { providerID: ACP_PROVIDER_ID },
    )

    // Unscoped: non-ACP models also need cross-model sanitization when switching away from ACP.
    // Never touch event.system or event.tools here (instructions & full tool catalog are preserved).
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        if (event.model.providerID === ACP_PROVIDER_ID) {
          sanitizeForAcpModel(event.messages as any[])
          event.messages = event.messages.map((message) => {
            if (message.role !== "tool" && message.role !== "assistant") return message
            const content = message.content.map((part) => flagToolResultError(part))
            return { ...message, content }
          })
          return
        }
        sanitizeForNonAcpModel(event.messages as any[])
      }),
    )

    const sanitizeAuxiliary = (input: {
      readonly model: { readonly providerID: string }
      messages: unknown[]
    }) =>
      Effect.sync(() => {
        if (input.model.providerID === ACP_PROVIDER_ID) {
          sanitizeForAcpModel(input.messages as any[])
        } else {
          sanitizeForNonAcpModel(input.messages as any[])
        }
      })
    yield* ctx.session.hook("compaction", sanitizeAuxiliary)
    yield* ctx.session.hook("generate", sanitizeAuxiliary)
    yield* ctx.session.hook("title", sanitizeAuxiliary)

    // Local heuristic title: never burn an ACP turn just to title a thread.
    yield* ctx.session.hook(
      "title",
      (event) =>
        Effect.sync(() => {
          if (event.result !== undefined) return
          const derived = summarizeTitleFromMessages(event.messages as any[])
          if (derived) event.result = derived
        }),
      { providerID: ACP_PROVIDER_ID },
    )
  })
}
