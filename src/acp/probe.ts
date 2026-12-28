import fs from "node:fs"
import path from "node:path"
import {
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildModelCatalog,
  hasLiveModelCatalog,
  resolveAgyBinary,
  type AcpDiscoveredModel,
  type AcpProcessOptions,
} from "./client.js"
import type { AcpConnectionSettings } from "./options.js"

export interface AcpProbeResult {
  readonly version?: string
  readonly models: readonly AcpDiscoveredModel[]
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(filePath, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function isBinaryAvailable(binary: string, cwd: string): boolean {
  if (binary.includes("/") || binary.includes("\\") || path.isAbsolute(binary)) {
    const resolved = path.isAbsolute(binary) ? binary : path.resolve(cwd, binary)
    return isExecutableFile(resolved)
  }

  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const candidates =
    process.platform === "win32"
      ? [
          binary,
          ...Array.from(
            new Set(
              (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
                .split(";")
                .flatMap((ext) => [binary + ext.toLowerCase(), binary + ext.toUpperCase()]),
            ),
          ),
        ]
      : [binary]

  for (const dir of dirs) {
    for (const name of candidates) {
      if (isExecutableFile(path.join(dir, name))) return true
    }
  }
  return false
}

function isNotFoundError(err: unknown): boolean {
  return (
    err instanceof AgyNotFoundError ||
    (err as { name?: unknown } | null | undefined)?.name === "AgyNotFoundError" ||
    (err as { code?: unknown } | null | undefined)?.code === "ENOENT"
  )
}

export async function probeAcp(input: {
  readonly cwd: string
  readonly settings: AcpConnectionSettings
  readonly createProc?: (opts: AcpProcessOptions) => AcpProcess
}): Promise<AcpProbeResult> {
  const { cwd, settings } = input
  const binary = settings.binaryPath || resolveAgyBinary()

  // Always validate an explicit binaryPath. When using the default lookup with an injected
  // createProc, let the injected factory's initialize() surface AgyNotFoundError itself.
  if ((settings.binaryPath || !input.createProc) && !isBinaryAvailable(binary, cwd)) {
    throw new AgyNotFoundError(binary)
  }

  let proc: AcpProcess | undefined
  let sessionId: string | undefined
  try {
    const createProc = input.createProc ?? ((opts: AcpProcessOptions) => new AcpProcess(opts))
    proc = createProc({
      cwd,
      binaryPath: settings.binaryPath,
      includeDefaultCustomizations: settings.includeDefaultCustomizations,
      geminiDir: settings.geminiDir,
      appDataDir: settings.appDataDir,
      dangerouslySkipPermissions: false,
    })

    const init = await proc.initialize()
    await proc.authenticate(settings.authMethod ? { methodId: settings.authMethod } : undefined)

    const sess = await proc.newSession({ cwd, mcpServers: [] })
    if (sess?.sessionId !== undefined && sess?.sessionId !== null) {
      sessionId = String(sess.sessionId)
    }

    const models = hasLiveModelCatalog(sess) ? buildModelCatalog(sess) : FALLBACK_MODELS
    const version =
      typeof init?.agentInfo?.version === "string"
        ? init.agentInfo.version
        : typeof init?.version === "string"
          ? init.version
          : undefined

    return { version, models }
  } catch (err) {
    if (isNotFoundError(err)) {
      throw err instanceof AgyNotFoundError ? err : new AgyNotFoundError(binary)
    }
    throw err instanceof Error ? err : new Error(String(err))
  } finally {
    if (proc) {
      if (sessionId !== undefined) {
        try {
          await proc.closeSession(sessionId)
        } catch {}
      }
      try {
        await proc.dispose()
      } catch {}
    }
  }
}
