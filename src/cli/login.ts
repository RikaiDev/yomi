/**
 * Shared LINE passwordless-login core, plus the TTY front-end for it.
 *
 * `runPwlessLogin` is the ONE login sequence: subscribe to `pinCreated`/
 * `waitingForBiometric`, drive `service.startPwlessLogin`, unsubscribe in a
 * `finally`, and persist the phone/region that succeeded. Every front-end
 * calls it — the MCP `login`/`login_complete` tools (see
 * ../mcp/handlers-login.ts; surfaces the PIN via elicitation on clients
 * that support it, or as a tool-result string with a follow-up
 * `login_complete` call on clients that don't) and `cliLogin` below
 * (surfaces the PIN on stdout, for the guaranteed-to-work `npx @rikaidev/yomi
 * login` path that needs no MCP client at all). No front-end duplicates
 * the sequence itself.
 */

import readline from 'node:readline/promises'
import { LineProtocolService } from '../line/core/service.js'

/** Result of a successful passwordless login. */
export interface PwlessLoginResult {
  mid: string | null
  displayName: string | null
}

/** Front-end hooks into the shared login sequence. */
export interface PwlessLoginHooks {
  /** Called the moment LINE issues the PIN the human must enter. */
  onPin: (pin: string) => void
  /** Called once the flow starts waiting on phone biometric approval. */
  onWaitingBiometric?: () => void
}

/**
 * Drive the passwordless (secondary-device) LINE login flow to completion.
 *
 * This is the single login sequence shared by every front-end — do not
 * re-subscribe to `pinCreated`/`waitingForBiometric` or call
 * `service.startPwlessLogin` anywhere else.
 *
 * @param service - LineProtocolService (not yet authenticated).
 * @param phone - Phone number in E.164 form.
 * @param region - Region code (e.g. TW, JP).
 * @param hooks - Front-end callbacks for surfacing the PIN/biometric wait.
 * @returns The resulting profile identity.
 */
export async function runPwlessLogin(
  service: LineProtocolService,
  phone: string,
  region: string,
  hooks: PwlessLoginHooks,
): Promise<PwlessLoginResult> {
  const onBiometric = () => hooks.onWaitingBiometric?.()
  service.on('pinCreated', hooks.onPin)
  service.on('waitingForBiometric', onBiometric)
  try {
    await service.startPwlessLogin(phone, region)
    const profile = service.profile ?? null
    // Persist phone/region once, here in the shared core, so every
    // front-end's next login is argument-free (and the phone number stops
    // appearing in the tool-call transcript).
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

/**
 * Prompt on stdin for a value when it was not supplied on the command line.
 *
 * @param rl - Open readline interface.
 * @param label - Prompt label.
 * @returns Trimmed user input.
 */
async function promptFor(
  rl: readline.Interface,
  label: string,
): Promise<string> {
  const answer = await rl.question(`${label}: `)
  return answer.trim()
}

/**
 * Prompt for a secret with input echo suppressed while typing.
 *
 * @param rl - Open readline interface.
 * @param label - Prompt label.
 * @returns Trimmed user input.
 */
async function promptSecret(
  rl: readline.Interface,
  label: string,
): Promise<string> {
  const output = (rl as any).output
  const originalWrite = output.write.bind(output)
  // The label prints visibly; only the typed characters are muted.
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
 * Parse `--phone`/`--region`/`--email`/`--qr` flags out of CLI args.
 *
 * @param argv - Arguments following `login`.
 * @returns Parsed phone/region/email (undefined when not supplied) and flags.
 */
function parseLoginArgs(argv: string[]): {
  phone?: string
  region?: string
  email?: string
  qr: boolean
} {
  let phone: string | undefined
  let region: string | undefined
  let email: string | undefined
  let qr = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--phone') {
      phone = argv[i + 1]
      i++
    } else if (argv[i] === '--region') {
      region = argv[i + 1]
      i++
    } else if (argv[i] === '--email') {
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        email = next
        i++
      } else {
        // Flag with no value: prompt for the email interactively.
        email = ''
      }
    } else if (argv[i] === '--qr') {
      qr = true
    }
  }
  return { phone, region, email, qr }
}

/**
 * TTY front-end: `npx @rikaidev/yomi login [--phone +886...] [--region TW]`.
 *
 * Prints the PIN prominently to stdout (not stderr — there is no MCP
 * client here to hide it from). Falls back to a previously persisted
 * `line_phone`/`line_region` when the corresponding flag is absent, and
 * only prompts on stdin for whatever is still missing after that. Blocks
 * until the flow completes.
 *
 * @param argv - Arguments following `login` on the command line.
 * @returns Process exit code (0 on success).
 */
export async function cliLogin(argv: string[]): Promise<number> {
  const parsed = parseLoginArgs(argv)
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  const service = new LineProtocolService()
  // A Node EventEmitter with zero 'error' listeners turns any emit('error')
  // into an uncaught exception that kills this process (see pwless-login-flow.ts,
  // auth-session-service.ts). This listener must exist for the lifetime of the
  // service so a login/session error surfaces as a log line, not a crash — the
  // real failure still reaches this function through the normal throw/rejection path.
  service.on('error', (error: any) =>
    console.error(`[Yomi] service error: ${error?.message ?? String(error)}`),
  )
  try {
    // QR path: no phone/region needed — scan, approve, done. The session
    // registers as ANDROIDSECONDARY, which keeps the official desktop app
    // signed in (#6), and the QR flow itself is the one still working after
    // the passwordless prompt delivery change (#8).
    if (parsed.qr) {
      console.log(
        '[Yomi] Starting QR login. Scan the code with the LINE app on your phone, then approve the new device.',
      )
      const result = await new Promise<PwlessLoginResult>((resolve, reject) => {
        service.on('qrCreated', async (url: string) => {
          // Compact QR: the content is the BARE callback URL — the
          // `?secret=` E2EE-keychain param (44 chars) is dropped so the QR
          // version drops and the rendered block fits a normal terminal
          // viewport. EC level L + no margin minimizes the module count.
          // Rendered as plain half-blocks (no ANSI colors) — 21x39 for this
          // payload, half the size of the full-URL version. The full URL
          // (with the secret) prints below for copy-to-phone.
          const QR = (await import('qrcode')).default
          // The FULL URL (with the ?secret= E2EE param) is REQUIRED: without
          // it the LINE app treats the QR as an add-friend code, not a
          // device-login code (live-verified). EC level L minimizes the
          // version: 170 bytes fits version 8 at EC-L (49 modules) vs
          // version 9 at EC-M (53) — two fewer module rows rendered.
          const qr = QR.create(url, { errorCorrectionLevel: 'L' })
          const size = qr.modules.size
          const dark = (r: number, c: number): boolean =>
            r < 0 || c < 0 || r >= size || c >= size
              ? false
              : typeof (qr.modules as any).get === 'function'
                ? (qr.modules as any).get(r, c)
                : (qr.modules as any).data[r * size + c] !== 0
          const Q = 2
          const lines: string[] = []
          for (let y = -Q; y < size + Q; y += 2) {
            let line = ''
            for (let x = -Q; x < size + Q; x += 1) {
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
        service.startQrLogin().then(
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
      console.log(
        `[Yomi] Login successful. mid=${result.mid ?? 'unknown'} displayName=${result.displayName ?? 'unknown'}`,
      )
      return 0
    }

    if (parsed.email !== undefined) {
      console.log(
        '[Yomi] Starting email login. A PIN will be shown here — enter it on your phone when LINE asks for the verification code.',
      )
      const email = parsed.email || (await promptFor(rl, 'LINE email'))
      const password = await promptSecret(rl, 'LINE password')
      const result = await new Promise<PwlessLoginResult>((resolve, reject) => {
        service.on('pinCreated', (pin: string) => {
          console.log(`[Yomi] PIN: ${pin}`)
          console.log(
            '[Yomi] Enter this PIN in the LINE app on your primary phone.',
          )
        })
        service.startEmailLogin(email, password).then(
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
      console.log(
        `[Yomi] Login successful. mid=${result.mid ?? 'unknown'} displayName=${result.displayName ?? 'unknown'}`,
      )
      return 0
    }

    const phone =
      parsed.phone ||
      (await service.credentialStore?.get?.('line_phone')) ||
      (await promptFor(rl, 'LINE phone number (E.164, e.g. +8869XXXXXXXX)'))
    const region =
      parsed.region ||
      (await service.credentialStore?.get?.('line_region')) ||
      (await promptFor(rl, 'Region code (e.g. TW, JP, TH, ID, US)'))
    if (!phone || !region) {
      console.error('[Yomi] phone and region are required.')
      return 1
    }

    console.log(
      '[Yomi] Starting passwordless login. Enter the PIN on your primary phone within ' +
        "about 3 minutes of it appearing — that is LINE's own deadline; this CLI itself will keep " +
        'waiting well beyond that.',
    )

    const result = await runPwlessLogin(service, phone, region, {
      onPin: (pin) => {
        console.log(`[Yomi] PIN: ${pin}`)
        console.log(
          '[Yomi] Enter this PIN in the LINE app on your primary phone, then approve the new device.',
        )
      },
      onWaitingBiometric: () => {
        console.log(
          '[Yomi] Waiting for you to approve the new device on your phone...',
        )
      },
    })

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
