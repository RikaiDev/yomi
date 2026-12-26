/**
 * Contract between the desktop CLI bridge and the shared daemon.
 *
 * One allowlist owns which commands may run inside the daemon, so run.mjs
 * (proxy) and the daemon route cannot drift. Keep this module dependency-free:
 * run.mjs imports it before deciding whether to proxy.
 */

export interface BridgeOptions {
  /** Raw stdin payload for stdin-driven commands (attention-classify). */
  stdin?: string
  /** Mention targets parsed from YOMI_MENTIONS_JSON before proxying. */
  mentions?: Array<{ mid: string; name: string }>
}

export interface BridgeResult {
  stdout: string
  stderr: string
  exitCode: number
}

export const BRIDGE_COMMANDS = [
  'chats',
  'conversations',
  'desktop-inbox',
  'desktop-startup-messages',
  'messages',
  'chat-messages',
  'rich-menu',
  'attention-classify',
  'list-stickers',
  'sticker-previews',
  'send-sticker',
  'send-message',
  'unsend-message',
  'unsend',
  'send-image',
  'send-file',
  'send-audio',
  'media-preview',
  'mark-read',
  'set-chat-muted',
  'summary',
  'recent',
  'query',
  'ambient-observe',
] as const

const BRIDGE_COMMAND_SET: ReadonlySet<string> = new Set(BRIDGE_COMMANDS)

/** Whether the command is executed through the shared bridge implementation. */
export function isBridgeCommand(command: string): boolean {
  return BRIDGE_COMMAND_SET.has(command)
}

/** Whether the command consumes stdin before execution. */
export function bridgeCommandReadsStdin(command: string): boolean {
  return command === 'attention-classify'
}

/**
 * Parse the environment side-channel both the CLI bridge and the daemon
 * command API accept. One parser, so a caller sending YOMI_MENTIONS_JSON over
 * /bridge, /api/v1/commands or a spawned process yields identical options.
 */
export function bridgeOptionsFromEnvironment(
  environment: Record<string, string | undefined>,
): BridgeOptions {
  const options: BridgeOptions = {}
  const mentions = environment.YOMI_MENTIONS_JSON
  if (mentions) {
    try {
      const parsed = JSON.parse(mentions)
      if (Array.isArray(parsed)) {
        options.mentions = parsed.filter(
          (item: any): item is { mid: string; name: string } =>
            typeof item?.mid === 'string' && typeof item?.name === 'string',
        )
      }
    } catch {
      options.mentions = []
    }
  }
  return options
}
