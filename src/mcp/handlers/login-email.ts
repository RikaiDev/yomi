/**
 * `login` for the email cells on a MCP 2026-07-28 connection — the same
 * multi-round-trip pattern as ./login-mrtr.ts, one beat per tool call:
 *
 *   round 1  no responses            → credentials form (email + password)
 *   round 2  credentials answered    → start the login, return the PIN ack
 *   round 3  ack answered            → await completion, return the profile
 *
 * The password never rides tool arguments — it arrives through the form the
 * client renders (elicitation), so it stays out of the agent transcript.
 * The PIN the cell's flow issues is relayed as form content: the phone is
 * the input device, the chat is the display.
 */
import {
  acceptedContent,
  inputRequired,
  inputResponse,
} from '@modelcontextprotocol/server'
import type { LineProtocolService } from '../../line/core/service.js'
import type { LoginForm } from './login-copy.js'
import { buildAcknowledgementForm } from './login-copy.js'
import {
  finishPendingEmailLogin,
  getLivePendingEmailLogin,
  startPendingEmailLogin,
} from './login-session.js'
import { jsonText, toolError } from './shared.js'

/** Keys this flow assigns to its embedded input requests. */
const CREDENTIALS_KEY = 'email_credentials'
const ACK_KEY = 'email_ack'

/** The credentials form: email + password, rendered by the client. */
function buildCredentialsForm(): LoginForm {
  return {
    message:
      'Enter the LINE account email and password for this login. They are sent to LINE only — never stored, never logged.',
    requestedSchema: {
      type: 'object',
      properties: {
        email: {
          type: 'string',
          title: 'LINE email',
          description: 'The email the LINE account is registered with.',
        },
        password: {
          type: 'string',
          title: 'LINE password',
          description: 'Sent to LINE for this login only.',
        },
      },
      required: ['email', 'password'],
    },
  }
}

/**
 * Round 3 — the human says they have acted on the PIN. Await the login the
 * credentials round started.
 */
async function completeRound() {
  const pending = getLivePendingEmailLogin(Date.now())
  if (!pending) {
    return toolError(
      'No email login is pending — the attempt has already finished or expired. Calling `login` again is safe.',
    )
  }
  try {
    const { mid, displayName } = await finishPendingEmailLogin(pending)
    return {
      content: [
        {
          type: 'text' as const,
          text: jsonText({ loggedIn: true, method: 'email', mid, displayName }),
        },
      ],
    }
  } catch (error: any) {
    return toolError(error?.message ?? String(error))
  }
}

/**
 * Round 2 — credentials answered. Start (or reuse) the email login and ask
 * the human to act on the PIN it issues.
 */
async function startRound(
  service: LineProtocolService,
  identity: 'primary' | 'secondary',
  email: string,
  password: string,
) {
  const pending = startPendingEmailLogin(service, identity, email, password)
  // The flow either completes outright (a stored certificate skipped the
  // PIN) or issues a PIN within seconds of the first loginV2 exchange.
  const outcome = await Promise.race([
    pending.promise.then(() => 'done' as const),
    pending.pinReady.then(() => 'pin' as const),
  ]).catch(() => 'failed' as const)

  if (outcome === 'done') {
    return finishPendingEmailLogin(pending).then(({ mid, displayName }) => ({
      content: [
        {
          type: 'text' as const,
          text: jsonText({
            loggedIn: true,
            method: 'email',
            mid,
            displayName,
            note: 'completed without a PIN (a stored certificate was accepted)',
          }),
        },
      ],
    }))
  }
  if (outcome === 'failed') {
    const failure = await pending.promise.catch((error: any) => error)
    return toolError(failure?.message ?? String(failure))
  }
  if (!pending.pin) {
    return toolError(
      'The login is running but no PIN has been issued yet — call `login` again shortly to check.',
    )
  }
  // The PIN travels inside the elicitation the client renders; the login
  // keeps running while the human acts on it.
  return inputRequired({
    inputRequests: {
      [ACK_KEY]: inputRequired.elicit(buildAcknowledgementForm(pending.pin)),
    },
  })
}

/**
 * Handle `login` for an email cell. Which round this call is comes from the
 * responses it carries: none means round 1.
 */
export async function handleLoginEmail(
  service: LineProtocolService,
  identity: 'primary' | 'secondary',
  inputResponses: Record<string, unknown> | undefined,
) {
  // Round 3 first: a client that accumulates responses across rounds would
  // send both keys, and the later beat is the one to act on.
  const ack = inputResponse(inputResponses, ACK_KEY)
  if (ack.kind === 'elicit') {
    if (ack.action !== 'accept') {
      return toolError('Login was cancelled by the user.')
    }
    return await completeRound()
  }

  const credentials = inputResponse(inputResponses, CREDENTIALS_KEY)
  if (credentials.kind === 'elicit') {
    if (credentials.action !== 'accept') {
      return toolError('Login was cancelled by the user.')
    }
    const content = acceptedContent(inputResponses, CREDENTIALS_KEY) as {
      email?: unknown
      password?: unknown
    }
    const email = typeof content?.email === 'string' ? content.email : ''
    const password =
      typeof content?.password === 'string' ? content.password : ''
    if (!email || !password) {
      return toolError('Email and password are both required.')
    }
    return await startRound(service, identity, email, password)
  }

  // Round 1 — ask for the credentials.
  return inputRequired({
    inputRequests: {
      [CREDENTIALS_KEY]: inputRequired.elicit(buildCredentialsForm()),
    },
  })
}
