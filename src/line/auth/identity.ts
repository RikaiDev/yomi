/**
 * Login identity capability — the matrix (identity x method) as data.
 *
 * The matrix IS the login interface: every cell is (identity, method), each
 * with a live-verified status, and the wire specifics (endpoint, protocol,
 * headers) derive from the identity — linejs's capability-function principle
 * (registrationAuthEndpoint/registrationAuthProtocol) with the cell as the
 * first-class address.
 *
 * Wire facts baked in (verified live 2026-12-09):
 * - secondary (ANDROIDSECONDARY) → /api/v4p/rs, TCompact protocol
 * - primary (DESKTOPMAC)         → /api/v3p/rs, TBinary protocol
 * - getRSAKeyInfo stays binary on /api/v3/TalkService.do for every identity
 */

import { LINE_APP_CONFIG } from '../core/config.js'

export type LoginIdentity = 'primary' | 'secondary'
export type LoginMethod = 'phone' | 'email' | 'qr'

export interface IdentityDetails {
  clientType: string
  lineApp: string
  userAgent: string
}

/** The secondary device identity — occupies a slot that does not collide
 * with the official desktop app (issue #6). Version strings mirror the
 * reference implementation's ANDROIDSECONDARY details. */
const SECONDARY: IdentityDetails = {
  clientType: 'ANDROIDSECONDARY',
  lineApp: 'ANDROIDSECONDARY\t26.6.2\tAndroid OS\t16',
  userAgent: 'Line/26.6.2',
}

/** The desktop identity — the client type the flows were verified with. */
function primary(): IdentityDetails {
  return {
    clientType: 'DESKTOPMAC',
    lineApp: LINE_APP_CONFIG.lineApp,
    userAgent: LINE_APP_CONFIG.userAgent,
  }
}

export function identityFor(identity: LoginIdentity): IdentityDetails {
  return identity === 'secondary' ? SECONDARY : primary()
}

/**
 * The iPad identity — passes the secpwless createSession gate (probed live:
 * DESKTOPMAC and IOSIPAD pass; CHROMEOS 403s; ANDROIDSECONDARY is refused
 * with "update the LINE app" at every version tried). LINE for iPad is a
 * different app from LINE.app for Mac, so the slot does not collide.
 */
const IOSIPAD: IdentityDetails = {
  clientType: 'IOSIPAD',
  lineApp: 'IOSIPAD\t26.7.2\tiOS\t18.0',
  userAgent: 'Line/26.7.2',
}

/**
 * The device presented for one matrix cell. Most cells map identity ->
 * device 1:1; the phone cell's secondary is the exception — secpwless
 * createSession refuses ANDROIDSECONDARY and CHROMEOS, while IOSIPAD
 * passes (probed live across hosts and versions).
 */
export function deviceFor(
  identity: LoginIdentity,
  method: LoginMethod,
): IdentityDetails {
  if (method === 'phone' && identity === 'secondary') {
    return IOSIPAD
  }
  return identityFor(identity)
}

/** The auth-plane path for a login request, per identity. */
export function authPathFor(identity: LoginIdentity): string {
  return identity === 'secondary' ? '/api/v4p/rs' : '/api/v3p/rs'
}

/** The auth plane's thrift protocol per identity: secondary is compact. */
export function usesCompactAuth(identity: LoginIdentity): boolean {
  return identity === 'secondary'
}

export interface MatrixCell {
  identity: LoginIdentity
  method: LoginMethod
  /** Live status: 'verified' | 'unverified' | 'historical' | 'broken'. */
  status: 'verified' | 'unverified' | 'historical' | 'broken'
  /** The live evidence (or endpoint reason) behind the status. */
  note: string
}

/** The login matrix — the spec table as data (status per cell). */
export const LOGIN_MATRIX: MatrixCell[] = [
  {
    identity: 'primary',
    method: 'phone',
    status: 'broken',
    note: 'requestPinCodeVerif returns [102] for every identity (observed live 2026-12-09 for DESKTOPMAC and IOSIPAD) — the server-side PIN issuance behind #8 is dead; the email and qr cells generate their own PIN and are unaffected. Not a yomi regression: all seven secpwless wire requests are byte-identical to 0.5.0 (the version the #6 reporter verified end to end)',
  },
  {
    identity: 'primary',
    method: 'email',
    status: 'verified',
    note: 'verified live 2026-12-09 (TBinary, /api/v3p/rs)',
  },
  {
    identity: 'primary',
    method: 'qr',
    status: 'unverified',
    note: 'never completed through this flow; untested on the legy edge',
  },
  {
    identity: 'secondary',
    method: 'phone',
    status: 'broken',
    note: 'the secpwless PIN issuance is dead for every type: IOSIPAD passes createSession but requestPinCodeVerif returns [102], CHROMEOS and WATCHOS 403 at the gate, ANDROIDSECONDARY/WEAROS/ANDROID return [100] — and DESKTOPMAC now [102]s too, so this is not a type policy but a dead server endpoint (#8)',
  },
  {
    identity: 'secondary',
    method: 'email',
    status: 'verified',
    note: 'verified live 2026-12-09 (TCompact, /api/v4p/rs; dual login)',
  },
  {
    identity: 'secondary',
    method: 'qr',
    status: 'verified',
    note: 'verified live 2026-12-09 on the legy edge (the 4 error-4 failures were all on the ga2 edge)',
  },
]

/**
 * Validate a matrix cell address. Every cell is runnable — the matrix has
 * no 'unsupported' entry: a cell's status changes only through live runs.
 */
export function assertCellSupported(
  identity: LoginIdentity,
  method: LoginMethod,
): void {
  const cell = LOGIN_MATRIX.find(
    (c) => c.identity === identity && c.method === method,
  )
  if (!cell) {
    throw new Error(`unknown login cell: ${identity} ${method}`)
  }
}

/** One-line status for CLI/MCP surfaces. */
export function cellStatus(identity: LoginIdentity, method: LoginMethod) {
  return LOGIN_MATRIX.find(
    (c) => c.identity === identity && c.method === method,
  )
}

/** Render the matrix as the CLI's pick list (status annotated). */
export function renderMatrix(): string {
  const methods: LoginMethod[] = ['phone', 'email', 'qr']
  const identities: LoginIdentity[] = ['primary', 'secondary']
  const rows = identities.map((identity) => {
    const cells = methods.map((method) => {
      const cell = cellStatus(identity, method)
      return `${method}: ${cell ? cell.status : '?'}`
    })
    return `  ${identity.padEnd(10)} ${cells.join('  |  ')}`
  })
  return ['Login matrix (identity x method):', ...rows, '(run `yomi login <identity> <method>`)'].join('\n')
}
