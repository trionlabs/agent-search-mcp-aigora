// ERC-8021 Schema-0 transaction attribution suffix helper (Provisional AD-418).
// Pure zero-dependency implementation (browser + Node safe), byte-compatible with
// `@celo/attribution-tags` / `ox/erc8021` (`Attribution.toDataSuffix`).
// Layering rule: Aigora appends ONLY the app code (`aigora`), never platform codes (`minipay`).

export const ERC_8021_MARKER = '80218021802180218021802180218021';
export const ERC_8021_SCHEMA_ID = 0;
export const AIGORA_ERC8021_CODE = 'aigora';

const CODE_RE = /^[a-z0-9_]{1,32}$/;
const HEX_DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

/**
 * Normalize and validate ERC-8021 Schema-0 attribution codes.
 * @param {string | readonly string[]} codes
 * @returns {string[]}
 */
function normalizeCodes(codes) {
  const list = typeof codes === 'string' ? [codes] : Array.isArray(codes) ? [...codes] : null;
  if (!list || list.length === 0) throw new Error('erc8021_invalid_codes');
  for (const code of list) {
    if (typeof code !== 'string' || !CODE_RE.test(code)) {
      throw new Error('erc8021_invalid_codes');
    }
  }
  return list;
}

/**
 * Encode one or more ERC-8021 Schema-0 attribution codes into a `0x`-prefixed byte suffix.
 * Layout: `<ascii_codes_hex><1-byte codesLength><1-byte schemaId=0x00><16-byte 0x8021... marker>`.
 * @param {string | readonly string[]} [codes]
 * @returns {`0x${string}`}
 */
export function toErc8021Suffix(codes = [AIGORA_ERC8021_CODE]) {
  const list = normalizeCodes(codes);
  const joined = list.join(',');
  if (joined.length === 0 || joined.length > 255) throw new Error('erc8021_codes_too_long');
  let asciiHex = '';
  for (let i = 0; i < joined.length; i += 1) {
    asciiHex += joined.charCodeAt(i).toString(16).padStart(2, '0');
  }
  const lenHex = joined.length.toString(16).padStart(2, '0');
  return /** @type {`0x${string}`} */ (`0x${asciiHex}${lenHex}00${ERC_8021_MARKER}`);
}

/**
 * Decode a trailing ERC-8021 Schema-0 suffix from calldata or a standalone suffix hex string.
 * Returns `null` when no valid Schema-0 suffix is present.
 * @param {string} hex
 * @returns {{ schemaId: 0, codes: string[] } | null}
 */
export function fromErc8021Suffix(hex) {
  if (typeof hex !== 'string' || !HEX_DATA_RE.test(hex)) return null;
  const body = hex.slice(2).toLowerCase();
  // Minimum: 1 byte codes + 1 byte len + 1 byte schema + 16 byte marker = 19 bytes (38 hex chars).
  if (body.length < 38 || !body.endsWith(ERC_8021_MARKER)) return null;
  const markerStart = body.length - ERC_8021_MARKER.length;
  const schemaHex = body.slice(markerStart - 2, markerStart);
  if (schemaHex !== '00') return null;
  const lenHex = body.slice(markerStart - 4, markerStart - 2);
  const codesLen = Number.parseInt(lenHex, 16);
  if (!Number.isSafeInteger(codesLen) || codesLen < 1 || codesLen > 255) return null;
  const codesStart = markerStart - 4 - (codesLen * 2);
  if (codesStart < 0) return null;
  const codesHex = body.slice(codesStart, markerStart - 4);
  let joined = '';
  for (let i = 0; i < codesHex.length; i += 2) {
    const byte = Number.parseInt(codesHex.slice(i, i + 2), 16);
    if (byte < 0x20 || byte > 0x7e) return null;
    joined += String.fromCharCode(byte);
  }
  const codes = joined.split(',');
  if (codes.length === 0 || codes.some((code) => !CODE_RE.test(code))) return null;
  return { schemaId: 0, codes };
}

/**
 * Append an ERC-8021 Schema-0 attribution suffix to `0x`-prefixed calldata.
 * Idempotent: if `data` already ends with a valid ERC-8021 Schema-0 suffix, returns `data` unchanged.
 * @param {string} data
 * @param {string | readonly string[]} [codes]
 * @returns {`0x${string}`}
 */
export function appendErc8021Suffix(data, codes = [AIGORA_ERC8021_CODE]) {
  if (typeof data !== 'string' || !HEX_DATA_RE.test(data)) throw new Error('erc8021_invalid_data');
  const suffix = toErc8021Suffix(codes);
  if (fromErc8021Suffix(data) !== null) return /** @type {`0x${string}`} */ (data);
  return /** @type {`0x${string}`} */ (`${data}${suffix.slice(2)}`);
}
