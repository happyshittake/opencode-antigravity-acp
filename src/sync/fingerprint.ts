import { createHash } from "node:crypto"
import type { LanguageModelV3Message, LanguageModelV3Prompt, LanguageModelV3ToolResultPart } from "@ai-sdk/provider"

export interface MessageGroup {
  readonly hash: string
  readonly role: "user" | "assistant" | "tool"
  readonly start: number
  readonly end: number
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>
    const fields: string[] = []
    for (const key of Object.keys(object).sort()) {
      if (object[key] !== undefined) fields.push(`${JSON.stringify(key)}:${canonical(object[key])}`)
    }
    return `{${fields.join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

function cleanToolOutput(output: LanguageModelV3ToolResultPart["output"]): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...output }
  delete copy.providerOptions
  if (copy.type === "content" && Array.isArray(copy.value)) {
    copy.value = copy.value.map((item) => {
      const entry: Record<string, unknown> = { ...(item as Record<string, unknown>) }
      delete entry.providerOptions
      return entry
    })
  }
  return copy
}

// OpenCode sends reasoning and provider options differently per target model, so they do not count.
function visible(message: Exclude<LanguageModelV3Message, { role: "system" }>): unknown[] {
  const parts: unknown[] = []
  let text = ""
  const flushText = () => {
    if (text) {
      parts.push({ type: "text", text })
      text = ""
    }
  }

  for (const part of message.content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "reasoning") continue
    if (part.type === "text") {
      text += part.text
      continue
    }
    if (part.type === "file") {
      flushText()
      const data =
        part.data instanceof URL
          ? part.data.href
          : typeof part.data === "string"
            ? part.data
            : Buffer.from(part.data).toString("base64")
      parts.push({ type: part.type, mediaType: part.mediaType, data })
      continue
    }
    if (part.type === "tool-call") {
      flushText()
      parts.push({ type: part.type, id: part.toolCallId, name: part.toolName, input: part.input })
      continue
    }
    if (part.type === "tool-result") {
      flushText()
      parts.push({ type: part.type, id: part.toolCallId, name: part.toolName, output: cleanToolOutput(part.output) })
    }
    // Unknown / non-visible parts (compaction, effort, tool-approval-response) are ignored safely.
  }
  flushText()
  return parts
}

// OpenCode lowers tool attachments into this separate user message.
export function isToolMedia(message: LanguageModelV3Message): boolean {
  return (
    message.role === "user" &&
    message.content.length > 1 &&
    message.content[0]?.type === "text" &&
    message.content[0].text === "Attached media from tool result:" &&
    message.content.slice(1).every((part) => part.type === "file")
  )
}

export function groups(
  prompt: LanguageModelV3Prompt,
  prefix: readonly { readonly hash: string }[] = [],
): MessageGroup[] {
  const result: MessageGroup[] = []
  let i = 0
  while (i < prompt.length) {
    const message = prompt[i]!
    const start = i
    i++
    if (message.role === "system") continue
    const parts = visible(message)
    if (parts.length === 0) continue

    const members = [hash(parts)]
    if (message.role === "user") {
      while (i < prompt.length) {
        // A submitted input remains a boundary even when a later user message arrives without a visible reply.
        const checkpoint = prefix[result.length]
        if (checkpoint && hash({ role: message.role, members: [...members].sort() }) === checkpoint.hash) break
        const next = prompt[i]!
        if (next.role !== "user") break
        const nextParts = visible(next)
        if (nextParts.length > 0) members.push(hash(nextParts))
        i++
      }
      members.sort()
    }
    if (message.role === "tool") {
      const next = prompt[i]
      if (next && next.role === "user" && isToolMedia(next)) {
        members.push(hash(visible(next)))
        i++
      }
    }
    result.push({ hash: hash({ role: message.role, members }), role: message.role, start, end: i })
  }
  return result
}
