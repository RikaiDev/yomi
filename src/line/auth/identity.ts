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
  /** Live status: 'verified' | 'historical' | 'broken' | 'unsupported'. */
  status: 'verified' | 'historical' | 'broken' | 'unsupported'
  /** The live evidence (or endpoint reason) behind the status. */
  note: string
}

/** The login matrix — the spec table as data (status per cell). */
export const LOGIN_MATRIX: MatrixCell[] = [
  {
    identity: 'primary',
    method: 'phone',
    status: 'historical',
    note: 'worked historically; the PIN prompt stopped being delivered (#8)',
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
    status: 'historical',
    note: 'verified by the operator historically; untested against current servers',
  },
  {
    identity: 'secondary',
    method: 'phone',
    status: 'unsupported',
    note: 'the secpwless endpoint is desktop-only',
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
    status: 'broken',
    note: 'the server rejects the final exchange with error 4 (4 live runs)',
  },
]

/**
 * Validate a matrix cell before running a flow — unsupported/broken cells
 * fail here with the reason, never deep inside a half-open session.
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
  if (cell.status === 'unsupported' || cell.status === 'broken') {
    throw new Error(
      `${identity} ${method} login is ${cell.status}: ${cell.note}`,
    )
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
