/**
 * Login keychain metadata normalization — the boundary between the raw
 * server JSON and the shape initE2EE consumes.
 *
 * Invariants (each once broken live, locked by matrix-invariants.test.ts):
 * - encryptedKeyChain / serverPublicKey are BUFFERS (tweetnacl rejects the
 *   base64 strings with "wrong public key length")
 * - the server key travels as "serverPublicKey" (the /LF1 JSON names it
 *   "publicKey")
 * - e2eeKeyChain mirrors the encrypted keychain buffer
 */

import { Buffer } from 'node:buffer'

export interface NormalizedKeychain {
  e2eeInfo: Record<string, any> | null
  e2eeKeyChain: Buffer | null
}

export function normalizeKeychainMetadata(metadata: any): NormalizedKeychain {
  if (!metadata?.encryptedKeyChain || !metadata?.publicKey) {
    return { e2eeInfo: null, e2eeKeyChain: null }
  }
  const encryptedKeyChain = Buffer.from(metadata.encryptedKeyChain, 'base64')
  const serverPublicKey = Buffer.from(metadata.publicKey, 'base64')
  return {
    e2eeInfo: { ...metadata, encryptedKeyChain, serverPublicKey },
    e2eeKeyChain: encryptedKeyChain,
  }
}
