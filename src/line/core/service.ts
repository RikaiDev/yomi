/**
 * LINE Protocol Service - Yomi's read-only session/query core.
 *
 * Orchestrates session resume (with auto token refresh) and E2EE
 * decryption. Login and continuous polling live in the vendored auth
 * modules but are never invoked by Yomi's MCP server — see README.md.
 */

import { EventEmitter } from 'node:events'
import { CredentialStore } from '../../auth/credential-store.js'
import { yomiDataPath } from '../../util/data-dir.js'
import { createCliLogger } from '../../util/log.js'
import { createAuthSessionService } from './auth-session-service.js'
import { createChatRuntimeService } from './chat-runtime-service.js'
import { createDirectoryRuntimeService } from './directory-runtime-service.js'
import { E2EEKeyManager } from './e2ee/index.js'
import { LineSessionState } from './session-state/index.js'

/** Valid states for the LINE Protocol Service. */
/**
 * Why a re-login is required, or null when the session is usable.
 */
export type LoginReason = 'revoked' | 'expired' | null

export const STATE = {
  DISCONNECTED: 'disconnected',
  LOGGING_IN: 'logging_in',
  CONNECTED: 'connected',
  POLLING: 'polling',
  ERROR: 'error',
} as const

/**
 * High-level LINE service coordinating all aspects of the protocol.
 * Used by Adapter and Agent layers.
 */
export class LineProtocolService extends EventEmitter {
  public options: any
  public state: string
  public client: any
  public profile: any
  public startupFlowLogger: any
  public logger: any
  public credentialStore: any
  public sessionState: any
  public nameCache: Map<string, string>
  public chatCache: Map<string, any>
  public contactCache: Map<string, any>
  public captureOwner: boolean
  public e2eeManager: any
  public e2eeWarning: boolean
  public loginRequired: boolean
  // Why loginRequired was set. 'revoked' = LINE invalidated the token (a
  // competing login elsewhere); 'expired' = the token aged out and the silent
  // refresh failed. Both recover via `login`, but they are different stories to
  // tell the user, so the cause has to survive the trip to the MCP gate.
  // Always cleared back to null wherever loginRequired goes false.
  public loginReason: LoginReason
  public recentFetchState: Map<
    string,
    {
      lastCheckedAt: number
      lastDeliveredMessageId: string | null
      lastDeliveredTime: number
    }
  >

  // The following are mixed in at construction time via Object.assign from
  // createAuthSessionService / createDirectoryRuntimeService /
  // createChatRuntimeService (see constructor below) — TS cannot see that
  // assignment, so these use definite-assignment assertions. Yomi's MCP
  // server calls resumeSession/sendMessage/getRecentMessages/
  // getPreviousMessages/download* only; it never calls startPwlessLogin
  // (still present for compile completeness).
  public startPwlessLogin!: (
    identity: 'primary' | 'secondary',
    phone: string,
    region: string,
  ) => Promise<any>
  public startQrLogin!: (identity: 'primary' | 'secondary') => Promise<any>
  public startEmailLogin!: (
    identity: 'primary' | 'secondary',
    email: string,
    password: string,
  ) => Promise<any>
  public logout!: () => Promise<void>
  public invalidateSession!: (reason?: string) => Promise<void>
  public tryRefreshToken!: () => Promise<boolean>
  public resumeSession!: () => Promise<boolean>
  public getContact!: (mid: string) => Promise<any>
  public getGroup!: (groupId: string) => Promise<any>
  public listStickerPackages!: (language?: string) => Promise<any[]>
  public getAllMessageBoxes!: (options?: {
    minChatId?: string
    maxChatId?: string
    activeOnly?: boolean
    messageBoxCountLimit?: number
    withUnreadCount?: boolean
    lastMessagesPerMessageBoxCount?: number
    unreadOnly?: boolean
  }) => Promise<{ messageBoxes: any[]; hasNext: boolean }>
  public searchStickerPackages!: (
    query: string,
    language?: string,
    limit?: number,
  ) => Promise<{ total: number; packages: any[] }>
  public sendMessage!: (
    to: string,
    text: string,
    contentMetadata?: Record<string, string>,
    reply?: {
      relatedMessageId: string
      messageRelationType: number
      relatedMessageServiceCode?: number
    },
  ) => Promise<any>
  public sendImage!: (
    to: string,
    imageBytes: Buffer,
    fileName: string | null,
  ) => Promise<any>
  public sendFile!: (
    to: string,
    fileBytes: Buffer,
    fileName: string,
  ) => Promise<any>
  public sendAudio!: (
    to: string,
    audioBytes: Buffer,
    fileName: string | null,
    durationMs?: number,
  ) => Promise<any>
  public sendVideo!: (
    to: string,
    videoBytes: Buffer,
    fileName: string | null,
    durationMs?: number,
  ) => Promise<any>
  public sendContact!: (
    to: string,
    contactMid: string,
    displayName: string,
  ) => Promise<any>
  public sendSticker!: (
    to: string,
    stickerId: string,
    packageId: string,
    version?: string,
  ) => Promise<any>
  public sendLocation!: (
    to: string,
    latitude: number,
    longitude: number,
    title?: string,
    address?: string,
  ) => Promise<any>
  public getRecentMessages!: (chatId: string, count?: number) => Promise<any[]>
  public getPreviousMessages!: (
    chatId: string,
    count?: number,
    before?: { messageId?: string; deliveredTime?: number },
  ) => Promise<any[]>
  public markChatRead!: (
    chatId: string,
    messageId?: string,
  ) => Promise<{
    marked: boolean
    chatId?: string
    lastMessageId?: string
    reason?: string
  }>
  public renameGroup!: (chatId: string, name: string) => Promise<any>
  public inviteToGroup!: (chatId: string, mids: string[]) => Promise<any>
  public kickFromGroup!: (chatId: string, mids: string[]) => Promise<any>
  public leaveGroup!: (chatId: string) => Promise<any>
  public createGroup!: (
    name: string,
    mids: string[],
    chatType?: number,
  ) => Promise<any>
  public reactToMessage!: (
    messageId: string,
    reactionType?: number,
  ) => Promise<any>
  public cancelReaction!: (messageId: string) => Promise<any>
  public unsendMessage!: (messageId: string) => Promise<any>
  public addFriend!: (mid: string, reference?: string) => Promise<any>
  public searchContacts!: (args: {
    by: 'userid' | 'phone' | 'ticket'
    value: string | string[]
  }) => Promise<any>
  public addContact!: (args: {
    by: 'mid' | 'userid' | 'phone'
    value: string | string[]
    reference?: string
  }) => Promise<any>
  public blockContact!: (mid: string) => Promise<any>
  public unblockContact!: (mid: string) => Promise<any>
  public acceptInvitation!: (chatMid: string) => Promise<any>

  constructor(options: any = {}) {
    super()
    this.options = { autoStart: true, pollInterval: 10000, ...options }
    this.state = STATE.DISCONNECTED
    this.client = null
    this.profile = null
    this.logger = options.logger || createCliLogger('LINE')
    this.startupFlowLogger = null
    this.credentialStore =
      options.credentialStore ||
      new CredentialStore(
        'line',
        // Absolute, per-user (see ../../util/data-dir.ts). This was the
        // relative string 'data/line-credentials.json', which CredentialStore
        // also derives the E2EE cache path from — so under Claude Desktop, whose
        // cwd is `/`, the cache aimed at /data/ and silently never persisted.
        this.options.credentialPath ?? yomiDataPath('line-credentials.json'),
      )
    this.sessionState = new LineSessionState(this.credentialStore)
    this.nameCache = new Map()
    this.chatCache = new Map()
    this.contactCache = new Map()
    this.captureOwner = false
    this.e2eeManager = options.e2eeManager || new E2EEKeyManager()
    this.e2eeWarning = false
    this.loginRequired = false
    this.loginReason = null
    this.recentFetchState = new Map()
    this.e2eeManager.setRuntime({
      getClient: () => this.client,
      getStore: () => this.credentialStore,
      getProfileMid: () => this.profile?.mid,
      emitWarning: (payload: {
        active: boolean
        reason: string
        [key: string]: any
      }) => {
        this.e2eeWarning = payload.active
        this.emit('e2eeWarning', payload)
      },
    })

    Object.assign(
      this,
      createAuthSessionService(this, STATE),
      createDirectoryRuntimeService(this),
      createChatRuntimeService(this),
    )
  }

  /**
   * Set the current service state and emit an event.
   * @param newState - The new state to set.
   */
  setState(newState: string): void {
    this.state = newState
    this.emit('state', newState)
  }
}
