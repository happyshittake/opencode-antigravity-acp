import { describe, expect, test } from "bun:test"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import {
  ACP_AGENT_OPTION,
  ACP_INSTRUCTIONS_OPTION,
  ACP_SYSTEM_SEEN_COUNT_OPTION,
  ACP_SYSTEM_SNAPSHOT_OPTION,
  ACP_SYSTEM_TAIL_ANCHOR_OPTION,
  RUNTIME_INFO_BLOCK,
  composeSystemPromptAppend,
  extractLateSystemAppend,
  extractLateSystemTexts,
  extractOpenCodeInstructions,
  formatSubagentGuidance,
  registerInstructions,
  type SystemPartLike,
} from "../src/instructions.js"
import { AcpLanguageModel } from "../src/language-model.js"

const OPENCODE_CORE_PROMPT = "You are opencode, an interactive CLI tool that helps users with software engineering tasks."
const AGENTS_MD = "AGENTS_MD: Follow repository conventions and keep changes minimal."
const SKILL_GUIDANCE = "SKILL_GUIDANCE: Load relevant skills before acting."
const MCP_GUIDANCE = "MCP_GUIDANCE: Prefer configured MCP tools for external services."
const CODEMODE_GUIDANCE = "CODEMODE_GUIDANCE: Call tools.opencode.read and session_move through code mode."
const SUPERPOWERS_PROMPT = "SUPERPOWERS: You have superpowers. Use tools.opencode.skill when helpful."
const DATE_TEXT = "Today's date is Thu Dec 24 2026."
const ENV_TEXT = "Working directory: /workspace/project"

function structuredPart(text: string, instructions: unknown): SystemPartLike {
  return { text, metadata: { experimental: { instructions } } }
}

function realisticSystem(): SystemPartLike[] {
  return [
    { type: "text", text: OPENCODE_CORE_PROMPT, metadata: { core: true } },
    structuredPart("STALE PREBUILT INSTRUCTIONS BLOCK", [
      { key: "core/instructions", text: AGENTS_MD },
      { key: "core/date", text: DATE_TEXT },
      { key: "core/environment", text: ENV_TEXT },
      { key: "core/skill-guidance", text: SKILL_GUIDANCE },
      { key: "core/mcp-guidance", text: MCP_GUIDANCE },
      { key: "core/codemode", text: CODEMODE_GUIDANCE },
      { key: "plugin/custom", text: "CUSTOM_SOURCE_RULE" },
    ]),
    { type: "text", text: SUPERPOWERS_PROMPT },
  ] as SystemPartLike[]
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

type HookCallback = (event: any) => Effect.Effect<void, never, never>

function makeFakeCtx(config: { role?: string; failAgentGet?: boolean } = {}) {
  const capturedHooks: Record<string, HookCallback> = {}
  const registrations: Array<{ kind: string; providerID?: string }> = []
  const requestedAgents: string[] = []

  const ctx = {
    agent: {
      get: ({ agentID }: { agentID: string }) => {
        requestedAgents.push(agentID)
        if (config.failAgentGet) return Effect.fail(new Error("boom"))
        return Effect.succeed({ location: {}, data: { system: config.role } })
      },
    },
    session: {
      hook: (kind: string, callback: HookCallback, options?: { providerID?: string }) =>
        Effect.sync(() => {
          capturedHooks[kind] = callback
          registrations.push({ kind, providerID: options?.providerID })
          return { dispose: Effect.void }
        }),
    },
  } as unknown as Plugin.Context

  return { ctx, capturedHooks, registrations, requestedAgents }
}

function makeEvent(kindAgent = "build", system = realisticSystem()) {
  return {
    sessionID: "ses_test123",
    model: { providerID: ACP_PROVIDER_ID, id: "claude-sonnet-4-6" },
    agent: kindAgent,
    system,
    messages: [
      { role: "user", content: [{ type: "text", text: "Implement the feature" }] },
    ],
    tools: {
      execute: { description: "Run code mode", input: { type: "object" } },
      question: { description: "Ask question", input: { type: "object" } },
    },
    options: { temperature: 0.3, existingOption: "untouched" } as Record<string, unknown>,
  }
}

function toPrompt(system: ReadonlyArray<SystemPartLike>): LanguageModelV3Prompt {
  return [
    ...system.map((part) => ({ role: "system" as const, content: part.text })),
    { role: "user" as const, content: [{ type: "text" as const, text: "Implement the feature" }] },
  ]
}

describe("extractOpenCodeInstructions", () => {
  test("skips system[0], filters core/date and core/environment, and preserves other instruction sources verbatim", () => {
    const result = extractOpenCodeInstructions(realisticSystem())

    expect(result).toBe(
      [AGENTS_MD, SKILL_GUIDANCE, MCP_GUIDANCE, CODEMODE_GUIDANCE, "CUSTOM_SOURCE_RULE", SUPERPOWERS_PROMPT].join("\n\n"),
    )
    expect(result).not.toContain(OPENCODE_CORE_PROMPT)
    expect(result).not.toContain(DATE_TEXT)
    expect(result).not.toContain(ENV_TEXT)
    expect(result).not.toContain("STALE PREBUILT INSTRUCTIONS BLOCK")
    expect(result).toContain("tools.opencode.read")
    expect(result).toContain("session_move")
  })

  test("falls back to part.text verbatim when metadata or instructions are missing or invalid", () => {
    const system: SystemPartLike[] = [
      { text: "core prompt" },
      { text: "plugin without metadata: tools.opencode.bash" },
      { text: "metadata null", metadata: null },
      { text: "metadata not object", metadata: "string" },
      { text: "experimental missing", metadata: {} },
      { text: "experimental null", metadata: { experimental: null } },
      { text: "instructions not array", metadata: { experimental: { instructions: "bad" } } },
      structuredPart("instructions item missing text", [{ key: "core/instructions" }]),
      structuredPart("instructions item non-string key", [{ key: 7, text: "nope" }]),
      structuredPart("instructions item null", [null]),
    ]

    expect(extractOpenCodeInstructions(system)).toBe(
      [
        "plugin without metadata: tools.opencode.bash",
        "metadata null",
        "metadata not object",
        "experimental missing",
        "experimental null",
        "instructions not array",
        "instructions item missing text",
        "instructions item non-string key",
        "instructions item null",
      ].join("\n\n"),
    )
  })

  test("treats a valid empty instructions array as authoritative and joins only non-empty blocks", () => {
    expect(extractOpenCodeInstructions([])).toBe("")
    expect(extractOpenCodeInstructions([{ text: "only core prompt" }])).toBe("")
    expect(
      extractOpenCodeInstructions([
        { text: "core" },
        structuredPart("ignored fallback text", []),
        { text: "   " },
        { text: "  keep spacing verbatim  " },
        structuredPart("ignored", [
          { key: "core/date", text: DATE_TEXT },
          { key: "plugin/empty", text: "" },
          { key: "plugin/nonempty", text: "non-empty" },
        ]),
      ]),
    ).toBe("  keep spacing verbatim  \n\nnon-empty")
  })
})

describe("extractLateSystemTexts", () => {
  test("extracts system messages at or after Math.max(1, seenCount ?? 1), keeping text verbatim", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "system zero (core)" },
      { role: "system", content: "system one" },
      { role: "user", content: [{ type: "text", text: "user between system parts" }] },
      { role: "system", content: "   " },
      { role: "system", content: "  late system two  " },
      { role: "system", content: "" },
      { role: "system", content: "late system three" },
    ]

    expect(extractLateSystemTexts(prompt, 2)).toEqual(["  late system two  ", "late system three"])
    expect(extractLateSystemTexts(prompt, 3)).toEqual(["  late system two  ", "late system three"])
    expect(extractLateSystemTexts(prompt, 1)).toEqual(["system one", "  late system two  ", "late system three"])
    expect(extractLateSystemTexts(prompt, 0)).toEqual(["system one", "  late system two  ", "late system three"])
    expect(extractLateSystemTexts(prompt)).toEqual(["system one", "  late system two  ", "late system three"])
    expect(extractLateSystemTexts(prompt, 100)).toEqual([])
    expect(extractLateSystemTexts([])).toEqual([])
  })
})

describe("composeSystemPromptAppend", () => {
  test("composes runtime info, role, instructions, late texts and preamble for primary and branched calls", () => {
    const append = composeSystemPromptAppend({
      isPrimaryOrBranch: true,
      role: "  You are OpenCode's plan agent.  ",
      instructions: "INSTRUCTIONS BODY",
      lateSystemTexts: ["LATE ONE", "LATE TWO"],
      preamble: "OWNER PREAMBLE",
      prompt: [{ role: "system", content: "PROMPT SYSTEM SHOULD NOT BE USED DIRECTLY" }],
    })

    expect(append).toBe(
      [
        RUNTIME_INFO_BLOCK,
        "# Agent role (from OpenCode)\nYou are OpenCode's plan agent.",
        "INSTRUCTIONS BODY",
        "LATE ONE",
        "LATE TWO",
        "OWNER PREAMBLE",
      ].join("\n\n"),
    )
    expect(RUNTIME_INFO_BLOCK).toBe(
      "<runtime_info>You are running in OpenCode through the Antigravity ACP harness. Mention this only when asked.</runtime_info>",
    )
  })

  test("omits blank optional sections and dedupes verbatim late blocks", () => {
    expect(composeSystemPromptAppend({ isPrimaryOrBranch: true, prompt: [] })).toBe(RUNTIME_INFO_BLOCK)
    expect(
      composeSystemPromptAppend({
        isPrimaryOrBranch: true,
        role: "   ",
        instructions: " \n ",
        lateSystemTexts: ["", "   ", RUNTIME_INFO_BLOCK, "LATE KEEP"],
        preamble: "  ",
        prompt: [],
      }),
    ).toBe(`${RUNTIME_INFO_BLOCK}\n\nLATE KEEP`)

    // compaction / generate forked calls without a custom agent role keep the same template
    expect(
      composeSystemPromptAppend({
        isPrimaryOrBranch: true,
        role: "",
        instructions: AGENTS_MD,
        prompt: [{ role: "system", content: "compaction system prompt" }],
      }),
    ).toBe(`${RUNTIME_INFO_BLOCK}\n\n${AGENTS_MD}`)
  })

  test("dedupes late texts against instructions and role blocks", () => {
    const append = composeSystemPromptAppend({
      isPrimaryOrBranch: true,
      role: "Role X",
      instructions: "Shared block",
      lateSystemTexts: ["Shared block", "New block", "New block"],
      prompt: [],
    })
    expect(countOccurrences(append, "Shared block")).toBe(1)
    expect(countOccurrences(append, "New block")).toBe(1)
  })

  test("joins all system messages from prompt for standalone utility calls without fallback", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "utility system A" },
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "system", content: "utility system B" },
    ]
    expect(
      composeSystemPromptAppend({
        isPrimaryOrBranch: false,
        role: "IGNORED ROLE",
        instructions: "IGNORED INSTRUCTIONS",
        lateSystemTexts: ["IGNORED LATE"],
        preamble: "IGNORED PREAMBLE",
        prompt,
      }),
    ).toBe("utility system A\n\nutility system B")

    expect(
      composeSystemPromptAppend({
        isPrimaryOrBranch: false,
        instructions: "FALLBACK INSTRUCTIONS",
        lateSystemTexts: ["", "FALLBACK LATE"],
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      }),
    ).toBe("")

    expect(composeSystemPromptAppend({ isPrimaryOrBranch: false, prompt: [] })).toBe("")
  })

  test("includes deterministic OpenCode subagent routing and schema arguments when subagentTool is provided", () => {
    const subagentA: LanguageModelV3FunctionTool = {
      type: "function",
      name: "subagent",
      description: "Launch an OpenCode subagent",
      inputSchema: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Resume an existing subagent session" },
          prompt: { type: "string", description: "Task prompt\nSecond line ignored" },
          background: { type: "boolean", description: "Run asynchronously" },
          agent: { type: "string", enum: ["explore", "general", "build"], description: "Target agent" },
          description: { type: "string", description: "Short summary" },
        },
        required: ["prompt", "agent", "description"],
      },
    }
    const subagentReordered: LanguageModelV3FunctionTool = {
      ...subagentA,
      inputSchema: {
        type: "object",
        properties: {
          agent: subagentA.inputSchema.properties.agent,
          description: subagentA.inputSchema.properties.description,
          prompt: subagentA.inputSchema.properties.prompt,
          background: subagentA.inputSchema.properties.background,
          sessionID: subagentA.inputSchema.properties.sessionID,
        },
        required: ["agent", "description", "prompt"],
      },
    }

    const guidance = formatSubagentGuidance(subagentA)
    expect(guidance).toBe(formatSubagentGuidance(subagentReordered))
    expect(guidance).toContain("<subagent_routing>")
    expect(guidance).toContain('ServerName: "oc"')
    expect(guidance).toContain('ToolName: "subagent"')
    expect(guidance).toContain("invoke_subagent")
    expect(guidance).toContain("define_subagent")
    expect(guidance).toContain("manage_subagents")
    expect(guidance).toContain('`agent` ("explore" | "general" | "build", required): Target agent')
    expect(guidance).toContain("`description` (string, required): Short summary")
    expect(guidance).toContain("`prompt` (string, required): Task prompt")
    expect(guidance).not.toContain("Second line ignored")
    expect(guidance).toContain("`background` (boolean, optional): Run asynchronously")
    expect(guidance).toContain("`sessionID` (string, optional): Resume an existing subagent session")
    // Required parameters appear before optional parameters.
    expect(guidance.indexOf("`prompt`")).toBeLessThan(guidance.indexOf("`background`"))

    const append = composeSystemPromptAppend({
      isPrimaryOrBranch: true,
      subagentTool: subagentA,
      role: "Build role",
      instructions: AGENTS_MD,
      prompt: [],
    })
    expect(append).toBe(
      [RUNTIME_INFO_BLOCK, guidance, "# Agent role (from OpenCode)\nBuild role", AGENTS_MD].join("\n\n"),
    )

    // Standalone utility calls omit subagent routing even if a tool is passed.
    expect(
      composeSystemPromptAppend({
        isPrimaryOrBranch: false,
        subagentTool: subagentA,
        prompt: [{ role: "system", content: "utility only" }],
      }),
    ).toBe("utility only")
  })

  test("handles subagentTool with empty or missing inputSchema properties cleanly", () => {
    const bareSubagent: LanguageModelV3FunctionTool = {
      type: "function",
      name: "subagent",
      description: "Launch an OpenCode subagent",
      inputSchema: { type: "object" },
    }
    const guidance = formatSubagentGuidance(bareSubagent)
    expect(guidance).toContain("<subagent_routing>")
    expect(guidance).toContain('ServerName: "oc"')
    expect(guidance).toContain('ToolName: "subagent"')
    expect(guidance).not.toContain("`Arguments` for")
  })
})

describe("extractLateSystemAppend", () => {
  test("returns only the suffix after snapshot and empty string when absent, empty or unanchored", () => {
    const snapshot = "core prompt\n\nAGENTS.md"
    expect(extractLateSystemAppend(snapshot, snapshot)).toBe("")
    expect(extractLateSystemAppend(`${snapshot}\n\nlate plugin`, snapshot)).toBe("late plugin")
    expect(extractLateSystemAppend(snapshot, "")).toBe("")
    expect(extractLateSystemAppend("reordered\n\ncore prompt", snapshot)).toBe("")
  })

  test("uses the stable trailing instructions block when Code Mode rewrites the core prompt", () => {
    const corePrompt = "Original OpenCode core prompt before replaceCodeModeParallel."
    const instructionsText = "Stable repository and plugin instructions that are long enough to anchor."
    const pluginText = "LATE CODE MODE PLUGIN: preserve these instructions exactly."
    const snapshot = [corePrompt, instructionsText].join("\n\n")
    const rewrittenCore = "Code Mode core prompt rewritten with execute-tool parallel calling guidance."
    const finalJoined = [rewrittenCore, instructionsText, pluginText].join("\n\n")

    expect(extractLateSystemAppend(finalJoined, snapshot)).toBe(pluginText)
    const append = composeSystemPromptAppend({
      isPrimaryOrBranch: true,
      instructions: instructionsText,
      lateSystemTexts: [extractLateSystemAppend(finalJoined, snapshot)],
      prompt: [{ role: "system", content: finalJoined }],
    })
    expect(countOccurrences(append, pluginText)).toBe(1)
    expect(countOccurrences(append, instructionsText)).toBe(1)
    expect(append).not.toContain(corePrompt)
    expect(append).not.toContain(rewrittenCore)
  })

  test("recovers late text after a middle system part is mutated", () => {
    const stableTail = "STABLE FINAL SNAPSHOT BLOCK: this tail remains unchanged."
    const snapshot = ["core", "middle before mutation", stableTail].join("\n\n")
    const finalJoined = ["rewritten core", "middle AFTER mutation", stableTail, "late after mutation"].join("\n\n")
    expect(extractLateSystemAppend(finalJoined, snapshot)).toBe("late after mutation")
    expect(extractLateSystemAppend(["rewritten core", "middle AFTER mutation", "missing tail", "late"].join("\n\n"), snapshot)).toBe("")
  })

  test("anchors on short trailing AGENTS.md (<20 chars) even after Code Mode rewrites system[0]", () => {
    const corePrompt = "Long original OpenCode core prompt before Code Mode rewrite.".repeat(4)
    const shortAgents = "Be brief."
    const snapshot = [corePrompt, shortAgents].join("\n\n")
    const rewrittenCore = "CODE_MODE_REWRITTEN_CORE with parallel execute instructions.".repeat(3)
    const finalJoined = [rewrittenCore, shortAgents, "LATE_PLUGIN_RULE"].join("\n\n")

    expect(extractLateSystemAppend(finalJoined, snapshot, shortAgents)).toBe("LATE_PLUGIN_RULE")
    expect(extractLateSystemAppend(finalJoined, snapshot)).toBe("LATE_PLUGIN_RULE")
  })
})

describe("AcpLanguageModel late plugin capture", () => {
  test("carries late plugin system text through doStream when Code Mode rewrites system[0] after later plugin hook", async () => {
    const fake = makeFakeCtx({ role: "You are the build agent." })
    await Effect.runPromise(Effect.scoped(registerInstructions(fake.ctx)))
    const contextHook = fake.capturedHooks["context"]!
    const event: any = {
      sessionID: "s-late",
      agent: "build",
      model: { id: "gemini-4-neon", providerID: ACP_PROVIDER_ID },
      system: [
        { text: "Original OpenCode core prompt with full tool schema guidance.".repeat(3) },
        { text: "Be brief." },
      ],
      messages: [],
      options: {},
    }
    await Effect.runPromise(contextHook(event))

    // Later plugin runs after our hook, then OpenCode's replaceCodeModeParallel rewrites system[0].
    event.system.push({ text: "LATE_PLUGIN_AFTER_INSTRUCTIONS_HOOK: follow plugin B rules." })
    event.system[0] = { text: "REWRITTEN_CODE_MODE_CORE_PROMPT with parallel execution rules." }

    const finalJoined = event.system.map((p: any) => p.text).filter(Boolean).join("\n\n")
    let captured: any
    const fakeSessions = {
      directory: "/tmp",
      runStream: async (req: any) => {
        captured = req
        return new ReadableStream()
      },
    }
    const model = new AcpLanguageModel("gemini-4-neon", fakeSessions as any, {
      includeDefaultCustomizations: false,
      mode: "auto",
    } as any)
    await model.doStream({
      prompt: [
        { role: "system", content: finalJoined },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      headers: { "x-opencode-session-id": "s-late", "x-opencode-request-kind": "primary" },
      providerOptions: { [ACP_PROVIDER_ID]: event.options },
    } as any)

    expect(captured.systemPromptAppend).toContain("LATE_PLUGIN_AFTER_INSTRUCTIONS_HOOK: follow plugin B rules.")
    expect(countOccurrences(captured.systemPromptAppend, "Be brief.")).toBe(1)
    expect(captured.systemPromptAppend).not.toContain("REWRITTEN_CODE_MODE_CORE_PROMPT")
  })

  test("includes system text in prompt[0] when snapshot and instructions options are absent", async () => {
    let captured: any
    const fakeSessions = {
      directory: "/tmp",
      runStream: async (req: any) => {
        captured = req
        return new ReadableStream()
      },
    }
    const model = new AcpLanguageModel("gemini-4-neon", fakeSessions as any, {
      includeDefaultCustomizations: false,
      mode: "auto",
    } as any)
    await model.doStream({
      prompt: [
        { role: "system", content: "LATE_ONLY_SYSTEM_TEXT without prior hook options" },
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ],
      headers: { "x-opencode-session-id": "s-empty-snap", "x-opencode-request-kind": "primary" },
      providerOptions: { [ACP_PROVIDER_ID]: { [ACP_SYSTEM_SNAPSHOT_OPTION]: "", [ACP_SYSTEM_TAIL_ANCHOR_OPTION]: "" } },
    } as any)

    expect(captured.systemPromptAppend).toContain("LATE_ONLY_SYSTEM_TEXT without prior hook options")
  })

  test("appends OpenCode subagent routing in doStream only when subagent tool is active", async () => {
    const captured: any[] = []
    const fakeSessions = {
      directory: "/tmp",
      runStream: async (req: any) => {
        captured.push(req)
        return new ReadableStream()
      },
    }
    const model = new AcpLanguageModel("gemini-4-neon", fakeSessions as any, {
      includeDefaultCustomizations: false,
      mode: "auto",
    } as any)
    const subagentTool: LanguageModelV3FunctionTool = {
      type: "function",
      name: "subagent",
      description: "Launch subagent",
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "Agent name" },
          prompt: { type: "string", description: "Task prompt" },
        },
        required: ["agent", "prompt"],
      },
    }

    await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "delegate this" }] }],
      headers: { "x-opencode-session-id": "s-sub", "x-opencode-request-kind": "primary" },
      tools: [subagentTool],
    } as any)
    await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "no tools" }] }],
      headers: { "x-opencode-session-id": "s-sub", "x-opencode-request-kind": "primary" },
      tools: [subagentTool],
      toolChoice: { type: "none" },
    } as any)
    await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "other tools only" }] }],
      headers: { "x-opencode-session-id": "s-sub", "x-opencode-request-kind": "primary" },
      tools: [{ type: "function", name: "execute", description: "Code mode", inputSchema: { type: "object" } }],
    } as any)

    expect(captured).toHaveLength(3)
    expect(captured[0].systemPromptAppend).toContain("<subagent_routing>")
    expect(captured[0].systemPromptAppend).toContain("`agent` (string, required): Agent name")
    expect(captured[1].systemPromptAppend).not.toContain("<subagent_routing>")
    expect(captured[2].systemPromptAppend).not.toContain("<subagent_routing>")
  })
})

describe("registerInstructions", () => {
  test("registers context/generate/compaction hooks scoped to ACP provider and populates event.options without touching event.system", async () => {
    const fake = makeFakeCtx({ role: "  You are the build agent.  " })
    await Effect.runPromise(Effect.scoped(registerInstructions(fake.ctx)))

    expect(fake.registrations.map((r) => r.kind).sort()).toEqual(["compaction", "context", "generate"])
    for (const reg of fake.registrations) {
      expect(reg.providerID).toBe(ACP_PROVIDER_ID)
    }

    for (const kind of ["context", "generate", "compaction"] as const) {
      const system = realisticSystem()
      const event = makeEvent("plan", system)
      const systemBefore = structuredClone(system)
      const messagesBefore = structuredClone(event.messages)
      const toolsBefore = structuredClone(event.tools)

      await Effect.runPromise(fake.capturedHooks[kind]!(event))

      expect(event.system).toBe(system)
      expect(event.system).toEqual(systemBefore)
      expect(event.messages).toEqual(messagesBefore)
      expect(event.tools).toEqual(toolsBefore)
      expect(event.options[ACP_AGENT_OPTION]).toBe("  You are the build agent.  ")
      expect(event.options[ACP_INSTRUCTIONS_OPTION]).toBe(extractOpenCodeInstructions(system))
      expect(event.options[ACP_SYSTEM_SEEN_COUNT_OPTION]).toBe(system.length)
      expect(event.options[ACP_SYSTEM_SNAPSHOT_OPTION]).toBe(
        system.map((p) => p.text).filter(Boolean).join("\n\n"),
      )
      expect(typeof event.options[ACP_SYSTEM_SEEN_COUNT_OPTION]).toBe("number")
      expect(event.options.temperature).toBe(0.3)
      expect(event.options.existingOption).toBe("untouched")
    }

    expect(fake.requestedAgents).toEqual(["plan", "plan", "plan"])
  })

  test("Review Focus #1: captures late plugin system parts appended after our hook without duplicating earlier parts", async () => {
    const fake = makeFakeCtx({ role: "Build role prompt" })
    await Effect.runPromise(Effect.scoped(registerInstructions(fake.ctx)))

    const event = makeEvent()
    await Effect.runPromise(fake.capturedHooks.context!(event))

    const seenCount = event.options[ACP_SYSTEM_SEEN_COUNT_OPTION] as number
    expect(seenCount).toBe(3)

    // Two more plugins' context hooks run after ours and append raw SystemParts.
    const latePluginText = "LATE_PLUGIN_PROMPT: Follow plugin-added review checklist."
    const secondLateText = "SECOND_LATE_PLUGIN: Extra security rules."
    event.system.push({ text: latePluginText }, { text: secondLateText })
    const prompt = toPrompt(event.system)

    const lateTexts = extractLateSystemTexts(prompt, seenCount)
    expect(lateTexts).toEqual([latePluginText, secondLateText])

    // Primary turns and forked compaction/generate branches use isPrimaryOrBranch: true.
    const append = composeSystemPromptAppend({
      isPrimaryOrBranch: true,
      role: event.options[ACP_AGENT_OPTION] as string,
      instructions: event.options[ACP_INSTRUCTIONS_OPTION] as string,
      lateSystemTexts: lateTexts,
      preamble: "PREAMBLE",
      prompt,
    })

    expect(countOccurrences(append, latePluginText)).toBe(1)
    expect(countOccurrences(append, secondLateText)).toBe(1)
    expect(countOccurrences(append, AGENTS_MD)).toBe(1)
    expect(countOccurrences(append, SUPERPOWERS_PROMPT)).toBe(1)
    expect(countOccurrences(append, CODEMODE_GUIDANCE)).toBe(1)
    expect(append).not.toContain(OPENCODE_CORE_PROMPT)
    expect(append).not.toContain(DATE_TEXT)
    expect(append).not.toContain(ENV_TEXT)
  })

  test("handles ctx.agent.get failures gracefully with an empty role", async () => {
    const fake = makeFakeCtx({ failAgentGet: true })
    await Effect.runPromise(Effect.scoped(registerInstructions(fake.ctx)))

    for (const kind of ["context", "generate", "compaction"] as const) {
      const event = makeEvent("build")
      await Effect.runPromise(fake.capturedHooks[kind]!(event))

      expect(event.options[ACP_AGENT_OPTION]).toBe("")
      expect(event.options[ACP_INSTRUCTIONS_OPTION]).toBe(extractOpenCodeInstructions(event.system))
      expect(event.options[ACP_SYSTEM_SEEN_COUNT_OPTION]).toBe(event.system.length)
      expect(composeSystemPromptAppend({
        isPrimaryOrBranch: true,
        role: event.options[ACP_AGENT_OPTION] as string,
        instructions: event.options[ACP_INSTRUCTIONS_OPTION] as string,
        prompt: toPrompt(event.system),
      })).not.toContain("# Agent role (from OpenCode)")
    }
  })

  test("uses empty role string when agent has no system prompt", async () => {
    const fake = makeFakeCtx({ role: undefined })
    await Effect.runPromise(Effect.scoped(registerInstructions(fake.ctx)))

    const event = makeEvent()
    await Effect.runPromise(fake.capturedHooks.context!(event))
    expect(event.options[ACP_AGENT_OPTION]).toBe("")
  })
})
