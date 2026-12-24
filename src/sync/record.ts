import type {
  LanguageModelV3Prompt,
  LanguageModelV3TextPart,
  LanguageModelV3ToolCallPart,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Schema } from "effect"
import { groups } from "./fingerprint.js"

export interface SessionCheckpoint {
  readonly hash: string
}

export interface SessionRecord {
  readonly acpSessionId: string
  readonly systemHash: string
  readonly toolsHash: string
  readonly history: readonly SessionCheckpoint[]
  readonly interrupted?: boolean
}

const recordKey = (sessionID: string): string => `antigravity-acp:session-record:v1:${sessionID}`
const legacyKey = (sessionID: string): string => `antigravity-acp:session:${sessionID}`

function isSessionRecord(value: unknown): value is SessionRecord {
  if (typeof value !== "object" || value === null) return false
  const record = value as { readonly acpSessionId?: unknown; readonly history?: unknown }
  return typeof record.acpSessionId === "string" && Array.isArray(record.history)
}

export function createSessionRecordStore(storage: Plugin.Context["storage"]): {
  get(sessionID: string): Promise<SessionRecord | undefined>
  set(sessionID: string, record: SessionRecord): Promise<void>
  remove(sessionID: string): Promise<void>
} {
  return {
    async get(sessionID: string): Promise<SessionRecord | undefined> {
      const primary = await Effect.runPromise(storage.get(recordKey(sessionID)))
      if (isSessionRecord(primary)) return primary

      const legacy = await Effect.runPromise(storage.get(legacyKey(sessionID)))
      if (typeof legacy === "string" && legacy.length > 0) {
        return { acpSessionId: legacy, systemHash: "", toolsHash: "", history: [] }
      }
      return undefined
    },

    async set(sessionID: string, record: SessionRecord): Promise<void> {
      const value: Record<string, Schema.Json> = {
        acpSessionId: record.acpSessionId,
        systemHash: record.systemHash,
        toolsHash: record.toolsHash,
        history: record.history.map((checkpoint) => ({ hash: checkpoint.hash })),
      }
      if (record.interrupted !== undefined) value.interrupted = record.interrupted
      await Effect.runPromise(storage.set(recordKey(sessionID), value))
    },

    async remove(sessionID: string): Promise<void> {
      await Effect.runPromise(storage.remove(recordKey(sessionID)))
      await Effect.runPromise(storage.remove(legacyKey(sessionID)))
    },
  }
}

export function buildCheckpoints(
  prompt: LanguageModelV3Prompt,
  reply: readonly (LanguageModelV3TextPart | LanguageModelV3ToolCallPart)[],
): SessionCheckpoint[] {
  const checkpoints = groups(prompt).map((group) => ({ hash: group.hash }))
  if (reply.length > 0) {
    const replyGroup = groups([{ role: "assistant", content: [...reply] }])[0]
    if (replyGroup) checkpoints.push({ hash: replyGroup.hash })
  }
  return checkpoints
}
