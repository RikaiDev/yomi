/**
 * Yomi name resolution — turns opaque LINE MIDs into display names.
 *
 * LINE MIDs are prefixed by conversation kind (u = 1:1 user, c = group,
 * r = room). For a 1:1 chat the chat id IS the other party's contact MID,
 * so it resolves through the same user-contact path as message senders.
 * Group/room titles resolve through TalkService getChats' chatName field.
 *
 * Every resolver batches unique MIDs into a single TalkService call and
 * reads/writes through LineProtocolService's existing nameCache /
 * chatCache, so a name is fetched over the network at most once per
 * process lifetime. Unresolvable MIDs are never given a fabricated
 * placeholder — callers get `null` and may fall back to the raw MID.
 */

import { parseMentionMids } from './mention.js'
import type { LineProtocolService } from './service.js'

/**
 * The name the authenticated user sees for a contact in the LINE app.
 *
 * LINE lets users rename friends locally; getContacts returns that name as
 * `displayNameOverridden` alongside the friend's own `displayName`. The LINE
 * app shows the override when present, so Yomi should too — otherwise names
 * an agent reports don't match what the user sees.
 *
 * @param contact - Normalized contact from getContacts (may be null).
 * @returns The user-set name, else the friend's own display name, else null.
 */
export function contactDisplayName(
  contact:
    | { displayName?: string | null; displayNameOverridden?: string | null }
    | null
    | undefined,
): string | null {
  return contact?.displayNameOverridden || contact?.displayName || null
}

function contactCacheOf(service: LineProtocolService): Map<string, any> {
  if (!service.contactCache) {
    service.contactCache = new Map<string, any>()
  }
  return service.contactCache
}

/** One resolved LINE contact/member shape shared by the contact tools. */
export interface ContactSummary {
  mid: string
  /** Name as shown in the user's LINE app (user-set name when present). */
  displayName: string | null
  /** The friend's own profile name; only present when the user renamed them. */
  profileName?: string | null
}

/**
 * Remember one contact and project it into the shared contact summary.
 *
 * @param service - Resumed LineProtocolService owning the caches.
 * @param contact - Normalized contact from a LINE contact endpoint.
 * @returns The summary, or null when the contact has no MID.
 */
export function contactSummary(
  service: LineProtocolService,
  contact: any,
): ContactSummary | null {
  if (!contact?.mid) return null
  contactCacheOf(service).set(contact.mid, contact)
  const name = contactDisplayName(contact)
  if (name) service.nameCache.set(contact.mid, name)
  return {
    mid: contact.mid,
    displayName: name,
    ...(contact.displayNameOverridden && contact.displayName
      ? { profileName: contact.displayName }
      : {}),
  }
}

/**
 * Resolve full contact records for user MIDs, caching them per process.
 *
 * One network fetch supplies every contact-derived fact callers need (name,
 * picture, mute, official flag), so a reader never re-fetches a contact just
 * to read a second field.
 *
 * @param service - Resumed LineProtocolService.
 * @param mids - User MIDs to resolve.
 * @returns Map of MID to normalized contact record.
 */
export async function resolveContacts(
  service: LineProtocolService,
  mids: string[],
): Promise<Map<string, any>> {
  const unique = Array.from(new Set(mids.filter(Boolean)))
  const cache = contactCacheOf(service)
  const resolved = new Map<string, any>()
  const missing: string[] = []
  for (const mid of unique) {
    if (cache.has(mid)) {
      resolved.set(mid, cache.get(mid))
    } else {
      missing.push(mid)
    }
  }
  if (missing.length > 0) {
    const contacts = await service.client.getContacts(missing)
    const returned = new Set<string>()
    for (const contact of contacts as any[]) {
      if (!contact?.mid) continue
      returned.add(contact.mid)
      cache.set(contact.mid, contact)
      resolved.set(contact.mid, contact)
      const name = contactDisplayName(contact)
      if (name) service.nameCache.set(contact.mid, name)
    }
    // Remember misses too: a MID LINE does not return as a contact is not
    // going to start returning within this process, and re-asking on every
    // inbox refresh is a network round trip per request.
    for (const mid of missing) {
      if (!returned.has(mid)) {
        cache.set(mid, null)
        resolved.set(mid, null)
      }
    }
  }
  return resolved
}

/**
 * Resolve display names for LINE user (contact) MIDs.
 *
 * @param service - Resumed LineProtocolService.
 * @param mids - User MIDs to resolve (duplicates and falsy values ignored).
 * @returns Map of MID to resolved display name (unresolved MIDs are omitted).
 */
export async function resolveUserNames(
  service: LineProtocolService,
  mids: string[],
): Promise<Map<string, string>> {
  const unique = Array.from(new Set(mids.filter(Boolean)))
  const resolved = new Map<string, string>()
  const missing: string[] = []
  for (const mid of unique) {
    const cached = service.nameCache.get(mid)
    if (cached) {
      resolved.set(mid, cached)
    } else {
      missing.push(mid)
    }
  }
  if (missing.length > 0) {
    const contacts = await resolveContacts(service, missing)
    for (const [mid, contact] of contacts) {
      const name = contactDisplayName(contact)
      if (name) {
        service.nameCache.set(mid, name)
        resolved.set(mid, name)
      }
    }
  }
  return resolved
}

/**
 * Resolve display names for message senders, short-circuiting the
 * authenticated user's own MID from the already-known profile instead of
 * spending a network call on it.
 *
 * @param service - Resumed LineProtocolService.
 * @param mids - Sender MIDs to resolve (duplicates and falsy values ignored).
 * @returns Map of MID to resolved display name (unresolved MIDs are omitted).
 */
export async function resolveSenderNames(
  service: LineProtocolService,
  mids: string[],
): Promise<Map<string, string>> {
  const unique = Array.from(new Set(mids.filter(Boolean)))
  const selfMid = service.profile?.mid
  const selfName = service.profile?.displayName
  const remaining: string[] = []
  const resolved = new Map<string, string>()
  for (const mid of unique) {
    if (mid === selfMid && selfName) {
      resolved.set(mid, selfName)
      service.nameCache.set(mid, selfName)
    } else {
      remaining.push(mid)
    }
  }
  const fetched = await resolveUserNames(service, remaining)
  for (const [mid, name] of fetched) {
    resolved.set(mid, name)
  }
  return resolved
}

/**
 * Resolve titles for group/room chat MIDs via getChats' chatName field.
 *
 * @param service - Resumed LineProtocolService.
 * @param chatIds - Group/room chat MIDs to resolve.
 * @returns Map of chat MID to resolved chat title (unresolved MIDs are omitted).
 */
async function resolveGroupNames(
  service: LineProtocolService,
  chatIds: string[],
): Promise<Map<string, string>> {
  const unique = Array.from(new Set(chatIds.filter(Boolean)))
  const resolved = new Map<string, string>()
  const missing: string[] = []
  for (const id of unique) {
    const cached = service.chatCache.get(id)
    if (cached?.chatName) {
      resolved.set(id, cached.chatName)
    } else if (cached === undefined) {
      missing.push(id)
    }
  }
  if (missing.length > 0) {
    const chats = await service.client.getChats(missing, false)
    for (const chat of chats as any[]) {
      if (chat?.chatMid) {
        service.chatCache.set(chat.chatMid, chat)
        if (chat.chatName) {
          resolved.set(chat.chatMid, chat.chatName)
        }
      }
    }
  }
  return resolved
}

function mentionedUserMids(metadata: any): string[] {
  return parseMentionMids(metadata).filter((mid) => mid.startsWith('u'))
}

/** Legacy rooms have no chatName; LINE presents their participant names. */
async function resolveRoomNames(
  service: LineProtocolService,
  roomIds: string[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>()
  await Promise.all(
    Array.from(new Set(roomIds.filter(Boolean))).map(async (roomId) => {
      const cached = service.chatCache.get(roomId)
      if (cached?.chatName) {
        resolved.set(roomId, cached.chatName)
        return
      }
      try {
        const messages = await service.getRecentMessages(roomId, 50)
        const selfMid = service.profile?.mid
        const participantMids = Array.from(
          new Set(
            messages
              .flatMap((message: any) => [
                message.from,
                ...mentionedUserMids(message.contentMetadata),
              ])
              .filter(
                (mid: unknown): mid is string =>
                  typeof mid === 'string' &&
                  mid.startsWith('u') &&
                  mid !== selfMid,
              ),
          ),
        )
        const names = await resolveUserNames(service, participantMids)
        const title = participantMids
          .map((mid) => names.get(mid))
          .filter((name): name is string => Boolean(name))
          .slice(0, 4)
          .join('、')
        if (!title) return
        resolved.set(roomId, title)
        service.chatCache.set(roomId, {
          ...(cached ?? {}),
          chatMid: roomId,
          chatName: title,
        })
      } catch {}
    }),
  )
  return resolved
}

/**
 * Resolve a human-readable name for each conversation id, dispatching by
 * LINE's MID prefix convention (u = 1:1 user, c = group, r = room).
 *
 * @param service - Resumed LineProtocolService.
 * @param chatIds - Conversation MIDs, as returned by getMessageBoxes.
 * @returns Map of chat MID to resolved name, or null when unresolvable.
 */
export async function resolveConversationNames(
  service: LineProtocolService,
  chatIds: string[],
): Promise<Map<string, string | null>> {
  const userIds = chatIds.filter((id) => id?.startsWith('u'))
  const groupIds = chatIds.filter((id) => id?.startsWith('c'))
  const roomIds = chatIds.filter((id) => id?.startsWith('r'))
  const [userNames, groupNames, roomNames] = await Promise.all([
    userIds.length > 0
      ? resolveUserNames(service, userIds)
      : Promise.resolve(new Map<string, string>()),
    groupIds.length > 0
      ? resolveGroupNames(service, groupIds)
      : Promise.resolve(new Map<string, string>()),
    roomIds.length > 0
      ? resolveRoomNames(service, roomIds)
      : Promise.resolve(new Map<string, string>()),
  ])
  const result = new Map<string, string | null>()
  for (const id of chatIds) {
    result.set(
      id,
      userNames.get(id) ?? groupNames.get(id) ?? roomNames.get(id) ?? null,
    )
  }
  return result
}
