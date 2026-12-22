/**
 * Tests for MCP integrator and skill installation hygiene.
 * Ensures the agent skill definition never drifts from registered tools in TOOLS.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ClientTarget,
  getClientTargets,
  getYomiMcpDefinition,
  integrateClient,
} from './integrator.js'
import { TOOLS } from './tools.js'

describe('MCP Integrator', () => {
  test('returns known client targets including desktop and CLI runners', () => {
    const targets = getClientTargets()
    const ids = targets.map((t) => t.id)
    expect(ids).toContain('claude-desktop')
    expect(ids).toContain('codex-desktop')
    expect(ids).toContain('cursor')
    expect(ids).toContain('claude-cli')
  })

  test('getYomiMcpDefinition produces executable npx invocation', () => {
    const def = getYomiMcpDefinition()
    expect(def.command).toBeDefined()
    expect(def.args).toContain('@rikaidev/yomi')
  })

  test('skill template tools exist in registered TOOLS without drift', async () => {
    // Read the skill file template from integrator
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')

    const integratorPath = fileURLToPath(
      new URL('integrator.ts', import.meta.url),
    )
    const source = readFileSync(integratorPath, 'utf8')

    // Find the skillContent template inside integrator.ts
    const match = source.match(
      /const skillContent = `([\s\S]*?)`\n\n\s*const skillDirs/,
    )
    expect(match).not.toBeNull()
    const skillContent = match![1]

    // Verify phantom tools are absent
    expect(skillContent).not.toContain('get_recent_messages')

    // Extract tool names cited in escaped backticks (\`tool_name\`) under Reading and Writing
    const toolRegex = /\\`([a-z_]+)\\`/g
    const mentionedTools = new Set<string>()
    for (const match of skillContent.matchAll(toolRegex)) {
      const name = match[1]
      // Exclude CLI command references like `yomi`
      if (name !== 'yomi') {
        mentionedTools.add(name)
      }
    }

    const registeredNames = new Set(TOOLS.map((t) => t.name))

    for (const tool of mentionedTools) {
      expect(registeredNames.has(tool)).toBe(true)
    }

    // Verify key expected tools are documented in the skill
    expect(mentionedTools.has('list_conversations')).toBe(true)
    expect(mentionedTools.has('get_chat_messages')).toBe(true)
    expect(mentionedTools.has('send_message')).toBe(true)
    expect(mentionedTools.has('unsend_message')).toBe(true)
  })

  test('skill tells the agent to use the mounted tools before starting a server', async () => {
    // An agent that cannot see the yomi tools used to conclude that the
    // server was gone and start one by hand. The skill has to state the
    // order of operations, so a missing registration reads as a missing
    // registration instead of a missing server.
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')

    const integratorPath = fileURLToPath(
      new URL('integrator.ts', import.meta.url),
    )
    const source = readFileSync(integratorPath, 'utf8')

    const match = source.match(
      /const skillContent = `([\s\S]*?)`\n\n\s*const skillDirs/,
    )
    expect(match).not.toBeNull()
    const skillContent = match![1]

    expect(skillContent).toContain('call them directly')
    expect(skillContent).toContain(
      'Start the server yourself only when they are absent',
    )
  })
})

describe("Writing another tool's settings", () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'yomi-integrator-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const target = (
    file: string,
    configType: ClientTarget['configType'],
  ): ClientTarget => ({
    id: 'sample',
    name: 'Sample',
    configPath: join(dir, file),
    configType,
  })

  test('leaves a JSON file it cannot read exactly as it was', () => {
    for (const broken of [
      '{ "theme": "dark", // note\n }',
      '[]',
      '{"mcpServers": []}',
    ]) {
      const client = target('broken.json', 'mcpServers')
      writeFileSync(client.configPath, broken)
      expect(integrateClient(client).success).toBe(false)
      expect(readFileSync(client.configPath, 'utf8')).toBe(broken)
    }
  })

  test('keeps the other settings and servers in a JSON file', () => {
    const client = target('ok.json', 'mcpServers')
    writeFileSync(
      client.configPath,
      JSON.stringify({
        theme: 'dark',
        mcpServers: { other: { command: 'x' } },
      }),
    )
    expect(integrateClient(client).success).toBe(true)
    const saved = JSON.parse(readFileSync(client.configPath, 'utf8'))
    expect(saved.theme).toBe('dark')
    expect(Object.keys(saved.mcpServers)).toEqual(['other', 'yomi'])
  })

  test('Codex reads config.toml, so that is the file to write', () => {
    const codex = getClientTargets().find((t) => t.id === 'codex-desktop')
    expect(codex?.configPath.endsWith(join('.codex', 'config.toml'))).toBe(true)
    expect(codex?.configType).toBe('codexToml')
  })

  test('adds one Yomi table to TOML and keeps every line already there', () => {
    const client = target('config.toml', 'codexToml')
    const original =
      '# my notes\nmodel = "x"\n\n[mcp_servers.other]\ncommand = "y"\n'
    writeFileSync(client.configPath, original)
    expect(integrateClient(client).success).toBe(true)
    const saved = readFileSync(client.configPath, 'utf8')
    expect(saved.startsWith(original)).toBe(true)
    expect(saved).toContain('[mcp_servers.yomi]')

    expect(integrateClient(client).success).toBe(true)
    expect(readFileSync(client.configPath, 'utf8')).toBe(saved)
  })

  test('leaves TOML it cannot extend exactly as it was', () => {
    for (const text of [
      'model = \n',
      'mcp_servers = { other = { command = "y" } }\n',
    ]) {
      const client = target('config.toml', 'codexToml')
      writeFileSync(client.configPath, text)
      expect(integrateClient(client).success).toBe(false)
      expect(readFileSync(client.configPath, 'utf8')).toBe(text)
    }
  })
})
