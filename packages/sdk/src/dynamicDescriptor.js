// Provisional AD-411 — Dynamic x402 Service Contract v2 (browser-safe, strictly Web APIs only).
// Single canonical constant table + pure Bazaar descriptor parser, input validator, safe output normalizer,
// and canonical termsHash v2 computation shared across packages/sdk, apps/web, packages/pay, services/mcp, and functions.
import { isBlockedV4Literal } from './directAddressPolicy.js';
import { canonicalDirectData, directData, directDigest } from './directConsumerData.js';
import { CELO_CHAIN_IDS, findCeloX402Asset } from './x402.js';

/** ONE locked Contract v2 constant table consumed across browser and Node packages. */
export const DYNAMIC_SERVICE_CONTRACT_V2 = Object.freeze({
  VERSION: 2,

  // Bazaar input schema limits
  MAX_SCHEMA_BYTES: 16_384,
  MAX_SCHEMA_NODES: 64,
  MAX_SCHEMA_DEPTH: 3,
  MAX_SCHEMA_PROPS: 16,
  FORBIDDEN_SCHEMA_KEYWORDS: Object.freeze([
    '$ref',
    '$dynamicRef',
    '$recursiveRef',
    'oneOf',
    'anyOf',
    'allOf',
    'pattern',
  ]),
  MAX_ENUM_OPTIONS: 20,
  MAX_LABEL_TITLE_CHARS: 80,
  MAX_LABEL_DESC_CHARS: 240,

  // Input primitive limits
  MAX_STRING_CHARS: 256,
  MAX_TEXTAREA_BYTES: 16_384,
  MAX_URI_CHARS: 2_048,
  SYSTEM_HIDDEN_FIELDS: Object.freeze(['request_id']),
  MULTILINE_CONTENT_MEDIA_TYPES: Object.freeze(['text/plain', 'text/markdown']),

  // Interactive JSON editor & wire body ceilings
  MAX_JSON_EDITOR_BYTES: 16_384,
  MAX_JSON_EDITOR_DEPTH: 6,
  MAX_WIRE_BODY_BYTES: 32_768,
  MAX_WIRE_BODY_DEPTH: 8,

  // Safe output modes & caps
  OUTPUT_MODES: Object.freeze(['markdown', 'json', 'text/links']),
  MAX_MARKDOWN_CHARS: 200_000,
  MAX_MARKDOWN_BLOCKS: 2_000,
  MAX_MARKDOWN_INLINE_SEGMENTS: 5_000,
  MAX_TEXT_LINKS_ITEMS: 25,
  MAX_TEXT_LINKS_TITLE_CHARS: 160,
  MAX_TEXT_LINKS_URL_CHARS: 2_048,

  // Transport, ERC-8004 tokenURI metadata & continuation envelope caps
  TOKEN_URI_MAX_BYTES: 32_768,
  TOKEN_URI_MAX_DEPTH: 4,
  TIER1_MAX_RESPONSE_BYTES: 1_048_576,
  TIER2_MAX_RESPONSE_BYTES: 262_144,
  MODEL_ENVELOPE_MAX_BYTES: 8_192,
  LOCAL_DRAFT_TTL_MS: 30 * 86_400_000,
});

const FORBIDDEN_KEYWORD_SET = new Set(DYNAMIC_SERVICE_CONTRACT_V2.FORBIDDEN_SCHEMA_KEYWORDS);
const SYSTEM_HIDDEN_FIELD_SET = new Set(DYNAMIC_SERVICE_CONTRACT_V2.SYSTEM_HIDDEN_FIELDS);
const MULTILINE_MEDIA_SET = new Set(DYNAMIC_SERVICE_CONTRACT_V2.MULTILINE_CONTENT_MEDIA_TYPES);
const PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'not',
  'dependentRequired',
  'dependentSchemas',
  'patternProperties',
]);

const LABEL_WHITESPACE_CTRL_RE = /[\r\n\t]+/g;
const LABEL_STRIP_RE = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const BIDI_AND_UNSAFE_CTRL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029]/g;
const FIELD_NAME_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const IDENTIFIER_RE = /^[\w.:-]{1,128}$/;
const AGENT_DOC_ID_RE = /^(42220|11142220)_(0x[\da-f]{40})_(0|[1-9]\d{0,77})$/;
const SERVICE_DOC_ID_RE = /^[^\x00-\x1f\x7f]{1,256}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const BYTES32_HEX_RE = /^0x[0-9a-f]{64}$/i;
const POSITIVE_ATOMIC_RE = /^[1-9]\d{0,11}$/;
const POSITIVE_UINT_RE = /^[1-9]\d{0,77}$/;
const ALLOWED_METHODS = new Set(['GET', 'POST']);
const ALLOWED_DELIVERY_POLICIES = new Set(['canonical_receipt', 'finalized', 'standard_x402']);
const ALLOWED_PAYEE_ASSOCIATIONS = new Set([
  'registered_agent_wallet',
  'registered_owner',
  'unverified_direct_url',
  'unverified',
]);

const encoder = new TextEncoder();

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function utf8ByteLength(text) {
  return encoder.encode(text).byteLength;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Truncate a string to at most `maxCodePoints` Unicode code points without splitting surrogate pairs. */
function truncateCodePoints(text, maxCodePoints) {
  let count = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.codePointAt(index);
    const width = code !== undefined && code > 0xffff ? 2 : 1;
    if (count + 1 > maxCodePoints) {
      return { text: text.slice(0, index), truncated: true };
    }
    count += 1;
    index += width;
  }
  return { text, truncated: false };
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs or multi-byte code points. */
function truncateUtf8Bytes(text, maxBytes) {
  if (utf8ByteLength(text) <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.codePointAt(index);
    const width = code !== undefined && code > 0xffff ? 2 : 1;
    const charBytes = code === undefined ? 0 : code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) {
      return { text: text.slice(0, index), truncated: true };
    }
    bytes += charBytes;
    index += width;
  }
  return { text, truncated: false };
}

function codePointLength(text) {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i);
    i += code !== undefined && code > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

/** True when a string contains no lone UTF-16 surrogates (ES2022-compatible). */
function isWellFormedString(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Strip Unicode control/format/line-separator chars (`[\p{Cc}\p{Cf}\u2028\u2029]`) and cap length for untrusted labels.
 * @param {unknown} value
 * @param {number} [maxChars]
 */
export function sanitizeLabelText(value, maxChars = DYNAMIC_SERVICE_CONTRACT_V2.MAX_LABEL_TITLE_CHARS) {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(ANSI_ESCAPE_RE, '')
    .replace(LABEL_WHITESPACE_CTRL_RE, ' ')
    .replace(LABEL_STRIP_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  return truncateCodePoints(cleaned, Math.max(0, maxChars)).text;
}

/** Strip ANSI escape codes, BiDi overrides/isolates, and non-whitespace C0/C1 controls (preserving newlines/tabs). */
export function stripUnsafeControlChars(value) {
  if (typeof value !== 'string') return '';
  return value.replace(ANSI_ESCAPE_RE, '').replace(BIDI_AND_UNSAFE_CTRL_RE, '');
}

/**
 * Strict `https:`-only URL validator for dynamic inputs and untrusted output links (blocks creds, non-443 ports, localhost, private IPv4, IPv6 literals).
 * @param {unknown} value
 * @param {number} [maxChars]
 * @returns {string | null}
 */
export function safeStrictHttpsUrl(value, maxChars = DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  if (parsed.hostname.startsWith('[') || parsed.hostname.includes(':')) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal')) {
    return null;
  }
  if (isBlockedV4Literal(host)) return null;
  if (parsed.href.length > maxChars) return null;
  return parsed.href;
}

/** Pre-scan JSON text depth before `JSON.parse` so deeply nested untrusted payloads never overflow the parser stack. */
function checkJsonTextBounds(text, maxBytes, maxDepth) {
  if (typeof text !== 'string') return { ok: false, reason: 'invalid_json' };
  const byteLength = utf8ByteLength(text);
  if (byteLength > maxBytes) return { ok: false, reason: 'json_too_large' };
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > maxDepth) return { ok: false, reason: 'json_too_deep' };
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) return { ok: false, reason: 'invalid_json' };
    }
  }
  return { ok: true, byteLength };
}

function safeParseBoundedJson(text, maxBytes, maxDepth) {
  const checked = checkJsonTextBounds(text, maxBytes, maxDepth);
  if (!checked.ok) return { ok: false, reason: checked.reason, value: null };
  let parsed;
  try {
    parsed = JSON.parse(text, (key, val) => (PROTOTYPE_KEYS.has(key) ? undefined : val));
  } catch {
    return { ok: false, reason: 'invalid_json', value: null };
  }
  try {
    // Container depth is already bounded <= maxDepth by checkJsonTextBounds; pass maxDepth + 1 so primitive leaves inside depth-maxDepth containers pass directData.
    return { ok: true, reason: null, value: directData(parsed, maxBytes, maxDepth + 1) };
  } catch (error) {
    return {
      ok: false,
      reason: error?.message === 'input_too_large' ? 'json_too_large' : 'invalid_json',
      value: null,
    };
  }
}

function safeParseResponseJson(text, maxBytes, maxDepth) {
  const checked = checkJsonTextBounds(text, maxBytes, maxDepth);
  if (!checked.ok) return { ok: false, reason: checked.reason, value: null };
  try {
    const parsed = JSON.parse(text, (key, val) => (PROTOTYPE_KEYS.has(key) ? undefined : val));
    return { ok: true, reason: null, value: parsed };
  } catch {
    return { ok: false, reason: 'invalid_json', value: null };
  }
}

function measureObjectDepth(value, maxDepth) {
  const active = new Set();
  const visit = (item, depth) => {
    if (depth > maxDepth) return depth;
    if (!item || typeof item !== 'object') return depth;
    if (active.has(item)) return maxDepth + 1;
    active.add(item);
    let best = depth;
    const children = Array.isArray(item) ? item : Object.values(item);
    for (const child of children) {
      if (child && typeof child === 'object') {
        const next = visit(child, depth + 1);
        if (next > best) best = next;
        if (best > maxDepth) break;
      }
    }
    active.delete(item);
    return best;
  };
  return value && typeof value === 'object' ? visit(value, 1) : 0;
}

/** Safely snapshot plain own-data properties without invoking getters/toJSON or entering cycles. */
function safePlainSnapshot(raw, maxBytes, maxDepth) {
  if (raw && typeof raw === 'object' && measureObjectDepth(raw, maxDepth + 1) > maxDepth) {
    return { ok: false, reason: 'schema_depth_exceeded', value: null };
  }
  try {
    return { ok: true, value: directData(raw, maxBytes, maxDepth + 1) };
  } catch (error) {
    return {
      ok: false,
      reason: error?.message === 'input_too_large' ? 'schema_oversized' : 'schema_invalid',
      value: null,
    };
  }
}

function stripHiddenSystemFields(obj) {
  if (!isPlainObject(obj)) return null;
  const out = {};
  for (const [key, val] of Object.entries(obj)) {
    if (SYSTEM_HIDDEN_FIELD_SET.has(key) || PROTOTYPE_KEYS.has(key)) continue;
    out[key] = val;
  }
  return out;
}

function extractBazaarContainer(rawChallenge) {
  if (!rawChallenge || typeof rawChallenge !== 'object' || Array.isArray(rawChallenge)) {
    return { bazaar: null, v1Input: null, methodHint: null };
  }
  const challenge = isPlainObject(rawChallenge.rawChallenge) ? rawChallenge.rawChallenge : rawChallenge;
  const isV1 = challenge.x402Version === 1 || rawChallenge.protocolVersion === 1;

  // Handle x402 v1 BEFORE rawChallenge.bazaar so probed v1 quotes (which store requirement.outputSchema on .bazaar)
  // are parsed as v1 outputSchema.input instead of failing as v2 bazaar.
  if (isV1) {
    const reqInput = isPlainObject(rawChallenge.requirement?.outputSchema?.input)
      ? rawChallenge.requirement.outputSchema.input
      : isPlainObject(rawChallenge.bazaar?.input)
        ? rawChallenge.bazaar.input
        : null;
    if (reqInput) {
      const rawMethod = reqInput.method;
      const methodHint = typeof rawMethod === 'string' && ALLOWED_METHODS.has(rawMethod.toUpperCase())
        ? rawMethod.toUpperCase()
        : null;
      return { bazaar: null, v1Input: reqInput, methodHint };
    }
    if (Array.isArray(challenge.accepts)) {
      for (const entry of challenge.accepts) {
        if (isPlainObject(entry?.outputSchema?.input)) {
          const rawMethod = entry.outputSchema.input.method;
          const methodHint = typeof rawMethod === 'string' && ALLOWED_METHODS.has(rawMethod.toUpperCase())
            ? rawMethod.toUpperCase()
            : null;
          return { bazaar: null, v1Input: entry.outputSchema.input, methodHint };
        }
      }
    }
    return { bazaar: null, v1Input: null, methodHint: null };
  }

  // Support full v2 challenge, probe quote wrapper ({ rawChallenge, bazaar }), or bare bazaar object ({ info, schema }).
  const extBazaar = challenge?.extensions && isPlainObject(challenge.extensions) && isPlainObject(challenge.extensions.bazaar)
    ? challenge.extensions.bazaar
    : isPlainObject(rawChallenge.bazaar)
      ? rawChallenge.bazaar
      : (isPlainObject(challenge.info) || isPlainObject(challenge.schema)) && !Array.isArray(challenge.accepts)
        ? challenge
        : null;
  if (extBazaar) {
    const rawMethod = extBazaar.info?.input?.method;
    const methodHint = typeof rawMethod === 'string' && ALLOWED_METHODS.has(rawMethod.toUpperCase())
      ? rawMethod.toUpperCase()
      : null;
    return { bazaar: extBazaar, v1Input: null, methodHint };
  }
  return { bazaar: null, v1Input: null, methodHint: null };
}

function inferMethodFromEnvelopeSchema(envelopeSchema, methodHint) {
  if (methodHint) return methodHint;
  const methodProp = envelopeSchema?.properties?.input?.properties?.method;
  if (typeof methodProp?.const === 'string' && ALLOWED_METHODS.has(methodProp.const.toUpperCase())) {
    return methodProp.const.toUpperCase();
  }
  if (Array.isArray(methodProp?.enum) && methodProp.enum.length === 1 && typeof methodProp.enum[0] === 'string') {
    const m = methodProp.enum[0].toUpperCase();
    if (ALLOWED_METHODS.has(m)) return m;
  }
  return 'POST';
}

function unwrapPayloadSchema(rawSchema, method) {
  if (!isPlainObject(rawSchema)) return { payloadSchema: null, envelopeError: null };
  // Check outer envelope root / input wrapper for forbidden keywords before unwrapping.
  for (const key of Object.keys(rawSchema)) {
    if (FORBIDDEN_KEYWORD_SET.has(key)) {
      return { payloadSchema: null, envelopeError: { reason: 'forbidden_keyword', forbiddenKeyword: key } };
    }
  }
  const inputWrapper = rawSchema.properties?.input;
  if (isPlainObject(inputWrapper)) {
    for (const key of Object.keys(inputWrapper)) {
      if (FORBIDDEN_KEYWORD_SET.has(key)) {
        return { payloadSchema: null, envelopeError: { reason: 'forbidden_keyword', forbiddenKeyword: key } };
      }
    }
    const inputProps = inputWrapper.properties;
    if (isPlainObject(inputProps)) {
      const candidate = method === 'GET'
        ? (inputProps.queryParams ?? inputProps.query ?? null)
        : (inputProps.body ?? null);
      if (candidate !== null && candidate !== undefined) {
        return { payloadSchema: candidate, envelopeError: null };
      }
      const isHttpEnvelope = inputProps.type?.const === 'http'
        || inputProps.method !== undefined
        || inputProps.bodyType !== undefined;
      if (isHttpEnvelope) {
        // Official HTTP envelope explicitly declaring GET with no queryParams -> empty input form;
        // POST envelope without `body` -> schema_absent fallback (never treat `input` wrapper as a form field).
        return {
          payloadSchema: method === 'GET' ? { type: 'object', properties: {}, required: [] } : null,
          envelopeError: null,
        };
      }
    }
  }
  // Direct `{ properties: { body: { type: 'object', ... } } }` shorthand without `input` layer.
  if (isPlainObject(rawSchema.properties)) {
    const directCandidate = method === 'GET'
      ? (isPlainObject(rawSchema.properties.queryParams) && rawSchema.properties.queryParams.type === 'object' ? rawSchema.properties.queryParams : null)
      : (isPlainObject(rawSchema.properties.body) && rawSchema.properties.body.type === 'object' && Object.keys(rawSchema.properties).every(k => ['type', 'method', 'bodyType', 'body', 'queryParams', 'query'].includes(k))
        ? rawSchema.properties.body
        : null);
    if (directCandidate) return { payloadSchema: directCandidate, envelopeError: null };
  }
  // Flat JSON Schema describing the payload directly.
  return { payloadSchema: rawSchema, envelopeError: null };
}

function v1FieldsToSchema(v1Input, method) {
  const source = method === 'GET'
    ? (isPlainObject(v1Input.queryParams) ? v1Input.queryParams : null)
    : (isPlainObject(v1Input.bodyFields) ? v1Input.bodyFields : null);
  if (!source) {
    if (method === 'GET' && v1Input.type === 'http' && v1Input.queryParams === undefined) {
      return { type: 'object', properties: {}, required: [] };
    }
    return null;
  }
  const properties = {};
  const required = [];
  for (const [name, def] of Object.entries(source)) {
    if (PROTOTYPE_KEYS.has(name)) continue;
    if (!isPlainObject(def)) return null;
    const prop = { ...def };
    if (prop.required === true) required.push(name);
    delete prop.required;
    properties[name] = prop;
  }
  return { type: 'object', properties, required };
}

/**
 * Walk a payload JSON Schema checking Contract v2 limits:
 * - MAX_SCHEMA_NODES = 64 (schema/container nodes)
 * - MAX_SCHEMA_DEPTH = 3 (root=1, properties[k]=2, nested properties/items=3)
 * - MAX_SCHEMA_PROPS = 16 (properties per object schema)
 * - FORBIDDEN_SCHEMA_KEYWORDS
 */
function inspectPayloadSchema(schema) {
  let nodes = 0;
  const walkSchemaNode = (node, depth) => {
    if (!isPlainObject(node)) return { ok: false, reason: 'schema_unsupported' };
    nodes += 1;
    if (nodes > DYNAMIC_SERVICE_CONTRACT_V2.MAX_SCHEMA_NODES) {
      return { ok: false, reason: 'schema_too_many_nodes' };
    }
    if (depth > DYNAMIC_SERVICE_CONTRACT_V2.MAX_SCHEMA_DEPTH) {
      return { ok: false, reason: 'schema_depth_exceeded' };
    }
    for (const key of Object.keys(node)) {
      if (PROTOTYPE_KEYS.has(key) || UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) {
        return { ok: false, reason: 'schema_unsupported' };
      }
      if (FORBIDDEN_KEYWORD_SET.has(key)) {
        return { ok: false, reason: 'forbidden_keyword', forbiddenKeyword: key };
      }
    }
    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) return { ok: false, reason: 'schema_unsupported' };
      const propEntries = Object.entries(node.properties);
      if (propEntries.length > DYNAMIC_SERVICE_CONTRACT_V2.MAX_SCHEMA_PROPS) {
        return { ok: false, reason: 'schema_too_many_props' };
      }
      for (const [, child] of propEntries) {
        const res = walkSchemaNode(child, depth + 1);
        if (!res.ok) return res;
      }
    }
    if (node.items !== undefined) {
      if (Array.isArray(node.items)) {
        if (node.items.length > DYNAMIC_SERVICE_CONTRACT_V2.MAX_SCHEMA_PROPS) {
          return { ok: false, reason: 'schema_too_many_props' };
        }
        for (const itemSchema of node.items) {
          const res = walkSchemaNode(itemSchema, depth + 1);
          if (!res.ok) return res;
        }
      } else {
        const res = walkSchemaNode(node.items, depth + 1);
        if (!res.ok) return res;
      }
    }
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
      const res = walkSchemaNode(node.additionalProperties, depth + 1);
      if (!res.ok) return res;
    }
    return { ok: true, reason: null, forbiddenKeyword: null };
  };
  return walkSchemaNode(schema, 1);
}

function resolvePrimaryType(rawType) {
  if (typeof rawType === 'string') {
    return { type: rawType, nullable: false };
  }
  if (Array.isArray(rawType) && rawType.length === 2 && rawType.includes('null')) {
    const primary = rawType.find(t => t !== 'null');
    if (typeof primary === 'string' && primary !== 'null') {
      return { type: primary, nullable: true };
    }
  }
  return null;
}

function classifyField(name, propSchema, required, exampleValue) {
  if (!FIELD_NAME_RE.test(name) || PROTOTYPE_KEYS.has(name)) {
    return { ok: false, reason: 'schema_unsupported' };
  }
  const title = sanitizeLabelText(
    typeof propSchema.title === 'string' && propSchema.title.trim() ? propSchema.title : name,
    DYNAMIC_SERVICE_CONTRACT_V2.MAX_LABEL_TITLE_CHARS,
  ) || name;
  const description = sanitizeLabelText(
    typeof propSchema.description === 'string' ? propSchema.description : '',
    DYNAMIC_SERVICE_CONTRACT_V2.MAX_LABEL_DESC_CHARS,
  );
  const rawExample = exampleValue !== undefined
    ? exampleValue
    : propSchema.default !== undefined
      ? propSchema.default
      : Array.isArray(propSchema.examples) && propSchema.examples.length > 0
        ? propSchema.examples[0]
        : undefined;

  const typeInfo = propSchema.type !== undefined ? resolvePrimaryType(propSchema.type) : null;
  if (propSchema.type !== undefined && !typeInfo) {
    return { ok: false, reason: 'schema_unsupported' };
  }
  const nullable = typeInfo?.nullable ?? false;

  // 1. Enum / const (primitive #5a)
  if (propSchema.enum !== undefined || propSchema.const !== undefined) {
    const rawOptions = propSchema.enum !== undefined ? propSchema.enum : [propSchema.const];
    if (!Array.isArray(rawOptions) || rawOptions.length === 0
      || rawOptions.length > DYNAMIC_SERVICE_CONTRACT_V2.MAX_ENUM_OPTIONS) {
      return { ok: false, reason: 'schema_enum_limit' };
    }
    const seen = new Set();
    const options = [];
    for (const opt of rawOptions) {
      const okType = (opt === null && nullable)
        || (typeof opt === 'string' && utf8ByteLength(opt) <= DYNAMIC_SERVICE_CONTRACT_V2.MAX_STRING_CHARS)
        || (typeof opt === 'number' && Number.isFinite(opt) && Math.abs(opt) <= Number.MAX_SAFE_INTEGER)
        || typeof opt === 'boolean';
      if (!okType) return { ok: false, reason: 'schema_unsupported' };
      const dedupeKey = `${typeof opt}:${String(opt)}`;
      if (seen.has(dedupeKey)) return { ok: false, reason: 'schema_unsupported' };
      seen.add(dedupeKey);
      options.push(opt);
    }
    const optionLabels = options.map(opt => sanitizeLabelText(String(opt), DYNAMIC_SERVICE_CONTRACT_V2.MAX_LABEL_TITLE_CHARS));
    return {
      ok: true,
      field: {
        name,
        kind: /** @type {const} */ ('enum'),
        required,
        nullable,
        title,
        description,
        options,
        optionLabels,
        ...(rawExample !== undefined && options.some(o => Object.is(o, rawExample)) ? { exampleValue: rawExample } : {}),
      },
    };
  }

  if (!typeInfo) {
    return { ok: false, reason: 'schema_unsupported' };
  }
  const { type } = typeInfo;

  // 2. Boolean (primitive #5b)
  if (type === 'boolean') {
    return {
      ok: true,
      field: {
        name,
        kind: /** @type {const} */ ('boolean'),
        required,
        nullable,
        title,
        description,
        ...(typeof rawExample === 'boolean' ? { exampleValue: rawExample } : {}),
      },
    };
  }

  // 3. Number / Integer (primitive #4)
  if (type === 'number' || type === 'integer') {
    const checkBound = (val) => val === undefined || (typeof val === 'number' && Number.isFinite(val) && Math.abs(val) <= Number.MAX_SAFE_INTEGER);
    if (!checkBound(propSchema.minimum) || !checkBound(propSchema.maximum)
      || !checkBound(propSchema.exclusiveMinimum) || !checkBound(propSchema.exclusiveMaximum)) {
      return { ok: false, reason: 'schema_unsupported' };
    }
    if (propSchema.minimum !== undefined && propSchema.maximum !== undefined && propSchema.minimum > propSchema.maximum) {
      return { ok: false, reason: 'schema_unsupported' };
    }
    return {
      ok: true,
      field: {
        name,
        kind: /** @type {'integer' | 'number'} */ (type === 'integer' ? 'integer' : 'number'),
        required,
        nullable,
        title,
        description,
        ...(propSchema.minimum !== undefined ? { minimum: propSchema.minimum } : {}),
        ...(propSchema.maximum !== undefined ? { maximum: propSchema.maximum } : {}),
        ...(propSchema.exclusiveMinimum !== undefined ? { exclusiveMinimum: propSchema.exclusiveMinimum } : {}),
        ...(propSchema.exclusiveMaximum !== undefined ? { exclusiveMaximum: propSchema.exclusiveMaximum } : {}),
        ...(typeof rawExample === 'number' && Number.isFinite(rawExample)
          && (type !== 'integer' || Number.isSafeInteger(rawExample))
          ? { exampleValue: rawExample }
          : {}),
      },
    };
  }

  // 4. String / Textarea / URI (primitives #1, #2, #3)
  if (type === 'string') {
    const rawMin = propSchema.minLength;
    const rawMax = propSchema.maxLength;
    if (rawMin !== undefined && (!Number.isSafeInteger(rawMin) || rawMin < 0)) {
      return { ok: false, reason: 'schema_unsupported' };
    }
    if (rawMax !== undefined && (!Number.isSafeInteger(rawMax) || rawMax < 1)) {
      return { ok: false, reason: 'schema_unsupported' };
    }
    if (rawMin !== undefined && rawMax !== undefined && rawMin > rawMax) {
      return { ok: false, reason: 'schema_unsupported' };
    }

    const format = typeof propSchema.format === 'string' ? propSchema.format.trim().toLowerCase() : '';
    const mediaType = typeof propSchema.contentMediaType === 'string' ? propSchema.contentMediaType.trim().toLowerCase() : '';

    // 4a. URI (strict https: <= 2_048)
    if (format === 'uri' || format === 'url') {
      const maxLength = rawMax !== undefined
        ? Math.min(rawMax, DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS)
        : DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS;
      const minLength = rawMin !== undefined ? Math.min(rawMin, maxLength) : 0;
      const safeExample = typeof rawExample === 'string' ? safeStrictHttpsUrl(rawExample, maxLength) : null;
      return {
        ok: true,
        field: {
          name,
          kind: /** @type {const} */ ('uri'),
          required,
          nullable,
          title,
          description,
          minLength,
          maxLength,
          ...(safeExample ? { exampleValue: safeExample } : {}),
        },
      };
    }

    // 4b. Textarea (maxLength > 256 OR format:'multiline' OR contentMediaType:'text/plain'|'text/markdown' OR x-aigora-multiline:true)
    const isTextarea = (rawMax !== undefined && rawMax > DYNAMIC_SERVICE_CONTRACT_V2.MAX_STRING_CHARS)
      || format === 'multiline'
      || MULTILINE_MEDIA_SET.has(mediaType)
      || propSchema['x-aigora-multiline'] === true;

    if (isTextarea) {
      const maxBytes = DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXTAREA_BYTES;
      const maxLength = rawMax !== undefined ? Math.min(rawMax, maxBytes) : maxBytes;
      const minLength = rawMin !== undefined ? Math.min(rawMin, maxLength) : 0;
      return {
        ok: true,
        field: {
          name,
          kind: /** @type {const} */ ('textarea'),
          required,
          nullable,
          title,
          description,
          minLength,
          maxLength,
          maxBytes,
          ...(typeof rawExample === 'string' && utf8ByteLength(rawExample) <= maxBytes ? { exampleValue: rawExample } : {}),
        },
      };
    }

    // 4c. Single-line string (<= 256)
    const maxLength = rawMax !== undefined
      ? Math.min(rawMax, DYNAMIC_SERVICE_CONTRACT_V2.MAX_STRING_CHARS)
      : DYNAMIC_SERVICE_CONTRACT_V2.MAX_STRING_CHARS;
    const minLength = rawMin !== undefined ? Math.min(rawMin, maxLength) : 0;
    return {
      ok: true,
      field: {
        name,
        kind: /** @type {const} */ ('string'),
        required,
        nullable,
        title,
        description,
        minLength,
        maxLength,
        ...(typeof rawExample === 'string' && codePointLength(rawExample) <= maxLength ? { exampleValue: rawExample } : {}),
      },
    };
  }

  // 5. Per-field interactive JSON editor (`object` / `array`, <= 16 KiB, depth <= 6)
  if (type === 'object' || type === 'array') {
    let safeExample;
    if (rawExample !== undefined) {
      const matchesType = type === 'array' ? Array.isArray(rawExample) : isPlainObject(rawExample);
      if (matchesType) {
        const snap = safePlainSnapshot(
          rawExample,
          DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES,
          DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH,
        );
        if (snap.ok) safeExample = snap.value;
      }
    }
    return {
      ok: true,
      field: {
        name,
        kind: /** @type {const} */ ('json'),
        jsonType: /** @type {'object' | 'array'} */ (type),
        required,
        nullable,
        title,
        description,
        maxBytes: DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES,
        maxDepth: DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH,
        ...(safeExample !== undefined ? { exampleValue: safeExample } : {}),
      },
    };
  }

  return { ok: false, reason: 'schema_unsupported' };
}

function extractExampleInput(bazaar, v1Input, method) {
  let raw = null;
  if (bazaar && isPlainObject(bazaar.info?.input)) {
    raw = method === 'GET'
      ? (bazaar.info.input.queryParams ?? bazaar.info.input.query ?? null)
      : (bazaar.info.input.body ?? null);
  } else if (v1Input && isPlainObject(v1Input)) {
    raw = method === 'GET' ? (v1Input.queryParams ?? null) : (v1Input.body ?? null);
  }
  if (!isPlainObject(raw)) return null;
  const snap = safePlainSnapshot(
    raw,
    DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES,
    DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH,
  );
  if (!snap.ok || !isPlainObject(snap.value)) return null;
  return stripHiddenSystemFields(snap.value);
}

/**
 * Parse an x402 v2 Bazaar (or v1 `outputSchema`) challenge into a bounded Contract v2 input descriptor.
 * Always falls back cleanly to `{ mode: 'json_fallback', ... }` whenever the schema is absent,
 * exceeds byte/node/depth/prop/enum limits, or uses any forbidden JSON Schema keyword.
 * @param {unknown} rawChallenge
 */
export function parseBazaarInputDescriptor(rawChallenge) {
  const { bazaar, v1Input, methodHint } = extractBazaarContainer(rawChallenge);

  const fallback = (reason, { method = 'POST', exampleInput = null, forbiddenKeyword = null, hasSystemRequestId = false } = {}) => ({
    contractVersion: DYNAMIC_SERVICE_CONTRACT_V2.VERSION,
    mode: /** @type {'json_fallback'} */ ('json_fallback'),
    fallbackReason: /** @type {string | null} */ (reason),
    forbiddenKeyword: /** @type {string | null} */ (forbiddenKeyword ?? null),
    method,
    acceptsBody: method !== 'GET',
    fields: [],
    requiredFields: [],
    additionalProperties: true,
    hasSystemRequestId,
    exampleInput,
    jsonEditorLimits: {
      maxBytes: DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES,
      maxDepth: DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH,
    },
    wireLimits: {
      maxBytes: DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_BYTES,
      maxDepth: DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH,
    },
  });

  if (!bazaar && !v1Input) {
    return fallback('schema_absent', { method: methodHint ?? 'POST' });
  }

  let method = methodHint ?? 'POST';
  let rawPayloadSchema = null;

  if (bazaar) {
    const rawOuterSchema = bazaar.schema;
    if (rawOuterSchema === undefined || rawOuterSchema === null) {
      const exampleInput = extractExampleInput(bazaar, null, method);
      return fallback('schema_absent', { method, exampleInput });
    }
    // Snapshot outer envelope safely with generous envelope depth (payload itself is checked strictly to <= 16 KiB / depth <= 3).
    const outerSnap = safePlainSnapshot(rawOuterSchema, DYNAMIC_SERVICE_CONTRACT_V2.MAX_SCHEMA_BYTES * 2, 12);
    const exampleInput = extractExampleInput(bazaar, null, method);
    if (!outerSnap.ok || !isPlainObject(outerSnap.value)) {
      return fallback(outerSnap.reason === 'schema_oversized' ? 'schema_oversized' : 'schema_unsupported', { method, exampleInput });
    }
    method = inferMethodFromEnvelopeSchema(outerSnap.value, methodHint);
    const unwrapped = unwrapPayloadSchema(outerSnap.value, method);
    if (unwrapped.envelopeError) {
      return fallback(unwrapped.envelopeError.reason, {
        method,
        exampleInput: extractExampleInput(bazaar, null, method),
        forbiddenKeyword: unwrapped.envelopeError.forbiddenKeyword,
      });
    }
    rawPayloadSchema = unwrapped.payloadSchema;
  } else if (v1Input) {
    rawPayloadSchema = v1FieldsToSchema(v1Input, method);
  }

  const exampleInput = extractExampleInput(bazaar, v1Input, method);
  if (!isPlainObject(rawPayloadSchema)) {
    return fallback('schema_absent', { method, exampleInput });
  }

  // Enforce strict payload schema byte ceiling (<= 16_384 UTF-8 bytes).
  const payloadSnap = safePlainSnapshot(rawPayloadSchema, DYNAMIC_SERVICE_CONTRACT_V2.MAX_SCHEMA_BYTES, 10);
  if (!payloadSnap.ok || !isPlainObject(payloadSnap.value)) {
    return fallback(payloadSnap.reason === 'schema_oversized' ? 'schema_oversized' : 'schema_unsupported', { method, exampleInput });
  }
  const payloadSchema = payloadSnap.value;
  if (utf8ByteLength(JSON.stringify(payloadSchema)) > DYNAMIC_SERVICE_CONTRACT_V2.MAX_SCHEMA_BYTES) {
    return fallback('schema_oversized', { method, exampleInput });
  }

  // Enforce node count (<= 64), depth (<= 3), property count (<= 16), and forbidden keywords.
  const inspected = inspectPayloadSchema(payloadSchema);
  if (!inspected.ok) {
    return fallback(inspected.reason, {
      method,
      exampleInput,
      forbiddenKeyword: inspected.forbiddenKeyword ?? null,
    });
  }

  if ((payloadSchema.type !== undefined && payloadSchema.type !== 'object') || !isPlainObject(payloadSchema.properties)) {
    return fallback('schema_unsupported', { method, exampleInput });
  }

  const rawRequired = Array.isArray(payloadSchema.required) ? payloadSchema.required : [];
  if (!rawRequired.every(item => typeof item === 'string')) {
    return fallback('schema_unsupported', { method, exampleInput });
  }
  const requiredSet = new Set(rawRequired);
  const hasSystemRequestId = Object.hasOwn(payloadSchema.properties, 'request_id');
  const fields = [];
  const requiredFields = [];

  for (const [propName, propSchema] of Object.entries(payloadSchema.properties)) {
    if (SYSTEM_HIDDEN_FIELD_SET.has(propName)) continue;
    const isRequired = requiredSet.has(propName);
    const classified = classifyField(propName, propSchema, isRequired, exampleInput?.[propName]);
    if (!classified.ok) {
      return fallback(classified.reason, { method, exampleInput, hasSystemRequestId });
    }
    fields.push(classified.field);
    if (isRequired) requiredFields.push(propName);
  }

  return {
    contractVersion: DYNAMIC_SERVICE_CONTRACT_V2.VERSION,
    mode: /** @type {'form'} */ ('form'),
    fallbackReason: /** @type {string | null} */ (null),
    forbiddenKeyword: /** @type {string | null} */ (null),
    method,
    acceptsBody: method !== 'GET',
    fields,
    requiredFields,
    additionalProperties: payloadSchema.additionalProperties !== false,
    hasSystemRequestId,
    exampleInput,
    jsonEditorLimits: {
      maxBytes: DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES,
      maxDepth: DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH,
    },
    wireLimits: {
      maxBytes: DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_BYTES,
      maxDepth: DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH,
    },
  };
}

function validateWirePayload(obj, method) {
  if (method === 'GET') {
    if (obj === undefined || obj === null || (isPlainObject(obj) && Object.keys(obj).length === 0)) {
      return { ok: true, value: undefined, wireBody: undefined, wireBytes: 0, error: null };
    }
    const depth = measureObjectDepth(obj, DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH + 1);
    if (depth > DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH) {
      return { ok: false, value: null, wireBody: undefined, wireBytes: 0, error: 'wire_body_too_deep' };
    }
    const encoded = JSON.stringify(obj);
    const wireBytes = utf8ByteLength(encoded);
    if (wireBytes > DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_BYTES) {
      return { ok: false, value: null, wireBody: undefined, wireBytes, error: 'wire_body_too_large' };
    }
    return { ok: true, value: obj, wireBody: undefined, wireBytes: 0, error: null };
  }
  const depth = measureObjectDepth(obj, DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH + 1);
  if (depth > DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH) {
    return { ok: false, value: null, wireBody: undefined, wireBytes: 0, error: 'wire_body_too_deep' };
  }
  let wireBody;
  try {
    wireBody = JSON.stringify(obj);
  } catch {
    return { ok: false, value: null, wireBody: undefined, wireBytes: 0, error: 'invalid_input' };
  }
  const wireBytes = utf8ByteLength(wireBody);
  if (wireBytes > DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_BYTES) {
    return { ok: false, value: null, wireBody: undefined, wireBytes, error: 'wire_body_too_large' };
  }
  return { ok: true, value: obj, wireBody, wireBytes, error: null };
}

/**
 * Validate user input against a descriptor returned by `parseBazaarInputDescriptor`.
 * Enforces all 5 input primitives, per-field and whole-payload JSON editor limits (<= 16 KiB, depth <= 6),
 * system `request_id` stripping, and wire body ceilings (<= 32 KiB, depth <= 8).
 * @param {ReturnType<typeof parseBazaarInputDescriptor>} desc
 * @param {unknown} value
 */
export function validateDynamicInput(desc, value) {
  /** @param {string} error @param {Record<string, string>} [errors] @param {number} [wireBytes] */
  const failResult = (error, errors = {}, wireBytes = 0) => ({
    ok: false,
    error: /** @type {string | null} */ (error),
    fieldErrors: /** @type {Record<string, string>} */ (errors),
    value: /** @type {Record<string, unknown> | undefined | null} */ (null),
    wireBody: /** @type {string | undefined} */ (undefined),
    wireBytes,
  });
  /** @param {Record<string, unknown> | undefined} outValue @param {string | undefined} wireBody @param {number} wireBytes */
  const okResult = (outValue, wireBody, wireBytes) => ({
    ok: true,
    error: /** @type {string | null} */ (null),
    fieldErrors: /** @type {Record<string, string>} */ ({}),
    value: /** @type {Record<string, unknown> | undefined | null} */ (outValue),
    wireBody,
    wireBytes,
  });

  if (!desc || typeof desc !== 'object' || (desc.mode !== 'form' && desc.mode !== 'json_fallback')) {
    return failResult('invalid_descriptor');
  }

  const method = desc.method === 'GET' ? 'GET' : 'POST';

  // Whole-payload JSON editor fallback mode.
  if (desc.mode === 'json_fallback') {
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
      if (method === 'GET') {
        return okResult(undefined, undefined, 0);
      }
      const emptyWire = validateWirePayload({}, method);
      return okResult(emptyWire.value, emptyWire.wireBody, emptyWire.wireBytes);
    }
    let parsedObj;
    if (typeof value === 'string') {
      const parsed = safeParseBoundedJson(
        value,
        DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES,
        DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH,
      );
      if (!parsed.ok) {
        return failResult(parsed.reason, { _root: parsed.reason });
      }
      if (!isPlainObject(parsed.value)) {
        return failResult('expected_json_object', { _root: 'expected_json_object' });
      }
      parsedObj = stripHiddenSystemFields(parsed.value);
    } else if (isPlainObject(value)) {
      const depth = measureObjectDepth(value, DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH + 1);
      if (depth > DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH) {
        return failResult('json_too_deep', { _root: 'json_too_deep' });
      }
      let snap;
      try {
        snap = directData(value, DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES, DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH + 1);
      } catch (error) {
        const code = error?.message === 'input_too_large' ? 'json_too_large' : 'invalid_json';
        return failResult(code, { _root: code });
      }
      parsedObj = stripHiddenSystemFields(snap);
    } else {
      return failResult('expected_json_object', { _root: 'expected_json_object' });
    }
    const wire = validateWirePayload(parsedObj, method);
    if (!wire.ok) {
      return failResult(wire.error, { _root: wire.error }, wire.wireBytes);
    }
    return okResult(wire.value, wire.wireBody, wire.wireBytes);
  }

  // Structured form mode.
  const rawInput = value === undefined || value === null ? {} : value;
  if (!isPlainObject(rawInput)) {
    return failResult('invalid_input', { _root: 'invalid_input' });
  }
  const inputObj = /** @type {Record<string, unknown>} */ (rawInput);

  const fieldMap = new Map(desc.fields.map(field => [field.name, field]));
  /** @type {Record<string, string>} */
  const fieldErrors = {};
  /** @type {Record<string, unknown>} */
  const clean = {};

  for (const key of Reflect.ownKeys(inputObj)) {
    if (typeof key !== 'string' || PROTOTYPE_KEYS.has(key)) {
      return failResult('invalid_input', { _root: 'invalid_input' });
    }
    const descriptor = Object.getOwnPropertyDescriptor(inputObj, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
      return failResult('invalid_input', { _root: 'invalid_input' });
    }
    if (SYSTEM_HIDDEN_FIELD_SET.has(key)) continue;
    if (!fieldMap.has(key) && descriptor.value !== undefined) {
      if (desc.additionalProperties === false) {
        fieldErrors[key] = 'unknown_field';
      } else {
        const depth = measureObjectDepth(descriptor.value, DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH + 1);
        if (depth > DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH) {
          fieldErrors[key] = 'json_too_deep';
        } else {
          try {
            clean[key] = directData(descriptor.value, DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES, DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH + 1);
          } catch {
            fieldErrors[key] = 'invalid_input';
          }
        }
      }
    }
  }

  for (const field of desc.fields) {
    const rawVal = Object.hasOwn(inputObj, field.name) ? inputObj[field.name] : undefined;

    // Check enum membership before blank/null short-circuits so explicit '' or null enum options are respected.
    if (field.kind === 'enum') {
      if (rawVal === undefined) {
        if (field.required) fieldErrors[field.name] = 'required';
        continue;
      }
      if (Array.isArray(field.options) && field.options.some(opt => Object.is(opt, rawVal))) {
        clean[field.name] = rawVal;
        continue;
      }
      if (rawVal === '' && !field.required) continue;
      fieldErrors[field.name] = rawVal === '' ? 'required' : 'invalid_enum';
      continue;
    }

    const isEmptyString = typeof rawVal === 'string' && rawVal === '';

    if (rawVal === undefined || (isEmptyString && field.kind !== 'string' && field.kind !== 'textarea')) {
      if (field.required) fieldErrors[field.name] = 'required';
      continue;
    }

    if (rawVal === null) {
      if (field.nullable) {
        clean[field.name] = null;
      } else {
        fieldErrors[field.name] = field.required ? 'required' : 'invalid_type';
      }
      continue;
    }

    if (field.kind === 'string') {
      if (typeof rawVal !== 'string' || !isWellFormedString(rawVal)) {
        fieldErrors[field.name] = 'invalid_string';
        continue;
      }
      if (!field.required && rawVal === '') continue;
      if (field.required && rawVal === '') {
        fieldErrors[field.name] = 'required';
        continue;
      }
      const len = codePointLength(rawVal);
      if (len < (field.minLength ?? 0)) {
        fieldErrors[field.name] = 'too_short';
        continue;
      }
      if (len > (field.maxLength ?? DYNAMIC_SERVICE_CONTRACT_V2.MAX_STRING_CHARS)) {
        fieldErrors[field.name] = 'too_long';
        continue;
      }
      clean[field.name] = rawVal;
      continue;
    }

    if (field.kind === 'textarea') {
      if (typeof rawVal !== 'string' || !isWellFormedString(rawVal)) {
        fieldErrors[field.name] = 'invalid_string';
        continue;
      }
      if (!field.required && rawVal === '') continue;
      if (field.required && rawVal === '') {
        fieldErrors[field.name] = 'required';
        continue;
      }
      const len = codePointLength(rawVal);
      if (len < (field.minLength ?? 0)) {
        fieldErrors[field.name] = 'too_short';
        continue;
      }
      if (utf8ByteLength(rawVal) > (field.maxBytes ?? DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXTAREA_BYTES)
        || (field.maxLength !== undefined && len > field.maxLength)) {
        fieldErrors[field.name] = 'too_long';
        continue;
      }
      clean[field.name] = rawVal;
      continue;
    }

    if (field.kind === 'uri') {
      if (typeof rawVal !== 'string') {
        fieldErrors[field.name] = 'invalid_uri';
        continue;
      }
      const trimmed = rawVal.trim();
      if (!trimmed) {
        if (field.required) fieldErrors[field.name] = 'required';
        continue;
      }
      const maxLen = field.maxLength ?? DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS;
      if (trimmed.length < (field.minLength ?? 0)) {
        fieldErrors[field.name] = 'too_short';
        continue;
      }
      const safe = safeStrictHttpsUrl(trimmed, maxLen);
      if (!safe) {
        fieldErrors[field.name] = 'invalid_https_uri';
        continue;
      }
      clean[field.name] = trimmed;
      continue;
    }

    if (field.kind === 'number' || field.kind === 'integer') {
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || Math.abs(rawVal) > Number.MAX_SAFE_INTEGER) {
        fieldErrors[field.name] = 'invalid_number';
        continue;
      }
      if (field.kind === 'integer' && !Number.isSafeInteger(rawVal)) {
        fieldErrors[field.name] = 'invalid_integer';
        continue;
      }
      if (field.minimum !== undefined && rawVal < field.minimum) {
        fieldErrors[field.name] = 'below_minimum';
        continue;
      }
      if (field.maximum !== undefined && rawVal > field.maximum) {
        fieldErrors[field.name] = 'above_maximum';
        continue;
      }
      if (field.exclusiveMinimum !== undefined && rawVal <= field.exclusiveMinimum) {
        fieldErrors[field.name] = 'below_minimum';
        continue;
      }
      if (field.exclusiveMaximum !== undefined && rawVal >= field.exclusiveMaximum) {
        fieldErrors[field.name] = 'above_maximum';
        continue;
      }
      clean[field.name] = rawVal;
      continue;
    }

    if (field.kind === 'boolean') {
      if (typeof rawVal !== 'boolean') {
        fieldErrors[field.name] = 'invalid_boolean';
        continue;
      }
      clean[field.name] = rawVal;
      continue;
    }

    if (field.kind === 'json') {
      const maxBytes = field.maxBytes ?? DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES;
      const maxDepth = field.maxDepth ?? DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_DEPTH;
      let parsedField;
      if (typeof rawVal === 'string') {
        if (!rawVal.trim()) {
          if (field.required) fieldErrors[field.name] = 'required';
          continue;
        }
        const parsed = safeParseBoundedJson(rawVal, maxBytes, maxDepth);
        if (!parsed.ok) {
          fieldErrors[field.name] = parsed.reason;
          continue;
        }
        parsedField = parsed.value;
      } else {
        const depth = measureObjectDepth(rawVal, maxDepth + 1);
        if (depth > maxDepth) {
          fieldErrors[field.name] = 'json_too_deep';
          continue;
        }
        try {
          parsedField = directData(rawVal, maxBytes, maxDepth + 1);
        } catch (error) {
          fieldErrors[field.name] = error?.message === 'input_too_large' ? 'json_too_large' : 'invalid_json';
          continue;
        }
      }
      const matchesType = field.jsonType === 'array' ? Array.isArray(parsedField) : isPlainObject(parsedField);
      if (!matchesType) {
        fieldErrors[field.name] = field.jsonType === 'array' ? 'expected_json_array' : 'expected_json_object';
        continue;
      }
      clean[field.name] = parsedField;
    }
  }

  const errorKeys = Object.keys(fieldErrors);
  if (errorKeys.length > 0) {
    return failResult(fieldErrors[errorKeys[0]], fieldErrors);
  }

  const wire = validateWirePayload(clean, method);
  if (!wire.ok) {
    return failResult(wire.error, { _root: wire.error }, wire.wireBytes);
  }
  return okResult(wire.value, wire.wireBody, wire.wireBytes);
}

/**
 * @param {unknown} raw
 * @param {number} [maxItems]
 * @param {number} [maxChars]
 */
function sanitizeStringArray(raw, maxItems = 32, maxChars = DYNAMIC_SERVICE_CONTRACT_V2.MAX_LABEL_DESC_CHARS) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    if (typeof item !== 'string') continue;
    const clean = sanitizeLabelText(item, maxChars);
    if (clean) out.push(clean);
  }
  return out;
}

function looksLikeTextLinksItems(items) {
  if (!Array.isArray(items)) return false;
  if (items.length === 0) return true;
  const sample = items.slice(0, DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXT_LINKS_ITEMS);
  return sample.every(item => isPlainObject(item)
    && (typeof item.text === 'string'
      || typeof item.title === 'string'
      || typeof item.snippet === 'string'
      || typeof item.description === 'string'
      || typeof item.source_url === 'string'
      || typeof item.url === 'string'
      || typeof item.link === 'string'
      || typeof item.href === 'string'));
}

function normalizeLinkItem(item) {
  const title = sanitizeLabelText(
    typeof item.title === 'string' ? item.title : '',
    DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXT_LINKS_TITLE_CHARS,
  );
  const rawBody = typeof item.text === 'string'
    ? item.text
    : typeof item.snippet === 'string'
      ? item.snippet
      : typeof item.description === 'string'
        ? item.description
        : '';
  const text = truncateUtf8Bytes(stripUnsafeControlChars(rawBody), DYNAMIC_SERVICE_CONTRACT_V2.MAX_JSON_EDITOR_BYTES).text;
  const rawUrl = item.source_url ?? item.url ?? item.link ?? item.href;
  const url = safeStrictHttpsUrl(rawUrl, DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXT_LINKS_URL_CHARS);
  const rawTs = item.published_at ?? item.created_at ?? item.timestamp;
  const publishedAt = typeof rawTs === 'string' && rawTs.trim() && Number.isFinite(Date.parse(rawTs)) ? rawTs.trim() : null;
  const rawAuthor = item.author_id ?? item.author;
  const author = typeof rawAuthor === 'string'
    ? sanitizeLabelText(rawAuthor, DYNAMIC_SERVICE_CONTRACT_V2.MAX_LABEL_TITLE_CHARS) || null
    : null;
  const missingFields = sanitizeStringArray(item.missing_fields, 16, 64);
  return { title, text, url, publishedAt, author, missingFields };
}

/**
 * Normalize any untrusted dynamic service response body into one of the 3 safe Contract v2 output modes:
 * - `'markdown'` (<= 200_000 chars, strict `https:` sourceUrl, safe renderer limits attached)
 * - `'text/links'` (<= 25 items, title <= 160, strict `https:`-only url <= 2_048, safe Date guard; also safe fallback for plain text / untrusted HTML/SVG)
 * - `'json'` (safe bounded pretty-printed JSON)
 * Never outputs executable HTML or unvalidated URL schemes (`http:`, `javascript:`, `data:`, `blob:`, `mailto:`).
 * @param {string} bodyText
 * @param {string} [mimeType]
 * @param {1 | 2} [tier]
 */
export function normalizeDynamicOutput(bodyText, mimeType = 'application/json', tier = 2) {
  const cleanMime = String(mimeType ?? 'application/json').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
  const maxResponseBytes = tier === 1
    ? DYNAMIC_SERVICE_CONTRACT_V2.TIER1_MAX_RESPONSE_BYTES
    : DYNAMIC_SERVICE_CONTRACT_V2.TIER2_MAX_RESPONSE_BYTES;
  const rawTextInput = typeof bodyText === 'string' ? bodyText : '';
  const bounded = truncateUtf8Bytes(rawTextInput, maxResponseBytes);
  const byteLength = utf8ByteLength(bounded.text);

  // 1. Direct text/markdown response.
  if (cleanMime === 'text/markdown' || cleanMime === 'text/x-markdown') {
    const md = truncateCodePoints(stripUnsafeControlChars(bounded.text), DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_CHARS);
    return {
      mode: /** @type {'markdown'} */ ('markdown'),
      markdown: md.text,
      title: '',
      sourceUrl: null,
      warnings: [],
      missingFields: [],
      truncated: bounded.truncated || md.truncated,
      rawJson: null,
      rawText: md.text,
      mimeType: cleanMime,
      byteLength,
      limits: {
        maxChars: DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_CHARS,
        maxBlocks: DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_BLOCKS,
        maxInlineSegments: DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_INLINE_SEGMENTS,
      },
    };
  }

  // 2. JSON response (explicit JSON MIME, or untyped/plain body that parses cleanly when mimeType is JSON-compatible).
  const isJsonMime = cleanMime === 'application/json' || cleanMime.endsWith('+json');
  const shouldTryJson = isJsonMime || cleanMime === 'application/octet-stream';
  if (shouldTryJson) {
    const parsed = safeParseResponseJson(bounded.text, maxResponseBytes, 24);
    if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object') {
      const data = parsed.value;
      if (isPlainObject(data)) {
        const title = sanitizeLabelText(
          typeof data.title === 'string' ? data.title : '',
          DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXT_LINKS_TITLE_CHARS,
        );
        const warnings = sanitizeStringArray(data.warnings, 32, DYNAMIC_SERVICE_CONTRACT_V2.MAX_LABEL_DESC_CHARS);
        const missingFields = sanitizeStringArray(
          Array.isArray(data.missing_fields) ? data.missing_fields : data.missing,
          32,
          64,
        );
        const prettyJson = JSON.stringify(data, null, 2);

        // 2a. Markdown envelope (e.g. extract: { markdown, title, url, final_url, truncated, ... }).
        if (typeof data.markdown === 'string' && data.markdown.trim().length > 0) {
          const md = truncateCodePoints(stripUnsafeControlChars(data.markdown), DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_CHARS);
          const sourceUrl = safeStrictHttpsUrl(data.final_url ?? data.url, DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS);
          return {
            mode: /** @type {'markdown'} */ ('markdown'),
            markdown: md.text,
            title,
            sourceUrl,
            warnings,
            missingFields,
            truncated: bounded.truncated || md.truncated || data.truncated === true,
            rawJson: data,
            rawText: prettyJson,
            mimeType: cleanMime,
            byteLength,
            limits: {
              maxChars: DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_CHARS,
              maxBlocks: DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_BLOCKS,
              maxInlineSegments: DYNAMIC_SERVICE_CONTRACT_V2.MAX_MARKDOWN_INLINE_SEGMENTS,
            },
          };
        }

        // 2b. Structured text/links list (e.g. x_search / x_user_posts: { items: [...] }, or generic { links: [...] }).
        const rawList = Array.isArray(data.items) && looksLikeTextLinksItems(data.items)
          ? data.items
          : Array.isArray(data.links) && data.links.length > 0 && looksLikeTextLinksItems(data.links)
            ? data.links
            : null;
        if (rawList !== null) {
          const capped = rawList.slice(0, DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXT_LINKS_ITEMS);
          const items = capped.map(normalizeLinkItem);
          return {
            mode: /** @type {'text/links'} */ ('text/links'),
            items,
            totalItems: rawList.length,
            text: '',
            title,
            warnings,
            missingFields,
            truncated: bounded.truncated || rawList.length > DYNAMIC_SERVICE_CONTRACT_V2.MAX_TEXT_LINKS_ITEMS || data.truncated === true,
            rawJson: data,
            rawText: prettyJson,
            mimeType: cleanMime,
            byteLength,
          };
        }

        // 2c. Generic structured JSON (extract_json, tube_summary, site_brief, celo, third-party APIs).
        return {
          mode: /** @type {'json'} */ ('json'),
          data,
          jsonText: prettyJson,
          title,
          warnings,
          missingFields,
          truncated: bounded.truncated || data.truncated === true,
          rawJson: data,
          rawText: prettyJson,
          mimeType: cleanMime,
          byteLength,
        };
      }

      // JSON array root.
      const prettyJson = JSON.stringify(data, null, 2);
      return {
        mode: /** @type {'json'} */ ('json'),
        data,
        jsonText: prettyJson,
        title: '',
        warnings: [],
        missingFields: [],
        truncated: bounded.truncated,
        rawJson: data,
        rawText: prettyJson,
        mimeType: cleanMime,
        byteLength,
      };
    }
  }

  // 3. Plain text / non-JSON / hostile HTML or SVG fallback -> strictly inert plain text inside `text/links` mode.
  const safePlain = stripUnsafeControlChars(bounded.text);
  return {
    mode: /** @type {'text/links'} */ ('text/links'),
    items: [],
    totalItems: 0,
    text: safePlain,
    title: '',
    warnings: [],
    missingFields: [],
    truncated: bounded.truncated,
    rawJson: null,
    rawText: safePlain,
    mimeType: cleanMime,
    byteLength,
  };
}

function normalizeNonZeroAddress(raw) {
  if (typeof raw !== 'string' || !ADDRESS_RE.test(raw)) return null;
  const lower = raw.toLowerCase();
  return lower === ZERO_ADDRESS ? null : lower;
}

/**
 * Compute canonical `termsHash` v2 (Provisional AD-411 §1C) over exact payment/quote terms
 * and the exact serialized UTF-8 wire request body SHA-256.
 * Pure WebCrypto (browser-safe, no Node runtime APIs).
 * @param {{
 *   kind?: 'payment' | 'quote',
 *   purchaseId: string,
 *   owner: { uid: string | null, wallet: string, chainId: number },
 *   tier: 1 | 2,
 *   protocolVersion: 1 | 2,
 *   agentDocId: string | null,
 *   serviceDocId: string | null,
 *   resourceUrl: string,
 *   requestUrl?: string,
 *   method: string,
 *   network: string,
 *   chainId: number,
 *   asset: string,
 *   payTo: string,
 *   amount: string,
 *   maxTimeoutSeconds: number,
 *   deliveryPolicy: string,
 *   resultRetentionSeconds: number | null,
 *   payeeAssociation: string,
 *   requestBodySha256?: string,
 *   requestBody?: string,
 *   nonce: string | null,
 *   validBefore: string | number | null,
 * }} terms
 * @param {Crypto} [cryptoImpl]
 */
export async function computeDynamicTermsHash(terms, cryptoImpl = globalThis.crypto) {
  if (typeof cryptoImpl?.subtle?.digest !== 'function') fail('crypto_unavailable');
  if (!terms || typeof terms !== 'object' || Array.isArray(terms)) fail('invalid_terms');

  const kind = terms.kind === undefined ? 'payment' : terms.kind;
  if (kind !== 'payment' && kind !== 'quote') fail('invalid_terms');

  if (typeof terms.purchaseId !== 'string' || !IDENTIFIER_RE.test(terms.purchaseId)) fail('invalid_terms');

  const rawOwner = terms.owner;
  if (!rawOwner || typeof rawOwner !== 'object' || Array.isArray(rawOwner)) fail('invalid_terms');
  const ownerWallet = normalizeNonZeroAddress(rawOwner.wallet);
  if (!ownerWallet || !CELO_CHAIN_IDS.includes(rawOwner.chainId)) fail('invalid_terms');
  let ownerUid = null;
  if (rawOwner.uid !== null && rawOwner.uid !== undefined) {
    if (typeof rawOwner.uid !== 'string' || !rawOwner.uid || rawOwner.uid.length > 256) fail('invalid_terms');
    ownerUid = rawOwner.uid;
  }

  if (terms.tier !== 1 && terms.tier !== 2) fail('invalid_terms');
  if (terms.protocolVersion !== 1 && terms.protocolVersion !== 2) fail('invalid_terms');

  let agentDocId = null;
  let serviceDocId = null;
  if (terms.agentDocId !== null && terms.agentDocId !== undefined) {
    if (typeof terms.agentDocId !== 'string' || terms.agentDocId.length > 160) fail('invalid_terms');
    const docMatch = AGENT_DOC_ID_RE.exec(terms.agentDocId);
    if (!docMatch || Number(docMatch[1]) !== terms.chainId || BigInt(docMatch[3]) >= 2n ** 256n) {
      fail('invalid_terms');
    }
    agentDocId = terms.agentDocId;
  }
  if (terms.serviceDocId !== null && terms.serviceDocId !== undefined) {
    if (typeof terms.serviceDocId !== 'string' || !SERVICE_DOC_ID_RE.test(terms.serviceDocId)) {
      fail('invalid_terms');
    }
    serviceDocId = terms.serviceDocId;
  }

  if (typeof terms.resourceUrl !== 'string' || terms.resourceUrl !== terms.resourceUrl.trim()) {
    fail('invalid_terms');
  }
  const validatedResourceUrl = safeStrictHttpsUrl(terms.resourceUrl, DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS);
  if (!validatedResourceUrl) fail('invalid_terms');
  const parsedResourceUrl = new URL(validatedResourceUrl);
  if (parsedResourceUrl.hash) fail('invalid_terms');

  let validatedRequestUrl = validatedResourceUrl;
  if (terms.requestUrl !== undefined) {
    if (typeof terms.requestUrl !== 'string' || terms.requestUrl !== terms.requestUrl.trim()) {
      fail('invalid_terms');
    }
    const candidateReq = safeStrictHttpsUrl(terms.requestUrl, DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS);
    if (!candidateReq) fail('invalid_terms');
    const parsedReqUrl = new URL(candidateReq);
    if (parsedReqUrl.hash || parsedReqUrl.origin !== parsedResourceUrl.origin) fail('invalid_terms');
    validatedRequestUrl = candidateReq;
  }
  const method = String(terms.method ?? '').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) fail('invalid_terms');

  if (!CELO_CHAIN_IDS.includes(terms.chainId) || terms.chainId !== rawOwner.chainId) fail('invalid_terms');
  const expectedNetwork = `eip155:${terms.chainId}`;
  if (terms.network !== expectedNetwork) fail('invalid_terms');

  const asset = normalizeNonZeroAddress(terms.asset);
  if (!asset || !findCeloX402Asset(terms.chainId, asset)) fail('invalid_terms');

  const payTo = normalizeNonZeroAddress(terms.payTo);
  if (!payTo) fail('invalid_terms');

  const amount = String(terms.amount ?? '');
  if (!POSITIVE_ATOMIC_RE.test(amount)) fail('invalid_terms');

  if (!Number.isSafeInteger(terms.maxTimeoutSeconds) || terms.maxTimeoutSeconds < 1 || terms.maxTimeoutSeconds > 600) {
    fail('invalid_terms');
  }

  if (typeof terms.deliveryPolicy !== 'string' || !ALLOWED_DELIVERY_POLICIES.has(terms.deliveryPolicy)) {
    fail('invalid_terms');
  }

  let resultRetentionSeconds = null;
  if (terms.resultRetentionSeconds !== null && terms.resultRetentionSeconds !== undefined) {
    if (!Number.isSafeInteger(terms.resultRetentionSeconds) || terms.resultRetentionSeconds <= 0) {
      fail('invalid_terms');
    }
    resultRetentionSeconds = terms.resultRetentionSeconds;
  }
  if (terms.deliveryPolicy === 'canonical_receipt' && resultRetentionSeconds === null) fail('invalid_terms');

  if (typeof terms.payeeAssociation !== 'string' || !ALLOWED_PAYEE_ASSOCIATIONS.has(terms.payeeAssociation)) {
    fail('invalid_terms');
  }

  let requestBodySha256;
  if (terms.requestBodySha256 !== undefined) {
    if (typeof terms.requestBodySha256 !== 'string' || !SHA256_HEX_RE.test(terms.requestBodySha256)) {
      fail('invalid_terms');
    }
    requestBodySha256 = terms.requestBodySha256.toLowerCase();
    if (terms.requestBody !== undefined) {
      if (typeof terms.requestBody !== 'string') fail('invalid_terms');
      const computed = await directDigest(terms.requestBody, cryptoImpl);
      if (computed !== requestBodySha256) fail('invalid_terms');
    }
  } else if (terms.requestBody !== undefined) {
    if (typeof terms.requestBody !== 'string') fail('invalid_terms');
    requestBodySha256 = await directDigest(terms.requestBody, cryptoImpl);
  } else {
    fail('invalid_terms');
  }

  let nonce = null;
  let validBefore = null;
  if (kind === 'payment') {
    if (typeof terms.nonce !== 'string' || !BYTES32_HEX_RE.test(terms.nonce)) fail('invalid_terms');
    nonce = terms.nonce.toLowerCase();
    const vbStr = typeof terms.validBefore === 'number' && Number.isSafeInteger(terms.validBefore)
      ? String(terms.validBefore)
      : String(terms.validBefore ?? '');
    if (!POSITIVE_UINT_RE.test(vbStr)) fail('invalid_terms');
    validBefore = vbStr;
  } else {
    if (terms.nonce !== null && terms.nonce !== undefined) {
      if (typeof terms.nonce !== 'string' || !BYTES32_HEX_RE.test(terms.nonce)) fail('invalid_terms');
      nonce = terms.nonce.toLowerCase();
    }
    if (terms.validBefore !== null && terms.validBefore !== undefined) {
      const vbStr = typeof terms.validBefore === 'number' && Number.isSafeInteger(terms.validBefore)
        ? String(terms.validBefore)
        : String(terms.validBefore);
      if (!POSITIVE_UINT_RE.test(vbStr)) fail('invalid_terms');
      validBefore = vbStr;
    }
  }

  const canonicalPayload = {
    version: DYNAMIC_SERVICE_CONTRACT_V2.VERSION,
    kind,
    purchaseId: terms.purchaseId,
    owner: {
      uid: ownerUid,
      wallet: ownerWallet,
      chainId: rawOwner.chainId,
    },
    tier: terms.tier,
    protocolVersion: terms.protocolVersion,
    agentDocId,
    serviceDocId,
    resourceUrl: validatedResourceUrl,
    requestUrl: validatedRequestUrl,
    method,
    network: expectedNetwork,
    chainId: terms.chainId,
    asset,
    payTo,
    amount,
    maxTimeoutSeconds: terms.maxTimeoutSeconds,
    deliveryPolicy: terms.deliveryPolicy,
    resultRetentionSeconds,
    payeeAssociation: terms.payeeAssociation,
    requestBodySha256,
    nonce,
    validBefore,
  };

  return directDigest(canonicalDirectData(canonicalPayload), cryptoImpl);
}
