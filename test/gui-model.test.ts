import { describe, expect, test } from "bun:test"
import {
  MODE_LABELS,
  buildMenuRows,
  pillLabel,
  type GuiAcpMode,
  type GuiAcpState,
} from "../gui/model"

function makeState(overrides: Partial<GuiAcpState> = {}): GuiAcpState {
  return {
    sessionID: "ses_1",
    mode: "auto",
    effectiveMode: "auto",
    starting: false,
    acpSessionId: "acp_1",
    connected: true,
    busy: false,
    modelCount: 9,
    relayedToolCount: 3,
    lastError: null,
    cooldownUntil: null,
    ...overrides,
  }
}

function makeHandlers() {
  const calls = {
    setMode: [] as GuiAcpMode[],
    reset: 0,
    reloadModels: 0,
  }
  const handlers = {
    onSetMode: (mode: GuiAcpMode) => {
      calls.setMode.push(mode)
    },
    onReset: () => {
      calls.reset += 1
    },
    onReloadModels: () => {
      calls.reloadModels += 1
    },
  }
  return { handlers, calls }
}

describe("GUI model: MODE_LABELS and pillLabel", () => {
  test("MODE_LABELS maps the four ACP modes to exact labels", () => {
    expect(MODE_LABELS).toEqual({
      auto: "Auto",
      "accept-edits": "Accept edits",
      default: "Ask",
      plan: "Plan",
    })
    expect(Object.keys(MODE_LABELS)).toEqual(["auto", "accept-edits", "default", "plan"])
  })

  test("pillLabel shows ACP for missing state", () => {
    expect(pillLabel(undefined)).toBe("ACP")
    expect(pillLabel(null)).toBe("ACP")
  })

  test("pillLabel shows configured label for connected states without agent override", () => {
    const cases: Array<[GuiAcpMode, string]> = [
      ["auto", "ACP: Auto"],
      ["accept-edits", "ACP: Accept edits"],
      ["default", "ACP: Ask"],
      ["plan", "ACP: Plan"],
    ]
    for (const [mode, expected] of cases) {
      expect(pillLabel(makeState({ mode, effectiveMode: mode, connected: true }))).toBe(expected)
    }
  })

  test("pillLabel shows Plan (agent) when effectiveMode differs from mode", () => {
    for (const mode of ["auto", "accept-edits", "default"] as const) {
      expect(pillLabel(makeState({ mode, effectiveMode: "plan", connected: true }))).toBe(
        "ACP: Plan (agent)",
      )
    }
  })

  test("pillLabel adds starting ellipsis or disconnected hint when not connected", () => {
    expect(pillLabel(makeState({ connected: false, starting: true }))).toBe("ACP: Auto…")
    expect(pillLabel(makeState({ connected: false, starting: false }))).toBe("ACP: Auto (off)")
    expect(
      pillLabel(
        makeState({ mode: "default", effectiveMode: "default", connected: false, starting: false }),
      ),
    ).toBe("ACP: Ask (off)")
    expect(
      pillLabel(
        makeState({ mode: "auto", effectiveMode: "plan", connected: false, starting: false }),
      ),
    ).toBe("ACP: Plan (agent) (off)")
    // starting=true but already connected is treated as connected.
    expect(pillLabel(makeState({ connected: true, starting: true }))).toBe("ACP: Auto")
  })
})

describe("GUI model: buildMenuRows", () => {
  const expectedIds = [
    "mode-auto",
    "mode-accept-edits",
    "mode-default",
    "mode-plan",
    "status",
    "reset-session",
    "reload-models",
  ]

  test("returns deterministic row ids and labels in order", () => {
    const { handlers } = makeHandlers()
    const rows = buildMenuRows(makeState(), handlers)
    expect(rows.map((r) => r.id)).toEqual(expectedIds)
    expect(rows.slice(0, 4).map((r) => r.label)).toEqual([
      "Auto",
      "Accept edits",
      "Ask",
      "Plan",
    ])
    expect(rows[5]!.label).toBe("Reset session")
    expect(rows[6]!.label).toBe("Reload models")
  })

  test("marks only the configured mode row with ✓ and leaves others without detail", () => {
    const { handlers } = makeHandlers()
    for (const mode of ["auto", "accept-edits", "default", "plan"] as const) {
      const rows = buildMenuRows(makeState({ mode }), handlers)
      const modeRows = rows.slice(0, 4)
      for (const r of modeRows) {
        if (r.id === `mode-${mode}`) {
          expect(r.detail).toBe("✓")
        } else {
          expect("detail" in r).toBe(false)
        }
      }
    }

    const unloaded = buildMenuRows(undefined, handlers)
    for (const r of unloaded.slice(0, 4)) {
      expect("detail" in r).toBe(false)
    }
  })

  test("status row detail reflects agent plan override, connection, and busy/loading states", () => {
    const { handlers } = makeHandlers()
    const detailOf = (s?: GuiAcpState) =>
      buildMenuRows(s, handlers).find((r) => r.id === "status")!.detail

    expect(detailOf(undefined)).toBe("Loading…")
    expect(detailOf(makeState({ mode: "auto", effectiveMode: "plan", connected: false }))).toBe(
      "Plan (OpenCode agent)",
    )
    expect(detailOf(makeState({ mode: "default", effectiveMode: "plan" }))).toBe(
      "Plan (OpenCode agent)",
    )
    expect(detailOf(makeState({ connected: false, starting: true }))).toBe("Starting…")
    expect(detailOf(makeState({ connected: true, busy: true }))).toBe("Busy")
    expect(detailOf(makeState({ connected: true, busy: false }))).toBe("Connected")
    expect(detailOf(makeState({ connected: false, starting: false }))).toBe("Disconnected")
  })

  test("status row is non-clickable and invokes no handler", () => {
    const { handlers, calls } = makeHandlers()
    const rows = buildMenuRows(makeState({ effectiveMode: "plan", mode: "auto" }), handlers)
    const status = rows.find((r) => r.id === "status")!
    expect(typeof status.run).toBe("function")
    expect(() => status.run()).not.toThrow()
    expect(calls.setMode).toEqual([])
    expect(calls.reset).toBe(0)
    expect(calls.reloadModels).toBe(0)
  })

  test("clicking each mode row calls onSetMode with that exact mode and no other handler", () => {
    const cases: Array<[string, GuiAcpMode]> = [
      ["mode-auto", "auto"],
      ["mode-accept-edits", "accept-edits"],
      ["mode-default", "default"],
      ["mode-plan", "plan"],
    ]
    for (const [id, expectedMode] of cases) {
      const { handlers, calls } = makeHandlers()
      const rows = buildMenuRows(makeState({ mode: "plan" }), handlers)
      rows.find((r) => r.id === id)!.run()
      expect(calls.setMode).toEqual([expectedMode])
      expect(calls.reset).toBe(0)
      expect(calls.reloadModels).toBe(0)
    }
  })

  test("reset-session and reload-models rows call their own handlers with no args", () => {
    {
      const { handlers, calls } = makeHandlers()
      const rows = buildMenuRows(makeState(), handlers)
      rows.find((r) => r.id === "reset-session")!.run()
      expect(calls.reset).toBe(1)
      expect(calls.setMode).toEqual([])
      expect(calls.reloadModels).toBe(0)
    }
    {
      const { handlers, calls } = makeHandlers()
      const rows = buildMenuRows(makeState(), handlers)
      rows.find((r) => r.id === "reload-models")!.run()
      expect(calls.reloadModels).toBe(1)
      expect(calls.setMode).toEqual([])
      expect(calls.reset).toBe(0)
    }
  })
})
