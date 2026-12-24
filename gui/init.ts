import plugin from "@opencode/plugin"
import { buildMenuRows, pillLabel, type GuiAcpMode, type GuiAcpState } from "./model"

const RPC_ID = "antigravity-acp"
const PROVIDER_ID = "antigravity-acp"
const STALE_MS = 2_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isGuiAcpState(value: unknown): value is GuiAcpState {
  if (!isRecord(value)) return false
  return (
    typeof value.sessionID === "string" &&
    typeof value.mode === "string" &&
    typeof value.effectiveMode === "string"
  )
}

// Server.RpcAsync wraps input in `{ input }` and leaves res.json as the raw HTTP envelope `{ output: ... }`.
function readStateOutput(res: ServerResponse<unknown>): GuiAcpState | undefined {
  if (!res.ok || !isRecord(res.json)) return undefined
  if (isGuiAcpState(res.json)) return res.json
  if (isGuiAcpState(res.json.output)) return res.json.output
  if (isRecord(res.json.data) && isGuiAcpState(res.json.data.output)) return res.json.data.output
  return undefined
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const states = new Map<string, GuiAcpState>()
  const lastFetch = new Map<string, number>()
  const inFlight = new Set<string>()
  const changed = ctx.CreateSignal()

  const optionsFor = (directory?: string): ServerRequestOptions | undefined =>
    directory ? { directory } : undefined

  async function refresh(
    sessionID: string,
    directory?: string,
    force = false,
  ): Promise<void> {
    if (inFlight.has(sessionID)) return
    const last = lastFetch.get(sessionID) ?? 0
    if (!force && states.has(sessionID) && Date.now() - last < STALE_MS) return

    inFlight.add(sessionID)
    lastFetch.set(sessionID, Date.now())
    try {
      const res = await Server.RpcAsync<unknown>(
        RPC_ID,
        "getState",
        { sessionID },
        optionsFor(directory),
      )
      const next = readStateOutput(res)
      if (next) {
        states.set(sessionID, next)
        changed.Fire()
      }
    } catch {
      // Keep last known cached state; show() retries once stale.
    } finally {
      inFlight.delete(sessionID)
    }
  }

  ctx.AddComposerPill({
    id: "antigravity-acp",
    show(props) {
      changed.Version()
      const model = Composer.Model()
      if (model?.providerId && model.providerId !== PROVIDER_ID) return undefined

      const state = states.get(props.sessionId)
      const last = lastFetch.get(props.sessionId) ?? 0
      if (
        !inFlight.has(props.sessionId) &&
        (state === undefined || Date.now() - last > STALE_MS)
      ) {
        void refresh(props.sessionId, props.directory).catch(() => {})
      }

      const applyRpc = (call: () => Promise<ServerResponse<unknown>>) => {
        void (async () => {
          try {
            const next = readStateOutput(await call())
            if (next) {
              states.set(props.sessionId, next)
              lastFetch.set(props.sessionId, Date.now())
              changed.Fire()
            } else {
              await refresh(props.sessionId, props.directory, true)
            }
          } catch {
            await refresh(props.sessionId, props.directory, true).catch(() => {})
          }
        })().catch(() => {})
      }

      return {
        label: pillLabel(state),
        icon: "sliders",
        title: "Antigravity ACP",
        rows: [
          ...buildMenuRows(state, {
            onSetMode: (mode: GuiAcpMode) =>
              applyRpc(() =>
                Server.RpcAsync<unknown>(
                  RPC_ID,
                  "setMode",
                  { sessionID: props.sessionId, mode },
                  optionsFor(props.directory),
                ),
              ),
            onReset: () =>
              applyRpc(() =>
                Server.RpcAsync<unknown>(
                  RPC_ID,
                  "resetSession",
                  { sessionID: props.sessionId },
                  optionsFor(props.directory),
                ),
              ),
            onReloadModels: () =>
              applyRpc(() =>
                Server.RpcAsync<unknown>(
                  RPC_ID,
                  "reloadModels",
                  {},
                  optionsFor(props.directory),
                ),
              ),
          }),
        ],
      }
    },
  })
})
