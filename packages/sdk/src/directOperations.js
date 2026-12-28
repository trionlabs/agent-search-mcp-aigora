// Reviewed operation contracts only. Payment, endpoint trust and recovery belong to directBuyer.
import { directData } from './directConsumerData.js';

const tuples = {
  extract: ['1', '/extract'], extract_json: ['1', '/extract/json'],
  x_search: ['1', '/x/search'], x_user_posts: ['1', '/x/user/posts'],
  tube_summary: ['2', '/tube/summary'], site_brief: ['2', '/web/brief'], celo: ['1', '/celo/explain'],
};
export const REVIEWED_DIRECT_OPERATIONS = Object.freeze(Object.keys(tuples));
export const isReviewedDirectOperation = key => typeof key === 'string' && Object.hasOwn(tuples, key);
/** Bulk fields per reviewed operation that may be excerpted while preserving safety/freshness qualifiers. */
export const EXCERPT_FIELDS = Object.freeze({
  extract: Object.freeze(['markdown']),
  extract_json: Object.freeze(['result']),
  x_search: Object.freeze(['items']),
  x_user_posts: Object.freeze(['items']),
  tube_summary: Object.freeze(['summary', 'key_points']),
  site_brief: Object.freeze(['result']),
  celo: Object.freeze(['explanation']),
});
/** Field allowlist per reviewed direct operation, shared between `directContinuation` and `packages/pay`. */
export const DIRECT_RESULT_FIELDS = Object.freeze({
  extract: Object.freeze(['url', 'final_url', 'title', 'markdown', 'fetched_at', 'truncated', 'status_code', 'engine']),
  extract_json: Object.freeze(['result', 'sources', 'evidence', 'warnings', 'provider', 'usage']),
  x_search: Object.freeze(['items', 'fetched_at', 'cache_age_seconds', 'missing_fields']),
  x_user_posts: Object.freeze(['items', 'fetched_at', 'cache_age_seconds', 'missing_fields']),
  tube_summary: Object.freeze(['video', 'source_language', 'language', 'summary', 'key_points', 'evidence', 'limitations', 'source_hash', 'provider', 'fetched_at']),
  site_brief: Object.freeze(['result', 'sources', 'evidence', 'missing', 'partial', 'unavailable_pages', 'warnings', 'fetched_at']),
  celo: Object.freeze(['network', 'tx_hash', 'status', 'from', 'to', 'value_atomic', 'block', 'finality', 'decoded_call', 'token_transfers', 'transfer_coverage', 'fee', 'failure', 'sources', 'warnings', 'explanation', 'observed_at']),
});
/** Pure field-allowlist projection of a reviewed direct operation result (zero secret/authority fields). */
export function projectDirectResult(operation, version, rawResult) {
  if (typeof operation !== 'string' || !Object.hasOwn(DIRECT_RESULT_FIELDS, operation)) fail('invalid_response');
  const source = directData(rawResult, 1024 * 1024, 24);
  if (!source || typeof source !== 'object' || Array.isArray(source)) fail('invalid_response');
  // Keep v2's provider authority before potentially truncated content. Legacy projections retain their original fields.
  const fields = operation === 'extract' && version === '2'
    ? ['source_authority', 'engine', ...DIRECT_RESULT_FIELDS.extract]
    : DIRECT_RESULT_FIELDS[operation];
  return Object.fromEntries(fields.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
}
/** Split a parsed reviewed-operation payload into immutable `qualifiers` and a bulk `excerptSource` string.
 * Shared by `directContinuation.resultProjection` and `packages/pay` OA-485 envelope clamping. */
export function splitExcerptQualifiers(operation, parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { qualifiers: {}, excerptSource: JSON.stringify(parsed) };
  }
  const bulk = Object.hasOwn(EXCERPT_FIELDS, operation) ? EXCERPT_FIELDS[operation] : null;
  if (!Array.isArray(bulk) || !bulk.some(field => Object.hasOwn(parsed, field))) {
    return { qualifiers: {}, excerptSource: JSON.stringify(parsed) };
  }
  const qualifiers = Object.fromEntries(Object.entries(parsed).filter(([field]) => !bulk.includes(field)));
  if (['x_search', 'x_user_posts'].includes(operation) && Array.isArray(parsed.items)) {
    // Per-post missing fields and source identities qualify every text excerpt.
    qualifiers.items = parsed.items.map(item => (item && typeof item === 'object'
      ? (({ text: _ignored, ...metadata }) => metadata)(item)
      : item));
  }
  const excerptSource = JSON.stringify(Object.fromEntries(bulk.filter(field => Object.hasOwn(parsed, field)).map(field => [field, parsed[field]])));
  return { qualifiers, excerptSource };
}
// A second reviewed version per service: Extract v2 (current), Site Brief v1 (recovery of retained records, OA-588).
const alsoReviewed = { extract: '2', site_brief: '1' };
const encoder = new TextEncoder();
const fail = (code = 'invalid_response') => { throw new Error(code); };
const check = condition => { if (!condition) fail(); };
const bytes = value => encoder.encode(value).length;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
const address = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value);
const atomic = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,155})$/.test(value);
const nullable = (value, predicate) => value === null || predicate(value);
const integer = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const string = (value, maximum) => typeof value === 'string' && value.length <= maximum;
const codePointString = (value, maximum) => typeof value === 'string' && [...value].length <= maximum;
const text = (value, maximum) => string(value, maximum) && !!value.trim() && bytes(value) <= maximum && value.isWellFormed();
const iso = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
const keys = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const list = (value, maximum, predicate, minimum = 0) => Array.isArray(value) && value.length >= minimum && value.length <= maximum && value.every(predicate);

/** Snapshot JSON data descriptors before reading untrusted values; never invoke getters/toJSON.
 * @returns {any} */
function snapshot(raw, maximum, maxDepth = 12) {
  try { return directData(raw, maximum, maxDepth); } catch { fail(); }
}

/** Only the known service/version/path tuple is checked here, independent of provider identity. */
export function assertReviewedDirectOperation(binding) {
  const tuple = Object.fromEntries(['service', 'version', 'path'].map(key => [key, Object.getOwnPropertyDescriptor(binding ?? {}, key)?.value]));
  if (!Object.hasOwn(tuples, tuple.service)) fail('invalid_binding');
  const [version, path] = tuples[tuple.service];
  if (!(version === tuple.version || Object.hasOwn(alsoReviewed, tuple.service) && alsoReviewed[tuple.service] === tuple.version)
    || path !== tuple.path) fail('invalid_binding');
  return Object.freeze(tuple);
}

function url(raw, https = false, stripHash = false) {
  check(typeof raw === 'string' && raw.trim().length > 0 && raw.trim().length <= 2048);
  const value = new URL(raw.trim());
  check((https ? value.protocol === 'https:' : ['http:', 'https:'].includes(value.protocol)) && !value.username && !value.password
    && (!value.port || (https ? value.port === '443' : ['80', '443'].includes(value.port))));
  if (stripHash) value.hash = '';
  check(value.href.length <= 2048);
  return value;
}
function sourceUrl(raw) {
  check(text(raw, 8192) && raw === raw.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(raw) && /^https:\/\//i.test(raw));
  const parsed = new URL(raw), authority = raw.slice(raw.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  check(parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password && !authority.includes('@'));
}
function tubeInput(input) {
  check(keys(input, ['url', 'language']) && text(input.language, 64));
  const language = Intl.getCanonicalLocales(input.language)[0], parsed = url(input.url, true);
  check(language && !parsed.port); // list= is ignored, as the seller ignores it: only the video id is bound
  let id;
  if (parsed.hostname === 'youtu.be') {
    check(!parsed.searchParams.has('v') && /^\/[A-Za-z0-9_-]{11}\/?$/.test(parsed.pathname)); id = parsed.pathname.split('/')[1];
  } else {
    check(['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(parsed.hostname));
    if (parsed.pathname === '/watch') { check(parsed.searchParams.getAll('v').length === 1); id = parsed.searchParams.get('v'); }
    else { check(/^\/(?:shorts|live)\/[A-Za-z0-9_-]{11}\/?$/.test(parsed.pathname) && !parsed.searchParams.has('v')); id = parsed.pathname.split('/')[2]; }
  }
  check(/^[A-Za-z0-9_-]{11}$/.test(id));
  return { id, language, url: `https://www.youtube.com/watch?v=${id}` };
}

// This is Extract JSON's closed, bounded subset, not a general JSON Schema interpreter.
function extractionShape(raw) {
  const schema = snapshot(raw, 16384); let nodes = 0, properties = 0, enums = 0;
  const parse = (node, depth) => {
    check(node && typeof node === 'object' && !Array.isArray(node) && ++nodes <= 100 && depth <= 5);
    const nullableType = Array.isArray(node.type), type = nullableType ? node.type.find(value => value !== 'null') : node.type;
    check(['object', 'array', 'string', 'boolean', 'number', 'integer', 'null'].includes(type)
      && (!nullableType || node.type.length === 2 && node.type.includes('null') && type !== 'null'));
    const allowed = ['type', 'enum'], result = { ...node, type: nullableType ? [type, 'null'] : type };
    const size = (name, fallback, cap) => {
      allowed.push(name); const value = Object.hasOwn(node, name) ? node[name] : fallback;
      check(integer(value, 0, cap)); result[name] = value; return value;
    };
    if (type === 'object') {
      allowed.push('properties', 'required', 'additionalProperties');
      check(node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties));
      const names = Object.keys(node.properties); check((properties += names.length) <= 50);
      result.properties = Object.fromEntries(names.map(name => [name, parse(node.properties[name], depth + 1)]));
      const required = Object.hasOwn(node, 'required') ? node.required : [];
      check(list(required, 50, name => typeof name === 'string' && Object.hasOwn(node.properties, name)) && new Set(required).size === required.length
        && (!Object.hasOwn(node, 'additionalProperties') || node.additionalProperties === false));
      result.required = required; result.additionalProperties = false;
    } else if (type === 'array') {
      allowed.push('items'); result.items = parse(node.items, depth + 1);
      check(size('minItems', 0, 100) <= size('maxItems', 100, 100));
    } else if (type === 'string') check(size('minLength', 0, 8192) <= size('maxLength', 8192, 8192));
    else if (type === 'number' || type === 'integer') {
      allowed.push('minimum', 'maximum');
      result.minimum = Object.hasOwn(node, 'minimum') ? node.minimum : -Number.MAX_SAFE_INTEGER;
      result.maximum = Object.hasOwn(node, 'maximum') ? node.maximum : Number.MAX_SAFE_INTEGER;
      check([result.minimum, result.maximum].every(value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER)
        && result.minimum <= result.maximum);
    }
    check(Object.keys(node).every(name => allowed.includes(name)));
    if (Object.hasOwn(node, 'enum')) {
      check(list(node.enum, 20, value => value === null || ['string', 'boolean', 'number'].includes(typeof value), 1)
        && (enums += node.enum.length) <= 100 && new Set(node.enum).size === node.enum.length);
      for (const value of node.enum) checkExtractionValue({ ...result, enum: undefined }, value);
    }
    return result;
  };
  const result = parse(schema, 1); check(bytes(JSON.stringify(result)) <= 16384); return result;
}
function checkExtractionValue(shape, value) {
  const type = Array.isArray(shape.type) ? shape.type[0] : shape.type;
  if (shape.enum) check(shape.enum.includes(value));
  if (value === null) { check(shape.type === 'null' || Array.isArray(shape.type)); return; }
  if (type === 'object') {
    check(value && typeof value === 'object' && !Array.isArray(value) && shape.required.every(name => Object.hasOwn(value, name)));
    for (const [name, item] of Object.entries(value)) { check(Object.hasOwn(shape.properties, name)); checkExtractionValue(shape.properties[name], item); }
  } else if (type === 'array') { check(Array.isArray(value) && value.length >= shape.minItems && value.length <= shape.maxItems); value.forEach(item => checkExtractionValue(shape.items, item)); }
  else if (type === 'string') check(typeof value === 'string' && [...value].length >= shape.minLength && [...value].length <= shape.maxLength);
  else if (type === 'number' || type === 'integer') check(typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
    && (type !== 'integer' || Number.isSafeInteger(value)) && value >= shape.minimum && value <= shape.maximum);
  else check(type === 'boolean' && typeof value === 'boolean');
}

/** Return immutable exact request bytes; no trimming, input/schema rewriting or payment terms. */
export function encodeDirectOperationInput(binding, input, purchaseId) {
  const operation = assertReviewedDirectOperation(binding);
  if (!identifier(purchaseId)) fail('invalid_purchase_id');
  let body;
  try {
    const value = snapshot(input, 32768);
    switch (operation.service) {
      case 'extract': case 'site_brief':
        check(keys(value, ['url'])); url(value.url, true); body = { url: value.url }; break;
      case 'extract_json': {
        const source = Object.hasOwn(value, 'text') ? 'text' : 'url';
        check(keys(value, [source, 'schema'])); extractionShape(value.schema);
        if (source === 'text') check(typeof value.text === 'string' && !!value.text.trim() && value.text.length <= 16384 && bytes(value.text) <= 16384);
        else url(value.url, true);
        body = { [source]: value[source], schema: value.schema }; break;
      }
      case 'x_search': case 'x_user_posts': {
        const field = operation.service === 'x_search' ? 'query' : 'username';
        check(keys(value, [field]) && text(value[field], field === 'query' ? 4096 : 128)); body = { [field]: value[field] }; break;
      }
      case 'tube_summary': tubeInput(value); body = { url: value.url, language: value.language }; break;
      case 'celo': check(keys(value, ['tx_hash']) && typeof value.tx_hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value.tx_hash)); body = { tx_hash: value.tx_hash }; break;
    }
  } catch { fail('invalid_input'); }
  const encoded = JSON.stringify({ ...body, request_id: purchaseId });
  if (bytes(encoded) > 32768) fail('input_too_large');
  return encoded;
}

function extractResult(input, result, version) {
  check(url(result.url).href === url(input.url).href);
  if (!(version === '2' && result.final_url === null)) url(result.final_url);
  check(nullable(result.title, value => string(value, 4096)) && typeof result.markdown === 'string' && !!result.markdown.trim() && result.markdown.length <= 200000
    && typeof result.truncated === 'boolean' && integer(result.status_code, 200, 299)
    && (version === '2' ? result.engine === 'firecrawl' && result.source_authority === 'provider_reported' : result.engine === 'fetch')
    && typeof result.fetched_at === 'string' && Number.isFinite(Date.parse(result.fetched_at)));
}
function leafPointers(value, pointer = '', found = new Set()) {
  if (value === null) return found;
  if (typeof value !== 'object') { check(pointer.length <= 512 && found.size < 100); found.add(pointer); }
  else for (const [name, child] of Object.entries(value)) leafPointers(child, `${pointer}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`, found);
  return found;
}
async function jsonResult(input, out, cryptoImpl) {
  check(keys(out, ['result', 'sources', 'evidence', 'warnings', 'provider', 'usage']));
  snapshot(out, 128 * 1024, 6); checkExtractionValue(extractionShape(input.schema), out.result);
  check(list(out.sources, 1, source => keys(source, ['id', 'kind', 'requested_url', 'observed_url', 'sha256', 'observed_at', 'authority']), 1));
  const source = out.sources[0]; check(source.id === 'source' && digest(source.sha256) && iso(source.observed_at));
  check(['cloudflare', 'firecrawl'].includes(out.provider) && list(out.warnings, 32, warning => string(warning, 512) && !!warning.trim(), 1));
  check(keys(out.usage, ['inference_requests', 'browser_ms', 'credits', 'model_tokens', 'billing_complete']) && out.usage.inference_requests === 1
    && nullable(out.usage.browser_ms, value => integer(value)) && out.usage.credits === null && out.usage.model_tokens === null && out.usage.billing_complete === false);
  if (Object.hasOwn(input, 'text')) {
    check(source.kind === 'text' && source.authority === 'supplied_text' && source.requested_url === null && source.observed_url === null && out.provider === 'cloudflare');
    const computed = await cryptoImpl.subtle.digest('SHA-256', encoder.encode(input.text));
    check(source.sha256 === Array.from(new Uint8Array(computed), byte => byte.toString(16).padStart(2, '0')).join(''));
  } else {
    check(source.kind === 'url' && source.requested_url === url(input.url, true).href && url(source.requested_url, true).href === source.requested_url);
    if (source.observed_url !== null) check(url(source.observed_url, true).href === source.observed_url);
    check(out.provider === 'cloudflare' ? source.authority === 'local_fetch' && source.observed_url !== null
      : source.authority === 'provider_reported' && out.usage.browser_ms === null);
  }
  const leaves = leafPointers(out.result);
  check(list(out.evidence, 100, row => keys(row, ['pointer', 'source_id', 'quote']) && typeof row.pointer === 'string' && row.pointer.length <= 512
    && row.source_id === 'source' && string(row.quote, 512) && !!row.quote.trim() && leaves.delete(row.pointer)
    && (!Object.hasOwn(input, 'text') || input.text.includes(row.quote))));
  check(!leaves.size);
}
function socialResult(out) {
  check(keys(out, ['items', 'fetched_at', 'cache_age_seconds', 'missing_fields']) && iso(out.fetched_at)
    && nullable(out.cache_age_seconds, value => integer(value)) && same(out.missing_fields, out.cache_age_seconds === null ? ['cache_age_seconds'] : []));
  const ids = new Set();
  check(list(out.items, 20, row => {
    check(keys(row, ['id', 'text', 'author_id', 'published_at', 'source_url', 'missing_fields']) && text(row.id, 256) && !ids.has(row.id)
      && text(row.text, 262144) && nullable(row.author_id, value => text(value, 256)) && iso(row.published_at)
      && same(row.missing_fields, row.author_id === null ? ['author_id'] : []));
    sourceUrl(row.source_url); ids.add(row.id); return true;
  }));
}
// OA-588 (STRINGS-FOR-WEB24.json): the seller drops its closed-sales wording only after this release is live;
// until then either last line is the contract. Every other fixed line stays byte-identical.
const fixedLines = (lines, lasts) => lasts.map(last => [...lines, last]);
const tubeLimitations = fixedLines([
  'Summarizes the retrieved Firecrawl transcript only; original caption language, native provenance and full-video coverage are unverified.',
  'Passage offsets refer to the exact retrieved transcript in UTF-16 units. Timing is unavailable; links point to the video, without invented timestamps.',
], [
  'Audio and visuals were not inspected. Exact passages do not prove semantic support; quality and billing remain unaccepted and sales are closed.',
  'Audio and visuals were not inspected. Exact passages do not prove semantic support; quality and billing remain unaccepted.',
]);
function tubeResult(input, out) {
  const expected = tubeInput(input);
  check(keys(out, ['video', 'source_language', 'language', 'summary', 'key_points', 'evidence', 'fetched_at', 'source_hash', 'provider', 'limitations'])
    && keys(out.video, ['id', 'url', 'title', 'duration_ms']) && out.video.id === expected.id && out.video.url === expected.url
    && text(out.video.title, 2048) && integer(out.video.duration_ms, 1, 1800000) && out.source_language === null && out.language === expected.language
    && iso(out.fetched_at) && digest(out.source_hash) && keys(out.provider, ['transcript', 'model']) && text(out.provider.transcript, 256) && text(out.provider.model, 256)
    && tubeLimitations.some(lines => same(out.limitations, lines)) && bytes(JSON.stringify(out)) <= 32768);
  const ids = new Set(), used = new Set(); let lastId = 0, lastEnd = 0, words = 0;
  check(list(out.evidence, 200, row => {
    check(keys(row, ['id', 'quote', 'start_utf16', 'end_utf16', 'start_ms', 'end_ms', 'url']) && /^s[0-9]{4}$/.test(row.id));
    const id = Number(row.id.slice(1)), count = typeof row.quote === 'string' ? row.quote.trim().split(/\s+/u).length : 0;
    check(id > lastId && id <= 3600 && text(row.quote, 4096) && integer(row.start_utf16, lastEnd, 524288)
      && integer(row.end_utf16, row.start_utf16 + 1, 524288) && row.end_utf16 - row.start_utf16 === row.quote.length
      && row.start_ms === null && row.end_ms === null && row.url === expected.url && count <= 40 && (words += count) <= 200);
    lastId = id; lastEnd = row.end_utf16; ids.add(row.id); return true;
  }, 1));
  for (const [field, maximum, bound] of [['summary', 3, 400], ['key_points', 5, 320]]) {
    check(list(out[field], Number(maximum), claim => {
      check(keys(claim, ['text', 'evidence_ids']) && text(claim.text, Number(bound)));
      let last = 0, runs = 0;
      return list(claim.evidence_ids, 200, ref => {
        check(typeof ref === 'string' && ids.has(ref)); const id = Number(ref.slice(1));
        check(id > last && (!(last === 0 || id !== last + 1) || ++runs <= 3)); last = id; used.add(ref); return true;
      }, 1);
    }, 1));
  }
  check(used.size === ids.size);
}
const siteFields = ['name', 'description', 'products', 'pricing'];
const siteWarningsV1 = [
  "This profile reports the site's statements, not independent verification.",
  'Exact passage presence and schema checks do not prove semantic support.',
  'Provider billing and real-site quality have not been accepted; sales remain closed.',
];
// Site Brief v2 (OA-588 v5 descriptor) changes only the first line.
const siteWarnings = fixedLines([
  'This profile reports provider-retrieved site statements; redirect history and source freshness are unverified.',
  'Exact passage presence and schema checks do not prove semantic support.',
], [
  'Provider billing and real-site quality have not been accepted; sales remain closed.',
  'Provider billing and real-site quality have not been accepted.',
]);
// Same https site with or without exactly one leading "www." label, default port (OA-728). Not m., app. or www.www.
const wwwTwin = (a, b) => a.port === b.port && [[a, b], [b, a]].some(([www, bare]) => www.hostname === `www.${bare.hostname}` && !bare.hostname.startsWith('www.'));
function siteResult(input, out, version) {
  check(keys(out, ['result', 'sources', 'evidence', 'missing', 'partial', 'unavailable_pages', 'fetched_at', 'warnings']) && keys(out.result, siteFields)
    && iso(out.fetched_at) && (version === '1' ? [siteWarningsV1] : siteWarnings).some(lines => same(out.warnings, lines))
    && bytes(JSON.stringify(out)) <= 65536);
  for (const [field, maximum] of [['name', 256], ['description', 2048], ['pricing', 1024]]) check(nullable(out.result[field], value => codePointString(value, Number(maximum)) && !!value.trim()));
  check(nullable(out.result.products, value => list(value, 20, item => codePointString(item, 512) && !!item.trim(), 1))
    && same(out.missing, siteFields.filter(field => out.result[field] === null)));
  const ids = new Set(), urls = new Set(), failed = new Set(); let origin;
  check(list(out.sources, 5, (source) => {
    check(keys(source, ['id', 'requested_url', 'url', 'sha256', 'fetched_at']));
    const observed = url(source.url, true, true), requested = url(source.requested_url, true, true); origin ??= observed.origin;
    // OA-588 Amendment OA-728: the first page may land on the requested site's www twin; later pages stay on the observed origin.
    check(source.id === `page_${ids.size + 1}` && observed.href === source.url && requested.href === source.requested_url
      && observed.origin === origin && (requested.origin === origin || ids.size === 0 && wwwTwin(requested, observed))
      && !urls.has(source.url) && digest(source.sha256) && iso(source.fetched_at));
    ids.add(source.id); urls.add(source.url); return true;
  }, 1));
  check(out.sources[0].requested_url === url(input.url, true, true).href);
  check(list(out.unavailable_pages, 4, row => {
    check(keys(row, ['url', 'code']) && ['source_unavailable', 'insufficient_source', 'too_large', 'out_of_site'].includes(row.code));
    const parsed = url(row.url, true, true); check(parsed.href === row.url && parsed.origin === origin && !failed.has(row.url)); failed.add(row.url); return true;
  }) && out.partial === (failed.size > 0) && out.sources.length + failed.size <= 5);
  const remaining = leafPointers(out.result); check(remaining.size > 0);
  check(list(out.evidence, 23, row => {
    check(keys(row, ['pointer', 'source_id', 'quote']) && string(row.pointer, 64) && string(row.source_id, 16) && ids.has(row.source_id)
      && codePointString(row.quote, 1024) && !!row.quote.trim() && remaining.delete(row.pointer));
    const literal = row.pointer === '/name' ? out.result.name : row.pointer === '/pricing' ? out.result.pricing
      : row.pointer.startsWith('/products/') ? out.result.products?.[Number(row.pointer.slice(10))] : null;
    const normalize = value => value.toLowerCase().replace(/\s+/g, ' ').trim();
    check(literal === null || normalize(row.quote).includes(normalize(literal))); return true;
  }) && !remaining.size);
}
function celoResult(binding, input, out) {
  check(keys(out, ['network', 'tx_hash', 'status', 'from', 'to', 'value_atomic', 'block', 'finality', 'decoded_call', 'token_transfers', 'transfer_coverage', 'fee', 'failure', 'sources', 'warnings', 'explanation', 'observed_at'])
    && ['eip155:42220', 'eip155:11142220'].includes(out.network) && out.network === `eip155:${binding.chainId}` && hash(out.tx_hash)
    && out.tx_hash === input.tx_hash.toLowerCase() && ['success', 'reverted'].includes(out.status) && address(out.from) && nullable(out.to, address)
    && atomic(out.value_atomic) && string(out.explanation, 4096) && !!out.explanation.trim() && string(out.observed_at, 30) && date(out.observed_at));
  const block = value => keys(value, ['number', 'hash']) && atomic(value.number) && hash(value.hash);
  check(keys(out.block, ['number', 'hash', 'timestamp']) && atomic(out.block.number) && hash(out.block.hash) && string(out.block.timestamp, 30) && date(out.block.timestamp));
  const finality = out.finality;
  check(keys(finality, ['level', 'confirmations', 'finalized_block']) && ['included', 'finalized', 'unknown'].includes(finality.level)
    && nullable(finality.confirmations, atomic) && nullable(finality.finalized_block, block));
  if (finality.level === 'finalized') check(finality.finalized_block && BigInt(finality.finalized_block.number) >= BigInt(out.block.number)
    && (finality.finalized_block.number !== out.block.number || finality.finalized_block.hash === out.block.hash));
  const call = out.decoded_call;
  check(keys(call, ['selector', 'signature', 'verification', 'parameters']) && nullable(call.selector, value => typeof value === 'string' && /^0x[0-9a-f]{8}$/.test(value))
    && nullable(call.signature, value => string(value, 512)) && ['standard_abi', 'explorer_reported', 'unresolved', 'none'].includes(call.verification)
    && list(call.parameters, 16, row => keys(row, ['name', 'type', 'value']) && string(row.name, 128) && string(row.type, 128) && string(row.value, 2048)));
  const standards = ['erc20', 'erc721', 'erc1155'], coverage = out.transfer_coverage;
  check(keys(coverage, ['complete', 'scope', 'supported_standards', 'logs_inspected', 'max_logs', 'max_transfers', 'internal_native_transfers'])
    && coverage.complete === true && coverage.scope === 'supported_standard_event_shapes' && list(coverage.supported_standards, 3, value => standards.includes(value), 3)
    && new Set(coverage.supported_standards).size === 3 && integer(coverage.logs_inspected, 0, 512) && integer(coverage.max_logs, 0, 512)
    && integer(coverage.max_transfers, 0, 100) && coverage.logs_inspected <= coverage.max_logs && coverage.internal_native_transfers === 'not_inspected');
  check(list(out.token_transfers, Math.min(100, coverage.max_transfers), row => keys(row, ['log_index', 'standard', 'token_address', 'from', 'to', 'amount_atomic', 'token_id'])
    && integer(row.log_index) && standards.includes(row.standard) && address(row.token_address) && address(row.from) && address(row.to) && atomic(row.amount_atomic) && nullable(row.token_id, atomic)));
  const fee = out.fee;
  check(keys(fee, ['gas_used', 'effective_gas_price_atomic', 'execution_fee_atomic', 'l1_fee_atomic', 'operator_fee_atomic', 'total_fee_atomic', 'l1_fee_currency', 'operator_fee_currency', 'currency'])
    && atomic(fee.gas_used) && ['effective_gas_price_atomic', 'execution_fee_atomic', 'l1_fee_atomic', 'operator_fee_atomic', 'total_fee_atomic'].every(field => nullable(fee[field], atomic))
    && ['native', 'unknown'].includes(fee.l1_fee_currency) && ['native', 'unknown'].includes(fee.operator_fee_currency)
    && keys(fee.currency, ['kind', 'address', 'decimals', 'symbol']) && ['native', 'fee_currency', 'unknown'].includes(fee.currency.kind)
    && nullable(fee.currency.address, address) && nullable(fee.currency.decimals, value => integer(value, 0, 255)) && nullable(fee.currency.symbol, value => string(value, 32)));
  check(keys(out.failure, ['reason', 'source']) && nullable(out.failure.reason, value => string(value, 2048)) && nullable(out.failure.source, value => value === 'blockscout')
    && list(out.sources, 12, row => keys(row, ['provider', 'reference']) && ['blockscout', 'rpc'].includes(row.provider) && string(row.reference, 512) && !!row.reference.trim(), 1)
    && list(out.warnings, 32, value => string(value, 512)));
}

/** Async because supplied-text JSON source identity uses WebCrypto SHA-256. Returns the original
 * complete envelope; this proves bounded contract/reference consistency, not semantic truth.
 * @param {any} binding
 * @param {string} requestBody
 * @param {any} result
 * @param {{cryptoImpl?: Crypto | import('node:crypto').webcrypto.Crypto}} [options]
 */
export async function validateDirectOperationResult(binding, requestBody, result, { cryptoImpl } = {}) {
  if (typeof cryptoImpl?.subtle?.digest !== 'function') fail('crypto_unavailable');
  try {
    const operation = assertReviewedDirectOperation(binding);
    check(typeof requestBody === 'string' && bytes(requestBody) <= 32768);
    const request = snapshot(JSON.parse(requestBody), 32768), { request_id, ...input } = request;
    encodeDirectOperationInput(binding, input, request_id);
    const out = snapshot(result, 1024 * 1024);
    check(out && typeof out === 'object' && !Array.isArray(out));
    switch (operation.service) {
      case 'extract': extractResult(input, out, operation.version); break;
      case 'extract_json': await jsonResult(input, out, cryptoImpl); break;
      case 'x_search': case 'x_user_posts': socialResult(out); break;
      case 'tube_summary': tubeResult(input, out); break;
      case 'site_brief': siteResult(input, out, operation.version); break;
      case 'celo': celoResult(binding, input, out); break;
    }
    return result;
  } catch { fail(); }
}
