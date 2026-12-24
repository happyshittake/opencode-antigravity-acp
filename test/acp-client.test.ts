import { describe, expect, test } from "bun:test"
import { resolveAcpConnectionSettings } from "../src/acp/options.js"
import {
  AcpProcess,
  buildAgySpawnArgs,
  buildSessionMeta,
} from "../src/acp/client.js"

describe("acp options & spawn args", () => {
  test("defaults includeDefaultCustomizations to false and expands ~/ paths", () => {
    const cfg = resolveAcpConnectionSettings(
      { geminiDir: "~/.gemini-alt", appDataDir: "~/agy-data", mode: "accept-edits" },
      {},
      "/Users/tester",
    )
    expect(cfg.includeDefaultCustomizations).toBe(false)
    expect(cfg.geminiDir).toBe("/Users/tester/.gemini-alt")
    expect(cfg.appDataDir).toBe("/Users/tester/agy-data")
    expect(cfg.mode).toBe("accept-edits")
  })

  test("honors ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS=1 and settings override", () => {
    expect(
      resolveAcpConnectionSettings({}, { ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS: "1" })
        .includeDefaultCustomizations,
    ).toBe(true)
    expect(
      resolveAcpConnectionSettings(
        { includeDefaultCustomizations: false },
        { ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS: "1" },
      ).includeDefaultCustomizations,
    ).toBe(false)
  })

  test("buildAgySpawnArgs passes --include-default-customizations=false, --gemini-dir, and --app-data-dir", () => {
    const args = buildAgySpawnArgs({
      cwd: "/tmp/work",
      includeDefaultCustomizations: false,
      geminiDir: "/Users/tester/.gemini-alt",
      appDataDir: "/Users/tester/agy-data",
    })
    expect(args).toEqual([
      "acp",
      "--stdio",
      "--process-per-session",
      "--include-default-customizations=false",
      "--gemini-dir",
      "/Users/tester/.gemini-alt",
      "--app-data-dir",
      "/Users/tester/agy-data",
    ])
  })

  test("buildSessionMeta includes _meta.antigravity.systemPrompt.append only when non-empty", () => {
    expect(buildSessionMeta(undefined)).toBeUndefined()
    expect(buildSessionMeta("   ")).toBeUndefined()
    expect(buildSessionMeta("hello")).toEqual({
      antigravity: { systemPrompt: { append: "hello" } },
    })
  })
})

describe("acp sessions", () => {
  function processWithRequests() {
    const calls: Array<{ method: string; params: unknown; timeoutMs?: number }> = []
    const process = Object.create(AcpProcess.prototype) as AcpProcess
    process.request = (method, params, timeoutMs) => {
      calls.push({ method, params, timeoutMs })
      return Promise.resolve({ ok: true })
    }
    return { process, calls }
  }

  test("newSession and resumeSession attach system prompt metadata", async () => {
    const { process, calls } = processWithRequests()

    await process.newSession({ cwd: "/tmp/new", systemPromptAppend: "append this" })
    await process.resumeSession({
      sessionId: "session-1",
      cwd: "/tmp/resume",
      mcpServers: [],
      systemPromptAppend: "resume this",
    })

    expect(calls).toEqual([
      {
        method: "session/new",
        params: {
          cwd: "/tmp/new",
          mcpServers: [],
          _meta: { antigravity: { systemPrompt: { append: "append this" } } },
        },
        timeoutMs: 30_000,
      },
      {
        method: "session/resume",
        params: {
          sessionId: "session-1",
          cwd: "/tmp/resume",
          mcpServers: [],
          _meta: { antigravity: { systemPrompt: { append: "resume this" } } },
        },
        timeoutMs: 20_000,
      },
    ])
  })

  test("forkSession calls session/fork with session parameters and metadata", async () => {
    const { process, calls } = processWithRequests()

    await process.forkSession({
      sessionId: "session-1",
      cwd: "/tmp/fork",
      mcpServers: [],
      systemPromptAppend: "fork this",
    })

    expect(calls).toEqual([
      {
        method: "session/fork",
        params: {
          sessionId: "session-1",
          cwd: "/tmp/fork",
          mcpServers: [],
          _meta: { antigravity: { systemPrompt: { append: "fork this" } } },
        },
        timeoutMs: 20_000,
      },
    ])
  })

  test("closeSession sends session/close and returns its result", async () => {
    const { process, calls } = processWithRequests()

    await expect(process.closeSession("session-1")).resolves.toEqual({ ok: true })
    expect(calls).toEqual([
      { method: "session/close", params: { sessionId: "session-1" }, timeoutMs: 10_000 },
    ])
  })

  test("closeSession gracefully ignores method-not-found errors", async () => {
    const process = Object.create(AcpProcess.prototype) as AcpProcess
    process.request = () => Promise.reject(Object.assign(new Error("unsupported"), { code: -32601 }))

    await expect(process.closeSession("session-1")).resolves.toBeUndefined()
  })
})
