import os from "node:os"
import path from "node:path"
import {
  resolveAcpAuthMethod,
  type AcpAuthMethodId,
} from "./client.js"

export type AcpMode = "auto" | "accept-edits" | "default" | "plan"

export interface AcpConnectionSettings {
  readonly binaryPath?: string
  readonly authMethod?: AcpAuthMethodId
  readonly geminiDir?: string
  readonly appDataDir?: string
  readonly includeDefaultCustomizations: boolean
  readonly mode: AcpMode
}

const ACP_MODES: readonly AcpMode[] = ["auto", "accept-edits", "default", "plan"]

export function expandHomeDir(p: string, homeDir: string = os.homedir()): string {
  if (p === "~") return homeDir
  if (p.startsWith("~/") || p.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, p.slice(2))
  }
  return p
}

function stringSetting(raw: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = raw[key]
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function resolveAcpConnectionSettings(
  raw: Readonly<Record<string, unknown>> = {},
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): AcpConnectionSettings {
  const binaryPath = stringSetting(raw, "binaryPath") ?? (env.AGY_BIN?.trim() || undefined)
  const rawAuthMethod = stringSetting(raw, "authMethod")
  const authMethod =
    rawAuthMethod === "oauth-personal" ||
    rawAuthMethod === "oauth-business" ||
    rawAuthMethod === "gemini-api-key" ||
    rawAuthMethod === "agent-platform"
      ? rawAuthMethod
      : resolveAcpAuthMethod(env)
  const rawGeminiDir = stringSetting(raw, "geminiDir")
  const rawAppDataDir = stringSetting(raw, "appDataDir")
  const rawMode = stringSetting(raw, "mode")
  const mode = ACP_MODES.includes(rawMode as AcpMode) ? (rawMode as AcpMode) : "auto"
  const includeDefaultCustomizations =
    typeof raw.includeDefaultCustomizations === "boolean"
      ? raw.includeDefaultCustomizations
      : env.ANTIGRAVITY_ACP_INCLUDE_DEFAULT_CUSTOMIZATIONS === "1"

  return {
    ...(binaryPath ? { binaryPath } : {}),
    ...(authMethod ? { authMethod } : {}),
    ...(rawGeminiDir ? { geminiDir: path.resolve(expandHomeDir(rawGeminiDir, homeDir)) } : {}),
    ...(rawAppDataDir ? { appDataDir: path.resolve(expandHomeDir(rawAppDataDir, homeDir)) } : {}),
    includeDefaultCustomizations,
    mode,
  }
}
