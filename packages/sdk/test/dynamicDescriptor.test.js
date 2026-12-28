import { describe, expect, it } from 'vitest';
import {
  DYNAMIC_SERVICE_CONTRACT_V2,
  computeDynamicTermsHash,
  normalizeDynamicOutput,
  parseBazaarInputDescriptor,
  safeStrictHttpsUrl,
  sanitizeLabelText,
  stripUnsafeControlChars,
  validateDynamicInput,
} from '../src/direct.js';
import { canonicalDirectData, directDigest } from '../src/directConsumerData.js';
import { CELO_MAINNET_USDC, CELO_SEPOLIA_USDC } from '../src/x402.js';
import { CANONICAL_IDENTITY_REGISTRIES } from '../src/receiptFeedback.js';

function makeBazaarChallenge(bodySchema, exampleBody = undefined, method = 'POST') {
  return {
    x402Version: 2,
    resource: { url: 'https://agents.aigora.org/run', description: 'Dynamic service', mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact',
      network: 'eip155:42220',
      asset: CELO_MAINNET_USDC,
      payTo: '0x3333333333333333333333333333333333333333',
      amount: '10000',
      maxTimeoutSeconds: 90,
      extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
    }],
    extensions: {
      bazaar: {
        info: {
          input: {
            type: 'http',
            method,
            ...(method === 'POST' ? { bodyType: 'json', ...(exampleBody !== undefined ? { body: exampleBody } : {}) }
              : { ...(exampleBody !== undefined ? { queryParams: exampleBody } : {}) }),
          },
        },
        schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            input: {
              type: 'object',
              properties: {
                type: { type: 'string', const: 'http' },
                method: { type: 'string', enum: [method] },
                ...(method === 'POST'
                  ? { bodyType: { type: 'string', enum: ['json'] }, body: bodySchema }
                  : { queryParams: bodySchema }),
              },
              required: ['type', 'method'],
            },
          },
          required: ['input'],
        },
      },
    },
  };
}

describe('DYNAMIC_SERVICE_CONTRACT_V2 locked constant table', () => {
  it('exports exact frozen Contract v2 ceilings and forbidden keywords', () => {
    expect(Object.isFrozen(DYNAMIC_SERVICE_CONTRACT_V2)).toBe(true);
    expect(Object.isFrozen(DYNAMIC_SERVICE_CONTRACT_V2.FORBIDDEN_SCHEMA_KEYWORDS)).toBe(true);
    expect(DYNAMIC_SERVICE_CONTRACT_V2).toMatchObject({
      VERSION: 2,
      MAX_SCHEMA_BYTES: 16_384,
      MAX_SCHEMA_NODES: 64,
      MAX_SCHEMA_DEPTH: 3,
      MAX_SCHEMA_PROPS: 16,
      FORBIDDEN_SCHEMA_KEYWORDS: ['$ref', '$dynamicRef', '$recursiveRef', 'oneOf', 'anyOf', 'allOf', 'pattern'],
      MAX_ENUM_OPTIONS: 20,
      MAX_LABEL_TITLE_CHARS: 80,
      MAX_LABEL_DESC_CHARS: 240,
      MAX_STRING_CHARS: 256,
      MAX_TEXTAREA_BYTES: 16_384,
      MAX_URI_CHARS: 2_048,
      MAX_JSON_EDITOR_BYTES: 16_384,
      MAX_JSON_EDITOR_DEPTH: 6,
      MAX_WIRE_BODY_BYTES: 32_768,
      MAX_WIRE_BODY_DEPTH: 8,
      MAX_MARKDOWN_CHARS: 200_000,
      MAX_MARKDOWN_BLOCKS: 2_000,
      MAX_MARKDOWN_INLINE_SEGMENTS: 5_000,
      MAX_TEXT_LINKS_ITEMS: 25,
      MAX_TEXT_LINKS_TITLE_CHARS: 160,
      MAX_TEXT_LINKS_URL_CHARS: 2_048,
      TOKEN_URI_MAX_BYTES: 32_768,
      TOKEN_URI_MAX_DEPTH: 4,
      TIER1_MAX_RESPONSE_BYTES: 1_048_576,
      TIER2_MAX_RESPONSE_BYTES: 262_144,
      MODEL_ENVELOPE_MAX_BYTES: 8_192,
      LOCAL_DRAFT_TTL_MS: 30 * 86_400_000,
    });
  });

  it('strips Unicode control/format/BiDi/line-separator characters from labels and text', () => {
    const hostile = 'Title\u202E\u200D\u2028\u2029\x1b[31mRed\x1b[0m\x00\x07\nSecond';
    const clean = sanitizeLabelText(hostile, 80);
    expect(clean).toBe('TitleRed Second');
    expect(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(clean)).toBe(false);
    expect(sanitizeLabelText('a'.repeat(120), 80).length).toBe(80);
    expect(stripUnsafeControlChars('ok\n\u202E\x1b[31mhi\x1b[0m\x00')).toBe('ok\nhi');
  });
});

describe('parseBazaarInputDescriptor & validateDynamicInput (5 primitives + JSON fallback)', () => {
  it('parses and validates all 5 input primitives + per-field object/array JSON editor and strips request_id', () => {
    const challenge = makeBazaarChallenge(
      {
        type: 'object',
        properties: {
          title: { type: 'string', maxLength: 120, title: 'Name\u202E', description: 'Short\u2028desc' },
          notes: { type: 'string', format: 'multiline', description: 'Long text' },
          md: { type: 'string', contentMediaType: 'text/markdown' },
          customLong: { type: 'string', 'x-aigora-multiline': true },
          source: { type: 'string', format: 'uri', maxLength: 2048 },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          temperature: { type: 'number', minimum: 0, maximum: 2 },
          mode: { type: 'string', enum: ['fast', 'deep'] },
          includeRaw: { type: 'boolean' },
          schema: { type: 'object', description: 'Extraction shape' },
          tags: { type: 'array', items: { type: 'string' } },
          request_id: { type: 'string', description: 'System idempotency key' },
        },
        required: ['title', 'source', 'mode', 'request_id'],
        additionalProperties: false,
      },
      {
        title: 'Hello',
        source: 'https://docs.celo.org/',
        mode: 'fast',
        schema: { type: 'object', properties: { name: { type: 'string' } } },
        tags: ['celo'],
        request_id: 'should-be-stripped',
      },
    );

    const desc = parseBazaarInputDescriptor(challenge);
    expect(desc.mode).toBe('form');
    expect(desc.hasSystemRequestId).toBe(true);
    expect(desc.fields.map(f => [f.name, f.kind])).toEqual([
      ['title', 'string'],
      ['notes', 'textarea'],
      ['md', 'textarea'],
      ['customLong', 'textarea'],
      ['source', 'uri'],
      ['limit', 'integer'],
      ['temperature', 'number'],
      ['mode', 'enum'],
      ['includeRaw', 'boolean'],
      ['schema', 'json'],
      ['tags', 'json'],
    ]);
    expect(desc.requiredFields).toEqual(['title', 'source', 'mode']);
    expect(desc.exampleInput).not.toHaveProperty('request_id');
    expect(desc.fields[0].title).toBe('Name');
    expect(desc.fields[0].description).toBe('Shortdesc');

    const valid = validateDynamicInput(desc, {
      title: 'Celo Report',
      notes: 'Line 1\nLine 2',
      source: 'https://docs.celo.org/guide',
      limit: 10,
      temperature: 0.5,
      mode: 'deep',
      includeRaw: true,
      schema: JSON.stringify({ type: 'object', properties: { price: { type: 'number' } } }),
      tags: ['defi', 'celo'],
      request_id: 'attacker-injected-id',
    });
    expect(valid.ok).toBe(true);
    expect(valid.value).not.toHaveProperty('request_id');
    expect(valid.value).toMatchObject({
      title: 'Celo Report',
      source: 'https://docs.celo.org/guide',
      limit: 10,
      temperature: 0.5,
      mode: 'deep',
      includeRaw: true,
      tags: ['defi', 'celo'],
    });
    expect(typeof valid.wireBody).toBe('string');

    // Validation failures across primitives.
    const invalid = validateDynamicInput(desc, {
      title: 'x'.repeat(200),
      notes: 'a'.repeat(17_000),
      source: 'http://insecure.example/x',
      limit: 3.14,
      temperature: 5,
      mode: 'invalid_option',
      includeRaw: 'yes',
      schema: '[1,2,3]',
      tags: '{"not":"array"}',
      extraKey: 1,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.fieldErrors).toMatchObject({
      title: 'too_long',
      notes: 'too_long',
      source: 'invalid_https_uri',
      limit: 'invalid_integer',
      temperature: 'above_maximum',
      mode: 'invalid_enum',
      includeRaw: 'invalid_boolean',
      schema: 'expected_json_object',
      tags: 'expected_json_array',
      extraKey: 'unknown_field',
    });

    // Reject javascript:/data:/localhost/private IPv4 in uri input.
    for (const badUri of [
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'mailto:a@b.com',
      'https://localhost/x',
      'https://127.0.0.1/x',
      'https://user:pass@example.com/',
    ]) {
      const r = validateDynamicInput(desc, { title: 'ok', source: badUri, mode: 'fast' });
      expect(r.ok, badUri).toBe(false);
      expect(r.fieldErrors.source, badUri).toBe('invalid_https_uri');
    }
  });

  it('falls back cleanly to whole-payload JSON editor on absent, oversized, deep, too-many-props, >20 enum, or forbidden-keyword schemas', () => {
    // 1. Absent schema.
    const absent = parseBazaarInputDescriptor({ x402Version: 2, accepts: [] });
    expect(absent.mode).toBe('json_fallback');
    expect(absent.fallbackReason).toBe('schema_absent');

    // 2. Every forbidden keyword triggers fallback.
    for (const kw of DYNAMIC_SERVICE_CONTRACT_V2.FORBIDDEN_SCHEMA_KEYWORDS) {
      const schema = kw === 'pattern'
        ? { type: 'object', properties: { q: { type: 'string', pattern: '^\\S+$' } } }
        : { type: 'object', [kw]: [{ required: ['a'] }], properties: { a: { type: 'string' } } };
      const desc = parseBazaarInputDescriptor(makeBazaarChallenge(schema, { a: 'seed' }));
      expect(desc.mode, kw).toBe('json_fallback');
      expect(desc.fallbackReason, kw).toBe('forbidden_keyword');
      expect(desc.forbiddenKeyword, kw).toBe(kw);
      expect(desc.exampleInput, kw).toEqual({ a: 'seed' });
    }

    // 3. Oversized > 16 KiB.
    const bigSchema = {
      type: 'object',
      properties: { a: { type: 'string', description: 'd'.repeat(17_000) } },
    };
    expect(parseBazaarInputDescriptor(makeBazaarChallenge(bigSchema))).toMatchObject({
      mode: 'json_fallback',
      fallbackReason: 'schema_oversized',
    });

    // 4. Depth > 3 (root=1 -> a=2 -> b=3 -> c=4).
    const deepSchema = {
      type: 'object',
      properties: {
        a: { type: 'object', properties: { b: { type: 'object', properties: { c: { type: 'string' } } } } },
      },
    };
    expect(parseBazaarInputDescriptor(makeBazaarChallenge(deepSchema))).toMatchObject({
      mode: 'json_fallback',
      fallbackReason: 'schema_depth_exceeded',
    });

    // 5. Props > 16.
    const manyProps = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, { type: 'string' }]));
    expect(parseBazaarInputDescriptor(makeBazaarChallenge({ type: 'object', properties: manyProps }))).toMatchObject({
      mode: 'json_fallback',
      fallbackReason: 'schema_too_many_props',
    });

    // 6. Nodes > 64 (8 top-level objects * 9 children = 72+ nodes while depth === 3 and props <= 16).
    const denseProps = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
      `g${i}`,
      {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: 8 }, (_, j) => [`k${j}`, { type: 'string' }])),
      },
    ]));
    expect(parseBazaarInputDescriptor(makeBazaarChallenge({ type: 'object', properties: denseProps }))).toMatchObject({
      mode: 'json_fallback',
      fallbackReason: 'schema_too_many_nodes',
    });

    // 7. Enum > 20 options.
    const manyEnums = Array.from({ length: 21 }, (_, i) => `opt_${i}`);
    expect(parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: { pick: { type: 'string', enum: manyEnums } },
    }))).toMatchObject({
      mode: 'json_fallback',
      fallbackReason: 'schema_enum_limit',
    });

    // Whole-payload JSON editor enforces <= 16 KiB & container depth <= 6 & strips __proto__.
    const validFallback = validateDynamicInput(absent, '{"q":"celo","__proto__":{"polluted":true}}');
    expect(validFallback.ok).toBe(true);
    expect(validFallback.value).toEqual({ q: 'celo' });
    expect(({}).polluted).toBeUndefined();

    // 6-container JSON object with primitive leaf MUST pass (both JSON string & object); 7-container MUST fail!
    const depth6Obj = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    const depth7Obj = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
    expect(validateDynamicInput(absent, JSON.stringify(depth6Obj)).ok).toBe(true);
    expect(validateDynamicInput(absent, depth6Obj).ok).toBe(true);
    expect(validateDynamicInput(absent, JSON.stringify(depth7Obj))).toMatchObject({ ok: false, error: 'json_too_deep' });
    expect(validateDynamicInput(absent, depth7Obj)).toMatchObject({ ok: false, error: 'json_too_deep' });

    const tooBigFallback = validateDynamicInput(absent, JSON.stringify({ data: 'x'.repeat(17_000) }));
    expect(tooBigFallback.ok).toBe(false);
    expect(tooBigFallback.error).toBe('json_too_large');

    // POST HTTP Bazaar envelope without `body` must fall back to schema_absent (not bogus `input` field).
    const postNoBodyChallenge = {
      x402Version: 2,
      extensions: {
        bazaar: {
          info: { input: { type: 'http', method: 'POST', bodyType: 'json' } },
          schema: {
            type: 'object',
            properties: {
              input: {
                type: 'object',
                properties: {
                  type: { type: 'string', const: 'http' },
                  method: { type: 'string', enum: ['POST'] },
                  bodyType: { type: 'string', enum: ['json'] },
                },
              },
            },
          },
        },
      },
    };
    expect(parseBazaarInputDescriptor(postNoBodyChallenge)).toMatchObject({
      mode: 'json_fallback',
      fallbackReason: 'schema_absent',
      fields: [],
    });

    // Unsupported conditional/structural keywords fall back to json_fallback (`schema_unsupported`).
    for (const kw of ['if', 'then', 'else', 'not', 'dependentRequired', 'dependentSchemas', 'patternProperties']) {
      const unsupportedDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
        type: 'object',
        [kw]: {},
        properties: { a: { type: 'string' } },
      }));
      expect(unsupportedDesc, kw).toMatchObject({ mode: 'json_fallback', fallbackReason: 'schema_unsupported' });
    }

    // Enum membership checked before blank/null short-circuits.
    const enumEdgeDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: {
        allowEmpty: { type: 'string', enum: ['', 'a', 'b'] },
        allowNull: { type: ['string', 'null'], enum: ['x', null] },
        forbidNull: { type: ['string', 'null'], enum: ['x', 'y'] },
      },
      required: ['allowEmpty'],
    }));
    expect(enumEdgeDesc.mode).toBe('form');
    expect(validateDynamicInput(enumEdgeDesc, { allowEmpty: '', allowNull: null })).toMatchObject({
      ok: true,
      value: { allowEmpty: '', allowNull: null },
    });
    expect(validateDynamicInput(enumEdgeDesc, { allowEmpty: '', forbidNull: null })).toMatchObject({
      ok: false,
      fieldErrors: { forbidNull: 'invalid_enum' },
    });
  });

  it('enforces wire body 32 KiB ceiling across multiple 16 KiB fields', () => {
    const desc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: {
        a: { type: 'string', maxLength: 16384 },
        b: { type: 'string', maxLength: 16384 },
        c: { type: 'string', maxLength: 16384 },
      },
    }));
    expect(desc.mode).toBe('form');
    const res = validateDynamicInput(desc, {
      a: 'x'.repeat(15_000),
      b: 'y'.repeat(15_000),
      c: 'z'.repeat(5_000),
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('wire_body_too_large');
  });

  it('maps all 7 first-party aigora-agents shapes cleanly (zero regressions, extract_json unlocked)', () => {
    // 1. 9993 extract
    const extractDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: {
        url: { type: 'string', format: 'uri', maxLength: 2048 },
        request_id: { type: 'string' },
      },
      required: ['url'],
      additionalProperties: false,
    }, { url: 'https://docs.celo.org/' }));
    expect(extractDesc.mode).toBe('form');
    expect(extractDesc.fields.map(f => [f.name, f.kind])).toEqual([['url', 'uri']]);
    expect(validateDynamicInput(extractDesc, { url: 'https://docs.celo.org/' }).ok).toBe(true);

    // 2a. 9993 extract_json (post-dogfood without root oneOf -> uri + textarea 16 KiB + per-field json editor)
    const extractJsonDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: {
        url: { type: 'string', format: 'uri', maxLength: 2048 },
        text: { type: 'string', maxLength: 16384 },
        schema: { type: 'object' },
      },
      additionalProperties: false,
    }, { url: 'https://docs.celo.org/', schema: { type: 'object', properties: { title: { type: 'string' } } } }));
    expect(extractJsonDesc.mode).toBe('form');
    expect(extractJsonDesc.fields.map(f => [f.name, f.kind])).toEqual([
      ['url', 'uri'],
      ['text', 'textarea'],
      ['schema', 'json'],
    ]);
    expect(validateDynamicInput(extractJsonDesc, {
      text: 'Hello Celo',
      schema: { type: 'object', properties: { nested: { type: 'object', properties: { leaf: { type: 'string' } } } } },
    }).ok).toBe(true);
    // 7-container per-field JSON schema must fail json_too_deep.
    expect(validateDynamicInput(extractJsonDesc, {
      text: 'Hello Celo',
      schema: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } },
    })).toMatchObject({ ok: false, fieldErrors: { schema: 'json_too_deep' } });

    // 2b. 9993 extract_json (pre-dogfood with root oneOf -> clean whole-payload JSON fallback with exampleInput)
    const extractJsonLegacy = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      oneOf: [{ required: ['url', 'schema'] }, { required: ['text', 'schema'] }],
      properties: { url: { type: 'string', format: 'uri' }, text: { type: 'string', maxLength: 16384 }, schema: { type: 'object' } },
    }, { url: 'https://docs.celo.org/', schema: { type: 'object', properties: { title: { type: 'string' } } } }));
    expect(extractJsonLegacy.mode).toBe('json_fallback');
    expect(extractJsonLegacy.fallbackReason).toBe('forbidden_keyword');
    expect(extractJsonLegacy.exampleInput).toHaveProperty('schema');

    // 3. 10000 x_search (query maxLength 4096 -> textarea)
    const xSearchDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: { query: { type: 'string', maxLength: 4096 } },
      required: ['query'],
      additionalProperties: false,
    }));
    expect(xSearchDesc.mode).toBe('form');
    expect(xSearchDesc.fields[0]).toMatchObject({ name: 'query', kind: 'textarea', maxLength: 4096 });
    expect(validateDynamicInput(xSearchDesc, { query: 'q'.repeat(4000) }).ok).toBe(true);

    // 4. 10000 x_user_posts (username maxLength 128 -> string)
    const xPostsDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: { username: { type: 'string', maxLength: 128 } },
      required: ['username'],
      additionalProperties: false,
    }));
    expect(xPostsDesc.mode).toBe('form');
    expect(xPostsDesc.fields[0]).toMatchObject({ name: 'username', kind: 'string', maxLength: 128 });

    // 5. 10001 tube_summary (url uri + language enum)
    const tubeDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: {
        url: { type: 'string', format: 'uri', maxLength: 2048 },
        language: { type: 'string', enum: ['en', 'tr', 'es', 'de', 'fr', 'pt'] },
      },
      required: ['url', 'language'],
      additionalProperties: false,
    }));
    expect(tubeDesc.mode).toBe('form');
    expect(tubeDesc.fields.map(f => [f.name, f.kind])).toEqual([['url', 'uri'], ['language', 'enum']]);

    // 6. 10002 site_brief (url uri)
    const siteDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: { url: { type: 'string', format: 'uri', maxLength: 2048 } },
      required: ['url'],
      additionalProperties: false,
    }));
    expect(siteDesc.mode).toBe('form');
    expect(siteDesc.fields.map(f => [f.name, f.kind])).toEqual([['url', 'uri']]);

    // 7. 10003 celo (tx_hash string <= 66)
    const celoDesc = parseBazaarInputDescriptor(makeBazaarChallenge({
      type: 'object',
      properties: { tx_hash: { type: 'string', maxLength: 66 } },
      required: ['tx_hash'],
      additionalProperties: false,
    }));
    expect(celoDesc.mode).toBe('form');
    expect(celoDesc.fields[0]).toMatchObject({ name: 'tx_hash', kind: 'string', maxLength: 66 });
  });
});

describe('normalizeDynamicOutput (3 safe output modes & strict https:-only)', () => {
  it('normalizes markdown responses (JSON envelope & text/markdown), enforces 200k cap and strict https: sourceUrl', () => {
    const extractBody = JSON.stringify({
      url: 'https://docs.celo.org/',
      final_url: 'javascript:alert(1)',
      title: 'Celo\u202E Docs',
      markdown: '# Heading\u202E\n\n\x1b[31mBody\x1b[0m text\x00',
      truncated: false,
      status_code: 200,
      engine: 'fetch',
      fetched_at: '2026-12-06T00:00:00.000Z',
    });
    const out = normalizeDynamicOutput(extractBody, 'application/json', 1);
    expect(out.mode).toBe('markdown');
    expect(out.title).toBe('Celo Docs');
    expect(out.sourceUrl).toBeNull();
    expect(out.markdown).toBe('# Heading\n\nBody text');
    expect(out.truncated).toBe(false);

    // 200_000 char cap & control/BiDi stripping on raw text/markdown (Tier 1 1 MiB transport cap).
    const longMd = normalizeDynamicOutput(`\u202E${'A'.repeat(210_000)}`, 'text/markdown; charset=utf-8', 1);
    expect(longMd.mode).toBe('markdown');
    expect(longMd.markdown.length).toBe(200_000);
    expect(longMd.markdown.startsWith('A')).toBe(true);
    expect(longMd.truncated).toBe(true);
  });

  it('normalizes text/links responses with <= 25 items, title <= 160, strict https:-only URLs, and safe Date guard', () => {
    const items = Array.from({ length: 30 }, (_, i) => ({
      id: `p${i}`,
      title: i === 0 ? `T\u202E${'a'.repeat(200)}` : `Post ${i}`,
      text: `Hello ${i}`,
      author_id: 'aigora',
      published_at: i === 1 ? 'not-a-valid-date' : '2026-12-06T01:02:03.000Z',
      source_url: i === 0
        ? 'https://x.com/aigora/status/1'
        : i === 1
          ? 'http://insecure.example/1'
          : i === 2
            ? 'javascript:alert(1)'
            : i === 3
              ? 'data:text/html,<script>1</script>'
              : i === 4
                ? 'mailto:evil@example.com'
                : i === 5
                  ? `https://x.com/${'a'.repeat(2050)}`
                  : `https://x.com/aigora/status/${i}`,
      missing_fields: [],
    }));
    const out = normalizeDynamicOutput(JSON.stringify({ items, missing_fields: ['cache_age_seconds'] }), 'application/json', 2);
    expect(out.mode).toBe('text/links');
    expect(out.items).toHaveLength(25);
    expect(out.truncated).toBe(true);
    expect(out.missingFields).toEqual(['cache_age_seconds']);
    expect(out.items[0].title.length).toBe(160);
    expect(out.items[0].title.startsWith('Ta')).toBe(true);
    expect(out.items[0].url).toBe('https://x.com/aigora/status/1');
    expect(out.items[1].url).toBeNull();
    expect(out.items[1].publishedAt).toBeNull();
    expect(out.items[2].url).toBeNull();
    expect(out.items[3].url).toBeNull();
    expect(out.items[4].url).toBeNull();
    expect(out.items[5].url).toBeNull();
    expect(out.items[6].url).toBe('https://x.com/aigora/status/6');
    expect(out.items[6].publishedAt).toBe('2026-12-06T01:02:03.000Z');
  });

  it('normalizes structured JSON (extract_json/tube/site_brief/celo) and neutralizes hostile HTML/SVG into plain text', () => {
    const celoOut = normalizeDynamicOutput(
      JSON.stringify({ network: 'eip155:42220', tx_hash: `0x${'1'.repeat(64)}`, warnings: ['Unverified\u202E'] }),
      'application/json',
      2,
    );
    expect(celoOut.mode).toBe('json');
    expect(celoOut.warnings).toEqual(['Unverified']);

    const htmlOut = normalizeDynamicOutput('<svg onload="alert(1)"><script>x</script></svg>', 'image/svg+xml', 2);
    expect(htmlOut.mode).toBe('text/links');
    expect(htmlOut.items).toEqual([]);
    expect(htmlOut.rawJson).toBeNull();
    expect(htmlOut.text).toBe('<svg onload="alert(1)"><script>x</script></svg>');

    // Tier 2 256 KiB byte cap truncates oversized plain text safely.
    const bigText = normalizeDynamicOutput('B'.repeat(300 * 1024), 'text/plain', 2);
    expect(bigText.mode).toBe('text/links');
    expect(bigText.truncated).toBe(true);
    expect(bigText.byteLength).toBe(262_144);
  });

  it('enforces strict https: only in safeStrictHttpsUrl', () => {
    expect(safeStrictHttpsUrl('https://aigora.org/services#top')).toBe('https://aigora.org/services#top');
    for (const bad of ['http://aigora.org', 'javascript:alert(1)', 'data:text/plain,hi', 'blob:https://aigora.org/1', 'mailto:hi@aigora.org']) {
      expect(safeStrictHttpsUrl(bad), bad).toBeNull();
    }
  });
});

describe('computeDynamicTermsHash (termsHash v2)', () => {
  const mainnetRegistry = CANONICAL_IDENTITY_REGISTRIES[42220].toLowerCase();
  const baseTerms = {
    purchaseId: 'purchase_abc-123',
    owner: { uid: 'uid_42', wallet: '0xAbCdEf0123456789AbCdEf0123456789AbCdEf01', chainId: 42220 },
    tier: /** @type {1 | 2} */ (2),
    protocolVersion: /** @type {1 | 2} */ (2),
    agentDocId: `42220_${mainnetRegistry}_9993`,
    serviceDocId: 'svc_extract_v2',
    resourceUrl: 'https://agents.aigora.org/extract',
    method: 'POST',
    network: 'eip155:42220',
    chainId: 42220,
    asset: CELO_MAINNET_USDC,
    payTo: '0x3333333333333333333333333333333333333333',
    amount: '10000',
    maxTimeoutSeconds: 90,
    deliveryPolicy: 'standard_x402',
    resultRetentionSeconds: null,
    payeeAssociation: 'registered_agent_wallet',
    requestBody: JSON.stringify({ url: 'https://docs.celo.org/' }),
    nonce: `0x${'ab'.repeat(32)}`,
    validBefore: '1791530200',
  };

  it('produces deterministic SHA-256 matching canonical #96 §1C structure independent of key order and address case', async () => {
    const bodySha = await directDigest(baseTerms.requestBody, globalThis.crypto);
    const h1 = await computeDynamicTermsHash(baseTerms, globalThis.crypto);
    const h2 = await computeDynamicTermsHash({
      validBefore: 1791530200,
      nonce: `0x${'AB'.repeat(32)}`,
      requestBodySha256: bodySha.toUpperCase(),
      payeeAssociation: 'registered_agent_wallet',
      resultRetentionSeconds: null,
      deliveryPolicy: 'standard_x402',
      maxTimeoutSeconds: 90,
      amount: '10000',
      payTo: '0x3333333333333333333333333333333333333333',
      asset: CELO_MAINNET_USDC.toLowerCase(),
      chainId: 42220,
      network: 'eip155:42220',
      method: 'post',
      resourceUrl: 'https://AGENTS.AIGORA.ORG:443/extract',
      serviceDocId: 'svc_extract_v2',
      agentDocId: `42220_${mainnetRegistry}_9993`,
      protocolVersion: 2,
      tier: 2,
      owner: { chainId: 42220, wallet: baseTerms.owner.wallet.toLowerCase(), uid: 'uid_42' },
      purchaseId: 'purchase_abc-123',
    }, globalThis.crypto);

    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(h1).toBe(h2);

    const expected = await directDigest(canonicalDirectData({
      version: 2,
      kind: 'payment',
      purchaseId: 'purchase_abc-123',
      owner: { uid: 'uid_42', wallet: baseTerms.owner.wallet.toLowerCase(), chainId: 42220 },
      tier: 2,
      protocolVersion: 2,
      agentDocId: `42220_${mainnetRegistry}_9993`,
      serviceDocId: 'svc_extract_v2',
      resourceUrl: 'https://agents.aigora.org/extract',
      requestUrl: 'https://agents.aigora.org/extract',
      method: 'POST',
      network: 'eip155:42220',
      chainId: 42220,
      asset: CELO_MAINNET_USDC.toLowerCase(),
      payTo: '0x3333333333333333333333333333333333333333',
      amount: '10000',
      maxTimeoutSeconds: 90,
      deliveryPolicy: 'standard_x402',
      resultRetentionSeconds: null,
      payeeAssociation: 'registered_agent_wallet',
      requestBodySha256: bodySha,
      nonce: `0x${'ab'.repeat(32)}`,
      validBefore: '1791530200',
    }), globalThis.crypto);
    expect(h1).toBe(expected);
  });

  it('changes digest when ANY bound field changes and rejects invalid/mismatched fields', async () => {
    const baseline = await computeDynamicTermsHash(baseTerms, globalThis.crypto);
    const mutations = [
      { ...baseTerms, purchaseId: 'purchase_other' },
      { ...baseTerms, owner: { ...baseTerms.owner, uid: null } },
      { ...baseTerms, tier: /** @type {1} */ (1), deliveryPolicy: 'canonical_receipt', resultRetentionSeconds: 86400 },
      { ...baseTerms, protocolVersion: /** @type {1} */ (1) },
      { ...baseTerms, agentDocId: null, serviceDocId: null, payeeAssociation: 'unverified_direct_url' },
      { ...baseTerms, resourceUrl: 'https://agents.aigora.org/extract?v=2' },
      { ...baseTerms, method: 'GET', requestUrl: 'https://agents.aigora.org/extract?q=celo', requestBody: '' },
      { ...baseTerms, method: 'GET', requestUrl: 'https://agents.aigora.org/extract?q=eth', requestBody: '' },
      { ...baseTerms, method: 'GET', requestBody: '' },
      { ...baseTerms, amount: '20000' },
      { ...baseTerms, payTo: '0x5555555555555555555555555555555555555555' },
      { ...baseTerms, requestBody: JSON.stringify({ url: 'https://example.org/' }) },
      { ...baseTerms, nonce: `0x${'cd'.repeat(32)}` },
      { ...baseTerms, validBefore: '1791530999' },
      { ...baseTerms, kind: /** @type {'quote'} */ ('quote'), nonce: null, validBefore: null },
      {
        ...baseTerms,
        owner: { ...baseTerms.owner, chainId: 11142220 },
        chainId: 11142220,
        network: 'eip155:11142220',
        asset: CELO_SEPOLIA_USDC,
        agentDocId: `11142220_${CANONICAL_IDENTITY_REGISTRIES[11142220].toLowerCase()}_7`,
      },
    ];
    for (const variant of mutations) {
      expect(await computeDynamicTermsHash(variant, globalThis.crypto)).not.toBe(baseline);
    }

    // Mutating GET query parameters on requestUrl with identical resourceUrl MUST change the hash.
    const getCelo = await computeDynamicTermsHash({
      ...baseTerms,
      method: 'GET',
      requestUrl: 'https://agents.aigora.org/extract?q=celo',
      requestBody: '',
    }, globalThis.crypto);
    const getEth = await computeDynamicTermsHash({
      ...baseTerms,
      method: 'GET',
      requestUrl: 'https://agents.aigora.org/extract?q=eth',
      requestBody: '',
    }, globalThis.crypto);
    expect(getCelo).not.toBe(getEth);

    // Reject cross-origin or fragment requestUrl, payment with null nonce/validBefore, mismatched requestBodySha256, mismatch payeeAssociation, or chain mismatch.
    await expect(computeDynamicTermsHash({ ...baseTerms, requestUrl: 'https://evil.example/extract' }, globalThis.crypto))
      .rejects.toMatchObject({ code: 'invalid_terms' });
    await expect(computeDynamicTermsHash({ ...baseTerms, requestUrl: 'https://agents.aigora.org/extract#frag' }, globalThis.crypto))
      .rejects.toMatchObject({ code: 'invalid_terms' });
    await expect(computeDynamicTermsHash({ ...baseTerms, nonce: null }, globalThis.crypto))
      .rejects.toMatchObject({ code: 'invalid_terms' });
    await expect(computeDynamicTermsHash({ ...baseTerms, payeeAssociation: 'mismatch' }, globalThis.crypto))
      .rejects.toMatchObject({ code: 'invalid_terms' });
    await expect(computeDynamicTermsHash({ ...baseTerms, requestBodySha256: '0'.repeat(64) }, globalThis.crypto))
      .rejects.toMatchObject({ code: 'invalid_terms' });
    await expect(computeDynamicTermsHash({ ...baseTerms, deliveryPolicy: 'canonical_receipt', resultRetentionSeconds: null }, globalThis.crypto))
      .rejects.toMatchObject({ code: 'invalid_terms' });
    await expect(computeDynamicTermsHash({ ...baseTerms, agentDocId: `11142220_${mainnetRegistry}_1` }, globalThis.crypto))
      .rejects.toMatchObject({ code: 'invalid_terms' });
    await expect(computeDynamicTermsHash(baseTerms, /** @type {any} */ ({})))
      .rejects.toMatchObject({ code: 'crypto_unavailable' });
  });
});
