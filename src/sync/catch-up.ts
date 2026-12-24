import type {
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"
import type { AcpContentBlock } from "../acp/client.js"
import { groups } from "./fingerprint.js"

const DEFAULT_MAX_CATCH_UP_CHARS = 24_000

const CHECKPOINT_HEADER =
  "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.\n"
const CHECKPOINT_FOOTER = "\n</conversation-checkpoint>"

// Pure helpers mirrored from src/history-sanitizer.ts so paths/URLs never become image bytes.
const KNOWN_PATH_PREFIXES = [
  "/tmp/",
  "/var/",
  "/home/",
  "/Users/",
  "/etc/",
  "/usr/",
  "/opt/",
  "./",
  "../",
  "~/",
] as const

function isInlineBase64(data: string): boolean {
  if (data.length < 32 || data.length % 4 !== 0) return false
  if (/\s/.test(data)) return false
  if (data.includes("://")) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) return false
  if (data.includes("\\")) return false
  for (const prefix of KNOWN_PATH_PREFIXES) {
    if (data.startsWith(prefix)) return false
  }
  if (data.startsWith("/") && !data.startsWith("/9j/")) {
    const rest = data.slice(1)
    if (rest.includes("/")) {
      const segments = data.split("/").filter(Boolean)
      if (
        segments.length >= 2 &&
        segments.every((seg) => /^[A-Za-z0-9_.\-]+$/.test(seg)) &&
        !/[+=]/.test(data)
      ) {
        return false
      }
    }
  }
  return /^[A-Za-z0-9+/]*={0,2}$/.test(data)
}

function fileDataToBase64(data: Uint8Array | string | URL): string | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64")
  }
  if (typeof data === "string") {
    if (data.startsWith("data:")) {
      const match = /^data:[^,]*;base64,(.*)$/s.exec(data)
      if (!match) return undefined
      const payload = match[1]
      if (!payload || payload.length === 0) return undefined
      if (/\s/.test(payload)) return undefined
      if (payload.length % 4 !== 0) return undefined
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined
      return payload
    }
    if (isInlineBase64(data)) return data
    return undefined
  }
  return undefined
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen)}\n... [truncated ${text.length - maxLen} chars]`
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  try {
    return truncateText(typeof value === "string" ? value : JSON.stringify(value) ?? String(value), maxLen)
  } catch {
    return truncateText(String(value), maxLen)
  }
}

function formatToolResultOutput(output: LanguageModelV3ToolResultOutput): { text: string; isError: boolean } {
  switch (output.type) {
    case "text":
      return { text: output.value, isError: false }
    case "json":
      return { text: JSON.stringify(output.value), isError: false }
    case "error-text":
      return { text: output.value, isError: true }
    case "error-json":
      return { text: JSON.stringify(output.value), isError: true }
    case "execution-denied":
      return {
        text: output.reason ? `Tool execution denied: ${output.reason}` : "Tool execution denied",
        isError: true,
      }
    case "content": {
      const text = output.value
        .map((c) => {
          if (c.type === "text") return c.text
          if (c.type === "file-data" || c.type === "image-data") {
            const fname = "filename" in c ? c.filename : undefined
            return `[Attachment ${c.mediaType}${fname ? `: ${fname}` : ""}]`
          }
          if (c.type === "file-url" || c.type === "image-url") {
            return `[Attachment URL: ${c.url}]`
          }
          return "[Attachment]"
        })
        .join("\n")
      return { text, isError: false }
    }
    default:
      return { text: stringifyCompact(output), isError: false }
  }
}

function formatHistoricalMessage(message: LanguageModelV3Message): string {
  if (message.role === "system") return ""
  const chunks: string[] = []
  for (const part of message.content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text") {
      if (part.text.trim()) chunks.push(part.text)
    } else if (part.type === "file") {
      chunks.push(`[file ${part.mediaType}${part.filename ? ` ${part.filename}` : ""}]`)
    } else if (part.type === "tool-call") {
      chunks.push(`[tool-call ${part.toolName}(${stringifyCompact(part.input, 800)})]`)
    } else if (part.type === "tool-result") {
      const formatted = formatToolResultOutput(part.output)
      chunks.push(
        `[tool-result ${part.toolName}${formatted.isError ? " ERROR" : ""}: ${truncateText(formatted.text, 2000)}]`,
      )
    }
  }
  if (chunks.length === 0) return ""
  return `[${message.role.toUpperCase()}]: ${chunks.join("\n")}`
}

export function buildPromptBlocksFromSlice(
  prompt: LanguageModelV3Prompt,
  start: number,
  options?: { readonly maxCatchUpChars?: number },
): AcpContentBlock[] {
  const slice = prompt.slice(start)
  const lastUserGroup = groups(slice).findLast((group) => group.role === "user")
  const splitIndex = lastUserGroup ? lastUserGroup.start : slice.length

  const priorLines = slice
    .slice(0, splitIndex)
    .map(formatHistoricalMessage)
    .filter((line) => line.length > 0)
  const trailingMessages = lastUserGroup ? slice.slice(splitIndex) : []

  const maxChars = Math.max(0, options?.maxCatchUpChars ?? DEFAULT_MAX_CATCH_UP_CHARS)
  const wrap = (lines: readonly string[]) => `${CHECKPOINT_HEADER}${lines.join("\n\n")}${CHECKPOINT_FOOTER}`

  const kept = [...priorLines]
  while (kept.length > 1 && wrap(kept).length > maxChars) kept.shift()

  let checkpointText = kept.length > 0 ? wrap(kept) : ""
  const overhead = CHECKPOINT_HEADER.length + CHECKPOINT_FOOTER.length
  if (checkpointText && checkpointText.length > maxChars && maxChars >= overhead) {
    checkpointText = wrap([kept[kept.length - 1]!.slice(-(maxChars - overhead))])
  }

  const blocks: AcpContentBlock[] = []
  if (checkpointText) blocks.push({ type: "text", text: checkpointText })

  for (const message of trailingMessages) {
    if (message.role !== "user") continue
    for (const part of message.content) {
      if (part.type === "text") {
        if (part.text.length > 0) {
          blocks.push({ type: "text", text: part.text })
        }
      } else if (part.type === "file") {
        const b64 = fileDataToBase64(part.data)
        if (part.mediaType.startsWith("image/") && b64) {
          blocks.push({ type: "image", data: b64, mimeType: part.mediaType })
        } else {
          blocks.push({
            type: "text",
            text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]`,
          })
        }
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}
