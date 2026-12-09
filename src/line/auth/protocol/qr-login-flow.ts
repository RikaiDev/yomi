import { LineClient } from '../../client/index.js'
import { backupCredentials, LineQrLogin } from '../qr/index.js'
import { initE2EE } from './e2ee-bootstrap.js'

/**
 * Perform QR login and initialize the service client.
 *
 * Mirrors performPwlessLogin one boundary later: same post-login sequence
 * (LineClient construction, credential persistence, E2EE bootstrap, profile
 * validation), different front steps — a QR code instead of phone+PIN.
 *
 * The cell's identity decides the presented device type (see
 * ../identity.ts) and is persisted with the session so every restore
 * re-presents it.
 *
 * @param service - The LINE protocol service instance
 * @param identity - The matrix cell's identity ('primary' | 'secondary')
 * @param loggingInState - State to set during login
 * @param connectedState - State to set on successful login
 * @param errorState - State to set on login failure
 * @returns Promise resolving to the login result
 */
export async function performQrLogin(
  service,
  identity: 'primary' | 'secondary',
  loggingInState,
  connectedState,
  errorState,
) {
  // Never write login progress to stdout: under the MCP stdio transport
  // stdout IS the JSON-RPC channel (same rule as performPwlessLogin).
  const log = service.startupFlowLogger ?? service.logger
  service.setState(loggingInState)

  // Rollback path FIRST: a QR login replaces the persisted session, so the
  // previous credentials must be recoverable before anything is overwritten
  // (the linejs#280 incident pattern — new login lost, old session evicted).
  const backupPath = backupCredentials()
  if (backupPath) {
    log?.info?.('login.qr_credentials_backup', { backupPath })
  }

  service.qrLogin = new LineQrLogin({
    ...service.config,
    identity,
    startupFlowLogger: service.startupFlowLogger,
    logger: service.logger,
  })

  for (const evt of ['qrCreated', 'pinCreated', 'error']) {
    service.qrLogin.on(evt, (...args) => service.emit(evt, ...args))
  }

  try {
    const savedQrCert = await service.credentialStore.get('line_qr_certificate')
    const result = await service.qrLogin.login(savedQrCert || undefined)
    log?.info?.('login.ok', {
      method: 'qr',
      refreshToken: result.refreshToken ? 'yes' : 'no',
    })
    service.client = new LineClient(result.authToken, {
      ...service.config,
      // The QR session registered as the secondary identity — present it on
      // every request from the first one on.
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
        console.error(`[LINE] client error: ${message}`)
      }
    })
    service.sessionState.bindClient(service.client)
    await service.sessionState.initializeFromLogin(result)
    // One E2EE bootstrap boundary, same failure-domain split as pwless: the
    // QR secret decrypts the keychain the primary device encrypted to the
    // public key we embedded in the QR URL.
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
    // Remember the QR certificate so the NEXT qr login can skip the PIN
    // (the same fast-path the passwordless flow gets from its certificate).
    if (result.certificate) {
      await service.credentialStore.set(
        'line_qr_certificate',
        result.certificate,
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
