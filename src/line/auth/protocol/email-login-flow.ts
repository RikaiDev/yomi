import { LineClient } from '../../client/index.js'
import { LineEmailLogin } from '../email/index.js'
import { initE2EE } from './e2ee-bootstrap.js'

/**
 * Perform email+password login and initialize the service client.
 *
 * The reference-implementation-recommended login for assistant-driven
 * sessions: no push prompt, only the PIN the user types on the primary
 * phone (see ../email/index.ts for the protocol rationale).
 *
 * @param service - The LINE protocol service instance
 * @param identity - The matrix cell's identity ('primary' | 'secondary')
 * @param email - LINE account email
 * @param password - LINE account password
 * @param loggingInState - State to set during login
 * @param connectedState - State to set on successful login
 * @param errorState - State to set on login failure
 * @returns Promise resolving to login result
 */
export async function performEmailLogin(
  service,
  identity: 'primary' | 'secondary',
  email,
  password,
  loggingInState,
  connectedState,
  errorState,
) {
  // Never write login progress to stdout: under the MCP stdio transport
  // stdout IS the JSON-RPC channel. Route through the service logger.
  const log = service.startupFlowLogger ?? service.logger
  service.setState(loggingInState)
  service.emailLogin = new LineEmailLogin({ ...service.config, identity })

  for (const evt of ['pinCreated', 'error']) {
    service.emailLogin.on(evt, (...args) => service.emit(evt, ...args))
  }

  try {
    const result = await service.emailLogin.login(email, password)
    log?.info?.('login.ok', {
      refreshToken: result.refreshToken ? 'yes' : 'no',
    })
    service.client = new LineClient(result.authToken, {
      ...service.config,
      lineApp: result.lineApp,
      userAgent: result.userAgent,
      logger: service.logger,
      startupFlowLogger: service.startupFlowLogger,
    })
    service.client.on('error', (error: any) => {
      const message = error?.message ?? String(error)
      if (service.startupFlowLogger?.warn) {
        service.startupFlowLogger.warn('client.error', { error: message })
      } else {
        // stderr, not stdout — stdout is the MCP JSON-RPC channel.
        console.error(`[LINE] client error: ${message}`)
      }
    })
    service.sessionState.bindClient(service.client)
    await service.sessionState.initializeFromLogin(result)
    const e2eeBootstrap = await initE2EE(service, result)
    if (!e2eeBootstrap.success) {
      service.startupFlowLogger?.warn?.('session.login_e2ee_unavailable', {
        reason: e2eeBootstrap.reason,
      })
    }
    service.profile = await service.client.getProfile()
    if (service.profile?.displayName) {
      await service.credentialStore.set(
        'displayName',
        service.profile.displayName,
      )
    }
    log?.info?.('profile.ok', {
      displayName: service.profile?.displayName ?? null,
    })
    service.loginRequired = false
    service.loginReason = null
    service.setState(connectedState)
    service.emit('loginComplete', { profile: service.profile })
    return result
  } catch (err) {
    service.setState(errorState)
    service.emit('error', err)
    throw err
  }
}
