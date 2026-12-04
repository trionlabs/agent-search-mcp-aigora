import { webcrypto } from 'node:crypto';
import { expect, it } from 'vitest';
import { assertReviewedDirectOperation, validateDirectOperationResult } from '../src/direct.js';
import { encodeDirectOperationInput } from '../src/directOperations.js';

// OA-588 (YouTube Summary 10001, Site Brief 10002). Fixtures are the seller's v5 descriptor examples
// (OPEN-THREE-OA588-20261031/descriptors-v5, DESCRIPTOR-INDEX-v5.json sha256 1b75686e…) and the closed-sales
// switch (STRINGS-FOR-WEB24.json sha256 40f1fea2…): the seller keeps the old last line until web24 is live, then drops it.
const video = 'https://www.youtube.com/watch?v=abcdefghijk';
const tubeLines = [
  'Summarizes the retrieved Firecrawl transcript only; original caption language, native provenance and full-video coverage are unverified.',
  'Passage offsets refer to the exact retrieved transcript in UTF-16 units. Timing is unavailable; links point to the video, without invented timestamps.',
];
const tubeLast = {
  old: 'Audio and visuals were not inspected. Exact passages do not prove semantic support; quality and billing remain unaccepted and sales are closed.',
  new: 'Audio and visuals were not inspected. Exact passages do not prove semantic support; quality and billing remain unaccepted.',
};
const tube = last => ({ video: { id: 'abcdefghijk', url: video, title: 'Synthetic transcript example', duration_ms: 1000 },
  source_language: null, language: 'en', summary: [{ text: 'Check the premise.', evidence_ids: ['s0001'] }],
  key_points: [{ text: 'Check the premise.', evidence_ids: ['s0001'] }],
  evidence: [{ id: 's0001', quote: 'Check the premise.', start_utf16: 0, end_utf16: 18, start_ms: null, end_ms: null, url: video }],
  fetched_at: '2026-10-17T00:00:00.000Z', source_hash: '0'.repeat(64),
  provider: { transcript: 'firecrawl', model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' }, limitations: [...tubeLines, last] });
const siteLines = [
  'This profile reports provider-retrieved site statements; redirect history and source freshness are unverified.',
  'Exact passage presence and schema checks do not prove semantic support.',
];
const siteLast = {
  old: 'Provider billing and real-site quality have not been accepted; sales remain closed.',
  new: 'Provider billing and real-site quality have not been accepted.',
};
const site = last => ({ result: { name: 'Acme', description: 'Planning software.', products: null, pricing: null },
  sources: [{ id: 'page_1', requested_url: 'https://acme.dev/', url: 'https://acme.dev/', sha256: '0'.repeat(64), fetched_at: '2026-10-13T12:00:00.000Z' }],
  evidence: [{ pointer: '/name', source_id: 'page_1', quote: 'Acme builds planning software.' },
    { pointer: '/description', source_id: 'page_1', quote: 'Acme builds planning software.' }],
  missing: ['products', 'pricing'], partial: false, unavailable_pages: [], fetched_at: '2026-10-13T12:00:00.000Z',
  warnings: [...siteLines, last] });
const tubeTerms = { service: 'tube_summary', version: '2', path: '/tube/summary' };
const siteTerms = { service: 'site_brief', version: '2', path: '/web/brief' };
const tubeBody = JSON.stringify({ url: video, language: 'en', request_id: 'purchase-1' });
const siteBody = JSON.stringify({ url: 'https://acme.dev/', request_id: 'purchase-1' });
const validate = (terms, body, out) => validateDirectOperationResult(terms, body, out, { cryptoImpl: /** @type {any} */ (webcrypto) });

it.each(['old', 'new'])('accepts a YouTube Summary result with the %s last limitation', async which => {
  const out = tube(tubeLast[which]);
  expect(await validate(tubeTerms, tubeBody, out)).toBe(out);
});

it.each(['old', 'new'])('accepts a Site Brief v2 result with the %s last warning', async which => {
  const out = site(siteLast[which]);
  expect(await validate(siteTerms, siteBody, out)).toBe(out);
});

it('rejects any other change to the fixed lines', async () => {
  await expect(validate(tubeTerms, tubeBody, tube('Audio and visuals were not inspected.'))).rejects.toThrow('invalid_response');
  await expect(validate(siteTerms, siteBody, site('Provider billing has been accepted.'))).rejects.toThrow('invalid_response');
  // Site Brief v1's first warning is not the v2 contract.
  const v1 = site(siteLast.old); v1.warnings[0] = "This profile reports the site's statements, not independent verification.";
  await expect(validate(siteTerms, siteBody, v1)).rejects.toThrow('invalid_response');
});

it('reviews Site Brief as version 2 and keeps version 1 for recovery of retained records', () => {
  expect(assertReviewedDirectOperation(siteTerms)).toEqual(siteTerms);
  expect(assertReviewedDirectOperation({ ...siteTerms, version: '1' })).toEqual({ ...siteTerms, version: '1' });
  expect(() => assertReviewedDirectOperation({ ...siteTerms, version: '3' })).toThrow('invalid_binding');
});

it('validates a retained Site Brief v1 result by the v1 warnings only', async () => {
  const v1Terms = { ...siteTerms, version: '1' };
  const v1 = site(siteLast.old); v1.warnings[0] = "This profile reports the site's statements, not independent verification.";
  expect(await validate(v1Terms, siteBody, v1)).toBe(v1);
  await expect(validate(v1Terms, siteBody, site(siteLast.old))).rejects.toThrow('invalid_response');
});

// Codex r1 P2: a second reviewed version must never let a missing version through, for any operation.
it.each([['extract', '/extract'], ['extract_json', '/extract/json'], ['x_search', '/x/search'], ['x_user_posts', '/x/user/posts'],
  ['tube_summary', '/tube/summary'], ['site_brief', '/web/brief'], ['celo', '/celo/explain']])('rejects %s without a version', (service, path) => {
  expect(() => assertReviewedDirectOperation({ service, path })).toThrow('invalid_binding');
  expect(() => assertReviewedDirectOperation({ service, path, version: undefined })).toThrow('invalid_binding');
});

// T-078: every link form the live seller accepts (seller tube.ts parseInput) is sent as typed; the result binds to the canonical watch URL.
it.each([
  'https://youtu.be/abcdefghijk', 'https://www.youtube.com/shorts/abcdefghijk', 'https://www.youtube.com/live/abcdefghijk',
  'https://m.youtube.com/watch?v=abcdefghijk', 'https://www.youtube.com/watch?v=abcdefghijk&list=PL123',
  'https://youtube.com/watch?v=abcdefghijk&list=PL123&index=2',
])('sends the seller-accepted YouTube link %s and validates its result', async url => {
  const body = encodeDirectOperationInput(tubeTerms, { url, language: 'en' }, 'purchase-1');
  expect(JSON.parse(body)).toEqual({ url, language: 'en', request_id: 'purchase-1' });
  const out = tube(tubeLast.new);
  expect(await validate(tubeTerms, body, out)).toBe(out);
});

it.each([
  'https://www.youtube.com/embed/abcdefghijk', 'https://www.youtube.com/playlist?list=PL123', 'https://music.youtube.com/watch?v=abcdefghijk',
  'https://www.youtube.com/watch?v=abcdefghijk&v=bbbbbbbbbbb', 'https://youtu.be/abcdefghijk?v=bbbbbbbbbbb', 'https://www.youtube.com:8443/watch?v=abcdefghijk',
])('refuses the YouTube link %s the seller refuses', url => {
  expect(() => encodeDirectOperationInput(tubeTerms, { url, language: 'en' }, 'purchase-1')).toThrow('invalid_input');
});

// T-078 r3: a stored request re-encodes to the same bytes for every service (the card's refresh relies on it).
it.each([
  [{ service: 'extract', version: '2', path: '/extract' }, { url: 'https://example.org/a?b=1' }],
  [{ service: 'extract_json', version: '1', path: '/extract/json' }, { url: 'https://example.org/a', schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }],
  [{ service: 'x_search', version: '1', path: '/x/search' }, { query: ' celo x402 ' }],
  [{ service: 'x_user_posts', version: '1', path: '/x/user/posts' }, { username: '@example' }],
  [tubeTerms, { url: 'https://m.youtube.com/live/abcdefghijk?list=PL1', language: 'en' }],
  [siteTerms, { url: 'https://acme.dev/' }],
  [{ service: 'celo', version: '1', path: '/celo/explain' }, { tx_hash: `0x${'A'.repeat(64)}` }],
])('re-encodes a stored $0.service request to the same bytes', (terms, input) => {
  const first = encodeDirectOperationInput(terms, input, 'purchase-1');
  const { request_id: _id, ...stored } = JSON.parse(first);
  expect(encodeDirectOperationInput(terms, stored, 'purchase-1')).toBe(first);
});

// OA-728: the same site's www and bare forms are one site for Site Brief's first page; anything else stays refused.
const twinSite = (sent, pages, unavailable = []) => {
  const out = site(siteLast.new);
  out.sources = pages.map(([requested, observed], i) => ({ id: `page_${i + 1}`, requested_url: requested, url: observed, sha256: '0'.repeat(64), fetched_at: '2026-10-13T12:00:00.000Z' }));
  out.unavailable_pages = unavailable; out.partial = unavailable.length > 0;
  return [JSON.stringify({ url: sent, request_id: 'purchase-1' }), out];
};
it.each([
  ['bare to www', 'https://acme.dev/', [['https://acme.dev/', 'https://www.acme.dev/'], ['https://www.acme.dev/pricing', 'https://www.acme.dev/pricing']]],
  ['www to bare', 'https://www.acme.dev/', [['https://www.acme.dev/', 'https://acme.dev/'], ['https://acme.dev/pricing', 'https://acme.dev/pricing']]],
  ['bare to www, redirected path', 'https://acme.dev/', [['https://acme.dev/', 'https://www.acme.dev/en/']]],
])('Site Brief accepts the www twin for the first page: %s', async (_name, sent, pages) => {
  const [body, out] = twinSite(sent, pages);
  expect(await validate(siteTerms, body, out)).toBe(out);
});
it.each([
  ['another subdomain', 'https://acme.dev/', [['https://acme.dev/', 'https://m.acme.dev/']]],
  ['two www labels from bare', 'https://acme.dev/', [['https://acme.dev/', 'https://www.www.acme.dev/']]],
  ['two www labels from www', 'https://www.acme.dev/', [['https://www.acme.dev/', 'https://www.www.acme.dev/']]],
  ['http', 'https://acme.dev/', [['https://acme.dev/', 'http://www.acme.dev/']]],
  ['another port', 'https://acme.dev/', [['https://acme.dev/', 'https://www.acme.dev:8443/']]],
  ['another host', 'https://acme.dev/', [['https://acme.dev/', 'https://www.acme.com/']]],
  ['requested_url differs from what was sent', 'https://acme.dev/', [['https://www.acme.dev/', 'https://www.acme.dev/']]],
  ['a later page off the observed origin', 'https://acme.dev/', [['https://acme.dev/', 'https://www.acme.dev/'], ['https://acme.dev/pricing', 'https://acme.dev/pricing']]],
  ['a later page on the twin rule', 'https://acme.dev/', [['https://acme.dev/', 'https://acme.dev/'], ['https://acme.dev/pricing', 'https://www.acme.dev/pricing']]],
])('Site Brief refuses %s', async (_name, sent, pages) => {
  const [body, out] = twinSite(sent, pages);
  await expect(validate(siteTerms, body, out)).rejects.toThrow('invalid_response');
});
it('Site Brief refuses an unavailable page off the observed origin', async () => {
  const [body, out] = twinSite('https://acme.dev/', [['https://acme.dev/', 'https://www.acme.dev/']], [{ url: 'https://acme.dev/pricing', code: 'source_unavailable' }]);
  await expect(validate(siteTerms, body, out)).rejects.toThrow('invalid_response');
});
