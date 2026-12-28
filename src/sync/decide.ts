import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { groups as fingerprintGroups } from "./fingerprint.js"
import type { SessionRecord } from "./record.js"

export type SyncDecision = {
  readonly kind: "fresh" | "continue" | "catch-up" | "changed"
  readonly start: number
}

export function decideSync(prompt: LanguageModelV3Prompt, record?: SessionRecord): SyncDecision {
  const saved = record?.history ?? []
  const groups = fingerprintGroups(prompt, record?.interrupted ? saved : undefined)
  if (saved.length === 0) return { kind: "fresh", start: 0 }

  let matched = 0
  while (matched < saved.length && matched < groups.length) {
    if (saved[matched]!.hash !== groups[matched]!.hash) break
    matched++
  }
  if (matched === 0) return { kind: "fresh", start: 0 }
  if (matched < saved.length) return { kind: "changed", start: 0 }

  // ACP owns the interrupted reply server-side; OpenCode's partial text copy must not be replayed.
  while (record?.interrupted && groups[matched]?.role === "assistant") {
    const group = groups[matched]!
    const hasToolCall = prompt
      .slice(group.start, group.end)
      .some((m) => m.role === "assistant" && m.content.some((p) => p.type === "tool-call"))
    if (hasToolCall) return { kind: "changed", start: 0 }
    matched++
  }

  const start = groups[matched]?.start ?? prompt.length
  if (record?.interrupted && start === prompt.length) return { kind: "changed", start: 0 }

  const missed = groups.slice(matched)
  const kind = missed.some((group) => group.role !== "user") ? "catch-up" : "continue"
  return { kind, start }
}
