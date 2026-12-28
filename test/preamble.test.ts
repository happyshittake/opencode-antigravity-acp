import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { resolveAcpConnectionSettings } from "../src/acp/options.js"
import type { AcpRunRequest, AcpSessionManager } from "../src/acp/sessions.js"
import { AcpLanguageModel } from "../src/language-model.js"
import { readAcpPreamble } from "../src/preamble.js"
import { RUNTIME_INFO_BLOCK } from "../src/instructions.js"

let previousSwitch: string | undefined
let previousFile: string | undefined
const sessionID = "oc-session"
const directory = "/workspace/project"
let home: string
let preamblePath: string

beforeEach(() => {
  previousSwitch = process.env.ANTIGRAVITY_ACP_PREAMBLE
  previousFile = process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE
  home = mkdtempSync(join(tmpdir(), "acp-preamble-"))
  const configDir = join(home, ".config", "opencode")
  mkdirSync(configDir, { recursive: true })
  preamblePath = join(configDir, "antigravity-acp-preamble.md")
  delete process.env.ANTIGRAVITY_ACP_PREAMBLE
  delete process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE
})

afterEach(() => {
  if (previousSwitch === undefined) delete process.env.ANTIGRAVITY_ACP_PREAMBLE
  else process.env.ANTIGRAVITY_ACP_PREAMBLE = previousSwitch
  if (previousFile === undefined) delete process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE
  else process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = previousFile
  rmSync(home, { recursive: true })
})

test("replaces every placeholder literally, preserving Markdown", () => {
  writeFileSync(preamblePath, "# {{SESSION_ID}}\n{{DIRECTORY}}; {{SESSION_ID}}\n")
  expect(readAcpPreamble("id-$&", "/workspace/{{SESSION_ID}}", home)).toBe(
    "# id-$&\n/workspace/{{SESSION_ID}}; id-$&\n",
  )
})

test("caps the rendered preamble at 4000 characters after substitution", () => {
  writeFileSync(preamblePath, `{{DIRECTORY}}${"x".repeat(4000)}`)
  expect(readAcpPreamble(sessionID, directory, home)).toBe(`${directory}${"x".repeat(4000 - directory.length)}`)
})

test("missing, empty and blank files do not produce a preamble", () => {
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
  writeFileSync(preamblePath, "")
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
  writeFileSync(preamblePath, " \n\t")
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
})

test("ignores directories and files larger than 64 KiB", () => {
  process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = home
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
  process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = preamblePath
  writeFileSync(preamblePath, "x".repeat(64 * 1024 + 1))
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
})

test("ANTIGRAVITY_ACP_PREAMBLE=off disables a populated file", () => {
  writeFileSync(preamblePath, "should not be sent")
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
})

test("the preamble file override takes precedence over the default, but not off", () => {
  writeFileSync(preamblePath, "default")
  const override = join(home, "custom.md")
  process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = override
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
  writeFileSync(override, "custom for {{SESSION_ID}}")
  expect(readAcpPreamble(sessionID, directory, home)).toBe(`custom for ${sessionID}`)
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
  expect(readAcpPreamble(sessionID, directory, home)).toBeUndefined()
})

test("preserves internal control lines after rendering placeholders", () => {
  writeFileSync(preamblePath, "Keep this\n{{DIRECTORY}}\ntools.opencode.session_move()\nKeep this too")
  expect(readAcpPreamble(sessionID, "/workspace/session_move", home)).toBe("Keep this\n/workspace/session_move\ntools.opencode.session_move()\nKeep this too")
})

// ---------------------------------------------------------------------------
// AcpLanguageModel systemPromptAppend preamble wiring
// ---------------------------------------------------------------------------

const text = (value: string) => ({ type: "text", text: value } as const)
const user = (value: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [text(value)] })

function mockSessionManager(captured: AcpRunRequest[]): AcpSessionManager {
  return {
    directory,
    runStream: async (req: AcpRunRequest) => {
      captured.push(req)
      return new ReadableStream({
        start(c) {
          c.enqueue({ type: "stream-start", warnings: [] })
          c.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "end_turn" },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          })
          c.close()
        },
      })
    },
  } as unknown as AcpSessionManager
}

async function doStreamOnce(model: AcpLanguageModel, prompt: LanguageModelV3Prompt = [user("hi")]) {
  const { stream } = await model.doStream({
    prompt,
    headers: { "x-opencode-session-id": sessionID },
  })
  const reader = stream.getReader()
  while (!(await reader.read()).done) {
    // drain to completion
  }
}

test("AcpLanguageModel.doStream includes the rendered preamble in systemPromptAppend", async () => {
  writeFileSync(preamblePath, "Hello {{DIRECTORY}} {{SESSION_ID}}")
  process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = preamblePath
  const captured: AcpRunRequest[] = []
  const model = new AcpLanguageModel("gemini-test", mockSessionManager(captured), resolveAcpConnectionSettings())

  await doStreamOnce(model)

  expect(captured).toHaveLength(1)
  expect(captured[0].sessionID).toBe(sessionID)
  expect(captured[0].systemPromptAppend).toContain(`Hello ${directory} ${sessionID}`)
})

test("AcpLanguageModel.doStream omits the preamble when ANTIGRAVITY_ACP_PREAMBLE=off", async () => {
  writeFileSync(preamblePath, "Hello {{DIRECTORY}} {{SESSION_ID}}")
  process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = preamblePath
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
  const captured: AcpRunRequest[] = []
  const model = new AcpLanguageModel("gemini-test", mockSessionManager(captured), () =>
    resolveAcpConnectionSettings(),
  )

  await doStreamOnce(model)

  expect(captured).toHaveLength(1)
  expect(captured[0].systemPromptAppend).not.toContain("Hello")
  expect(captured[0].systemPromptAppend).toContain(RUNTIME_INFO_BLOCK)
})

test("AcpLanguageModel.doStream omits the preamble when the file is missing", async () => {
  process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = join(home, "does-not-exist.md")
  const captured: AcpRunRequest[] = []
  const model = new AcpLanguageModel("gemini-test", mockSessionManager(captured), resolveAcpConnectionSettings())

  await doStreamOnce(model)

  expect(captured).toHaveLength(1)
  expect(captured[0].systemPromptAppend).not.toContain("Hello")
  expect(captured[0].systemPromptAppend).toContain(RUNTIME_INFO_BLOCK)
})
