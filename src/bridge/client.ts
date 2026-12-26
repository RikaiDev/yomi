/**
 * Lightweight daemon bridge client used by run.mjs.
 *
 * Reads daemon.json directly (importing mcp/daemon.ts would pull in the whole
 * server and embedder stack), verifies the daemon advertises the bridge via
 * /health, and forwards one command. Only a daemon that explicitly advertises
 * the bridge is used; an older daemon falls back to local execution instead of
 * being sent an unknown endpoint.
 */

import { readFileSync } from 'node:fs'
import { yomiDataPath } from '../util/data-dir.js'
import type { BridgeOptions, BridgeResult } from './contract.js'

interface LightDaemon {
  pid: number
  port: number
  host?: string
}

/** A wildcard bind address is reachable locally through loopback. */
function localDaemonHost(host: string | undefined): string {
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') {
    return '127.0.0.1'
  }
  return host
}

/** Bearer header for a daemon started with YOMI_DAEMON_TOKEN. */
function daemonAuthHeaders(): Record<string, string> {
  const token = process.env.YOMI_DAEMON_TOKEN
  return token ? { authorization: `Bearer ${token}` } : {}
}

function readLightDaemon(): LightDaemon | null {
  try {
    const info = JSON.parse(
      readFileSync(yomiDataPath('daemon.json'), 'utf8'),
    ) as LightDaemon | null
    if (!info?.pid || !info?.port) return null
    try {
      process.kill(info.pid, 0)
    } catch {
      return null
    }
    return info
  } catch {
    return null
  }
}

async function bridgeCapable(daemon: LightDaemon): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1000)
  try {
    const host = localDaemonHost(daemon.host)
    const res = await fetch(`http://${host}:${daemon.port}/health`, {
      signal: controller.signal,
    })
    if (!res.ok) return false
    const json = (await res.json()) as { ok?: boolean; bridge?: boolean }
    return json?.ok === true && json?.bridge === true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Forward one bridge command to the running daemon.
 *
 * @returns The command result, or null when no bridge-capable daemon exists
 *   (the caller then executes locally).
 */
export async function callDaemonBridge(
  command: string,
  args: string[],
  options: BridgeOptions = {},
): Promise<BridgeResult | null> {
  const daemon = readLightDaemon()
  if (!daemon) return null
  if (!(await bridgeCapable(daemon))) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60000)
  try {
    const host = localDaemonHost(daemon.host)
    const res = await fetch(`http://${host}:${daemon.port}/bridge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...daemonAuthHeaders() },
      body: JSON.stringify({ command, args, options }),
      signal: controller.signal,
    })
    if (!res.ok) {
      return {
        stdout: '',
        stderr: `${JSON.stringify({ error: `daemon bridge http ${res.status}` })}\n`,
        exitCode: 1,
      }
    }
    const json = (await res.json()) as Partial<BridgeResult>
    if (
      typeof json?.stdout !== 'string' ||
      typeof json?.exitCode !== 'number'
    ) {
      return {
        stdout: '',
        stderr: `${JSON.stringify({ error: 'invalid daemon bridge response' })}\n`,
        exitCode: 1,
      }
    }
    return {
      stdout: json.stdout,
      stderr: typeof json.stderr === 'string' ? json.stderr : '',
      exitCode: json.exitCode,
    }
  } catch (error: any) {
    return {
      stdout: '',
      stderr: `${JSON.stringify({ error: error?.message ?? String(error) })}\n`,
      exitCode: 1,
    }
  } finally {
    clearTimeout(timer)
  }
}
