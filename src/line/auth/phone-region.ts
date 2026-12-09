/**
 * Phone input normalization for the phone login cell.
 *
 * The user types whatever their contact card shows: a local number
 * (0918697537) or an international one (+886918697537 / 886918697537).
 * The server needs E.164 + region — the region identifies WHICH regional
 * LINE service the account belongs to (accounts are per-region), so a
 * local-format number cannot disambiguate it on its own; an international
 * one can (country code -> region).
 */


/** Country calling code -> LINE region code (longest match first). */
const CALLING_CODE_TO_REGION: [string, string][] = [
  ['886', 'TW'],
  ['852', 'HK'],
  ['855', 'KH'],
  ['856', 'LA'],
  ['850', 'KP'],
  ['81', 'JP'],
  ['82', 'KR'],
  ['66', 'TH'],
  ['62', 'ID'],
  ['60', 'MY'],
  ['63', 'PH'],
  ['65', 'SG'],
  ['84', 'VN'],
  ['91', 'IN'],
  ['1', 'US'],
  ['7', 'RU'],
  ['44', 'GB'],
  ['49', 'DE'],
  ['33', 'FR'],
  ['61', 'AU'],
  ['52', 'MX'],
  ['55', 'BR'],
  ['86', 'CN'],
]

export interface NormalizedPhone {
  /** E.164 phone number including the leading '+'. */
  phone: string
  /** LINE region code. */
  region: string
  /** How the region was determined. */
  regionSource: 'derived-from-country-code' | 'persisted' | 'asked'
}

/**
 * Normalize a phone input into E.164 + region.
 *
 * @param input - The raw user input: local (0918697537), international
 *   without plus (886918697537), or E.164 (+886918697537).
 * @param persistedRegion - The region remembered from a previous login, used
 *   when the input is local-format (a local number cannot reveal its region).
 * @param askedRegion - A region the caller explicitly collected (wins over
 *   the persisted value when the input is local-format).
 * @returns The normalized pair, or an error describing what is missing.
 */
export function normalizePhoneInput(
  input: string,
  persistedRegion?: string | null,
  askedRegion?: string,
): NormalizedPhone | { error: string } {
  const digits = input.replace(/[\s\-()]/g, '')
  if (!/^\+?\d{6,15}$/.test(digits)) {
    return { error: `not a recognizable phone number: "${input}"` }
  }

  if (digits.startsWith('+')) {
    const national = digits.slice(1)
    const region = regionForCallingCode(national)
    if (!region) {
      return { error: `unknown country calling code in "${input}"` }
    }
    return {
      phone: digits,
      region,
      regionSource: 'derived-from-country-code',
    }
  }

  // No plus: either an international number without the sign (886...) or a
  // local trunk number (09...). A leading 0 marks local trunk format.
  if (digits.startsWith('0')) {
    const region = askedRegion || persistedRegion
    if (!region) {
      return {
        error:
          'a local-format number needs its region once (it is remembered afterwards): ' +
          'enter the region, or type the number in international form (+886...)',
      }
    }
    const callingCode = CALLING_CODE_TO_REGION.find(
      ([, r]) => r === region,
    )?.[0]
    if (!callingCode) {
      return { error: `no country calling code known for region ${region}` }
    }
    return {
      phone: `+${callingCode}${digits.replace(/^0/, '')}`,
      region,
      regionSource: askedRegion ? 'asked' : 'persisted',
    }
  }

  const region = regionForCallingCode(digits)
  if (!region) {
    return { error: `unknown country calling code in "${input}"` }
  }
  return {
    phone: `+${digits}`,
    region,
    regionSource: 'derived-from-country-code',
  }
}

function regionForCallingCode(national: string): string | null {
  for (const [code, region] of CALLING_CODE_TO_REGION) {
    if (national.startsWith(code)) return region
  }
  return null
}
