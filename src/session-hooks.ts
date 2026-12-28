import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Scope } from "effect"
import { sanitizeForAcpModel, sanitizeForNonAcpModel } from "./history-sanitizer.js"
import { ACP_PROVIDER_ID } from "./provider.js"

export const FORK_SOURCE_HEADER = "x-opencode-fork-source"

function cleanAndCapTitle(text: string): string | undefined {
  const cleaned = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`“”]+/, "")
    .replace(/[\s"'`“”.,;:]+$/, "")
    .trim()
  if (!cleaned) return undefined
  return cleaned.length > 60 ? `${cleaned.slice(0, 57).trimEnd()}...` : cleaned
}

function isTitleWrapperText(text: string): boolean {
  return (
    /<message[^>]*>[\s\S]*?<\/message>/i.test(text) ||
    /<conversation[\s>]/i.test(text) ||
    /Here is the (?:first message of the conversation|conversation so far)/i.test(text) ||
    /Reply with only (?:a different )?title\./i.test(text)
  )
}

function extractWrapperPromptText(raw: string): string | undefined {
  // OpenCode messagePrompt: `Here is the first message of the conversation:\n\n<message>\n...\n</message>\n\nReply with only the title.`
  const messageMatch = /<message[^>]*>\s*([\s\S]*?)\s*<\/message>/i.exec(raw)
  if (messageMatch) return cleanAndCapTitle(messageMatch[1])
  if (/<message[\s>]/i.test(raw)) return undefined

  // OpenCode conversationPrompt (`Here is the conversation so far:\n\n<conversation>...`) regeneration framing.
  if (/<conversation[\s>]/i.test(raw) || /Here is the conversation so far/i.test(raw)) {
    const convMatch = /<conversation[^>]*>([\s\S]*?)<\/conversation>/i.exec(raw)
    const body = convMatch ? convMatch[1]! : raw

    const userTag = /<user[^>]*>\s*([\s\S]*?)\s*<\/user>/i.exec(body)
    if (userTag) return cleanAndCapTitle(userTag[1])

    const origMatch =
      /Original request:[ \t]*(?:\n)?([\s\S]*?)(?:\n[ \t]*\n[ \t]*(?:Recent conversation:|User:|Assistant:|Current title:)|\s*$)/i.exec(
        body,
      )
    if (origMatch) {
      const cleaned = cleanAndCapTitle(origMatch[1])
      if (cleaned) return cleaned
    }

    const userLine = /^[ \t]*User:[ \t]*(.+)$/im.exec(body)
    if (userLine) {
      const cleaned = cleanAndCapTitle(userLine[1])
      if (cleaned) return cleaned
    }

    const firstLine = body
      .split("\n")
      .map((line) => line.trim())
      .find(
        (line) =>
          line.length > 0 &&
          !/^(?:assistant\s*:|current title\s*:|reply with only|here is\b|<\/?conversation\b|<\/?user\b|recent conversation\s*:)/i.test(
            line,
          ) &&
          line !== "Original request:",
      )
    return firstLine ? cleanAndCapTitle(firstLine) : undefined
  }

  // Other title framing (header/trailer matched, no usable tags): never return the wrapper itself.
  return undefined
}

function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  let hasNonTextUserPart = false
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const rawText = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
    if (isTitleWrapperText(rawText)) {
      // Empty/unparseable wrapper inner text leaves event.result unset for OpenCode to title.
      return extractWrapperPromptText(rawText)
    }
    const plain = cleanAndCapTitle(rawText)
    if (plain) return plain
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
