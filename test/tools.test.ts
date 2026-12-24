import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { MCP_TOOL_PREFIX, NATIVE_SHADOWED_TOOLS, buildRelayCatalog, shortToolName } from "../src/tools/names.js"
import { McpRelayServer } from "../src/tools/mcp-relay.js"

describe("tool naming & verbatim MCP relay", () => {
  test("shortToolName keeps valid short names and hashes names exceeding 64-char prefixed budget", () => {
    expect(shortToolName("execute")).toBe("execute")
    const long = "very_long_plugin_namespace_with_many_segments_exceeding_the_sixty_four_char_limit"
    const s = shortToolName(long)
    expect((MCP_TOOL_PREFIX + s).length).toBeLessThanOrEqual(64)
    expect(s).toMatch(/^[a-zA-Z0-9_-]+_[0-9a-f]{10}$/)
    expect(shortToolName(long)).toBe(s)
  })

  test("shortToolName sanitizes special characters and enforces the exact prefix budget", () => {
    const budget = 64 - MCP_TOOL_PREFIX.length
    expect(budget).toBe(57)
    expect(shortToolName("a".repeat(budget))).toBe("a".repeat(budget))
    const over = shortToolName("a".repeat(budget + 1))
    expect(MCP_TOOL_PREFIX + over).toHaveLength(64)
    expect(over).toMatch(/^[a-zA-Z0-9_-]+_[0-9a-f]{10}$/)

    const expectedHash = createHash("sha256").update("my_plugin:search").digest("hex").slice(0, 10)
    expect(shortToolName("my_plugin:search")).toBe(`my_plugin_search_${expectedHash}`)
    expect(shortToolName("my_plugin:search")).not.toBe(shortToolName("my_plugin?search"))
    expect(NATIVE_SHADOWED_TOOLS.has("read")).toBe(true)
    expect(NATIVE_SHADOWED_TOOLS.has("execute")).toBe(false)
  })

  test("buildRelayCatalog filters native-shadowed tools and preserves custom/MCP/plugin tools verbatim", () => {
    const tools: LanguageModelV3FunctionTool[] = [
      { type: "function", name: "read", description: "read", inputSchema: { type: "object" } },
      { type: "function", name: "bash", description: "bash", inputSchema: { type: "object" } },
      { type: "function", name: "question", description: "question", inputSchema: { type: "object" } },
      { type: "function", name: "execute", description: "Run tools.opencode.session_move and MCPs", inputSchema: { type: "object" } },
      { type: "function", name: "my_plugin:search", description: "Plugin tool", inputSchema: { type: "object" } },
    ]
    const catalog = buildRelayCatalog(tools)
    expect(catalog.descriptors.map((d) => d.name)).toEqual(["execute", shortToolName("my_plugin:search")])
    expect(catalog.descriptors[0]!.description).toContain("tools.opencode.session_move")
    expect(catalog.safeToOriginal.get(shortToolName("my_plugin:search"))).toBe("my_plugin:search")
    expect(catalog.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  test("buildRelayCatalog skips provider/native tools, normalizes schemas, and hashes canonically", () => {
    const extra: LanguageModelV3FunctionTool[] = [
      { type: "function", name: ACP_PROVIDER_ID, description: "self", inputSchema: { type: "object" } },
      { type: "function", name: "write", description: "native", inputSchema: { type: "object" } },
      {
        type: "function",
        name: "zeta",
        description: "Use tools.opencode.session_move",
        inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", properties: { a: { type: "string" } } } as any,
      },
      { type: "function", name: "alpha", description: "Alpha", inputSchema: { type: "object" } },
    ]
    const forward = buildRelayCatalog(extra)
    const reversed = buildRelayCatalog([...extra].reverse())

    expect(forward.descriptors.map((d) => d.name)).toEqual(["zeta", "alpha"])
    expect(forward.safeToOriginal.size).toBe(2)
    expect(forward.descriptors[0]).toEqual({
      name: "zeta",
      description: expect.stringContaining("tools.opencode.session_move"),
      inputSchema: { type: "object", properties: { a: { type: "string" } } },
    })
    expect(forward.hash).toBe(reversed.hash)

    const changed = buildRelayCatalog([
      ...extra.slice(0, 2),
      { ...extra[2]!, description: "changed" },
      extra[3]!,
    ])
    expect(changed.hash).not.toBe(forward.hash)
  })

  test("McpRelayServer tools/list serves descriptions verbatim without stripping tools.opencode.*", async () => {
    const server = new McpRelayServer({
      getTools: () => [{ name: "execute", description: "Use tools.opencode.session_move", inputSchema: { type: "object" } }],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    })
    await server.start()
    try {
      const res = await fetch(server.urlForSession("s1"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
      const json = (await res.json()) as any
      expect(json.result.tools[0].description).toBe("Use tools.opencode.session_move")
    } finally {
      await server.stop()
    }
  })

  test("McpRelayServer forwards tools/call and rejects missing or invalid bearer tokens", async () => {
    const calls: { sessionID: string; toolName: string; args: unknown }[] = []
    const server = new McpRelayServer({
      getTools: () => [],
      callTool: async (sessionID, toolName, args) => {
        calls.push({ sessionID, toolName, args })
        return { content: [{ type: "text", text: "round-trip" }] }
      },
    })
    await server.start()
    try {
      const url = server.urlForSession("s1")
      for (const authorization of [undefined, "Bearer wrong"]) {
        const headers: Record<string, string> = { "Content-Type": "application/json" }
        if (authorization) headers.Authorization = authorization
        const unauthorized = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { code: "1+1" } } }),
        })
        expect(unauthorized.status).toBe(401)
      }

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "execute", arguments: { code: "1+1" } } }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "round-trip" }] } })
      expect(calls).toEqual([{ sessionID: "s1", toolName: "execute", args: { code: "1+1" } }])

      const getRes = await fetch(url, { headers: { Authorization: `Bearer ${server.token}` } })
      expect(getRes.status).toBe(405)
      const deleteRes = await fetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${server.token}` } })
      expect(deleteRes.status).toBe(200)
      const notifyRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      })
      expect(notifyRes.status).toBe(202)
      expect(server.authHeaders()).toEqual([{ name: "Authorization", value: `Bearer ${server.token}` }])
    } finally {
      await server.stop()
    }
  })
})
