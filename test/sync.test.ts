import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Message, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Schema } from "effect"
import { groups, isToolMedia } from "../src/sync/fingerprint.js"
import { buildCheckpoints, createSessionRecordStore, type SessionRecord } from "../src/sync/record.js"
import { decideSync } from "../src/sync/decide.js"
import { buildPromptBlocksFromSlice } from "../src/sync/catch-up.js"

function user(text: string): LanguageModelV3Message {
  return { role: "user", content: [{ type: "text", text }] }
}

function assistant(text: string): LanguageModelV3Message {
  return { role: "assistant", content: [{ type: "text", text }] }
}

function makeRecord(historyPrompt: LanguageModelV3Prompt, extra?: Partial<SessionRecord>): SessionRecord {
  return {
    acpSessionId: "acp-session-1",
    systemHash: "sys-hash",
    toolsHash: "tools-hash",
    history: buildCheckpoints(historyPrompt, []),
    ...extra,
  }
}

function createMemoryStorage(initial?: Record<string, Schema.Json>) {
  const data = new Map<string, Schema.Json>(Object.entries(initial ?? {}))
  const storage: Plugin.Context["storage"] = {
    get: (key) => Effect.sync(() => data.get(key)),
    set: (key, value) =>
      Effect.sync(() => {
        data.set(key, value)
      }),
    remove: (key) =>
      Effect.sync(() => {
        data.delete(key)
      }),
    scan: (options) =>
      Effect.sync(() => ({
        entries: [...data.entries()]
          .filter(([key]) => key.startsWith(options.prefix))
          .map(([key, value]) => ({ key, value })),
      })),
  }
  return { storage, data }
}

// PNG magic header bytes (plenty of base64 chars once padded to >=32 chars)
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
  15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
])
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64")
const JPEG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 1, 0, 72, 0, 72, 0, 0, 1, 2, 3, 4, 5,
  6, 7, 8, 9, 10, 11, 12, 13,
]).toString("base64")

describe("fingerprint groups & isToolMedia", () => {
  test("ignores reasoning, effort/compaction parts, and providerOptions", () => {
    const a: LanguageModelV3Prompt = [
      { role: "system", content: "system prompt A", providerOptions: { openai: { x: 1 } } },
      {
        role: "user",
        content: [{ type: "text", text: "Hello", providerOptions: { anthropic: { cache: true } } }],
        providerOptions: { provider: { trace: "1" } },
      },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking one way" },
          { type: "text", text: "Hi " },
          { type: "reasoning", text: "more thinking" },
          { type: "text", text: "there" },
        ],
      },
    ]
    const b: LanguageModelV3Prompt = [
      { role: "system", content: "system prompt B" },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "completely different reasoning" },
          { type: "text", text: "Hi there", providerOptions: { google: { thought: true } } },
        ],
      },
    ]
    const extraNonVisible = [
      { role: "user", content: [
        { type: "effort", level: "high" },
        { type: "compaction", text: "summary" },
        { type: "text", text: "Hello" },
        { type: "unknown-future-part", foo: 42 },
      ] },
      a[2]!,
    ] as unknown as LanguageModelV3Prompt

    const ga = groups(a)
    const gb = groups(b)
    const gc = groups(extraNonVisible)

    expect(ga).toHaveLength(2)
    expect(gb.map((g) => g.hash)).toEqual(ga.map((g) => g.hash))
    expect(gc.map((g) => g.hash)).toEqual(ga.map((g) => g.hash))
    // Reasoning-only assistant message produces no visible group.
    expect(groups([assistant("ok"), { role: "assistant", content: [{ type: "reasoning", text: "r" }] }])).toHaveLength(1)
  })

  test("merges consecutive text parts like upstream", () => {
    const split: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "foo" }, { type: "text", text: "bar" }] },
    ]
    const joined: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "foobar" }] }]
    expect(groups(split)[0]?.hash).toBe(groups(joined)[0]?.hash)
  })

  test("skips system messages without breaking original prompt slice indices", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "sys0" },
      user("first"),
      { role: "system", content: "late system instruction" },
      assistant("reply"),
      { role: "system", content: "sys4" },
      user("second"),
    ]
    const g = groups(prompt)
    expect(g.map((x) => x.role)).toEqual(["user", "assistant", "user"])
    expect(g[0]).toMatchObject({ start: 1, end: 2 })
    expect(g[1]).toMatchObject({ start: 3, end: 4 })
    expect(g[2]).toMatchObject({ start: 5, end: 6 })
    for (const group of g) {
      expect(prompt.slice(group.start, group.end).every((m) => m.role === group.role)).toBe(true)
    }
  })

  test("collapses consecutive user messages unless separated by prefix checkpoints", () => {
    const p1: LanguageModelV3Prompt = [user("first question")]
    const prefix = buildCheckpoints(p1, [])
    const p2: LanguageModelV3Prompt = [user("first question"), user("follow-up before reply")]

    const withoutPrefix = groups(p2)
    expect(withoutPrefix).toHaveLength(1)
    expect(withoutPrefix[0]).toMatchObject({ role: "user", start: 0, end: 2 })

    const withPrefix = groups(p2, prefix)
    expect(withPrefix).toHaveLength(2)
    expect(withPrefix[0]).toMatchObject({ role: "user", start: 0, end: 1, hash: prefix[0]!.hash })
    expect(withPrefix[1]).toMatchObject({ role: "user", start: 1, end: 2 })

    // Reordered parts within a collapsed group still match the same saved group hash.
    const combinedFirst = buildCheckpoints([user("a"), user("b")], [])
    expect(groups([user("b"), user("a")], combinedFirst)[0]?.hash).toBe(combinedFirst[0]!.hash)
  })

  test("canonicalizes tool calls and tool results (sorted keys, no providerOptions)", () => {
    const p1: LanguageModelV3Prompt = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "t1", toolName: "read", input: { b: 2, a: 1 }, providerOptions: { p: { v: 1 } } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "read",
            output: {
              type: "content",
              value: [{ type: "text", text: "file body", providerOptions: { item: { v: 1 } } }],
            },
          },
          {
            type: "tool-result",
            toolCallId: "t2",
            toolName: "read",
            output: { type: "text", value: "second output", providerOptions: { out: { flag: true } } },
          },
        ],
      },
    ]
    const p2: LanguageModelV3Prompt = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "t1", toolName: "read", input: { a: 1, b: 2 }, providerOptions: { other: { v: 9 } } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "read",
            output: { type: "content", value: [{ type: "text", text: "file body" }] },
          },
          {
            type: "tool-result",
            toolCallId: "t2",
            toolName: "read",
            output: { type: "text", value: "second output" },
          },
        ],
      },
    ]
    expect(groups(p2).map((g) => g.hash)).toEqual(groups(p1).map((g) => g.hash))
    expect(groups(p1)[0]!.hash).not.toBe(groups(p1)[1]!.hash)
  })

  test("hashes file parts by canonical data (Uint8Array equals base64 string, URL uses href)", () => {
    const raw = new TextEncoder().encode("hello-image-bytes-for-hashing-0123456789")
    const b64 = Buffer.from(raw).toString("base64")
    const fromBytes = groups([{ role: "user", content: [{ type: "file", mediaType: "image/png", data: raw }] }])
    const fromB64 = groups([{ role: "user", content: [{ type: "file", mediaType: "image/png", data: b64 }] }])
    const fromUrl = groups([
      { role: "user", content: [{ type: "file", mediaType: "image/png", data: new URL("https://example.com/a.png") }] },
    ])
    const fromUrlStr = groups([
      { role: "user", content: [{ type: "file", mediaType: "image/png", data: "https://example.com/a.png" }] },
    ])
    expect(fromBytes[0]!.hash).toBe(fromB64[0]!.hash)
    expect(fromUrl[0]!.hash).toBe(fromUrlStr[0]!.hash)
    expect(fromBytes[0]!.hash).not.toBe(fromUrl[0]!.hash)
  })

  test("pairs tool results with OpenCode's Attached media user message", () => {
    const toolMsg: LanguageModelV3Message = {
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "t1", toolName: "screenshot", output: { type: "text", value: "ok" } },
      ],
    }
    const mediaMsg: LanguageModelV3Message = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/png", data: PNG_B64 },
      ],
    }
    expect(isToolMedia(mediaMsg)).toBe(true)
    expect(isToolMedia({ role: "user", content: [{ type: "text", text: "Attached media from tool result:" }] })).toBe(false)
    expect(isToolMedia(user("Attached media from tool result:"))).toBe(false)
    expect(isToolMedia(assistant("hello"))).toBe(false)

    const g = groups([user("take screenshot"), toolMsg, mediaMsg, assistant("looks good")])
    expect(g).toHaveLength(3)
    expect(g.map((x) => x.role)).toEqual(["user", "tool", "assistant"])
    expect(g[1]).toMatchObject({ role: "tool", start: 1, end: 3 })
  })

  test("isToolMedia returns false when trailing parts include non-file items", () => {
    const mixed: LanguageModelV3Message = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/png", data: PNG_B64 },
        { type: "text", text: "extra note" },
      ],
    }
    expect(isToolMedia(mixed)).toBe(false)
  })

  test("buildCheckpoints appends reply group hash when reply is non-empty and omits it when reply is empty", () => {
    const prompt: LanguageModelV3Prompt = [user("u1"), assistant("a1"), user("u2")]
    const reply = [
      { type: "text" as const, text: "reply from agy" },
      { type: "tool-call" as const, toolCallId: "tc1", toolName: "bash", input: { command: "ls" } },
    ]
    const cps = buildCheckpoints(prompt, reply)
    expect(cps).toEqual(groups([...prompt, { role: "assistant", content: reply }]).map((g) => ({ hash: g.hash })))
    expect(cps).toHaveLength(4)

    // Interrupted aborts pass reply: [] so the incomplete assistant group is NOT in saved history.
    expect(buildCheckpoints(prompt, [])).toEqual(groups(prompt).map((g) => ({ hash: g.hash })))
    expect(buildCheckpoints(prompt, [])).toHaveLength(3)
  })
})

describe("decideSync", () => {
  test("fresh when no record, empty history, or 0 prefix groups match", () => {
    const base: LanguageModelV3Prompt = [user("u1"), assistant("a1")]
    const prompt: LanguageModelV3Prompt = [...base, user("u2")]
    expect(decideSync(prompt)).toEqual({ kind: "fresh", start: 0 })
    expect(decideSync(prompt, makeRecord([]))).toEqual({ kind: "fresh", start: 0 })
    expect(decideSync(prompt, { acpSessionId: "x", systemHash: "", toolsHash: "", history: [] })).toEqual({
      kind: "fresh",
      start: 0,
    })

    const editedFirst: LanguageModelV3Prompt = [user("edited u1"), assistant("a1"), user("u2")]
    expect(decideSync(editedFirst, makeRecord([user("original u1"), assistant("a1")]))).toEqual({
      kind: "fresh",
      start: 0,
    })
  })

  test("continue on matching prefix + new user message (exact prompt start index)", () => {
    const base: LanguageModelV3Prompt = [
      { role: "system", content: "system" },
      user("u1"),
      assistant("a1"),
    ]
    const record = makeRecord(base)
    const prompt: LanguageModelV3Prompt = [...base, user("u2"), user("u2 second part")]
    expect(decideSync(prompt, record)).toEqual({ kind: "continue", start: 3 })
  })

  test("completed turn round-trip via buildCheckpoints(prompt, reply) continues cleanly with raw latest user only", () => {
    const turn1Prompt: LanguageModelV3Prompt = [user("u1 question")]
    const reply = [{ type: "text" as const, text: "a1 from agy" }]
    const history = buildCheckpoints(turn1Prompt, reply)
    expect(history).toHaveLength(2)

    const record: SessionRecord = {
      acpSessionId: "acp-roundtrip",
      systemHash: "s",
      toolsHash: "t",
      history,
    }
    const replyAsAssistantMsg: LanguageModelV3Message = { role: "assistant", content: reply }
    const prompt: LanguageModelV3Prompt = [...turn1Prompt, replyAsAssistantMsg, user("u2 next question")]
    const decision = decideSync(prompt, record)
    expect(decision).toEqual({ kind: "continue", start: 2 })

    const blocks = buildPromptBlocksFromSlice(prompt, decision.start)
    expect(blocks).toEqual([{ type: "text", text: "u2 next question" }])
    expect(blocks.some((b) => b.type === "text" && b.text.includes("<conversation-checkpoint>"))).toBe(false)

    // Chain into turn 2 completion and turn 3 continuation.
    const turn2Prompt: LanguageModelV3Prompt = [...turn1Prompt, replyAsAssistantMsg, user("u2 next question")]
    const reply2 = [{ type: "text" as const, text: "a2 from agy" }]
    const record2: SessionRecord = { ...record, history: buildCheckpoints(turn2Prompt, reply2) }
    const turn3Prompt: LanguageModelV3Prompt = [
      ...turn2Prompt,
      { role: "assistant", content: reply2 },
      user("u3 third question"),
    ]
    const decision3 = decideSync(turn3Prompt, record2)
    expect(decision3).toEqual({ kind: "continue", start: 4 })
    expect(buildPromptBlocksFromSlice(turn3Prompt, decision3.start)).toEqual([
      { type: "text", text: "u3 third question" },
    ])
  })

  test("catch-up when non-ACP assistant/tool turns follow matched prefix", () => {
    const base: LanguageModelV3Prompt = [user("u1"), assistant("a1")]
    const record = makeRecord(base)

    const promptWithOtherAssistant: LanguageModelV3Prompt = [
      user("u1"),
      assistant("a1"),
      assistant("reply from a different model"),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "t1", toolName: "bash", output: { type: "text", value: "done" } }],
      },
      user("u2"),
    ]
    expect(decideSync(promptWithOtherAssistant, record)).toEqual({ kind: "catch-up", start: 2 })

    const promptStartingWithOtherUserThenAssistant: LanguageModelV3Prompt = [
      user("u1"),
      assistant("a1"),
      user("u-other"),
      assistant("other model reply"),
      user("u-latest"),
    ]
    expect(decideSync(promptStartingWithOtherUserThenAssistant, record)).toEqual({ kind: "catch-up", start: 2 })
  })

  test("changed when an earlier saved group was edited or undone", () => {
    const base: LanguageModelV3Prompt = [user("u1"), assistant("a1"), user("u2")]
    const record = makeRecord(base)

    // Second group edited: first group still matches -> partial prefix divergence -> changed.
    const editedMiddle: LanguageModelV3Prompt = [user("u1"), assistant("EDITED a1"), user("u2")]
    expect(decideSync(editedMiddle, record)).toEqual({ kind: "changed", start: 0 })

    // Undone back to fewer groups than saved.
    const undone: LanguageModelV3Prompt = [user("u1"), assistant("a1")]
    expect(decideSync(undone, record)).toEqual({ kind: "changed", start: 0 })
  })

  describe("Review Focus #4: interrupted recovery", () => {
    const turn2Prompt: LanguageModelV3Prompt = [user("u1"), assistant("a1"), user("u2")]
    const interruptedRecord = makeRecord(turn2Prompt, { interrupted: true })

    test("partial assistant text reply + new user turn -> continue at new user index", () => {
      const prompt: LanguageModelV3Prompt = [
        ...turn2Prompt,
        { role: "assistant", content: [{ type: "reasoning", text: "partial thought" }, { type: "text", text: "partial reply" }] },
        user("u3 new input"),
      ]
      expect(interruptedRecord.history).toEqual(buildCheckpoints(turn2Prompt, []))
      const decision = decideSync(prompt, interruptedRecord)
      expect(decision).toEqual({ kind: "continue", start: 4 })
      expect(prompt[decision.start]).toEqual(user("u3 new input"))
      expect(buildPromptBlocksFromSlice(prompt, decision.start)).toEqual([
        { type: "text", text: "u3 new input" },
      ])
    })

    test("partial assistant reply containing tool-call + new user turn -> changed", () => {
      const promptWithTextAndCall: LanguageModelV3Prompt = [
        ...turn2Prompt,
        {
          role: "assistant",
          content: [
            { type: "text", text: "Checking file first" },
            { type: "tool-call", toolCallId: "tc1", toolName: "read", input: { path: "src/index.ts" } },
          ],
        },
        user("u3"),
      ]
      expect(decideSync(promptWithTextAndCall, interruptedRecord)).toEqual({ kind: "changed", start: 0 })

      const promptWithToolCallOnly: LanguageModelV3Prompt = [
        ...turn2Prompt,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc2", toolName: "bash", input: { command: "ls" } }],
        },
      ]
      expect(decideSync(promptWithToolCallOnly, interruptedRecord)).toEqual({ kind: "changed", start: 0 })
    })

    test("partial assistant text reply with no new user turn (resubmit) -> changed", () => {
      const prompt: LanguageModelV3Prompt = [...turn2Prompt, assistant("partial reply that got cut off")]
      expect(decideSync(prompt, interruptedRecord)).toEqual({ kind: "changed", start: 0 })

      // Even without any partial copy recorded by OpenCode, resubmitting with no new user turn restarts fresh.
      expect(decideSync(turn2Prompt, interruptedRecord)).toEqual({ kind: "changed", start: 0 })
    })

    test("adjacent user message after interrupted input stays separate via saved prefix boundary", () => {
      const record = makeRecord([user("first")], { interrupted: true })
      const prompt: LanguageModelV3Prompt = [user("first"), user("second")]
      expect(decideSync(prompt, record)).toEqual({ kind: "continue", start: 1 })
    })
  })
})

describe("buildPromptBlocksFromSlice", () => {
  test("emits only raw trailing user text and images when start points at trailing user group", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "system" },
      user("old question"),
      assistant("old answer"),
      {
        role: "user",
        content: [
          { type: "text", text: "Describe this image: " },
          { type: "file", mediaType: "image/png", data: `data:image/png;charset=utf-8;base64,${PNG_B64}` },
          { type: "text", text: "please" },
        ],
      },
    ]
    const start = 3
    const blocks = buildPromptBlocksFromSlice(prompt, start)
    expect(blocks).toEqual([
      { type: "text", text: "Describe this image: " },
      { type: "image", data: PNG_B64, mimeType: "image/png" },
      { type: "text", text: "please" },
    ])
    expect(blocks.some((b) => b.type === "text" && b.text.includes("<conversation-checkpoint>"))).toBe(false)
  })

  test("wraps prior unseen turns in <conversation-checkpoint> followed by trailing user raw blocks", () => {
    const prompt: LanguageModelV3Prompt = [
      user("u1"),
      assistant("a1"),
      // unseen from here
      { role: "assistant", content: [{ type: "text", text: "Non-ACP reply" }, { type: "tool-call", toolCallId: "t9", toolName: "grep", input: { pattern: "foo" } }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "t9", toolName: "grep", output: { type: "text", value: "match line 42" } }],
      },
      user("earlier unseen user turn"),
      assistant("another unseen assistant turn"),
      {
        role: "user",
        content: [
          { type: "text", text: "Latest question" },
          { type: "file", mediaType: "image/jpeg", data: JPEG_B64 },
        ],
      },
    ]
    const blocks = buildPromptBlocksFromSlice(prompt, 2)
    expect(blocks.length).toBeGreaterThanOrEqual(2)
    const checkpoint = blocks[0]!
    expect(checkpoint.type).toBe("text")
    if (checkpoint.type !== "text") throw new Error("expected text checkpoint block")
    expect(checkpoint.text.startsWith("<conversation-checkpoint>\n")).toBe(true)
    expect(checkpoint.text.endsWith("\n</conversation-checkpoint>")).toBe(true)
    expect(checkpoint.text).toContain(
      "The following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.",
    )
    expect(checkpoint.text).toContain("Non-ACP reply")
    expect(checkpoint.text).toContain("grep")
    expect(checkpoint.text).toContain("match line 42")
    expect(checkpoint.text).toContain("earlier unseen user turn")
    expect(checkpoint.text).toContain("another unseen assistant turn")
    expect(checkpoint.text).not.toContain("a1")

    expect(blocks.slice(1)).toEqual([
      { type: "text", text: "Latest question" },
      { type: "image", data: JPEG_B64, mimeType: "image/jpeg" },
    ])
  })

  test("accepts parameterized data URIs, raw /9j/ JPEG base64, and Uint8Array", () => {
    expect(JPEG_B64.startsWith("/9j/")).toBe(true)
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: `data:image/png;charset=utf-8;base64,${PNG_B64}` },
          { type: "file", mediaType: "image/jpeg", data: JPEG_B64 },
          { type: "file", mediaType: "image/webp", data: PNG_BYTES },
          { type: "text", text: "images attached" },
        ],
      },
    ]
    expect(buildPromptBlocksFromSlice(prompt, 0)).toEqual([
      { type: "image", data: PNG_B64, mimeType: "image/png" },
      { type: "image", data: JPEG_B64, mimeType: "image/jpeg" },
      { type: "image", data: PNG_B64, mimeType: "image/webp" },
      { type: "text", text: "images attached" },
    ])
  })

  test("rejects filesystem paths, URLs, non-images, and malformed base64 as image bytes", () => {
    const longUnixPath = `/Users/ndjoe/pictures/vacation/screenshot-2026-12-24.png`
    const tmpPath = "/tmp/abcdef1234567890abcdef1234567890.png"
    const workspacePath = "/workspace/assets/screenshots/abcdef1234567890abcdef1234567890"
    const windowsPath = "C:\\Users\\ndjoe\\Pictures\\screenshot.png"
    const httpUrl = "https://example.com/images/screenshot-2026.png"
    const badPaddingDataUri = `data:image/png;base64,${PNG_B64.slice(0, -1)}`
    const whitespaceDataUri = `data:image/png;base64,${PNG_B64.slice(0, 10)} ${PNG_B64.slice(10)}`
    const nonImagePdfB64 = Buffer.from("PDF-1.7 contents padded to more than thirty-two chars!").toString("base64")

    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", data: longUnixPath, filename: "vacation.png" },
          { type: "file", mediaType: "image/png", data: tmpPath },
          { type: "file", mediaType: "image/png", data: workspacePath },
          { type: "file", mediaType: "image/png", data: windowsPath },
          { type: "file", mediaType: "image/png", data: httpUrl },
          { type: "file", mediaType: "image/png", data: new URL(httpUrl) },
          { type: "file", mediaType: "image/png", data: badPaddingDataUri },
          { type: "file", mediaType: "image/png", data: whitespaceDataUri },
          { type: "file", mediaType: "application/pdf", data: nonImagePdfB64, filename: "doc.pdf" },
          { type: "text", text: "check attachments" },
        ],
      },
    ]
    const blocks = buildPromptBlocksFromSlice(prompt, 0)
    expect(blocks.filter((b) => b.type === "image")).toEqual([])
    for (const raw of [longUnixPath, tmpPath, workspacePath, windowsPath, badPaddingDataUri]) {
      expect(blocks.some((b) => b.type === "image" && b.data === raw)).toBe(false)
    }
    // Every file part falls back to an [Attached file: ...] text block plus the raw text part.
    expect(blocks.filter((b) => b.type === "text" && b.text.startsWith("[Attached file:"))).toHaveLength(9)
    expect(blocks).toContainEqual({ type: "text", text: "[Attached file: vacation.png (image/png)]" })
    expect(blocks).toContainEqual({ type: "text", text: "[Attached file: doc.pdf (application/pdf)]" })
    expect(blocks.at(-1)).toEqual({ type: "text", text: "check attachments" })
  })

  test("drops oldest historical entries first to respect maxCatchUpChars and default 24k cap", () => {
    const history: LanguageModelV3Prompt = []
    for (let i = 0; i < 30; i++) {
      history.push(assistant(`ENTRY_${i}_${"x".repeat(1800)}`))
    }
    const prompt: LanguageModelV3Prompt = [...history, user("LATEST_USER_PROMPT")]
    const maxCatchUpChars = 8_000
    const blocks = buildPromptBlocksFromSlice(prompt, 0, { maxCatchUpChars })

    const checkpoint = blocks[0]!
    expect(checkpoint.type).toBe("text")
    if (checkpoint.type !== "text") throw new Error("expected text checkpoint")
    expect(checkpoint.text.length).toBeLessThanOrEqual(maxCatchUpChars)
    expect(checkpoint.text).toContain("<conversation-checkpoint>")
    expect(checkpoint.text).toContain("</conversation-checkpoint>")
    expect(checkpoint.text).toContain("ENTRY_29_")
    expect(checkpoint.text).not.toContain("ENTRY_0_")
    expect(blocks.at(-1)).toEqual({ type: "text", text: "LATEST_USER_PROMPT" })

    // Default 24,000 cap also bounds oversized history without custom options.
    const defaultCapped = buildPromptBlocksFromSlice(prompt, 0)[0]!
    expect(defaultCapped.type).toBe("text")
    if (defaultCapped.type !== "text") throw new Error("expected text checkpoint")
    expect(defaultCapped.text.length).toBeLessThanOrEqual(24_000)
    expect(defaultCapped.text).toContain("ENTRY_29_")
    expect(defaultCapped.text).not.toContain("ENTRY_0_")
  })

  test("emits checkpoint-only block (or safe fallback) when slice has no trailing user message", () => {
    const prompt: LanguageModelV3Prompt = [assistant("prior unseen assistant only")]
    const blocks = buildPromptBlocksFromSlice(prompt, 0)
    expect(blocks.length).toBeGreaterThanOrEqual(1)
    expect(blocks[0]).toMatchObject({ type: "text" })
    expect(blocks[0]!.type === "text" && blocks[0]!.text.includes("prior unseen assistant only")).toBe(true)
    expect(blocks[0]!.type === "text" && blocks[0]!.text.includes("</conversation-checkpoint>")).toBe(true)

    expect(buildPromptBlocksFromSlice([], 0)).toEqual([{ type: "text", text: "Continue." }])
  })

  test("catch-up slice ending in non-user group keeps both user and assistant inside checkpoint with nothing dropped", () => {
    const prompt: LanguageModelV3Prompt = [
      user("asked other model"),
      assistant("other model reply"),
    ]
    const blocks = buildPromptBlocksFromSlice(prompt, 0)
    expect(blocks).toHaveLength(1)
    const checkpoint = blocks[0]!
    expect(checkpoint.type).toBe("text")
    if (checkpoint.type !== "text") throw new Error("expected checkpoint text block")
    expect(checkpoint.text.startsWith("<conversation-checkpoint>\n")).toBe(true)
    expect(checkpoint.text.endsWith("\n</conversation-checkpoint>")).toBe(true)
    expect(checkpoint.text).toContain("asked other model")
    expect(checkpoint.text).toContain("other model reply")
    // Nothing outside the checkpoint block re-presents the already-answered user message raw.
    expect(blocks.filter((b) => b.type === "text" && b.text === "asked other model")).toEqual([])
  })

  test("catch-up slice [user1, assistant1, user2] puts prior turns in checkpoint and user2 raw after it", () => {
    const prompt: LanguageModelV3Prompt = [
      user("asked other model"),
      assistant("other model reply"),
      user("u_new"),
    ]
    const blocks = buildPromptBlocksFromSlice(prompt, 0)
    expect(blocks).toHaveLength(2)
    const checkpoint = blocks[0]!
    expect(checkpoint.type).toBe("text")
    if (checkpoint.type !== "text") throw new Error("expected checkpoint text block")
    expect(checkpoint.text).toContain("asked other model")
    expect(checkpoint.text).toContain("other model reply")
    expect(checkpoint.text).not.toContain("u_new")
    expect(blocks[1]).toEqual({ type: "text", text: "u_new" })
  })

  test("end-to-end catch-up decision when non-ACP turns end in assistant does not drop the unseen reply", () => {
    const basePrompt: LanguageModelV3Prompt = [user("u0")]
    const reply0 = [{ type: "text" as const, text: "a0 from agy" }]
    const record: SessionRecord = {
      acpSessionId: "acp-e2e",
      systemHash: "s",
      toolsHash: "t",
      history: buildCheckpoints(basePrompt, reply0),
    }
    const prompt: LanguageModelV3Prompt = [
      user("u0"),
      { role: "assistant", content: reply0 },
      user("asked other model"),
      assistant("other model reply"),
    ]
    const decision = decideSync(prompt, record)
    expect(decision).toEqual({ kind: "catch-up", start: 2 })
    const blocks = buildPromptBlocksFromSlice(prompt, decision.start)
    expect(blocks).toHaveLength(1)
    const checkpoint = blocks[0]!
    expect(checkpoint.type === "text" && checkpoint.text.includes("<conversation-checkpoint>")).toBe(true)
    expect(checkpoint.type === "text" && checkpoint.text.includes("asked other model")).toBe(true)
    expect(checkpoint.type === "text" && checkpoint.text.includes("other model reply")).toBe(true)
  })
})

describe("createSessionRecordStore", () => {
  test("round-trips SessionRecord at v1 key and strips undefined fields", async () => {
    const { storage, data } = createMemoryStorage()
    const store = createSessionRecordStore(storage)

    expect(await store.get("ses_1")).toBeUndefined()

    const record: SessionRecord = {
      acpSessionId: "acp-abc-123",
      systemHash: "sh",
      toolsHash: "th",
      history: [{ hash: "h1" }, { hash: "h2" }],
      interrupted: true,
    }
    await store.set("ses_1", record)
    expect(data.has("antigravity-acp:session-record:v1:ses_1")).toBe(true)
    expect(await store.get("ses_1")).toEqual(record)

    const cleanRecord: SessionRecord = {
      acpSessionId: "acp-no-flag",
      systemHash: "sh2",
      toolsHash: "th2",
      history: [],
      interrupted: undefined,
    }
    await store.set("ses_2", cleanRecord)
    const rawStored = data.get("antigravity-acp:session-record:v1:ses_2") as Record<string, unknown>
    expect("interrupted" in rawStored).toBe(false)
    const loaded = await store.get("ses_2")
    expect(loaded).toEqual({ acpSessionId: "acp-no-flag", systemHash: "sh2", toolsHash: "th2", history: [] })
  })

  test("falls back to legacy string key without writing it back, and primary overrides legacy", async () => {
    const { storage, data } = createMemoryStorage({
      "antigravity-acp:session:legacy-ses": "legacy-acp-session-id",
      "antigravity-acp:session:empty-legacy": "",
      "antigravity-acp:session:bad-legacy": 12345 as unknown as Schema.Json,
    })
    const store = createSessionRecordStore(storage)

    expect(await store.get("legacy-ses")).toEqual({
      acpSessionId: "legacy-acp-session-id",
      systemHash: "",
      toolsHash: "",
      history: [],
    })
    // Fallback read must not write primary key back.
    expect(data.has("antigravity-acp:session-record:v1:legacy-ses")).toBe(false)

    expect(await store.get("empty-legacy")).toBeUndefined()
    expect(await store.get("bad-legacy")).toBeUndefined()

    await store.set("legacy-ses", {
      acpSessionId: "new-acp-session-id",
      systemHash: "s",
      toolsHash: "t",
      history: [{ hash: "x" }],
    })
    expect((await store.get("legacy-ses"))?.acpSessionId).toBe("new-acp-session-id")
  })

  test("ignores malformed primary values and remove clears both primary and legacy keys", async () => {
    const { storage, data } = createMemoryStorage({
      "antigravity-acp:session-record:v1:bad1": { nope: true } as unknown as Schema.Json,
      "antigravity-acp:session-record:v1:bad2": { acpSessionId: 42, history: "not-array" } as unknown as Schema.Json,
    })
    const store = createSessionRecordStore(storage)

    expect(await store.get("bad1")).toBeUndefined()
    expect(await store.get("bad2")).toBeUndefined()

    await store.set("ses_rm", {
      acpSessionId: "acp-rm",
      systemHash: "s",
      toolsHash: "t",
      history: [{ hash: "h" }],
    })
    data.set("antigravity-acp:session:ses_rm", "legacy-rm")
    expect(await store.get("ses_rm")).toBeDefined()

    await store.remove("ses_rm")
    expect(data.has("antigravity-acp:session-record:v1:ses_rm")).toBe(false)
    expect(data.has("antigravity-acp:session:ses_rm")).toBe(false)
    expect(await store.get("ses_rm")).toBeUndefined()
  })
})
