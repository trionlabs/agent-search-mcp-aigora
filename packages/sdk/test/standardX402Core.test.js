import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import * as direct from '../src/direct.js';
import {
  assertPublicHttpsUrl,
  createBrowserX402Transport,
  decodeBase64Bytes,
  encodeBase64Bytes,
  payStandardX402Core,
  probeStandardX402Core,
  verifyCatalogServicePayee,
} from '../src/direct.js';
import { CELO_MAINNET_USDC, CELO_SEPOLIA_USDC } from '../src/x402.js';
import { CANONICAL_IDENTITY_REGISTRIES } from '../src/receiptFeedback.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

const account = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const payTo = '0x3333333333333333333333333333333333333333';
const ownerAddr = '0x4444444444444444444444444444444444444444';
const txHash = `0x${'ab'.repeat(32)}`;
const targetUrl = 'https://api.vendor.example/v1/search';
const mainnetRegistry = CANONICAL_IDENTITY_REGISTRIES[42220].toLowerCase();
const agentDocId = `42220_${mainnetRegistry}_9993`;

const encodeJsonB64 = (value) => encodeBase64Bytes(new TextEncoder().encode(JSON.stringify(value)));

function stripJsComments(source) {
  let out = '';
  let i = 0;
  let state = 'code';
  let quote = '';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line_comment';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block_comment';
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        state = 'string';
        quote = ch;
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
    } else if (state === 'line_comment') {
      if (ch === '\n') {
        out += '\n';
        state = 'code';
      }
      i += 1;
    } else if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
    } else if (state === 'string') {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) state = 'code';
      i += 1;
    }
  }
  return out;
}

function collectTransitiveLocalModules(entryAbsPath) {
  const visited = new Set();
  const queue = [entryAbsPath];
  const specifierRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const externalSpecifiers = new Map();

  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);
    const raw = fs.readFileSync(current, 'utf8');
    const code = stripJsComments(raw);
    const exts = [];
    for (const match of code.matchAll(specifierRe)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      if (spec.startsWith('.')) {
        const nextAbs = path.resolve(path.dirname(current), spec);
        queue.push(nextAbs);
      } else {
        exts.push(spec);
      }
    }
    externalSpecifiers.set(current, exts);
  }
  return { files: [...visited], externalSpecifiers };
}

function v2ChallengeResponse(overrides = {}, extraHeaders = {}) {
  const challenge = {
    x402Version: 2,
    resource: { url: targetUrl, description: 'Vendor search', mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact',
      network: 'eip155:42220',
      asset: CELO_MAINNET_USDC,
      payTo,
      amount: '25000',
      maxTimeoutSeconds: 90,
      extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
    }],
    ...overrides,
  };
  return Response.json({}, {
    status: 402,
    headers: { 'payment-required': encodeJsonB64(challenge), ...extraHeaders },
  });
}

function v1ChallengeResponse(overrides = {}, extraHeaders = {}) {
  const challenge = {
    x402Version: 1,
    accepts: [{
      scheme: 'exact',
      network: 'celo',
      asset: CELO_MAINNET_USDC,
      payTo,
      maxAmountRequired: '15000',
      maxTimeoutSeconds: 60,
      resource: targetUrl,
      description: 'Legacy v1 search',
      mimeType: 'application/json',
      extra: { name: 'USDC', version: '2' },
    }],
    ...overrides,
  };
  return Response.json(challenge, { status: 402, headers: extraHeaders });
}

async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function makeMockRpcClient({
  chainId = 42220,
  blockNumber = 123456n,
  blockHash = `0x${'11'.repeat(32)}`,
  finalBlockHash = blockHash,
  blockTimestampSec = Math.floor(Date.now() / 1000) - 5,
  owner = ownerAddr,
  agentWallet = payTo,
  tokenURI = 'https://metadata.vendor.example/agent-9993.json',
} = {}) {
  let blockCalls = 0;
  return {
    getChainId: vi.fn(async () => chainId),
    getBlock: vi.fn(async (args) => {
      blockCalls += 1;
      if (args?.blockTag === 'latest') {
        return { number: blockNumber, hash: blockHash, timestamp: BigInt(blockTimestampSec) };
      }
      const num = args?.blockNumber ?? blockNumber;
      const hash = blockCalls >= 3 ? finalBlockHash : blockHash;
      return { number: num, hash, timestamp: BigInt(blockTimestampSec) };
    }),
    readContract: vi.fn(async ({ functionName }) => {
      if (functionName === 'ownerOf') return owner;
      if (functionName === 'tokenURI') return tokenURI;
      if (functionName === 'getAgentWallet') return agentWallet;
      throw new Error(`unexpected function ${functionName}`);
    }),
    getBlockCalls: () => blockCalls,
  };
}

describe('browser-safety static graph audit (@aigora/sdk/direct)', () => {
  it('has ZERO node:* imports and ZERO Buffer usage across the entire transitive browser graph of direct.js', () => {
    const directEntry = path.join(SRC_DIR, 'direct.js');
    const { files, externalSpecifiers } = collectTransitiveLocalModules(directEntry);
    const relFiles = files.map(f => path.relative(SRC_DIR, f)).sort();

    expect(relFiles).toContain('standardX402Core.js');
    expect(relFiles).toContain('dynamicDescriptor.js');
    expect(relFiles).toContain('directBuyer.js');
    expect(relFiles).toContain('directOperations.js');
    expect(relFiles).not.toContain('standardX402Buyer.js');
    expect(relFiles).not.toContain('directNode.js');
    expect(relFiles).not.toContain('directNodeDocuments.js');

    const bareNodeBuiltins = new Set([
      'https', 'http', 'dns', 'net', 'fs', 'path', 'os', 'crypto', 'zlib', 'perf_hooks',
      'child_process', 'stream', 'buffer', 'util', 'url', 'events', 'worker_threads',
    ]);

    for (const file of files) {
      const rel = path.relative(SRC_DIR, file);
      const raw = fs.readFileSync(file, 'utf8');
      const code = stripJsComments(raw);
      const externals = externalSpecifiers.get(file) ?? [];

      for (const spec of externals) {
        expect(spec.startsWith('node:'), `${rel} must not import ${spec}`).toBe(false);
        expect(bareNodeBuiltins.has(spec), `${rel} must not import bare Node builtin ${spec}`).toBe(false);
      }
      expect(/\bBuffer\b/.test(code), `${rel} must not reference Buffer at runtime`).toBe(false);
      expect(/node:/.test(code), `${rel} must not contain node: specifiers in code`).toBe(false);
    }

    // Strict raw-file check on both new browser modules (not even in comments).
    for (const fileName of ['standardX402Core.js', 'dynamicDescriptor.js']) {
      const raw = fs.readFileSync(path.join(SRC_DIR, fileName), 'utf8');
      expect(/\bBuffer\b/.test(raw), `${fileName} must not mention Buffer`).toBe(false);
      expect(/['"]node:/.test(raw), `${fileName} must not reference node:*`).toBe(false);
    }

    // Preserve 30-day v1 recovery exports alongside new Contract v2 exports on direct.js.
    expect(typeof direct.createDirectBuyer).toBe('function');
    expect(typeof direct.assertReviewedDirectOperation).toBe('function');
    expect(typeof direct.encodeDirectOperationInput).toBe('function');
    expect(typeof direct.DYNAMIC_SERVICE_CONTRACT_V2).toBe('object');
    expect(typeof direct.probeStandardX402Core).toBe('function');
    expect(typeof direct.payStandardX402Core).toBe('function');
    expect(typeof direct.createBrowserX402Transport).toBe('function');
    expect(typeof direct.verifyCatalogServicePayee).toBe('function');
  });
});

describe('assertPublicHttpsUrl & pure UTF-8 base64 helpers', () => {
  it('accepts valid public HTTPS URLs and blocks insecure/private/IPv6/local/oversized URLs', () => {
    expect(assertPublicHttpsUrl('https://api.vendor.example/v1/run')?.href).toBe('https://api.vendor.example/v1/run');
    expect(assertPublicHttpsUrl('https://api.vendor.example:443/v1?x=1')?.href).toBe('https://api.vendor.example/v1?x=1');
    expect(assertPublicHttpsUrl('https://8.8.8.8/v1')?.href).toBe('https://8.8.8.8/v1');

    for (const bad of [
      'http://api.vendor.example/v1',
      'javascript:alert(1)',
      'data:application/json,{}',
      'https://user:pass@api.vendor.example/v1',
      'https://api.vendor.example:8443/v1',
      'https://localhost/v1',
      'https://api.localhost/v1',
      'https://printer.local/v1',
      'https://metadata.google.internal/v1',
      'https://service.internal/v1',
      'https://intranet/v1',
      'https://127.0.0.1/v1',
      'https://10.0.0.5/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://172.16.0.1/v1',
      'https://192.168.1.1/v1',
      'https://100.64.0.1/v1',
      'https://2130706433/v1',
      'https://[::1]/v1',
      'https://[2606:4700::1111]/v1',
      ' https://api.vendor.example/v1',
      `https://api.vendor.example/${'a'.repeat(2050)}`,
    ]) {
      expect(assertPublicHttpsUrl(bad), bad).toBeNull();
    }
  });

  it('round-trips UTF-8 bytes via pure base64 encoder/decoder and rejects malformed base64', () => {
    for (const text of ['', 'a', 'ab', 'abc', 'abcd', 'Türkçe 🚀 日本語 {"k":"v"}']) {
      const bytes = new TextEncoder().encode(text);
      const b64 = encodeBase64Bytes(bytes);
      expect(b64).toBe(globalThis.Buffer.from(bytes).toString('base64'));
      expect(new TextDecoder().decode(decodeBase64Bytes(b64))).toBe(text);
    }
    // URL-safe base64 without padding.
    const urlSafe = encodeBase64Bytes(new Uint8Array([251, 255, 190])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(Array.from(decodeBase64Bytes(urlSafe))).toEqual([251, 255, 190]);

    for (const malformed of ['A', '==', 'A===', 'AA=A', 'AAA====', '!!@@##', 'AA AA']) {
      expect(() => decodeBase64Bytes(malformed), malformed).toThrow(/invalid_base64/);
    }
  });
});

describe('createBrowserX402Transport', () => {
  it('enforces redirect:error, credentials:omit, cache:no-store and HARD REJECTS Access-Control-Allow-Credentials: true', async () => {
    const calls = [];
    const fetchOk = vi.fn(async (url, init) => {
      calls.push({ url, init });
      return Response.json({ ok: true }, {
        status: 200,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-credentials': 'false',
        },
      });
    });

    const transport = createBrowserX402Transport({ fetchImpl: fetchOk, tier: 2 });
    const res = await transport.sendHttps({ url: targetUrl, method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    expect(calls[0].init).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    });

    // HARD REJECT on Access-Control-Allow-Credentials: true (any case, including paired with ACAO: *).
    for (const headerVal of ['true', 'TRUE', ' True ', 'true, true']) {
      let canceled = false;
      const stream = new ReadableStream({
        pull(controller) { controller.enqueue(new TextEncoder().encode('secret')); },
        cancel() { canceled = true; },
      });
      const acacFetch = vi.fn(async () => new Response(stream, {
        status: 402,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Credentials': headerVal,
        },
      }));
      const t = createBrowserX402Transport({ fetchImpl: acacFetch });
      await expect(t.sendHttps({ url: targetUrl, method: 'POST' }), headerVal)
        .rejects.toMatchObject({ code: 'unsafe_cors_credentials' });
      expect(canceled).toBe(true);
    }
  });

  it('enforces streaming ReadableStream byte cap (256 KiB Tier 2 / 1 MiB Tier 1) and cancels oversized streams early', async () => {
    let pulls = 0;
    let canceled = false;
    const hugeStream = () => new ReadableStream({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(65));
      },
      cancel() { canceled = true; },
    });

    // Tier 2 strict (allowTruncate: false): rejects > 256 KiB and cancels stream without draining forever.
    const t2 = createBrowserX402Transport({
      fetchImpl: async () => new Response(hugeStream(), { status: 200 }),
      tier: 2,
    });
    await expect(t2.sendHttps({ url: targetUrl, method: 'GET', allowTruncate: false }))
      .rejects.toMatchObject({ code: 'response_too_large' });
    expect(canceled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(6);

    // Caller per-request maxResponseBytes cannot raise cap above transport defaultCap (clamped to 256 KiB).
    canceled = false;
    const clampedRes = await t2.sendHttps({
      url: targetUrl,
      method: 'GET',
      maxResponseBytes: 1024 * 1024,
      allowTruncate: true,
    });
    expect(clampedRes.truncated).toBe(true);
    expect(clampedRes.bodyBytes.byteLength).toBe(256 * 1024);

    // Tier 2 allowTruncate: caps at exact 256 KiB.
    pulls = 0;
    canceled = false;
    const truncatedRes = await t2.sendHttps({ url: targetUrl, method: 'GET', allowTruncate: true });
    expect(truncatedRes.truncated).toBe(true);
    expect(truncatedRes.bodyBytes.byteLength).toBe(256 * 1024);
    expect(canceled).toBe(true);

    // Tier 1 default allows 1 MiB (e.g. 512 KiB passes without truncation).
    const halfMeg = new Uint8Array(512 * 1024).fill(66);
    const t1 = createBrowserX402Transport({
      fetchImpl: async () => new Response(halfMeg, { status: 200 }),
      tier: 1,
    });
    const okTier1 = await t1.sendHttps({ url: targetUrl, method: 'GET', allowTruncate: false });
    expect(okTier1.truncated).toBe(false);
    expect(okTier1.bodyBytes.byteLength).toBe(512 * 1024);

    // Mid-stream timeout yields challenge_transport_failed, whereas outer user abort yields request_aborted.
    const stalledStream = () => new ReadableStream({
      start() {},
      pull() { return new Promise(() => {}); },
    });
    const tTimeout = createBrowserX402Transport({
      fetchImpl: async () => new Response(stalledStream(), { status: 200 }),
    });
    const immediateDeadline = performance.now() + 120;
    await expect(tTimeout.sendHttps({ url: targetUrl, method: 'GET', deadline: immediateDeadline }))
      .rejects.toMatchObject({ code: 'challenge_transport_failed' });

    const userCtrl = new AbortController();
    const tUserAbort = createBrowserX402Transport({
      fetchImpl: async () => new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          userCtrl.abort();
        },
      }), { status: 200 }),
    });
    await expect(tUserAbort.sendHttps({ url: targetUrl, method: 'GET', signal: userCtrl.signal }))
      .rejects.toMatchObject({ code: 'request_aborted' });
  });

  it('rejects 3xx, redirected responses, and cross-origin response.url', async () => {
    const t302 = createBrowserX402Transport({
      fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://evil.example/' } }),
    });
    await expect(t302.sendHttps({ url: targetUrl, method: 'GET' })).rejects.toMatchObject({ code: 'unsafe_redirect' });

    const fakeRedirected = createBrowserX402Transport({
      fetchImpl: async () => /** @type {any} */ ({ status: 200, redirected: true, headers: new Headers(), body: null }),
    });
    await expect(fakeRedirected.sendHttps({ url: targetUrl, method: 'GET' })).rejects.toMatchObject({ code: 'unsafe_redirect' });

    const fakeCrossOrigin = createBrowserX402Transport({
      fetchImpl: async () => /** @type {any} */ ({
        status: 200,
        redirected: false,
        url: 'https://evil.example/hijack',
        headers: new Headers(),
        body: null,
      }),
    });
    await expect(fakeCrossOrigin.sendHttps({ url: targetUrl, method: 'GET' })).rejects.toMatchObject({ code: 'unsafe_redirect' });
  });
});

describe('probeStandardX402Core & payStandardX402Core', () => {
  it('extracts extensions["aigora-delivery"] (Tier 1) and extensions.bazaar alongside v2 quote in a single 402 probe', async () => {
    const bazaar = {
      info: {
        input: { type: 'http', method: 'POST', bodyType: 'json', body: { url: 'https://docs.celo.org/' } },
        output: { type: 'json' },
      },
      schema: {
        type: 'object',
        properties: {
          input: {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'http' },
              method: { type: 'string', enum: ['POST'] },
              bodyType: { type: 'string', enum: ['json'] },
              body: {
                type: 'object',
                properties: {
                  url: { type: 'string', format: 'uri', maxLength: 2048 },
                  request_id: { type: 'string' },
                },
                required: ['url'],
                additionalProperties: false,
              },
            },
          },
        },
      },
    };
    const fetchImpl = vi.fn(async () => v2ChallengeResponse({
      extensions: {
        'aigora-delivery': {
          info: { confirmation: 'canonical_receipt', finality: 'pending', resultRetentionSeconds: 86400 },
        },
        bazaar,
      },
    }));

    const quote = await probeStandardX402Core({
      url: targetUrl,
      body: { url: 'https://docs.celo.org/' },
      chainId: 42220,
      transport: createBrowserX402Transport({ fetchImpl }),
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(quote).toMatchObject({
      protocolVersion: 2,
      tier: 1,
      supportsAigoraDelivery: true,
      deliveryPolicy: 'canonical_receipt',
      aigoraDelivery: {
        confirmation: 'canonical_receipt',
        finality: 'pending',
        resultRetentionSeconds: 86400,
      },
      payTo,
      amount: '25000',
    });
    expect(quote.bazaar).toEqual(bazaar);
    expect(quote.extensions).toEqual({ aigoraDelivery: quote.aigoraDelivery, bazaar });
  });

  it('degrades malformed aigora-delivery safely to Tier 2 and completes browser-safe v1/v2 pay + 202 polling', async () => {
    const malformedFetch = vi.fn(async () => v2ChallengeResponse({
      extensions: {
        'aigora-delivery': { info: { confirmation: 'canonical_receipt', finality: 'pending', resultRetentionSeconds: 0 } },
      },
    }));
    const t2Quote = await probeStandardX402Core({ url: targetUrl, fetchImpl: malformedFetch });
    expect(t2Quote.tier).toBe(2);
    expect(t2Quote.supportsAigoraDelivery).toBe(false);
    expect(t2Quote.aigoraDelivery).toBeNull();

    // v1 end-to-end with pure UTF-8 base64 X-PAYMENT header + X-PAYMENT-RESPONSE + 202 polling.
    let step = 0;
    const v1Fetch = vi.fn(async (url, init) => {
      step += 1;
      if (step === 1) {
        return v1ChallengeResponse({
          accepts: [{
            scheme: 'exact',
            network: 'celo-sepolia',
            asset: CELO_SEPOLIA_USDC,
            payTo,
            maxAmountRequired: '12000',
            maxTimeoutSeconds: 60,
            resource: targetUrl,
            description: 'Async v1',
            mimeType: 'application/json',
            extra: { name: 'USDC', version: '2' },
          }],
        });
      }
      if (step === 2) {
        const wire = JSON.parse(new TextDecoder().decode(decodeBase64Bytes(init.headers['x-payment'])));
        expect(wire).toMatchObject({ x402Version: 1, scheme: 'exact', network: 'celo-sepolia' });
        return new Response('', {
          status: 202,
          headers: {
            location: '/v1/jobs/42',
            'retry-after': '1',
            'x-payment-response': encodeJsonB64({
              success: true,
              transaction: txHash,
              network: 'celo-sepolia',
              payer: account.address,
              amount: '12000',
            }),
          },
        });
      }
      expect(url).toBe('https://api.vendor.example/v1/jobs/42');
      return Response.json({ done: 'Türkçe' }, { status: 200 });
    });

    const v1Quote = await probeStandardX402Core({ url: targetUrl, chainId: 11142220, fetchImpl: v1Fetch });
    expect(v1Quote.protocolVersion).toBe(1);
    expect(v1Quote.tier).toBe(2);

    const paid = await payStandardX402Core({
      quote: v1Quote,
      signer: account,
      fetchImpl: v1Fetch,
      sleepImpl: async () => {},
    });
    expect(paid).toMatchObject({
      ok: true,
      httpStatus: 200,
      state: 'delivered',
      payment: 'settled',
      paymentTransactionHash: txHash,
      polls: 1,
    });
    expect(JSON.parse(paid.bodyText)).toEqual({ done: 'Türkçe' });
  });

  it('rejects ACAC: true during probeStandardX402Core, but preserves paid responses/receipts on payStandardX402Core', async () => {
    const acacFetch = vi.fn(async () => v2ChallengeResponse({}, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Credentials': 'true',
    }));
    await expect(probeStandardX402Core({ url: targetUrl, fetchImpl: acacFetch }))
      .rejects.toMatchObject({ code: 'unsafe_cors_credentials' });

    // Post-signature paid response with ACAC: true must NOT discard the settled receipt or paid body.
    const quote = await probeStandardX402Core({
      url: targetUrl,
      fetchImpl: async () => v2ChallengeResponse({ resource: { url: targetUrl, description: 'Safe\u202EDesc', mimeType: 'application/json' } }),
    });
    expect(quote.description).toBe('SafeDesc');
    const receipt = encodeJsonB64({
      success: true,
      transaction: txHash,
      network: 'eip155:42220',
      payer: account.address,
      amount: '25000',
      payTo,
    });
    const paidWithAcac = await payStandardX402Core({
      quote,
      signer: account,
      fetchImpl: async () => Response.json({ paid: true }, {
        status: 200,
        headers: {
          'payment-response': receipt,
          'Access-Control-Allow-Credentials': 'true',
        },
      }),
    });
    expect(paidWithAcac).toMatchObject({
      ok: true,
      payment: 'settled',
      paymentTransactionHash: txHash,
      pollUrl: null,
      retryAfterSeconds: null,
    });
  });

  it('enforces Tier 2 cap against untrusted seller tier:1 claims, rechecks quote.requirement & validBefore, enforces body depth <= 8, attaches paymentAttempted on dispatch failure, and surfaces pollUrl/retryAfterSeconds on 202', async () => {
    // 1. Seller-asserted aigora-delivery alone does NOT raise payStandardX402Core cap above 256 KiB unless caller explicitly passes tier: 1.
    const t1ClaimQuote = await probeStandardX402Core({
      url: targetUrl,
      fetchImpl: async () => v2ChallengeResponse({
        extensions: { 'aigora-delivery': { info: { confirmation: 'canonical_receipt', finality: 'pending', resultRetentionSeconds: 86400 } } },
      }),
    });
    expect(t1ClaimQuote.tier).toBe(1);
    const bigBody = 'X'.repeat(400 * 1024);
    const defaultTier2Paid = await payStandardX402Core({
      quote: t1ClaimQuote,
      signer: account,
      fetchImpl: async () => new Response(bigBody, { status: 200 }),
    });
    expect(defaultTier2Paid.truncatedBody).toBe(true);
    expect(defaultTier2Paid.bodyText.length).toBe(256 * 1024);

    const explicitTier1Paid = await payStandardX402Core({
      quote: t1ClaimQuote,
      tier: 1,
      signer: account,
      fetchImpl: async () => new Response(bigBody, { status: 200 }),
    });
    expect(explicitTier1Paid.truncatedBody).toBe(false);
    expect(explicitTier1Paid.bodyText.length).toBe(400 * 1024);

    // 2. Re-verify quote.requirement & maxTimeoutSeconds drift before signing.
    const driftedQuote = {
      ...t1ClaimQuote,
      requirement: { ...t1ClaimQuote.requirement, payTo: '0x9999999999999999999999999999999999999999' },
    };
    const spyFetch = vi.fn();
    await expect(payStandardX402Core({ quote: driftedQuote, signer: account, fetchImpl: spyFetch }))
      .rejects.toMatchObject({ code: 'challenge_invalid' });
    await expect(payStandardX402Core({ quote: { ...t1ClaimQuote, maxTimeoutSeconds: 9999 }, signer: account, fetchImpl: spyFetch }))
      .rejects.toMatchObject({ code: 'challenge_invalid' });
    expect(spyFetch).not.toHaveBeenCalled();

    // 3. Expired validBefore fails authorization_expired BEFORE calling sendHttps.
    await expect(payStandardX402Core({
      quote: t1ClaimQuote,
      signer: account,
      now: () => Date.now() + 600_000,
      fetchImpl: spyFetch,
    })).rejects.toMatchObject({ code: 'authorization_expired' });
    expect(spyFetch).not.toHaveBeenCalled();

    // 4. serializeBody enforces MAX_WIRE_BODY_DEPTH (8).
    const depth9 = { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } };
    await expect(probeStandardX402Core({ url: targetUrl, body: depth9, fetchImpl: spyFetch }))
      .rejects.toMatchObject({ code: 'invalid_input' });
    expect(spyFetch).not.toHaveBeenCalled();

    // 5. Initial paid sendHttps error attaches paymentAttempted + authorization metadata.
    const dispatchErr = await payStandardX402Core({
      quote: t1ClaimQuote,
      signer: account,
      fetchImpl: async () => { throw new Error('tcp_reset'); },
    }).catch(e => e);
    expect(dispatchErr).toMatchObject({
      code: 'challenge_transport_failed',
      paymentAttempted: true,
      payment: 'unknown',
      paymentTransactionHash: null,
    });
    expect(dispatchErr.authorization?.nonce).toMatch(/^0x[0-9a-f]{64}$/i);

    // 6. paid_pending returns pollUrl + retryAfterSeconds.
    const pending = await payStandardX402Core({
      quote: t1ClaimQuote,
      signer: account,
      maxPolls: 0,
      fetchImpl: async () => new Response('working', {
        status: 202,
        headers: { location: '/v1/jobs/pending-99', 'retry-after': '7' },
      }),
    });
    expect(pending).toMatchObject({
      ok: false,
      state: 'paid_pending',
      pollUrl: 'https://api.vendor.example/v1/jobs/pending-99',
      retryAfterSeconds: 7,
    });
  });

  it('probes v1 GET and POST quotes with outputSchema and feeds them cleanly into parseBazaarInputDescriptor', async () => {
    const v1GetFetch = vi.fn(async () => v1ChallengeResponse({
      accepts: [{
        scheme: 'exact',
        network: 'celo',
        asset: CELO_MAINNET_USDC,
        payTo,
        maxAmountRequired: '10000',
        maxTimeoutSeconds: 60,
        resource: targetUrl,
        description: 'V1 GET search',
        mimeType: 'application/json',
        extra: { name: 'USDC', version: '2' },
        outputSchema: {
          input: {
            type: 'http',
            method: 'GET',
            queryParams: {
              q: { type: 'string', maxLength: 100, required: true },
            },
          },
        },
      }],
    }));
    const v1GetQuote = await probeStandardX402Core({ url: targetUrl, method: 'GET', fetchImpl: v1GetFetch });
    const getDesc = direct.parseBazaarInputDescriptor(v1GetQuote);
    expect(getDesc.mode).toBe('form');
    expect(getDesc.method).toBe('GET');
    expect(getDesc.fields.map(f => [f.name, f.kind, f.required])).toEqual([['q', 'string', true]]);

    const v1PostFetch = vi.fn(async () => v1ChallengeResponse({
      accepts: [{
        scheme: 'exact',
        network: 'celo',
        asset: CELO_MAINNET_USDC,
        payTo,
        maxAmountRequired: '10000',
        maxTimeoutSeconds: 60,
        resource: targetUrl,
        description: 'V1 POST',
        mimeType: 'application/json',
        extra: { name: 'USDC', version: '2' },
        outputSchema: {
          input: {
            type: 'http',
            method: 'POST',
            bodyFields: {
              url: { type: 'string', format: 'uri', required: true },
            },
          },
        },
      }],
    }));
    const v1PostQuote = await probeStandardX402Core({ url: targetUrl, method: 'POST', fetchImpl: v1PostFetch });
    const postDesc = direct.parseBazaarInputDescriptor(v1PostQuote);
    expect(postDesc.mode).toBe('form');
    expect(postDesc.method).toBe('POST');
    expect(postDesc.fields.map(f => [f.name, f.kind, f.required])).toEqual([['url', 'uri', true]]);
  });
});

describe('verifyCatalogServicePayee (shared ERC-8004 single-block on-chain payee check)', () => {
  async function makeDocReader(metadataObj, overrides = {}) {
    const text = typeof metadataObj === 'string' ? metadataObj : JSON.stringify(metadataObj);
    const contentHash = await sha256Hex(text);
    return vi.fn(async () => ({
      text,
      fetchedAt: Date.now(),
      contentHash,
      integrity: 'https',
      ...overrides,
    }));
  }

  it('passes when live 402 payTo matches on-chain agentWallet (single-block rechecked)', async () => {
    const client = makeMockRpcClient({ owner: ownerAddr, agentWallet: payTo });
    const readPublicDocument = await makeDocReader({
      name: 'Extract Agent',
      active: true,
      x402Support: true,
      services: [{ name: 'x402', endpoint: targetUrl }],
    });

    const verified = await verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo: payTo.toUpperCase().replace('0X', '0x'),
      client,
      readPublicDocument,
    });

    expect(verified).toMatchObject({
      ok: true,
      agentDocId,
      chainId: 42220,
      identityRegistry: mainnetRegistry,
      agentId: '9993',
      expectedPayee: payTo,
      payToVerified: true,
      payTo,
      payeeAssociation: 'registered_agent_wallet',
      registration: {
        owner: ownerAddr,
        agentWallet: payTo,
        blockNumber: '123453',
      },
    });
    expect(client.getBlockCalls()).toBe(3);

    // Without live payTo or quote, never populate payTo; mark payToVerified: false.
    const lookupOnly = await verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      client,
      readPublicDocument,
    });
    expect(lookupOnly).toMatchObject({
      ok: true,
      expectedPayee: payTo,
      payToVerified: false,
      payTo: null,
      payeeAssociation: 'registered_agent_wallet',
    });

    // Real Aigora OASF metadata with services[].skills[] (4 containers + string leaves) MUST pass!
    const oasfDoc = await makeDocReader({
      name: 'OASF Agent',
      active: true,
      x402Support: true,
      services: [{ name: 'x402', endpoint: targetUrl, skills: ['web-extraction', 'markdown'] }],
    });
    const oasfVerified = await verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client,
      readPublicDocument: oasfDoc,
    });
    expect(oasfVerified.ok).toBe(true);
    expect(oasfVerified.payToVerified).toBe(true);
  });

  it('falls back to on-chain owner when agentWallet is zero address (null), and supports legacy endpoints[] & omitted active', async () => {
    const client = makeMockRpcClient({
      owner: ownerAddr,
      agentWallet: `0x${'0'.repeat(40)}`,
    });
    const readPublicDocument = await makeDocReader({
      name: 'External Agent',
      endpoints: [{ type: 'https', url: targetUrl }],
    });

    const verified = await verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo: ownerAddr,
      client,
      readPublicDocument,
    });
    expect(verified.expectedPayee).toBe(ownerAddr);
    expect(verified.payeeAssociation).toBe('registered_owner');
  });

  it('HARD FAILS with payee_mismatch when 402 payTo differs from agentWallet (even if it equals owner) or owner', async () => {
    const readPublicDocument = await makeDocReader({
      active: true,
      services: [{ name: 'x402', endpoint: targetUrl }],
    });

    // When agentWallet is set, paying owner instead of agentWallet MUST hard-fail payee_mismatch.
    const clientWithWallet = makeMockRpcClient({ owner: ownerAddr, agentWallet: payTo });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo: ownerAddr,
      client: clientWithWallet,
      readPublicDocument,
    })).rejects.toMatchObject({
      code: 'payee_mismatch',
      expectedPayee: payTo,
      actualPayTo: ownerAddr,
    });

    // When agentWallet is unset, paying attacker instead of owner MUST hard-fail payee_mismatch.
    const attacker = '0x9999999999999999999999999999999999999999';
    const clientOwnerOnly = makeMockRpcClient({ owner: ownerAddr, agentWallet: `0x${'0'.repeat(40)}` });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo: attacker,
      client: clientOwnerOnly,
      readPublicDocument,
    })).rejects.toMatchObject({
      code: 'payee_mismatch',
      expectedPayee: ownerAddr,
      actualPayTo: attacker,
    });
  });

  it('fails closed on block reorg, > 32 KiB tokenURI JSON, depth > 4, active:false, URL mismatch, or bad contentHash', async () => {
    const goodDoc = await makeDocReader({
      active: true,
      services: [{ name: 'x402', endpoint: targetUrl }],
    });

    // Single-block hash reorg between first and final getBlock.
    const reorgClient = makeMockRpcClient({
      blockHash: `0x${'11'.repeat(32)}`,
      finalBlockHash: `0x${'22'.repeat(32)}`,
    });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client: reorgClient,
      readPublicDocument: goodDoc,
    })).rejects.toMatchObject({ code: 'selection_unavailable' });

    const client = makeMockRpcClient();

    // > 32 KiB tokenURI JSON.
    const oversizedDoc = await makeDocReader({
      active: true,
      pad: 'x'.repeat(33 * 1024),
      services: [{ name: 'x402', endpoint: targetUrl }],
    });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client,
      readPublicDocument: oversizedDoc,
    })).rejects.toMatchObject({ code: 'unsupported' });

    // Depth > 4 (5 containers: root=1 -> a=2 -> b=3 -> c=4 -> d=5).
    const tooDeepDoc = await makeDocReader({
      active: true,
      services: [{ name: 'x402', endpoint: targetUrl }],
      a: { b: { c: { d: { e: 1 } } } },
    });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client,
      readPublicDocument: tooDeepDoc,
    })).rejects.toMatchObject({ code: 'unsupported' });

    // active: false -> stale.
    const inactiveDoc = await makeDocReader({
      active: false,
      services: [{ name: 'x402', endpoint: targetUrl }],
    });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client,
      readPublicDocument: inactiveDoc,
    })).rejects.toMatchObject({ code: 'stale' });

    // Endpoint URL not registered in tokenURI -> stale.
    const differentUrlDoc = await makeDocReader({
      active: true,
      services: [{ name: 'x402', endpoint: 'https://api.vendor.example/other' }],
    });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client,
      readPublicDocument: differentUrlDoc,
    })).rejects.toMatchObject({ code: 'stale' });

    // Disallowed non-HTTP transport -> unsupported.
    const mcpTransportDoc = await makeDocReader({
      active: true,
      services: [{ name: 'mcp', endpoint: targetUrl }],
    });
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client,
      readPublicDocument: mcpTransportDoc,
    })).rejects.toMatchObject({ code: 'unsupported' });

    // Tampered contentHash -> selection_unavailable.
    const badHashDoc = await makeDocReader(
      { active: true, services: [{ name: 'x402', endpoint: targetUrl }] },
      { contentHash: '0'.repeat(64) },
    );
    await expect(verifyCatalogServicePayee({
      agentDocId,
      serviceUrl: targetUrl,
      payTo,
      client,
      readPublicDocument: badHashDoc,
    })).rejects.toMatchObject({ code: 'selection_unavailable' });
  });
});
