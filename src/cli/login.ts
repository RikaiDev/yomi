/**
 * The TTY front-end for `yomi login`.
 *
 * `yomi login [identity] [method]` picks a device slot (primary|secondary)
 * and a login method (phone|email|qr); `yomi login` with no arguments prints
 * the options with each one's live status and asks. Legacy flags
 * (--phone/--qr/--email) are deleted — the two positional arguments are the
 * interface. `runPwlessLogin` stays the ONE passwordless sequence, shared
 * with the MCP login tools.
 */

import readline from 'node:readline/promises'
import type { LoginIdentity, LoginMethod } from '../line/auth/identity.js'
import {
  assertCellSupported,
  cellStatus,
  renderMatrix,
  statusLabel,
} from '../line/auth/identity.js'
import { normalizePhoneInput } from '../line/auth/phone-region.js'
import { LineProtocolService } from '../line/core/service.js'

/** Result of a successful login. */
export interface PwlessLoginResult {
  mid: string | null
  displayName: string | null
}

/** Front-end hooks into the shared passwordless login sequence. */
export interface PwlessLoginHooks {
  /** Called the moment LINE issues the PIN the human must enter. */
  onPin: (pin: string) => void
  /** Called once the flow starts waiting on phone biometric approval. */
  onWaitingBiometric?: () => void
}

/**
 * Drive the passwordless (secondary-device) LINE login flow to completion.
 *
 * The single passwordless login sequence — subscribe to `pinCreated`/
 * `waitingForBiometric`, drive `service.startPwlessLogin`, unsubscribe in a
 * `finally`. The MCP login tools call this too; no front-end duplicates it.
 *
 * @param service - LineProtocolService (not yet authenticated).
 * @param phone - Phone number in E.164 form.
 * @param region - Region code (e.g. TW, JP).
 * @param hooks - Front-end callbacks for surfacing the PIN/biometric wait.
 * @returns The resulting profile identity.
 */
export async function runPwlessLogin(
  service: LineProtocolService,
  identity: 'primary' | 'secondary',
  phone: string,
  region: string,
  hooks: PwlessLoginHooks,
): Promise<PwlessLoginResult> {
  const onBiometric = () => hooks.onWaitingBiometric?.()
  service.on('pinCreated', hooks.onPin)
  service.on('waitingForBiometric', onBiometric)
  try {
    await service.startPwlessLogin(identity, phone, region)
    const profile = service.profile ?? null
    await service.credentialStore?.set?.('line_phone', phone)
    await service.credentialStore?.set?.('line_region', region)
    return {
      mid: profile?.mid ?? null,
      displayName: profile?.displayName ?? null,
    }
  } finally {
    service.off('pinCreated', hooks.onPin)
    service.off('waitingForBiometric', onBiometric)
  }
}

/** Prompt on stdin for a value. */
async function promptFor(
  rl: readline.Interface,
  label: string,
): Promise<string> {
  const answer = await rl.question(`${label}: `)
  return answer.trim()
}

/**
 * Prompt for a secret with input echo suppressed while typing. The label
 * prints visibly; only the typed characters are muted.
 */
async function promptSecret(
  rl: readline.Interface,
  label: string,
): Promise<string> {
  const output = (rl as any).output
  const originalWrite = output.write.bind(output)
  originalWrite(`${label}: `)
  output.write = () => true
  try {
    const value = await rl.question('')
    output.write = originalWrite
    output.write('\n')
    return value.trim()
  } finally {
    output.write = originalWrite
  }
}

/**
 * Parse the login arguments: `login [identity] [method]`.
 * Flags are gone — a leading `--` argument is rejected with the usage.
 */
function parseCellAddress(argv: string[]): {
  identity?: LoginIdentity
  method?: LoginMethod
} {
  const positional = argv.filter((a) => !a.startsWith('--'))
  if (positional.length !== argv.length || positional.length > 2) {
    throw new Error('Usage: yomi login [primary|secondary] [phone|email|qr]')
  }
  const [identity, method] = positional
  return {
    identity: identity as LoginIdentity | undefined,
    method: method as LoginMethod | undefined,
  }
}

/** Ask for any missing half of the login choice. */
async function askCell(
  rl: readline.Interface,
  identity?: LoginIdentity,
  method?: LoginMethod,
): Promise<{ identity: LoginIdentity; method: LoginMethod }> {
  let id = identity
  let m = method
  if (id && !['primary', 'secondary'].includes(id)) {
    throw new Error(`unknown identity "${id}" — primary | secondary`)
  }
  if (m && !['phone', 'email', 'qr'].includes(m)) {
    throw new Error(`unknown method "${m}" — phone | email | qr`)
  }
  if (!m) {
    const answer = await promptFor(rl, 'Method (phone/email/qr)')
    m = answer as LoginMethod
  }
  if (!id) {
    // The default identity is SECONDARY: it coexists with the official
    // desktop app (issue #6). primary evicts it — live-verified 2026-12-09.
    id = 'secondary'
  }
  if (!['primary', 'secondary'].includes(id!)) {
    throw new Error(`unknown identity "${id}" — primary | secondary`)
  }
  if (!['phone', 'email', 'qr'].includes(m!)) {
    throw new Error(`unknown method "${m}" — phone | email | qr`)
  }
  return { identity: id!, method: m! }
}

/** Run one login choice (device slot + method) to completion. */
async function runCell(
  rl: readline.Interface,
  service: LineProtocolService,
  identity: LoginIdentity,
  method: LoginMethod,
): Promise<PwlessLoginResult> {
  assertCellSupported(identity, method)
  const cell = cellStatus(identity, method)
  if (cell) {
    console.log(
      `[Yomi] Login ${identity} + ${method}: ${statusLabel(cell.status)} — ${cell.note}`,
    )
  }

  if (method === 'phone') {
    // One prompt for both: a local number (09...) reuses the remembered
    // region, an international number (+886...) derives it from the country
    // code — the region is asked only when neither can supply it.
    const persistedRegion = await service.credentialStore?.get?.('line_region')
    const persistedPhone = await service.credentialStore?.get?.('line_phone')
    const raw = await promptFor(
      rl,
      `LINE phone number (09... or +886..., e.g. ${persistedPhone ?? '+8869XXXXXXXX'})`,
    )
    const normalized = normalizePhoneInput(raw, persistedRegion)
    if ('error' in normalized) {
      console.error(`[Yomi] ${normalized.error}`)
      const region = await promptFor(
        rl,
        'Region code (e.g. TW, JP, TH, ID, US)',
      )
      const retry = normalizePhoneInput(raw, persistedRegion, region)
      if ('error' in retry) {
        throw new Error(retry.error)
      }
      return runPwlessLogin(service, identity, retry.phone, retry.region, {
        onPin: (pin) => {
          console.log(`[Yomi] PIN: ${pin}`)
          console.log(
            '[Yomi] Enter this PIN in the LINE app on your primary phone, then approve the new device.',
          )
        },
        onWaitingBiometric: () => {
          console.log(
            '[Yomi] Waiting for you to approve on your primary phone.',
          )
        },
      })
    }
    return runPwlessLogin(
      service,
      identity,
      normalized.phone,
      normalized.region,
      {
        onPin: (pin) => {
          console.log(`[Yomi] PIN: ${pin}`)
          console.log(
            '[Yomi] Enter this PIN in the LINE app on your primary phone, then approve the new device.',
          )
        },
        onWaitingBiometric: () => {
          console.log(
            '[Yomi] Waiting for you to approve on your primary phone.',
          )
        },
      },
    )
  }

  if (method === 'email') {
    const email = await promptFor(rl, 'LINE email')
    const password = await promptSecret(rl, 'LINE password')
    const result = await new Promise<PwlessLoginResult>((resolve, reject) => {
      service.on('pinCreated', (pin: string) => {
        console.log(`[Yomi] PIN: ${pin}`)
        console.log(
          '[Yomi] Enter this PIN in the LINE app on your primary phone.',
        )
      })
      service.startEmailLogin(identity, email, password).then(
        () => {
          const profile = service.profile ?? null
          resolve({
            mid: profile?.mid ?? null,
            displayName: profile?.displayName ?? null,
          })
        },
        (error: any) => reject(error),
      )
    })
    return result
  }

  // qr
  const result = await new Promise<PwlessLoginResult>((resolve, reject) => {
    service.on('qrCreated', async (url: string) => {
      const QR = (await import('qrcode')).default
      const qr = QR.create(url, { errorCorrectionLevel: 'L' })
      const size = qr.modules.size
      const dark = (r: number, c: number): boolean =>
        r < 0 || c < 0 || r >= size || c >= size
          ? false
          : typeof (qr.modules as any).get === 'function'
            ? (qr.modules as any).get(r, c)
            : (qr.modules as any).data[r * size + c] !== 0
      const lines: string[] = []
      for (let y = 0; y < size; y += 2) {
        let line = ''
        for (let x = 0; x < size; x += 1) {
          const up = dark(y, x)
          const dn = dark(y + 1, x)
          line += up && dn ? '█' : up ? '▀' : dn ? '▄' : ' '
        }
        lines.push(line.replace(/\s+$/, ''))
      }
      console.log(lines.join('\n'))
      console.log(`[Yomi] QR URL: ${url}`)
    })
    service.on('pinCreated', (pin: string) => {
      console.log(`[Yomi] PIN: ${pin}`)
      console.log(
        '[Yomi] Enter this PIN in the LINE app on your primary phone, then approve the new device.',
      )
    })
    service.startQrLogin(identity).then(
      () => {
        const profile = service.profile ?? null
        resolve({
          mid: profile?.mid ?? null,
          displayName: profile?.displayName ?? null,
        })
      },
      (error: any) => reject(error),
    )
  })
  return result
}

/**
 * The login CLI: `yomi login [identity] [method]`, `yomi login` with no
 * arguments for the annotated picker.
 */
export async function cliLogin(argv: string[]): Promise<number> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  const service = new LineProtocolService()
  // A Node EventEmitter with zero 'error' listeners turns any emit('error')
  // into an uncaught exception that kills this process — this listener must
  // exist for the service's lifetime (see pwless-login-flow.ts).
  service.on('error', (error: any) =>
    console.error(`[Yomi] service error: ${error?.message ?? String(error)}`),
  )
  try {
    const { identity, method } = parseCellAddress(argv)
    if (!identity || !method) {
      console.log(renderMatrix())
    }
    const cell = await askCell(rl, identity, method)
    const result = await runCell(rl, service, cell.identity, cell.method)
    console.log(
      `[Yomi] Login successful. mid=${result.mid ?? 'unknown'} displayName=${result.displayName ?? 'unknown'}`,
    )
    return 0
  } catch (error: any) {
    console.error(`[Yomi] Login failed: ${error?.message ?? String(error)}`)
    return 1
  } finally {
    rl.close()
  }
}
