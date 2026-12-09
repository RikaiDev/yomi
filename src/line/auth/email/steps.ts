/**
 * LINE Email+Password Login Protocol Steps (loginV2, DESKTOPMAC).
 *
 * Flow: getRSAKeyInfo → loginV2 (credentials, e2eeData) → [PIN verify] →
 *       /LF1 keychain metadata → confirmE2EELogin → loginV2 (verifier) →
 *       authToken + certificate + keychain.
 *
 * Reference: evex-dev/linejs base/login/mod.ts requestEmailLoginV2 — the
 * flow its maintainers recommend for assistant logins. The desktop
 * (DESKTOPMAC) identity maps to auth protocol 3 on /api/v3p/rs, and
 * protocol 3 is the Apache THRIFT **binary** protocol (strict version
 * 0x8001) — NOT the compact protocol the /acct* planes speak. Sending
 * compact bytes here returns HTTP 200 with an empty body (observed live
 * on both ga2 and legy), so this module carries its own binary encoder
 * and reply parser; the shared compact thrift layer is untouched.
 *
 * Request bodies carry the password-derived credential blob; only REPLIES
 * are dumped — credentials never reach the debug log.
 */

import { Buffer } from 'node:buffer'
import crypto from 'node:crypto'
import { encodeCallMessage } from '../../core/thrift/index.js'
import type { ThriftFieldTuple } from '../../core/thrift/types.js'

/**
 * Auth-plane routing per device type (reference: registrationAuthEndpoint):
 * the secondary identity speaks the COMPACT protocol on /api/v4p/rs, the
 * desktop identity TBinary on /api/v3p/rs. getRSAKeyInfo stays on the
 * binary TalkService path for every device type.
 */
export function authPathFor(clientType: string): string {
  return clientType === 'ANDROIDSECONDARY' ? '/api/v4p/rs' : '/api/v3p/rs'
}

export function usesCompactAuth(clientType: string): boolean {
  return clientType === 'ANDROIDSECONDARY'
}

/** getRSAKeyInfo path (binary protocol, device-independent). */
export const RSA_KEY_INFO_PATH = '/api/v3/TalkService.do'

/** Step-level reply dump: timestamped, one line per protocol call. */
function dbg(label: string, result: unknown, statusCode?: unknown): void {
  const t = new Date().toISOString().slice(11, 23)
  // i64 fields parse to BigInt; plain JSON.stringify throws on them.
  const safe = JSON.stringify(result, (_k, v) =>
    typeof v === 'bigint' ? String(v) : v,
  )
  console.error(
    `[EMAIL-DEBUG] ${label} t=${t} status=${statusCode ?? '-'} raw=${safe}`,
  )
}

/** Read one nested field out of a decoded response (yomi decoder shape). */
function readField(
  result: { fields?: unknown; error?: unknown } | null,
  id: number,
): any {
  const fields = result?.fields as Record<string, any> | undefined
  return fields?.[0]?.[id] ?? fields?.[id]
}

/**
 * Detect a Thrift application-error reply (exception struct at field 1).
 */
function replyError(result: any): { code: number; message: string } | null {
  const fields = result?.fields as Record<string, any> | undefined
  const exception = fields?.[1]
  const code = exception?.[1]
  const message = exception?.[2]
  if (
    typeof code === 'number' &&
    Number.isFinite(code) &&
    typeof message === 'string'
  ) {
    return { code, message }
  }
  return null
}

// ─── TBinary (strict) wire encoding ────────────────────────────────────────
// Field tuples keep the IDL type numbering yomi uses elsewhere
// (2=bool, 3=byte, 8=i32, 10=i64, 11=string/binary, 12=struct), which is
// also the binary protocol's type numbering — the header just needs the
// strict-version CALL framing and big-endian scalars.

const BINARY_CALL_HEADER = Buffer.from([0x80, 0x01, 0x00, 0x01])

/**
 * Encode a TBinary CALL message for IDL-typed field tuples.
 *
 * Container types (list/set/map) are not produced by this flow; passing one
 * throws instead of silently emitting a desynchronized body.
 */
export function encodeCallBinary(
  method: string,
  seqId: number,
  args: ThriftFieldTuple[],
): Buffer {
  const nameBuf = Buffer.from(method, 'utf-8')
  const parts: Buffer[] = [
    BINARY_CALL_HEADER,
    int32(nameBuf.length),
    nameBuf,
    int32(seqId),
    writeBinaryStruct(args),
    Buffer.from([0x00]),
  ]
  return Buffer.concat(parts)
}

function int32(value: number): Buffer {
  const buf = Buffer.alloc(4)
  buf.writeInt32BE(value)
  return buf
}

function writeBinaryStruct(fields: ThriftFieldTuple[]): Buffer {
  const parts: Buffer[] = []
  for (const field of fields) {
    if (!field) continue
    const [type, fieldId, value] = field
    parts.push(Buffer.from([type]), int16(fieldId))
    parts.push(writeBinaryValue(type, value))
  }
  parts.push(Buffer.from([0x00]))
  return Buffer.concat(parts)
}

function int16(value: number): Buffer {
  const buf = Buffer.alloc(2)
  buf.writeInt16BE(value)
  return buf
}

function writeBinaryValue(type: number, value: any): Buffer {
  switch (type) {
    case 2:
      return Buffer.from([value ? 1 : 0])
    case 3:
      return Buffer.from([Number(value) & 0xff])
    case 8:
      return int32(Number(value))
    case 10: {
      const buf = Buffer.alloc(8)
      buf.writeBigInt64BE(BigInt(value))
      return buf
    }
    case 11: {
      const bytes =
        typeof value === 'string'
          ? Buffer.from(value, 'utf-8')
          : Buffer.isBuffer(value)
            ? value
            : Buffer.alloc(0)
      return Buffer.concat([int32(bytes.length), bytes])
    }
    case 12:
      return writeBinaryStruct(value)
    default:
      throw new Error(`binary writer: unsupported thrift type ${type}`)
  }
}

/**
 * Parse a TBinary reply into yomi's decoder shape:
 * `{ fields: { 0: resultStruct, 1: exceptionStruct } }`.
 */
export function parseBinaryReply(buf: Buffer): {
  fields: Record<string, Record<number | string, any>>
} {
  if (buf.length < 10 || buf[0] !== 0x80) {
    throw new Error(
      `binary reply: unexpected framing (len=${buf.length}, first=${buf[0]})`,
    )
  }
  const messageType = buf.readInt16BE(2)
  const nameLen = buf.readInt32BE(4)
  let off = 8 + nameLen + 4 // name + seqid
  const { fields, off: end } = readBinaryStruct(buf, off)
  off = end
  if (off !== buf.length) {
    // Trailing bytes after the stop byte would mean a framing drift; keep
    // the parsed fields but surface the anomaly to the step log.
    dbg('binaryReplyTrailing', { parsed: off, actual: buf.length })
  }
  void messageType
  return { fields }
}

function readBinaryStruct(
  buf: Buffer,
  start: number,
): { fields: Record<number | string, any>; off: number } {
  const fields: Record<number | string, any> = {}
  let off = start
  for (;;) {
    if (off >= buf.length) throw new Error('binary reply: truncated struct')
    const type = buf[off++]
    if (type === 0x00) return { fields, off }
    const fieldId = buf.readInt16BE(off)
    off += 2
    const [value, next] = readBinaryValue(buf, off, type)
    fields[fieldId] = value
    off = next
  }
}

function readBinaryValue(
  buf: Buffer,
  off: number,
  type: number,
): [any, number] {
  switch (type) {
    case 2:
      return [buf[off] !== 0, off + 1]
    case 3:
      return [buf[off], off + 1]
    case 4:
      return [buf.readDoubleBE(off), off + 8]
    case 6:
      return [buf.readInt16BE(off), off + 2]
    case 8:
      return [buf.readInt32BE(off), off + 4]
    case 10:
      return [buf.readBigInt64BE(off), off + 8]
    case 11: {
      const len = buf.readInt32BE(off)
      off += 4
      const bytes = buf.subarray(off, off + len)
      let text: string | Buffer = bytes
      if (bytes.every((b) => b === 0x09 || (b >= 0x20 && b !== 0x7f))) {
        text = bytes.toString('utf-8')
      }
      return [text, off + len]
    }
    case 12: {
      const { fields, off: next } = readBinaryStruct(buf, off)
      return [fields, next]
    }
    case 13: {
      // map: key type, value type, count, pairs
      const keyType = buf[off]
      const valueType = buf[off + 1]
      const count = buf.readInt32BE(off + 2)
      off += 6
      const entries: Record<string, any> = {}
      for (let i = 0; i < count; i++) {
        const [key, keyNext] = readBinaryValue(buf, off, keyType)
        const [value, valueNext] = readBinaryValue(buf, keyNext, valueType)
        entries[String(key)] = value
        off = valueNext
      }
      return [entries, off]
    }
    case 14:
    case 15: {
      // set/list: element type, count, elements
      const elemType = buf[off]
      const count = buf.readInt32BE(off + 1)
      off += 5
      const items: any[] = []
      for (let i = 0; i < count; i++) {
        const [value, next] = readBinaryValue(buf, off, elemType)
        items.push(value)
        off = next
      }
      return [items, off]
    }
    default:
      throw new Error(`binary reply: unsupported thrift type ${type}`)
  }
}

// ─── Protocol steps ────────────────────────────────────────────────────────

/** AES-256-ECB with no padding — LINE's login e2eeData/deviceSecret shape. */
export function aesEcbEncrypt(key: Buffer, plain: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-256-ecb', key, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

/**
 * RSA-PKCS1-encrypt the login message with the server-issued key material.
 *
 * getRSAKeyInfo supplies nvalue/evalue (hex strings); build a PKCS#1 RSA
 * public key DER and use node:crypto — the same shape as the reference.
 */
export function rsaEncryptLoginMessage(
  nvalueHex: string,
  evalueHex: string,
  message: string,
): string {
  const toBuf = (hex: string): Buffer => {
    const padded = hex.length % 2 ? `0${hex}` : hex
    return Buffer.from(padded, 'hex')
  }
  const nBuf = toBuf(nvalueHex)
  const eBuf = toBuf(evalueHex)
  const derLen = (n: number): Buffer => {
    if (n < 0x80) return Buffer.from([n])
    const octets: number[] = []
    let rest = n
    while (rest > 0) {
      octets.unshift(rest & 0xff)
      rest >>= 8
    }
    return Buffer.from([0x80 | octets.length, ...octets])
  }
  const asn1Int = (buf: Buffer): Buffer => {
    const positive = buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf
    return Buffer.concat([
      Buffer.from([0x02]),
      derLen(positive.length),
      positive,
    ])
  }
  const body = Buffer.concat([asn1Int(nBuf), asn1Int(eBuf)])
  const der = Buffer.concat([Buffer.from([0x30]), derLen(body.length), body])
  const pem =
    '-----BEGIN RSA PUBLIC KEY-----\n' +
    (der.toString('base64').match(/.{1,64}/g) ?? []).join('\n') +
    '\n-----END RSA PUBLIC KEY-----'
  const encrypted = crypto.publicEncrypt(
    { key: pem, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(message, 'utf8'),
  )
  return encrypted.toString('hex')
}

/** Build the length-prefixed login message (sessionKey + email + password). */
export function buildLoginMessage(
  sessionKey: string,
  email: string,
  password: string,
): string {
  const part = (value: string): string =>
    String.fromCharCode(Buffer.byteLength(value, 'utf8')) + value
  return part(sessionKey) + part(email) + part(password)
}

/**
 * Step 1: Fetch the server's RSA key material for credential encryption.
 */
export async function getRsaKeyInfo(ctx: any): Promise<{
  keynm: string
  nvalue: string
  evalue: string
  sessionKey: string
}> {
  const data = encodeCallBinary('getRSAKeyInfo', ctx.seq++, [
    structField(1, [i32Field(2, 0)]),
  ])
  const result = await ctx.sendBinary(data, RSA_KEY_INFO_PATH)
  dbg('getRSAKeyInfo', result, (result as any).statusCode)
  const err = replyError(result)
  if (err) throw new Error(`getRSAKeyInfo failed: [${err.code}] ${err.message}`)
  const keynm = readField(result, 1)
  const nvalue = readField(result, 2)
  const evalue = readField(result, 3)
  const sessionKey = readField(result, 4)
  if (!keynm || !nvalue || !evalue || !sessionKey) {
    throw new Error(`getRSAKeyInfo incomplete: ${JSON.stringify(result)}`)
  }
  return {
    keynm: String(keynm),
    nvalue: String(nvalue),
    evalue: String(evalue),
    sessionKey: String(sessionKey),
  }
}

/** Parsed LoginResult (loginV2 reply). */
export interface LoginResultParsed {
  authToken: string | null
  certificate: string | null
  verifier: string | null
  pinCode: string | null
  tokenInfo: Record<number | string, any> | null
}

/**
 * Step 2: loginV2 — credentials on the first call, verifier after the E2EE
 * confirm on the second.
 */
export async function loginV2Email(
  ctx: any,
  args: {
    loginType: number
    clientType: string
    keynm?: string
    credentials?: string
    deviceName: string
    cert?: string
    verifier?: string
    e2eeData?: Buffer
    /** 'loginV2' (V3 token) or 'loginZ' (legacy token) — same wire struct. */
    methodName?: 'loginV2' | 'loginZ'
  },
): Promise<LoginResultParsed> {
  const inner: ThriftFieldTuple[] = [
    i32Field(1, args.loginType),
    i32Field(2, 1),
  ]
  // Absent fields are OMITTED, never written empty: CHRLINE (the working
  // reference) skips None params, and its second loginV2 sends ONLY
  // deviceName + verifier — re-sending credentials/e2eeData with a verifier
  // fails token issuance with error 20 (observed live).
  if (args.keynm) inner.push(stringField(3, args.keynm))
  if (args.credentials) inner.push(stringField(4, args.credentials))
  inner.push(
    boolField(5, false),
    stringField(6, ''),
    stringField(7, args.deviceName),
  )
  if (args.cert) inner.push(stringField(8, args.cert))
  if (args.verifier) inner.push(stringField(9, args.verifier))
  if (args.e2eeData) inner.push(stringField(10, args.e2eeData))
  inner.push(i32Field(11, 1), stringField(12, 'System Product Name'))
  const methodName = args.methodName ?? 'loginV2'
  const compact = usesCompactAuth(args.clientType)
  const data = compact
    ? encodeCallMessage(methodName, ctx.seq++, [structField(2, inner)])
    : encodeCallBinary(methodName, ctx.seq++, [structField(2, inner)])
  const result = compact
    ? await ctx.sendCompact(data, authPathFor(args.clientType))
    : await ctx.sendBinary(data, authPathFor(args.clientType))
  dbg(methodName, result, (result as any).statusCode)
  const err = replyError(result)
  if (err) throw new Error(`loginV2 failed: [${err.code}] ${err.message}`)
  const tokenInfo = readField(result, 9) ?? null
  return {
    authToken: readField(result, 1) ?? null,
    certificate: readField(result, 2) ?? null,
    verifier: readField(result, 3) ?? null,
    pinCode: readField(result, 4) ?? null,
    tokenInfo,
  }
}

/**
 * Step 3: Fetch the E2EE keychain metadata the server prepared for this
 * login (the phone encrypted it to OUR public key after the PIN verify).
 */
export async function fetchE2eeKeychainMetadata(
  ctx: any,
  verifier: string,
): Promise<any> {
  const response = await ctx.fetchJson('/LF1', {
    'x-line-access': verifier,
    'x-lal': 'ja_JP',
    'x-lpv': '1',
    'x-lhm': 'GET',
    'accept-encoding': 'gzip',
  })
  const metadata = response?.result?.metadata ?? response?.metadata ?? null
  dbg('LF1', metadata ? { keys: Object.keys(metadata) } : response, 200)
  if (!metadata) {
    throw new Error(
      `keychain metadata missing from /LF1: ${JSON.stringify(response).slice(0, 300)}`,
    )
  }
  return metadata
}

/**
 * Step 4: confirmE2EELogin — ship the device secret derived from the
 * decrypted keychain so the server can finish the E2EE registration.
 */
export async function confirmE2eeLogin(
  ctx: any,
  verifier: string,
  deviceSecret: Buffer,
  clientType: string,
): Promise<string> {
  const compact = usesCompactAuth(clientType)
  const fields = [stringField(1, verifier), stringField(2, deviceSecret)]
  const data = compact
    ? encodeCallMessage('confirmE2EELogin', ctx.seq++, fields)
    : encodeCallBinary('confirmE2EELogin', ctx.seq++, fields)
  const result = compact
    ? await ctx.sendCompact(data, authPathFor(clientType))
    : await ctx.sendBinary(data, authPathFor(clientType))
  dbg('confirmE2EELogin', result, (result as any).statusCode)
  const err = replyError(result)
  if (err) {
    throw new Error(`confirmE2EELogin failed: [${err.code}] ${err.message}`)
  }
  // The reply's field 0 is the verifier as a PLAIN STRING (not a struct).
  // readField(…, 1) on a string indexes its second character — which once
  // shipped "P" as the verifier and failed the whole login with
  // "[NOT_FOUND] verifier is not found: P" (observed live).
  const f0 = (result as any)?.fields?.[0]
  if (typeof f0 === 'string' && f0.length > 0) return f0
  const next = readField(result, 1)
  return next ? String(next) : verifier
}

// Local tuple builders (mirror core thrift builders' shape).
function structField(id: number, fields: ThriftFieldTuple[]): ThriftFieldTuple {
  return [12, id, fields]
}
function i32Field(id: number, value: number): ThriftFieldTuple {
  return [8, id, value]
}
function stringField(id: number, value: string | Buffer): ThriftFieldTuple {
  return [11, id, value]
}
function boolField(id: number, value: boolean): ThriftFieldTuple {
  return [2, id, value]
}
