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
import { readFileSync } from 'node:fs'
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
 * Parse `--phone`/`--region`/`--qr` flags out of CLI args.
 *
 * @param argv - Arguments following `login`.
 * @returns Parsed phone/region (undefined when not supplied) and the qr flag.
 */
function parseLoginArgs(argv: string[]): {
  phone?: string
  region?: string
  qr: boolean
} {
  let phone: string | undefined
  let region: string | undefined
  let qr = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--phone') {
      phone = argv[i + 1]
      i++
    } else if (argv[i] === '--region') {
      region = argv[i + 1]
      i++
    } else if (argv[i] === '--qr') {
      qr = true
    }
  }
  return { phone, region, qr }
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
          // Generate the PNG once — both renderers consume it.
          const QR = (await import('qrcode')).default
          const { tmpdir } = await import('node:os')
          const pngPath = `${tmpdir()}/yomi-login-qr.png`
          await QR.toFile(pngPath, url, { width: 280, margin: 2 })

          // Primary: inline image via the Kitty graphics protocol (Ghostty,
          // Kitty) — 16x16 cells, fitting a short terminal viewport. The
          // ANSI art CANNOT go below ~25 rows (the module count halves at
          // best with half/quadrant blocks); the inline image is the only
          // renderer whose height is decoupled from the QR module count.
          const term = process.env.TERM_PROGRAM ?? ''
          if (term === 'ghostty' || term === 'kitty') {
            const b64 = readFileSync(pngPath).toString('base64')
            let out = ''
            for (let i = 0; i < b64.length; i += 4096) {
              const chunk = b64.slice(i, i + 4096)
              const isLast = i + 4096 >= b64.length
              const header = i === 0 ? 'f=100,a=T,q=2,c=16,r=16,' : ''
              out += `\x1b_G${header}m=${isLast ? 0 : 1};${chunk}\x1b\\`
            }
            process.stdout.write(out + '\n')
            console.log(
              '[Yomi] Scan the QR above with the LINE app on your phone, then approve the new device.',
            )
            console.log(`[Yomi] URL fallback: ${url}`)
            return
          }

          // Fallback: quadrant-block renderer — packs 2x2 QR modules per
          // character cell (U+2580-259F), HALF the width of the half-block
          // renderer. Height stays ~25 rows (the ASCII floor).
          const qr = QR.create(url, { errorCorrectionLevel: 'M' })
          const size = qr.modules.size
          const cell = (row: number, col: number): boolean => {
            if (row < 0 || col < 0 || row >= size || col >= size) return false
            const m = qr.modules as any
            return typeof m.get === 'function'
              ? m.get(row, col)
              : m.data[row * size + col] !== 0
          }
          // Index bits: UL=8, UR=4, LL=2, LR=1 — one glyph per 2x2 group.
          const glyphs = [
            ' ',
            '▗',
            '▖',
            '▄',
            '▝',
            '▐',
            '▞',
            '▟',
            '▘',
            '▚',
            '▌',
            '▙',
            '▀',
            '▜',
            '▛',
            '█',
          ]
          const QUIET = 2 // modules of quiet zone (visually sufficient on screen)
          const rows: string[] = []
          for (let y = -QUIET; y < size + QUIET; y += 2) {
            let line = ''
            for (let x = -QUIET; x < size + QUIET; x += 2) {
              const idx =
                (cell(y, x) ? 8 : 0) +
                (cell(y, x + 1) ? 4 : 0) +
                (cell(y + 1, x) ? 2 : 0) +
                (cell(y + 1, x + 1) ? 1 : 0)
              line += glyphs[idx]
            }
            rows.push(line)
          }
          console.log(rows.join('\n'))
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
