/**
 * Login step tracing shared by the QR, email and phone flows.
 *
 * A trace line names the protocol call, its HTTP status and the LINE error
 * code when the reply is an application error. It never contains the raw
 * reply: login replies carry PINs, session ids, the auth and refresh tokens
 * and the E2EE keychain, and a terminal or a container log is no place for
 * them. Lines are printed only with YOMI_DEBUG_LOGIN=1.
 */

/** Environment switch that turns login tracing on. */
export const LOGIN_TRACE_ENV = 'YOMI_DEBUG_LOGIN'

/**
 * Read the LINE error code out of a decoded reply, if it is an error.
 *
 * @param result - A decoded Thrift reply (yomi decoder shape).
 * @returns The application-error code, or null for a success reply.
 */
export function loginReplyErrorCode(result: unknown): number | null {
  const fields = (result as { fields?: Record<string, any> } | null)?.fields
  const code = fields?.[1]?.[1]
  return typeof code === 'number' && Number.isFinite(code) ? code : null
}

/**
 * Format one trace line without any reply content.
 *
 * @param label - The protocol call.
 * @param result - Its decoded reply.
 * @param statusCode - The HTTP status, when known.
 * @returns A single line: time, label, status and outcome.
 */
export function formatLoginTrace(
  label: string,
  result: unknown,
  statusCode?: unknown,
): string {
  const code = loginReplyErrorCode(result)
  const outcome = code === null ? 'ok' : `error=${code}`
  return `[${new Date().toISOString()}] ${label} status=${statusCode ?? '-'} ${outcome}`
}

/**
 * Print a trace line to stderr when login tracing is on.
 *
 * @param flow - The login flow tag, e.g. QR, EMAIL, PWLESS.
 * @param line - A line from formatLoginTrace.
 */
export function printLoginTrace(flow: string, line: string): void {
  if (process.env[LOGIN_TRACE_ENV] === '1') {
    console.error(`[${flow}-TRACE] ${line}`)
  }
}
