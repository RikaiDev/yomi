/**
 * The `logout` MCP tool: revoke the LINE session server-side and clear the
 * stored credentials. The one intentional inverse of `login`.
 */

import type { LineProtocolService } from '../../line/core/service.js'

/**
 * Log out: attempt the server-side logout, then clear the local session
 * regardless of the remote result (the runtime owns that ordering).
 *
 * @param service - LineProtocolService (may or may not have a live session).
 * @returns A tool result describing what happened.
 */
export async function handleLogout(service: LineProtocolService) {
  const hadSession = Boolean(service.client)
  await service.logout()
  const text = hadSession
    ? 'Logged out from LINE. The stored credentials were cleared; call `login` to sign in again.'
    : 'No live session — already logged out. Credentials are cleared; call `login` to sign in.'
  return {
    content: [{ type: 'text' as const, text }],
  }
}
