export type GuiAcpMode = "auto" | "accept-edits" | "default" | "plan"

export interface GuiAcpState {
  readonly sessionID: string
  readonly mode: GuiAcpMode
  readonly effectiveMode: GuiAcpMode
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
}

export interface GuiMenuHandlers {
  readonly onSetMode: (mode: GuiAcpMode) => void
  readonly onReset: () => void
  readonly onReloadModels: () => void
}

export interface GuiMenuRow {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly run: () => void
}

export const MODE_LABELS: Record<GuiAcpMode, string> = {
  auto: "Auto",
  "accept-edits": "Accept edits",
  default: "Ask",
  plan: "Plan",
}

const MODE_ORDER: readonly GuiAcpMode[] = ["auto", "accept-edits", "default", "plan"]

export function pillLabel(state?: GuiAcpState | null): string {
  if (!state) return "ACP"
  const base =
    state.effectiveMode !== state.mode
      ? `ACP: ${MODE_LABELS[state.effectiveMode]} (agent)`
      : `ACP: ${MODE_LABELS[state.mode]}`
  if (state.connected) return base
  return state.starting ? `${base}…` : `${base} (off)`
}

function statusDetail(state?: GuiAcpState): string {
  if (!state) return "Loading…"
  if (state.effectiveMode !== state.mode) return "Plan (OpenCode agent)"
  if (state.starting && !state.connected) return "Starting…"
  if (state.connected) return state.busy ? "Busy" : "Connected"
  return "Disconnected"
}

export function buildMenuRows(
  state: GuiAcpState | undefined,
  handlers: GuiMenuHandlers,
): ReadonlyArray<GuiMenuRow> {
  const rows: GuiMenuRow[] = MODE_ORDER.map((mode) => ({
    id: `mode-${mode}`,
    label: MODE_LABELS[mode],
    ...(state?.mode === mode ? { detail: "✓" } : {}),
    run: () => handlers.onSetMode(mode),
  }))
  rows.push(
    {
      id: "status",
      label: "Status",
      detail: statusDetail(state),
      run: () => {},
    },
    {
      id: "reset-session",
      label: "Reset session",
      run: () => handlers.onReset(),
    },
    {
      id: "reload-models",
      label: "Reload models",
      run: () => handlers.onReloadModels(),
    },
  )
  return rows
}
