import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  CELO_X402_NETWORKS,
  CORS_ALLOW_HEADERS,
  CORS_EXPOSE_HEADERS,
  DEFAULT_BROWSER_ORIGIN,
  isBlockedHostname,
  isBlockedIp,
  makePinnedLookup,
  normalizeBrowserOrigin,
  validateX402Endpoint,
} from '../src/x402Validate.js';
// Standalone deny-by-default CORS fixture mirroring @aigora/agent-sdk createX402Cors.
function createX402Cors({ allowedOrigins }) {
  const allowHeaders = ['content-type', 'x-idempotency-key', 'payment-signature'];
  const exposeHeaders = ['payment-required', 'payment-response'];
  const origins = new Set(allowedOrigins);
  const allowSet = new Set(allowHeaders);
  const headerOf = (headers, name) => {
    const key = Object.keys(headers ?? {}).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : null;
  };
  return {
    async handle(request, next) {
      const method = String(request?.method ?? 'GET').toUpperCase();
      const origin = headerOf(request?.headers, 'origin');
      if (!origin && method !== 'OPTIONS') return next(request);
      if (!origins.has(String(origin ?? ''))) return { status: 403, body: { error: 'cors_origin_denied' }, headers: {} };
      const corsHeaders = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Expose-Headers': exposeHeaders.join(', '),
        Vary: 'Origin',
      };
      if (method === 'OPTIONS') {
        const reqMethod = String(headerOf(request?.headers, 'access-control-request-method') ?? '').toUpperCase();
        const reqHeaders = String(headerOf(request?.headers, 'access-control-request-headers') ?? '')
          .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
        if (reqMethod !== 'POST' || reqHeaders.some((h) => !allowSet.has(h))) {
          return { status: 403, body: { error: 'cors_preflight_denied' }, headers: corsHeaders };
        }
        return {
          status: 204,
          body: null,
          headers: {
            ...corsHeaders,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': allowHeaders.join(', '),
          },
        };
      }
      if (method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' }, headers: corsHeaders };
      const response = await next(request);
      const headers = Object.fromEntries(Object.entries(response?.headers ?? {}).filter(([n]) => {
        const l = n.toLowerCase();
        return !l.startsWith('access-control-') && l !== 'vary';
      }));
      Object.assign(headers, corsHeaders);
      return { ...response, headers };
    },
  };
}

const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
const PAYEE = '0x3333333333333333333333333333333333333333';
const OTHER_PAYEE = '0x4444444444444444444444444444444444444444';
const MAINNET_USDC = CELO_X402_NETWORKS[42220].usdc;
const SEPOLIA_USDC = CELO_X402_NETWORKS[11142220].usdc;
const TARGET_URL = 'https://seller.example/v1/extract';

function makeV2Challenge(overrides = {}) {
  const { accept: acceptOverrides = {}, ...topOverrides } = overrides;
  return {
    x402Version: 2,
    resource: { url: TARGET_URL, description: 'Extract service', mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact',
      network: 'eip155:42220',
      asset: MAINNET_USDC,
      payTo: PAYEE,
      amount: '10000',
      maxTimeoutSeconds: 90,
      extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
      ...acceptOverrides,
    }],
    ...topOverrides,
  };
}

function makeMockEndpoint({
  status = 402,
  challenge = makeV2Challenge(),
  body = '',
  cors = true,
  origin = DEFAULT_BROWSER_ORIGIN,
  allowHeaders = CORS_ALLOW_HEADERS.join(', '),
  exposeHeaders = CORS_EXPOSE_HEADERS.join(', '),
  allowMethods = 'POST, OPTIONS',
  optionsStatus = 204,
  rawHeader = undefined,
} = {}) {
  return vi.fn(async (_url, opts) => {
    if (opts.method === 'OPTIONS') {
      if (!cors) return { status: 405, headers: {} };
      return {
        status: optionsStatus,
        headers: {
          'access-control-allow-origin': origin,
          'access-control-allow-methods': allowMethods,
          'access-control-allow-headers': allowHeaders,
        },
      };
    }
    const headers = {};
    if (cors) {
      headers['access-control-allow-origin'] = origin;
      headers['access-control-expose-headers'] = exposeHeaders;
    }
    if (rawHeader !== undefined) {
      if (rawHeader !== null) headers['payment-required'] = rawHeader;
    } else if (challenge) {
      headers['payment-required'] = b64(challenge);
    }
    return { status, headers, body };
  });
}

describe('packages/sdk/src/x402Validate.js (zero-dep 7-check validator)', () => {
  it('stays strictly zero-dependency (never imports viem, @x402/*, or standardX402Buyer)', async () => {
    const src = await readFile(new URL('../src/x402Validate.js', import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      expect(spec.startsWith('node:') || spec === './directAddressPolicy.js', `unexpected import: ${spec}`).toBe(true);
    }
    expect(src).not.toMatch(/\bimport\s*\(/);
  });

  it('passes all 7 checks for a compliant x402 v2 endpoint with createX402Cors browser headers', async () => {
    const cors = createX402Cors({ allowedOrigins: [DEFAULT_BROWSER_ORIGIN] });
    const request = vi.fn(async (url, opts) => {
      const reply = await cors.handle(
        { method: opts.method, url, headers: opts.headers },
        async () => ({
          status: 402,
          headers: { 'PAYMENT-REQUIRED': b64(makeV2Challenge()) },
          body: '',
        }),
      );
      return { status: reply.status, headers: reply.headers, body: reply.body ?? '' };
    });

    const result = await validateX402Endpoint({
      url: TARGET_URL,
      chainId: 42220,
      payTo: PAYEE,
      requireBrowser: true,
      request,
    });
    expect(result.ok).toBe(true);
    expect(result.browserCompatible).toBe(true);
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([
      ['https_ssrf', 'pass'],
      ['reachability', 'pass'],
      ['http_402', 'pass'],
      ['challenge_format', 'pass'],
      ['celo_usdc_exact', 'pass'],
      ['payee', 'pass'],
      ['browser_cors', 'pass'],
    ]);
    expect(result.summary).toEqual({
      protocolVersion: 2,
      chainId: 42220,
      network: 'eip155:42220',
      asset: MAINNET_USDC,
      assetSymbol: 'USDC',
      acceptedAssets: ['USDC'],
      payTo: PAYEE,
      amountAtomic: '10000',
      amountUsdc: '0.010000',
      maxTimeoutSeconds: 90,
      resourceUrl: TARGET_URL,
    });
    // Never sends any payment authorization header.
    for (const [, opts] of request.mock.calls) {
      const lowerKeys = Object.keys(opts.headers).map((k) => k.toLowerCase());
      expect(lowerKeys).not.toContain('payment-signature');
      expect(lowerKeys).not.toContain('x-payment');
    }
  });

  it('returns WARN (ok: true) on missing CORS by default, and FAIL (ok: false) with --require-browser', async () => {
    const request = makeMockEndpoint({ cors: false });
    const mcpOnly = await validateX402Endpoint({ url: TARGET_URL, request });
    expect(mcpOnly.ok).toBe(true);
    expect(mcpOnly.browserCompatible).toBe(false);
    expect(mcpOnly.checks[6]).toMatchObject({
      id: 'browser_cors',
      status: 'warn',
      code: 'x402_cors_missing',
      hint: `createX402Cors({ allowedOrigins: ['${DEFAULT_BROWSER_ORIGIN}'] })`,
    });

    const strict = await validateX402Endpoint({ url: TARGET_URL, requireBrowser: true, request });
    expect(strict.ok).toBe(false);
    expect(strict.browserCompatible).toBe(false);
    expect(strict.checks[6]).toMatchObject({
      id: 'browser_cors',
      status: 'fail',
      code: 'x402_cors_invalid',
      hint: `createX402Cors({ allowedOrigins: ['${DEFAULT_BROWSER_ORIGIN}'] })`,
    });
  });

  it('supports x402 v1 JSON body on Celo Mainnet/Sepolia by default, and fails v1 under --require-browser', async () => {
    const v1Body = JSON.stringify({
      x402Version: 1,
      accepts: [{
        scheme: 'exact',
        network: 'celo-sepolia',
        asset: SEPOLIA_USDC,
        payTo: PAYEE,
        maxAmountRequired: '25000',
        maxTimeoutSeconds: 60,
        resource: TARGET_URL,
      }],
    });
    const request = makeMockEndpoint({ challenge: null, rawHeader: null, body: v1Body, cors: false });

    const res = await validateX402Endpoint({ url: TARGET_URL, method: 'GET', chainId: 11142220, request });
    expect(res.ok).toBe(true);
    expect(res.summary).toMatchObject({
      protocolVersion: 1,
      chainId: 11142220,
      network: 'eip155:11142220',
      asset: SEPOLIA_USDC,
      payTo: PAYEE,
      amountAtomic: '25000',
      amountUsdc: '0.025000',
    });

    const strict = await validateX402Endpoint({ url: TARGET_URL, requireBrowser: true, request });
    expect(strict.ok).toBe(false);
    expect(strict.checks[3]).toMatchObject({ id: 'challenge_format', status: 'fail', code: 'x402_v2_required' });
  });

  it('enforces Check 1 SSRF & strict HTTPS rules including DNS-pinned private IP rejection', async () => {
    const request = vi.fn();
    for (const [label, url, code] of [
      ['http scheme', 'http://seller.example/x402', 'non_https'],
      ['userinfo credentials', 'https://user:pass@seller.example/x402', 'unsafe_url'],
      ['fragment', 'https://seller.example/x402#frag', 'unsafe_url'],
      ['non-standard port', 'https://seller.example:8443/x402', 'unsafe_url'],
      ['localhost', 'https://localhost/x402', 'blocked_host'],
      ['.localhost', 'https://api.localhost/x402', 'blocked_host'],
      ['.local', 'https://box.local/x402', 'blocked_host'],
      ['metadata.google.internal', 'https://metadata.google.internal/computeMetadata/v1/', 'blocked_host'],
      ['loopback ipv4', 'https://127.0.0.1/x402', 'blocked_host'],
      ['rfc1918 ipv4', 'https://10.0.0.1/x402', 'blocked_host'],
      ['link-local metadata ipv4', 'https://169.254.169.254/latest', 'blocked_host'],
      ['loopback ipv6', 'https://[::1]/x402', 'blocked_host'],
      ['ipv4-mapped loopback ipv6', 'https://[::ffff:127.0.0.1]/x402', 'blocked_host'],
    ]) {
      const res = await validateX402Endpoint({ url, request });
      expect(res.ok, label).toBe(false);
      expect(res.checks[0], label).toMatchObject({ id: 'https_ssrf', status: 'fail', code });
      expect(res.checks.slice(1).every((c) => c.status === 'skip'), label).toBe(true);
    }
    expect(request).not.toHaveBeenCalled();

    // DNS answer containing ANY non-public IP fails closed before connecting.
    const mixedDns = vi.fn((_host, _opts, cb) => cb(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ]));
    const mixedRes = await validateX402Endpoint({ url: TARGET_URL, dnsLookup: mixedDns, request });
    expect(mixedRes.ok).toBe(false);
    expect(mixedRes.checks[0]).toMatchObject({ id: 'https_ssrf', status: 'fail', code: 'blocked_host' });
    expect(request).not.toHaveBeenCalled();

    // Public DNS answer passes Check 1 and proceeds.
    const publicDns = vi.fn((_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]));
    const okRes = await validateX402Endpoint({ url: TARGET_URL, dnsLookup: publicDns, request: makeMockEndpoint() });
    expect(okRes.ok).toBe(true);
    expect(okRes.checks[0]).toMatchObject({ status: 'pass', detail: expect.stringContaining('93.184.216.34') });
  });

  it('catches redirects, non-402 responses, duplicate requirements, invalid/mismatched payTo, and cross-origin resource.url', async () => {
    const redir = await validateX402Endpoint({ url: TARGET_URL, request: makeMockEndpoint({ status: 302 }) });
    expect(redir.ok).toBe(false);
    expect(redir.checks[1]).toMatchObject({ id: 'reachability', status: 'fail', code: 'unsafe_redirect' });

    const ok200 = await validateX402Endpoint({ url: TARGET_URL, request: makeMockEndpoint({ status: 200 }) });
    expect(ok200.ok).toBe(false);
    expect(ok200.checks[2]).toMatchObject({ id: 'http_402', status: 'fail', code: 'payment_not_required' });

    const err503 = await validateX402Endpoint({ url: TARGET_URL, request: makeMockEndpoint({ status: 503 }) });
    expect(err503.ok).toBe(false);
    expect(err503.checks[2]).toMatchObject({ id: 'http_402', status: 'fail', code: 'challenge_unavailable' });

    const crossOrigin = await validateX402Endpoint({
      url: TARGET_URL,
      request: makeMockEndpoint({ challenge: makeV2Challenge({ resource: { url: 'https://evil.example/v1/extract' } }) }),
    });
    expect(crossOrigin.ok).toBe(false);
    expect(crossOrigin.checks[3]).toMatchObject({ id: 'challenge_format', status: 'fail', code: 'challenge_mismatch' });

    const base = makeV2Challenge();
    const dup = await validateX402Endpoint({
      url: TARGET_URL,
      request: makeMockEndpoint({ challenge: { ...base, accepts: [base.accepts[0], { ...base.accepts[0] }] } }),
    });
    expect(dup.ok).toBe(false);
    expect(dup.checks[4]).toMatchObject({ id: 'celo_usdc_exact', status: 'fail', code: 'ambiguous_payment_requirement' });

    const zeroPayee = await validateX402Endpoint({
      url: TARGET_URL,
      request: makeMockEndpoint({ challenge: makeV2Challenge({ accept: { payTo: `0x${'0'.repeat(40)}` } }) }),
    });
    expect(zeroPayee.ok).toBe(false);
    expect(zeroPayee.checks[5]).toMatchObject({ id: 'payee', status: 'fail', code: 'invalid_payee' });

    const mismatchPayee = await validateX402Endpoint({
      url: TARGET_URL,
      payTo: OTHER_PAYEE,
      request: makeMockEndpoint(),
    });
    expect(mismatchPayee.ok).toBe(false);
    expect(mismatchPayee.checks[5]).toMatchObject({ id: 'payee', status: 'fail', code: 'payee_mismatch' });

    expect(normalizeBrowserOrigin('https://aigora.org')).toBe('https://aigora.org');
    expect(normalizeBrowserOrigin('*')).toBeNull();
    expect(normalizeBrowserOrigin('https://aigora.org/path')).toBeNull();
    expect(isBlockedHostname('example.internal')).toBe(true);
  });

  it('enforces strict SSRF IP blocklist + v2 requirement + browser CORS rules across valid and invalid endpoints', async () => {
    // 1. IP blocklist matrix: all non-public/special-use/invalid IPs blocked; public IPv4/IPv6 allowed.
    const blockedIps = [
      '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1',
      '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.51.100.1',
      '203.0.113.1', '224.0.0.1', '240.0.0.1',
      '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::10.0.0.1', '64:ff9b:1::1',
      '2002:7f00:0001::1', '2001::1', '2001:db8::1', 'fc00::1', 'fe80::1', 'fec0::1', 'ff02::1',
      'not-an-ip', '',
    ];
    const allowedIps = ['93.184.216.34', '1.1.1.1', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946'];
    for (const ip of blockedIps) {
      expect(isBlockedIp(ip), `isBlockedIp(${ip})`).toBe(true);
    }
    for (const ip of allowedIps) {
      expect(isBlockedIp(ip), `isBlockedIp(${ip})`).toBe(false);
    }

    // 2. End-to-end browser x402 validation across valid and invalid endpoints.
    const scenarios = [
      ['valid mainnet v2 + CORS', true, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint()],
      ['valid sepolia v2 + CORS', true, { url: TARGET_URL, chainId: 11142220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ accept: { network: 'eip155:11142220', asset: SEPOLIA_USDC } }),
      })],
      ['missing CORS', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({ cors: false })],
      ['wildcard CORS *', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({ origin: '*' })],
      ['missing payment-signature allow-header', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        allowHeaders: 'content-type, x-idempotency-key',
      })],
      ['missing payment-response expose-header', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        exposeHeaders: 'payment-required',
      })],
      ['non-402 status', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({ status: 200 })],
      ['invalid base64 header', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({ rawHeader: '!!!not-b64!!!' })],
      ['missing PAYMENT-REQUIRED header (v1 body only)', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: null,
        rawHeader: null,
        body: JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'celo', asset: MAINNET_USDC, payTo: PAYEE, maxAmountRequired: '10000', maxTimeoutSeconds: 60 }] }),
      })],
      ['resource.url path mismatch', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ resource: { url: 'https://seller.example/v1/other' } }),
      })],
      ['wrong chain', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ accept: { network: 'eip155:11142220', asset: SEPOLIA_USDC } }),
      })],
      ['noncanonical uppercase EIP155 network', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ accept: { network: 'EIP155:42220' } }),
      })],
      ['wrong USDC asset', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ accept: { asset: OTHER_PAYEE } }),
      })],
      ['wrong payTo', false, { url: TARGET_URL, chainId: 42220, payTo: OTHER_PAYEE }, makeMockEndpoint()],
      ['timeout > 600', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ accept: { maxTimeoutSeconds: 601 } }),
      })],
      ['non-eip3009 transfer method', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ accept: { extra: { name: 'USDC', version: '2', assetTransferMethod: 'permit2' } } }),
      })],
      ['wrong token version', false, { url: TARGET_URL, chainId: 42220, payTo: PAYEE }, makeMockEndpoint({
        challenge: makeV2Challenge({ accept: { extra: { name: 'USDC', version: '1', assetTransferMethod: 'eip3009' } } }),
      })],
      ['blocked localhost host', false, { url: 'https://localhost/v1/extract', chainId: 42220, payTo: PAYEE }, makeMockEndpoint()],
      ['http non-https url', false, { url: 'http://seller.example/v1/extract', chainId: 42220, payTo: PAYEE }, makeMockEndpoint()],
    ];

    for (const [label, expectedOk, args, req] of /** @type {Array<[string, boolean, any, any]>} */ (scenarios)) {
      const valRes = await validateX402Endpoint({
        ...args,
        origin: DEFAULT_BROWSER_ORIGIN,
        requireBrowser: true,
        request: req,
      });
      expect(valRes.ok, `scenario(${label})`).toBe(expectedOk);
    }
  });

  it('enforces #112 fixes: request_id body parity, Origin-free MCP probe vs strict CORS allowlist, browserCompatible/GET rules, amount grammar, truncation, credential redaction, and makePinnedLookup', async () => {
    // 1. POST request_id parity with x402Operator.js:511 & x402Probe.js:171-174 (body.request_id === X-IDEMPOTENCY-KEY).
    const seenPosts = [];
    const operatorStyleReq = vi.fn(async (_url, opts) => {
      if (opts.method === 'OPTIONS') {
        return {
          status: 204,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': CORS_ALLOW_HEADERS.join(', '),
          },
        };
      }
      const idemp = opts.headers['X-IDEMPOTENCY-KEY'];
      const parsedBody = JSON.parse(opts.body);
      seenPosts.push({ idemp, requestId: parsedBody.request_id, hasOrigin: Object.hasOwn(opts.headers, 'Origin') });
      if (!idemp || parsedBody.request_id !== idemp) {
        return { status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_request_id' }) };
      }
      return {
        status: 402,
        headers: {
          'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
          'access-control-expose-headers': CORS_EXPOSE_HEADERS.join(', '),
          'payment-required': b64(makeV2Challenge()),
        },
        body: '',
      };
    });
    const opRes = await validateX402Endpoint({ url: TARGET_URL, request: operatorStyleReq });
    expect(opRes.ok).toBe(true);
    expect(opRes.browserCompatible).toBe(true);
    expect(seenPosts).toHaveLength(2);
    expect(seenPosts[0]).toMatchObject({ hasOrigin: false, requestId: expect.stringMatching(/^aigora-preflight-/) });
    expect(seenPosts[0].requestId).toBe(seenPosts[0].idemp);
    expect(seenPosts[1]).toMatchObject({ hasOrigin: true, requestId: expect.stringMatching(/^aigora-preflight-/) });
    expect(seenPosts[1].requestId).toBe(seenPosts[1].idemp);

    // 2. Origin-free MCP probe passes Checks 2-6 and WARNs in Check 7 against createX402Cors with a different allowedOrigins!
    const otherOriginCors = createX402Cors({ allowedOrigins: ['https://other.example'] });
    const strictOtherReq = vi.fn(async (url, opts) => {
      const reply = await otherOriginCors.handle(
        { method: opts.method, url, headers: opts.headers },
        async () => ({
          status: 402,
          headers: { 'PAYMENT-REQUIRED': b64(makeV2Challenge()) },
          body: '',
        }),
      );
      return { status: reply.status, headers: reply.headers, body: reply.body ?? '' };
    });
    const mcpWithOtherCors = await validateX402Endpoint({ url: TARGET_URL, request: strictOtherReq });
    expect(mcpWithOtherCors.ok).toBe(true);
    expect(mcpWithOtherCors.browserCompatible).toBe(false);
    expect(mcpWithOtherCors.checks.slice(0, 6).every((c) => c.status === 'pass')).toBe(true);
    expect(mcpWithOtherCors.checks[6]).toMatchObject({ id: 'browser_cors', status: 'warn', code: 'x402_cors_missing' });

    const strictWithOtherCors = await validateX402Endpoint({ url: TARGET_URL, requireBrowser: true, request: strictOtherReq });
    expect(strictWithOtherCors.ok).toBe(false);
    expect(strictWithOtherCors.browserCompatible).toBe(false);

    // 3. Omitted resource.url in v2 challenge passes default mode but NEVER sets browserCompatible: true;
    //    --method GET uses GET in Check 7 OPTIONS, never sets browserCompatible: true, and fails under --require-browser.
    const omittedResourceChallenge = makeV2Challenge();
    delete omittedResourceChallenge.resource;
    const omittedRes = await validateX402Endpoint({
      url: TARGET_URL,
      request: makeMockEndpoint({ challenge: omittedResourceChallenge }),
    });
    expect(omittedRes.ok).toBe(true);
    expect(omittedRes.browserCompatible).toBe(false);

    const getOptionsMethods = [];
    const getEndpoint = vi.fn(async (_url, opts) => {
      if (opts.method === 'OPTIONS') {
        getOptionsMethods.push(opts.headers['Access-Control-Request-Method']);
        return {
          status: 204,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-allow-methods': 'GET, OPTIONS',
            'access-control-allow-headers': CORS_ALLOW_HEADERS.join(', '),
          },
        };
      }
      return {
        status: 402,
        headers: {
          'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
          'access-control-expose-headers': CORS_EXPOSE_HEADERS.join(', '),
          'payment-required': b64(makeV2Challenge()),
        },
        body: '',
      };
    });
    const getRes = await validateX402Endpoint({ url: TARGET_URL, method: 'GET', request: getEndpoint });
    expect(getRes.ok).toBe(true);
    expect(getRes.checks[6].status).toBe('pass');
    expect(getRes.browserCompatible).toBe(false);
    expect(getOptionsMethods).toEqual(['GET']);

    const getStrict = await validateX402Endpoint({ url: TARGET_URL, method: 'GET', requireBrowser: true, request: getEndpoint });
    expect(getStrict.ok).toBe(false);
    expect(getStrict.checks[0]).toMatchObject({ status: 'fail', code: 'method_not_supported' });

    // 4. Amount grammar (/^[1-9]\d{0,11}$/) rejects leading zeros and >12-digit amounts; truncated body fails BEFORE v2/v1 branch.
    for (const badAmount of ['010000', '0', '1000000000000']) {
      const amtRes = await validateX402Endpoint({
        url: TARGET_URL,
        request: makeMockEndpoint({ challenge: makeV2Challenge({ accept: { amount: badAmount } }) }),
      });
      expect(amtRes.ok, `amount=${badAmount}`).toBe(false);
      expect(amtRes.checks[4], `amount=${badAmount}`).toMatchObject({ id: 'celo_usdc_exact', status: 'fail', code: 'unsupported_network' });
    }
    const truncV2 = await validateX402Endpoint({
      url: TARGET_URL,
      request: async (_url, opts) => opts.method === 'OPTIONS'
        ? { status: 204, headers: {} }
        : { status: 402, headers: { 'payment-required': b64(makeV2Challenge()) }, body: 'x', truncated: true },
    });
    expect(truncV2.ok).toBe(false);
    expect(truncV2.checks[3]).toMatchObject({ id: 'challenge_format', status: 'fail', code: 'response_too_large' });

    // 5. Credential redaction: userinfo secrets never echo in result.url.
    const credRes = await validateX402Endpoint({ url: 'https://alice:super-secret-token@seller.example/v1/extract' });
    expect(credRes.ok).toBe(false);
    expect(credRes.checks[0]).toMatchObject({ code: 'unsafe_url' });
    expect(credRes.url).toBe('https://seller.example/v1/extract');
    expect(JSON.stringify(credRes)).not.toContain('alice');
    expect(JSON.stringify(credRes)).not.toContain('super-secret-token');

    // 6. makePinnedLookup unit tests: { all: true }, family 4/6 filtering, and hostname mismatch EHOSTUNREACH.
    const pinned = makePinnedLookup('seller.example', [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
    await new Promise((resolve, reject) => {
      pinned('seller.example', { all: true }, (err, list) => {
        if (err) return reject(err);
        expect(list).toEqual([
          { address: '93.184.216.34', family: 4 },
          { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        ]);
        resolve(undefined);
      });
    });
    await new Promise((resolve, reject) => {
      pinned('seller.example', { family: 6 }, (err, addr, fam) => {
        if (err) return reject(err);
        expect(addr).toBe('2606:2800:220:1:248:1893:25c8:1946');
        expect(fam).toBe(6);
        resolve(undefined);
      });
    });
    await new Promise((resolve, reject) => {
      pinned('seller.example', 4, (err, addr, fam) => {
        if (err) return reject(err);
        expect(addr).toBe('93.184.216.34');
        expect(fam).toBe(4);
        resolve(undefined);
      });
    });
    await new Promise((resolve) => {
      pinned('evil.example', { all: true }, (err) => {
        expect(err).toMatchObject({ code: 'EHOSTUNREACH' });
        resolve(undefined);
      });
    });
    const v4Only = makePinnedLookup('seller.example', [{ address: '93.184.216.34', family: 4 }]);
    await new Promise((resolve) => {
      v4Only('seller.example', { family: 6 }, (err) => {
        expect(err).toMatchObject({ code: 'EHOSTUNREACH' });
        resolve(undefined);
      });
    });
  });

  it('@aigora/mcp@0.4.2 regressions: Origin-bearing 402 PAYMENT-REQUIRED validation for browserCompatible & exact lowercase eip155:<chainId>', async () => {
    // 1. Origin-free 402 has valid PAYMENT-REQUIRED, but Origin-bearing 402 omits PAYMENT-REQUIRED while setting CORS headers:
    //    default mode passes MCP Tier 2 (ok: true) but MUST set browserCompatible: false and WARN in Check 7!
    const missingBrowserChallenge = vi.fn(async (_url, opts) => {
      if (opts.method === 'OPTIONS') {
        return {
          status: 204,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': CORS_ALLOW_HEADERS.join(', '),
          },
        };
      }
      if (Object.hasOwn(opts.headers, 'Origin')) {
        return {
          status: 402,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-expose-headers': CORS_EXPOSE_HEADERS.join(', '),
          },
          body: '',
        };
      }
      return {
        status: 402,
        headers: { 'payment-required': b64(makeV2Challenge()) },
        body: '',
      };
    });
    const missingRes = await validateX402Endpoint({ url: TARGET_URL, request: missingBrowserChallenge });
    expect(missingRes.ok).toBe(true);
    expect(missingRes.browserCompatible).toBe(false);
    expect(missingRes.checks[6]).toMatchObject({
      id: 'browser_cors',
      status: 'warn',
      code: 'x402_cors_missing',
      detail: expect.stringContaining('missing PAYMENT-REQUIRED'),
    });

    // 2. Origin-bearing 402 returns mismatched resource.url or wrong payTo in PAYMENT-REQUIRED -> browserCompatible: false + WARN!
    const badBrowserChallenge = vi.fn(async (_url, opts) => {
      if (opts.method === 'OPTIONS') {
        return {
          status: 204,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': CORS_ALLOW_HEADERS.join(', '),
          },
        };
      }
      const challenge = Object.hasOwn(opts.headers, 'Origin')
        ? makeV2Challenge({ resource: { url: 'https://seller.example/v1/other' } })
        : makeV2Challenge();
      return {
        status: 402,
        headers: {
          'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
          'access-control-expose-headers': CORS_EXPOSE_HEADERS.join(', '),
          'payment-required': b64(challenge),
        },
        body: '',
      };
    });
    const badRes = await validateX402Endpoint({ url: TARGET_URL, request: badBrowserChallenge });
    expect(badRes.ok).toBe(true);
    expect(badRes.browserCompatible).toBe(false);
    expect(badRes.checks[6]).toMatchObject({
      id: 'browser_cors',
      status: 'warn',
      detail: expect.stringContaining('resource.url'),
    });

    // 3. Exact lowercase `eip155:<chainId>` required for x402 v2 in both default and --require-browser modes (matching x402Probe.js:141).
    for (const badNetwork of ['EIP155:42220', 'Eip155:42220', ' eip155:42220 ']) {
      const upperReq = makeMockEndpoint({ challenge: makeV2Challenge({ accept: { network: badNetwork } }) });
      const defRes = await validateX402Endpoint({ url: TARGET_URL, chainId: 42220, request: upperReq });
      expect(defRes.ok, `default(${badNetwork})`).toBe(false);
      expect(defRes.checks[4], `default(${badNetwork})`).toMatchObject({ id: 'celo_usdc_exact', status: 'fail', code: 'unsupported_network' });

      const strictRes = await validateX402Endpoint({ url: TARGET_URL, chainId: 42220, requireBrowser: true, request: upperReq });
      expect(strictRes.ok, `strict(${badNetwork})`).toBe(false);
      expect(strictRes.checks[4], `strict(${badNetwork})`).toMatchObject({ id: 'celo_usdc_exact', status: 'fail', code: 'unsupported_network' });
    }

    // 4. Origin-bearing 402 PAYMENT-REQUIRED with conflicting payTo / amount / chainId vs Origin-free challenge
    //    sets browserCompatible: false and warns in Check 7 (never hides conflicting terms behind a combined PASS!).
    for (const { label, accept: overrideAccept } of [
      { label: 'payTo', accept: { payTo: OTHER_PAYEE } },
      { label: 'amount', accept: { amount: '99999' } },
      { label: 'chainId', accept: { network: 'eip155:11142220', asset: SEPOLIA_USDC } },
    ]) {
      const driftReq = vi.fn(async (_url, opts) => {
        if (opts.method === 'OPTIONS') {
          return {
            status: 204,
            headers: {
              'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
              'access-control-allow-methods': 'POST, OPTIONS',
              'access-control-allow-headers': CORS_ALLOW_HEADERS.join(', '),
            },
          };
        }
        const challenge = Object.hasOwn(opts.headers, 'Origin')
          ? makeV2Challenge({ accept: overrideAccept })
          : makeV2Challenge();
        return {
          status: 402,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-expose-headers': CORS_EXPOSE_HEADERS.join(', '),
            'payment-required': b64(challenge),
          },
          body: '',
        };
      });
      const driftRes = await validateX402Endpoint({ url: TARGET_URL, request: driftReq });
      expect(driftRes.ok, label).toBe(true);
      expect(driftRes.browserCompatible, label).toBe(false);
      expect(driftRes.checks[6], label).toMatchObject({
        id: 'browser_cors',
        status: 'warn',
        detail: expect.stringContaining('differ from Origin-free challenge'),
      });
    }

    // 5. Dual endpoint (Origin-free returns x402 v1 JSON body for MCP, Origin-bearing returns valid x402 v2 PAYMENT-REQUIRED + CORS with matching terms)
    //    passes cleanly with browserCompatible: true (no false negative from Probe 1 being v1!).
    const dualV1V2Req = vi.fn(async (_url, opts) => {
      if (opts.method === 'OPTIONS') {
        return {
          status: 204,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': CORS_ALLOW_HEADERS.join(', '),
          },
        };
      }
      if (Object.hasOwn(opts.headers, 'Origin')) {
        return {
          status: 402,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-expose-headers': CORS_EXPOSE_HEADERS.join(', '),
            'payment-required': b64(makeV2Challenge()),
          },
          body: '',
        };
      }
      return {
        status: 402,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          x402Version: 1,
          accepts: [{
            scheme: 'exact',
            network: 'celo',
            asset: MAINNET_USDC,
            payTo: PAYEE,
            maxAmountRequired: '10000',
            maxTimeoutSeconds: 90,
            resource: TARGET_URL,
            extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
          }],
        }),
      };
    });
    const dualRes = await validateX402Endpoint({ url: TARGET_URL, request: dualV1V2Req });
    expect(dualRes.ok).toBe(true);
    expect(dualRes.summary.protocolVersion).toBe(1);
    expect(dualRes.checks[6].status).toBe('pass');
    expect(dualRes.browserCompatible).toBe(true);
  });

  it('accepts multi-stablecoin [USDC, USDT, USAT] Celo Mainnet accepts[] and rejects mismatched payTo or cross-asset duplicates', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const USAT = '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771';
    const multiChallenge = {
      x402Version: 2,
      resource: { url: TARGET_URL },
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:42220',
          asset: USDT,
          payTo: PAYEE,
          amount: '10000',
          maxTimeoutSeconds: 90,
          extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' },
        },
        {
          scheme: 'exact',
          network: 'eip155:42220',
          asset: MAINNET_USDC,
          payTo: PAYEE,
          amount: '10000',
          maxTimeoutSeconds: 90,
          extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
        },
        {
          scheme: 'exact',
          network: 'eip155:42220',
          asset: USAT,
          payTo: PAYEE,
          amount: '10000',
          maxTimeoutSeconds: 90,
          extra: { name: 'Tether America USD', version: '1', assetTransferMethod: 'eip3009' },
        },
      ],
    };
    const makeReq = (challenge) => vi.fn(async (_url, opts) => {
      if (opts.method === 'OPTIONS') {
        return {
          status: 204,
          headers: {
            'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': CORS_ALLOW_HEADERS.join(', '),
          },
        };
      }
      return {
        status: 402,
        headers: {
          'access-control-allow-origin': DEFAULT_BROWSER_ORIGIN,
          'access-control-expose-headers': CORS_EXPOSE_HEADERS.join(', '),
          'payment-required': b64(challenge),
        },
        body: '',
      };
    });

    const okRes = await validateX402Endpoint({ url: TARGET_URL, request: makeReq(multiChallenge) });
    expect(okRes.ok).toBe(true);
    expect(okRes.browserCompatible).toBe(true);
    expect(okRes.summary.assetSymbol).toBe('USDC');
    expect(okRes.summary.acceptedAssets).toEqual(['USDC', 'USDT', 'USAT']);

    // Mismatched payTo on USDT fails check 6.
    const badPayee = {
      ...multiChallenge,
      accepts: multiChallenge.accepts.map((a, i) => (i === 0 ? { ...a, payTo: `0x${'9'.repeat(40)}` } : a)),
    };
    const badRes = await validateX402Endpoint({ url: TARGET_URL, request: makeReq(badPayee) });
    expect(badRes.ok).toBe(false);
    expect(badRes.checks[5]).toMatchObject({ id: 'payee', status: 'fail', code: 'payee_mismatch' });

    // Cross-mixed EIP-712 domain (USDT address with name="USDC") is ignored; duplicate USDC fails ambiguous.
    const dupUsdc = {
      ...multiChallenge,
      accepts: [multiChallenge.accepts[1], { ...multiChallenge.accepts[1], amount: '20000' }],
    };
    const dupRes = await validateX402Endpoint({ url: TARGET_URL, request: makeReq(dupUsdc) });
    expect(dupRes.ok).toBe(false);
    expect(dupRes.checks[4]).toMatchObject({ status: 'fail', code: 'ambiguous_payment_requirement' });

    // USDT-only endpoint with valid CORS passes MCP validation (browserCompatible: false),
    // and FAILS strict --require-browser (aligned with x402Probe & directRuntime USDC-only browser checkout).
    const usdtOnlyChallenge = {
      ...multiChallenge,
      accepts: [multiChallenge.accepts[0]],
    };
    const usdtOnlyMcp = await validateX402Endpoint({ url: TARGET_URL, request: makeReq(usdtOnlyChallenge) });
    expect(usdtOnlyMcp.ok).toBe(true);
    expect(usdtOnlyMcp.browserCompatible).toBe(false);
    expect(usdtOnlyMcp.summary.assetSymbol).toBe('USDT');
    const usdtOnlyBrowser = await validateX402Endpoint({ url: TARGET_URL, requireBrowser: true, request: makeReq(usdtOnlyChallenge) });
    expect(usdtOnlyBrowser.ok).toBe(false);
    expect(usdtOnlyBrowser.browserCompatible).toBe(false);
    expect(usdtOnlyBrowser.checks[6].status).toBe('fail');
  });
});
