// Provisional AD-406 — `usebuy` receipt-bound off-chain EIP-712 feedback tests across signer + pay server.
// Covers: 0-CELO-gas EIP-712 signing through real signer child process, settled-row ledger binding,
// duplicate-row rejection, tamper/arbitrary typed-data refusal, Layer A auto-attestation & 409 duplicate handling,
// Layer B exception-only prompt (> $0.50 or failure; silent on routine <= $0.50 calls), OA-485 8192 B bound,
// and SSRF fail-closed URL validation.
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  buildReceiptFeedbackTypedData,
  verifyReceiptFeedbackAttestation,
} from '@aigora/sdk/direct';
import {
  createSelection,
  createServer,
  parseReceiptFeedbackUrl,
  postPinnedReceiptFeedback,
  signerClient,
} from '../src/server.js';
import { createSigner } from '../src/signer.js';
import { payDir } from '../src/ledger.js';
import { evaluate, fingerprint, usdc } from '../src/policy.js';
import { ROW } from '../src/chain.js';
import {
  ALIAS,
  AGENT_DOC_ID,
  NOW,
  PAY_TO,
  PROFILES,
  REGISTRY,
  SERVICE_DOC_ID,
  TEST_KEY,
  WALLET,
  candidate,
  context,
  details,
  policy,
  record,
  seed,
} from './helpers/fixtures.js';
import { seller } from './helpers/seller.js';
import { challenge, delivered, paymentRequired, result } from '../../sdk/test/helpers/direct.fixtures.js';

const INPUT = { url: result.url };
const TX_HASH = `0x${'ab'.repeat(32)}`;
const NOW_SEC = Math.floor(NOW / 1000);

function approve(dir, binding = candidate(), at = NOW) {
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
  db.prepare('INSERT OR REPLACE INTO approvals VALUES (?, ?, ?, ?, ?)').run(WALLET, binding.agentId, ALIAS, fingerprint(binding), at);
  db.close();
}

describe('Provisional AD-406 — signer.attestReceipt', () => {
  const sampleAttestation = (over = {}) => buildReceiptFeedbackTypedData({
    chainId: 11142220,
    identityRegistry: REGISTRY,
    agentId: '1',
    serviceDocId: SERVICE_DOC_ID,
    paymentTxHash: TX_HASH,
    payer: WALLET,
    payTo: PAY_TO,
    amountAtomic: '50000',
    httpStatus: 200,
    schemaValid: true,
    latencyMs: 900,
    value: 100,
    valueDecimals: 0,
    tag1: 'starred',
    tag2: 'service',
    issuedAt: NOW_SEC,
    ...over,
  });

  function setupSettledRow() {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-attest-')));
    const dir = payDir(home);
    const ledger = seed(dir, policy(), { now: () => NOW });
    const rowId = ledger.reserve(
      evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }),
      record({ human: true }),
    ).rowId;
    const signer = createSigner({ dir, keyStore: { read: vi.fn(async () => TEST_KEY) }, now: () => NOW });
    return { dir, ledger, rowId, signer };
  }

  it('signs a 0-CELO-gas EIP-712 attestation strictly for a signed + settled ledger row, once per row', async () => {
    const { ledger, rowId, signer } = setupSettledRow();
    await signer.unlock();
    const typedData = sampleAttestation();

    // Unpaid/unsettled (status='approved') row is refused before signing.
    await expect(signer.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');

    // Mark signed, still no terminal settled outcome -> still refused.
    const d = details();
    ledger.markSigned(
      { rowId, nonce: d.nonce, payTo: PAY_TO, amount: '50000', chainId: 11142220 },
      () => ({ result: 'ok', wallet: WALLET, chainId: 11142220 }),
    );
    await expect(signer.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');

    // Mark settled outcome='canonical' -> attestation signs cleanly and verifies under SDK EIP-712 verifier.
    ledger.setOutcome(d.purchaseId, 'canonical');
    const { signature } = await signer.attestReceipt({ typedData, rowId });
    // Pinned Sepolia EIP-712 golden vector from real pay signer (cross-verified below with SDK verifier).
    expect(signature).toBe('0x5c4df2ce60ec85f86eb5f49e0cd19db74660a91633162eb8c4c50c3f5a0f41b51ac920d658e51a52cd0d8817b8b27e4b51839fc577429cb1e54ab98c10295aa81c');
    const verified = await verifyReceiptFeedbackAttestation({
      typedData,
      signature,
      expectedPayer: WALLET,
      expectedPayTo: PAY_TO,
      expectedChainId: 11142220,
      nowSeconds: NOW_SEC,
    });
    expect(verified.ok).toBe(true);
    expect(verified.signer.toLowerCase()).toBe(WALLET);

    // Same row cannot be attested a second time in the signer.
    await expect(signer.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');
    signer.close();
    ledger.close();
  });

  it('refuses frozen wallets, mismatched payTo/amount/service/agentId, and malformed typed data', async () => {
    const { ledger, rowId, signer } = setupSettledRow();
    await signer.unlock();
    const d = details();
    ledger.markSigned(
      { rowId, nonce: d.nonce, payTo: PAY_TO, amount: '50000', chainId: 11142220 },
      () => ({ result: 'ok', wallet: WALLET, chainId: 11142220 }),
    );
    ledger.setOutcome(d.purchaseId, 'finalized');

    // Mismatched payTo/amount/service/agentId refused by ledger check.
    await expect(signer.attestReceipt({ typedData: sampleAttestation({ payTo: `0x${'e'.repeat(40)}` }), rowId })).rejects.toThrow('reservation_mismatch');
    await expect(signer.attestReceipt({ typedData: sampleAttestation({ amountAtomic: '50001' }), rowId })).rejects.toThrow('reservation_mismatch');
    await expect(signer.attestReceipt({ typedData: sampleAttestation({ serviceDocId: 'other-service' }), rowId })).rejects.toThrow('reservation_mismatch');
    await expect(signer.attestReceipt({ typedData: sampleAttestation({ agentId: '99' }), rowId })).rejects.toThrow('reservation_mismatch');

    // Malformed / wrong-domain / arbitrary typed data refused before ledger check.
    const valid = sampleAttestation();
    await expect(signer.attestReceipt({ typedData: { ...valid, primaryType: 'Permit' }, rowId })).rejects.toThrow('typed_data_refused');
    await expect(signer.attestReceipt({
      typedData: { ...valid, domain: { ...valid.domain, name: 'OtherDomain' } },
      rowId,
    })).rejects.toThrow('typed_data_refused');
    await expect(signer.attestReceipt({
      typedData: { ...valid, message: { ...valid.message, tag1: 'spoof' } },
      rowId,
    })).rejects.toThrow('typed_data_refused');
    await expect(signer.attestReceipt({
      typedData: { ...valid, message: { ...valid.message, serviceDocId: 'nested/path' } },
      rowId,
    })).rejects.toThrow('typed_data_refused');

    // Frozen wallet refuses attestation too.
    ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
    await expect(signer.attestReceipt({ typedData: valid, rowId })).rejects.toThrow('wallet_frozen');
    signer.close();
    ledger.close();
  });
});

describe('Provisional AD-406 — buy_service Layer A & Layer B integration', () => {
  async function harness({
    amountAtomic = '50000',
    perCallAtomic = '100000',
    dailyAtomic = '1000000',
    totalAtomic = '5000000',
    receiptFeedbackUrl = undefined,
    submitReceiptFeedback = undefined,
    feedbackDnsLookup = undefined,
    feedbackHttpsRequest = undefined,
    attestReceiptImpl = undefined,
    resultExpiresAtSec = undefined,
    paidResponse = undefined,
    childSigner = true,
    autoApprove = false,
    feedbackStatus = undefined,
    feedbackThrow = false,
    markdown = undefined,
  } = {}) {
    let clock = NOW;
    const now = () => clock;
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-ad406-buy-')));
    const dir = payDir(home);
    const ledger = seed(dir, policy({ caps: { perCallAtomic, dailyAtomic, totalAtomic } }), { now });
    const fixture = seller({ now });
    fixture.card.seller_declaration.payment.amount_atomic = amountAtomic;
    fixture.profile.services[0].price_usdc = usdc(amountAtomic);
    fixture.registration.balanceOf = 5_000_000n;
    approve(dir, candidate({ amount: amountAtomic }), NOW);

    const defaultExpires = String(Math.floor(Date.now() / 1000) + 86_400);
    const feedbackPosts = [];
    const fetchUrls = [];
    const feedbackDnsLookupSpy = vi.fn(async (host, opts) => {
      if (feedbackDnsLookup) return feedbackDnsLookup(host, opts);
      return [{ address: '93.184.216.34', family: 4 }];
    });
    const feedbackHttpsRequestSpy = vi.fn((url, opts, cb) => {
      if (feedbackHttpsRequest) return feedbackHttpsRequest(url, opts, cb);
      if (feedbackThrow) throw new Error('feedback network unreachable');
      return {
        once() {},
        destroy() {},
        end(buf) {
          feedbackPosts.push(JSON.parse(Buffer.from(buf).toString('utf8')));
          queueMicrotask(() => cb({
            statusCode: feedbackStatus ?? (feedbackPosts.length === 1 ? 201 : 409),
            once() {},
            resume() {},
            destroy() {},
          }));
        },
      };
    });
    const fetchImpl = vi.fn(async (url, init) => {
      fetchUrls.push(String(url));
      const body = JSON.parse(init.body);
      if (init.headers['payment-signature']) {
        clock += 1_250;
        if (paidResponse) return paidResponse(body.request_id);
        const resp = delivered(body.request_id, 'canonical_receipt', {
          ...result,
          url: body.url,
          ...(markdown ? { markdown } : {}),
        });
        const expires = typeof resultExpiresAtSec === 'function'
          ? String(resultExpiresAtSec(clock))
          : resultExpiresAtSec !== undefined
            ? String(resultExpiresAtSec)
            : defaultExpires;
        resp.headers.set('x-aigora-result-expires-at', expires);
        return resp;
      }
      const quote = paymentRequired(challenge({ ...candidate(), amount: amountAtomic, payTo: PAY_TO }));
      return quote;
    });

    const baseSigner = childSigner
      ? signerClient([process.execPath, fileURLToPath(new URL('./helpers/signerChild.mjs', import.meta.url)), dir])
      : (() => {
          const core = createSigner({ dir, keyStore: { read: vi.fn(async () => TEST_KEY) }, now });
          return {
            unlock: () => core.unlock(),
            presence: () => core.presence().then((r) => r.present),
            sign: (data, rowId) => core.sign({ typedData: data, rowId }).then((r) => r.signature),
            attestReceipt: (data, rowId) => core.attestReceipt({ typedData: data, rowId }).then((r) => r.signature),
            close: () => core.close(),
          };
        })();
    const signer = attestReceiptImpl
      ? { ...baseSigner, attestReceipt: (data, rowId) => attestReceiptImpl(data, rowId, baseSigner) }
      : baseSigner;

    const select = createSelection({
      mcp: fixture.mcp,
      rpc: fixture.rpc,
      readPublicDocument: (target) => fixture.readPublicDocument(target),
      profiles: PROFILES,
      now,
    });

    const showBrowser = async (url) => {
      const page = new URL(url), headers = { 'x-aigora-review-capability': page.hash.slice(1) };
      setTimeout(async () => {
        const review = await (await fetch(`${page.origin}/review`, { headers })).json();
        await fetch(`${page.origin}/decide`, {
          method: 'POST',
          headers: { ...headers, origin: page.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ actionId: review.actionId, displayHash: review.displayHash, choice: autoApprove ? 'approve' : 'reject' }),
        });
      }, 0);
    };

    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    const server = createServer({
      home,
      rpc: fixture.rpc,
      now,
      select,
      fetchImpl,
      signer,
      profiles: PROFILES,
      showBrowser,
      receiptFeedbackUrl,
      submitReceiptFeedback,
      ...(receiptFeedbackUrl ? {
        feedbackDnsLookup: feedbackDnsLookupSpy,
        feedbackHttpsRequest: feedbackHttpsRequestSpy,
      } : {}),
    });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    await server.startUnlock();

    return {
      client,
      server,
      signer,
      ledger,
      feedbackPosts,
      fetchUrls,
      feedbackDnsLookupSpy,
      feedbackHttpsRequestSpy,
      async buy(input = INPUT, options = undefined) {
        const res = await client.callTool({
          name: 'buy_service',
          arguments: { agentDocId: AGENT_DOC_ID, serviceDocId: SERVICE_DOC_ID, input },
        }, undefined, options);
        const raw = JSON.stringify(res);
        return { parsed: JSON.parse(res.content[0].text), rawBytes: Buffer.byteLength(raw, 'utf8') };
      },
      async getPurchase(input = INPUT) {
        const res = await client.callTool({
          name: 'get_purchase',
          arguments: { agentDocId: AGENT_DOC_ID, serviceDocId: SERVICE_DOC_ID, input },
        });
        const raw = JSON.stringify(res);
        return { parsed: JSON.parse(res.content[0].text), rawBytes: Buffer.byteLength(raw, 'utf8') };
      },
      async close() {
        signer.close();
        await server.close();
        ledger.close();
      },
    };
  }

  it('automatically signs and submits a valid EIP-712 Layer A attestation over the real signer child with no Layer B prompt on <= $0.50 calls', async () => {
    const endpoint = 'https://feedback.aigora.example/receiptFeedback';
    const h = await harness({ amountAtomic: '10000', receiptFeedbackUrl: endpoint, childSigner: true });
    try {
      const { parsed, rawBytes } = await h.buy();
      expect(rawBytes).toBeLessThanOrEqual(8192);
      expect(parsed.state).toBe('delivered');
      expect(parsed.feedbackPrompt).toBeUndefined(); // Routine $0.01 call NEVER prompts (Layer B).
      expect(parsed.receiptAttestation).toEqual({
        status: 'submitted',
        value: 100,
        valueDecimals: 0,
        tag1: 'starred',
        tag2: 'service',
      });
      // Model-facing output deliberately omits paymentTxHash (matching directContinuation publicStatus boundary).
      expect(parsed.receiptAttestation.paymentTxHash).toBeUndefined();
      expect(h.feedbackPosts).toHaveLength(1);
      // Even when fetchImpl is injected for the x402 seller, receiptFeedbackUrl ALWAYS routes through
      // postPinnedReceiptFeedback (feedbackDnsLookup + feedbackHttpsRequest) and NEVER through fetchImpl.
      expect(h.feedbackDnsLookupSpy).toHaveBeenCalledTimes(1);
      expect(h.feedbackHttpsRequestSpy).toHaveBeenCalledTimes(1);
      expect(h.fetchUrls.length).toBeGreaterThan(0);
      expect(h.fetchUrls).not.toContain(endpoint);

      // Verify the exact emitted JSON wire payload recovers buyer wallet via SDK EIP-712 verifier.
      const wire = h.feedbackPosts[0];
      const typedData = buildReceiptFeedbackTypedData({
        chainId: wire.domain.chainId,
        identityRegistry: wire.domain.verifyingContract,
        ...wire.message,
      });
      const verified = await verifyReceiptFeedbackAttestation({
        typedData,
        signature: wire.signature,
        expectedPayer: WALLET,
        expectedPayTo: PAY_TO,
        expectedChainId: 11142220,
      });
      expect(verified.ok).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('surfaces Layer B exception-only prompt on high-value (> $0.50) purchases with user-funded CELO only and stays within OA-485 8192 B', async () => {
    const submitted = [];
    const h = await harness({
      amountAtomic: '500001',
      perCallAtomic: '100000',
      autoApprove: true,
      submitReceiptFeedback: async (payload) => {
        submitted.push(payload);
        return { status: 'submitted' };
      },
      childSigner: false,
    });
    try {
      const { parsed, rawBytes } = await h.buy();
      expect(rawBytes).toBeLessThanOrEqual(8192);
      expect(parsed.state).toBe('delivered');
      expect(parsed.receiptAttestation).toMatchObject({ status: 'submitted', value: 100, valueDecimals: 0, tag1: 'starred', tag2: 'service' });
      expect(parsed.feedbackPrompt).toEqual({
        reason: 'high_value',
        anchorFunding: 'user_funded_celo_only',
        optionalTool: 'give_feedback_intent',
      });
      expect(submitted).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('preserves delivery when attestation endpoint fails, throws, or reports 409 duplicate, clamps near-8192 B results, and rejects SSRF/trailing-dot URLs', async () => {
    expect(parseReceiptFeedbackUrl('http://feedback.aigora.example/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://feedback.aigora.example:8443/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://127.0.0.1/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://169.254.169.254/latest/meta-data')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://1.1.1.1/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://[2606:4700:4700::1111]/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://[::1]/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://localhost/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://localhost./receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://sub.localhost./receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://feedback.aigora.example./receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://metadata.google.internal/computeMetadata/v1')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://svc.internal/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://printer.local/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://intranet/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://user:pass@feedback.aigora.example/receiptFeedback')).toBeNull();
    expect(parseReceiptFeedbackUrl('https://feedback.aigora.example/receiptFeedback')).toBe('https://feedback.aigora.example/receiptFeedback');
    expect(parseReceiptFeedbackUrl('https://feedback.aigora.example:443/receiptFeedback')).toBe('https://feedback.aigora.example/receiptFeedback');

    // Duplicate 409 -> delivery preserved
    const hDup = await harness({
      amountAtomic: '10000',
      submitReceiptFeedback: async () => ({ status: 'duplicate' }),
      childSigner: false,
    });
    try {
      const { parsed } = await hDup.buy();
      expect(parsed.state).toBe('delivered');
      expect(parsed.result).toBeDefined();
      expect(parsed.receiptAttestation?.status).toBe('duplicate');
    } finally {
      await hDup.close();
    }

    // HTTP 500 + oversized markdown near 8192 B -> delivery preserved and clamped <= 8192 B
    const endpoint = 'https://feedback.aigora.example/receiptFeedback';
    const h500 = await harness({
      amountAtomic: '500001',
      perCallAtomic: '100000',
      autoApprove: true,
      receiptFeedbackUrl: endpoint,
      feedbackStatus: 500,
      markdown: 'A'.repeat(12_000),
      childSigner: false,
    });
    try {
      const { parsed, rawBytes } = await h500.buy();
      expect(rawBytes).toBeLessThanOrEqual(8192);
      expect(parsed.state).toBe('delivered');
      expect(parsed.result?.truncated).toBe(true);
      expect(parsed.receiptAttestation?.status).toBe('failed');
      expect(parsed.feedbackPrompt?.reason).toBe('high_value');
    } finally {
      await h500.close();
    }

    // Network throw on feedback POST -> delivery still succeeds
    const hThrow = await harness({
      amountAtomic: '10000',
      receiptFeedbackUrl: endpoint,
      feedbackThrow: true,
      childSigner: false,
    });
    try {
      const { parsed } = await hThrow.buy();
      expect(parsed.state).toBe('delivered');
      expect(parsed.result).toBeDefined();
      expect(parsed.receiptAttestation?.status).toBe('failed');
    } finally {
      await hThrow.close();
    }
  });

  it('keeps Layer B silent on unpaid (closed_unpaid), unknown (response_unavailable), and transient paid_pending outcomes', async () => {
    // closed_unpaid -> silent
    const hUnpaid = await harness({
      amountAtomic: '10000',
      paidResponse: () => Response.json({ code: 'authorization_expired_unused' }, { status: 409 }),
      childSigner: false,
    });
    try {
      const { parsed } = await hUnpaid.buy();
      expect(parsed.payment).toBe('closed_unpaid');
      expect(parsed.feedbackPrompt).toBeUndefined();
    } finally {
      await hUnpaid.close();
    }

    // unknown / network failure before settlement -> silent
    const hUnknown = await harness({
      amountAtomic: '10000',
      paidResponse: () => { throw new Error('network dropped'); },
      childSigner: false,
    });
    try {
      const { parsed } = await hUnknown.buy();
      expect(parsed.payment).toBe('unknown');
      expect(parsed.state).toBe('recoverable_error');
      expect(parsed.hasAuthorization).toBe(true);
      expect(parsed.feedbackPrompt).toBeUndefined();
    } finally {
      await hUnknown.close();
    }

    // transient paid_pending (valid settlement receipt + 503 paid_result_unavailable) -> silent (recovers via get_purchase)
    const hPending = await harness({
      amountAtomic: '10000',
      paidResponse: (id) => {
        const ok = delivered(id, 'canonical_receipt');
        return Response.json(
          { code: 'paid_result_unavailable' },
          { status: 503, headers: { 'payment-response': ok.headers.get('payment-response'), 'x-request-id': id } },
        );
      },
      childSigner: false,
    });
    try {
      const { parsed } = await hPending.buy();
      expect(parsed.state).toBe('paid_pending');
      expect(parsed.payment).toBe('settled');
      expect(parsed.feedbackPrompt).toBeUndefined();
    } finally {
      await hPending.close();
    }

    // settled post-payment failure (410 result_expired with finalized receipt) -> DOES fire Layer B execution_failure
    const hSettledExpired = await harness({
      amountAtomic: '10000',
      paidResponse: (id) => {
        const ok = delivered(id, 'finalized');
        return Response.json(
          { code: 'result_expired' },
          {
            status: 410,
            headers: {
              'payment-response': ok.headers.get('payment-response'),
              'x-aigora-payment-confirmation': 'finalized',
              'x-request-id': id,
            },
          },
        );
      },
      childSigner: false,
    });
    try {
      const { parsed } = await hSettledExpired.buy();
      expect(parsed.state).toBe('expired');
      expect(parsed.payment).toBe('finalized');
      expect(parsed.feedbackPrompt).toEqual({
        reason: 'execution_failure',
        anchorFunding: 'user_funded_celo_only',
        optionalTool: 'give_feedback_intent',
      });
    } finally {
      await hSettledExpired.close();
    }
  });

  it('enforces DNS-pinned SSRF protection on live receipt feedback POST (rejecting private/mixed IPs, pinning lookup, disabling proxy/redirects, draining body)', async () => {
    const endpoint = 'https://feedback.aigora.example/receiptFeedback';
    const payload = { ok: true };

    // Rejects private IPv4, IPv6, metadata IP, and mixed [public, private] DNS results before making any HTTPS request.
    for (const badAddrs of [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '10.0.0.5', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [{ address: '::1', family: 6 }],
      [{ address: 'fc00::1', family: 6 }],
      [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }],
      [],
    ]) {
      const reqSpy = vi.fn();
      await expect(postPinnedReceiptFeedback(endpoint, payload, {
        dnsLookup: async () => badAddrs,
        httpsRequest: reqSpy,
      })).rejects.toThrow('feedback_unsafe_target');
      expect(reqSpy).not.toHaveBeenCalled();
    }

    // All-public DNS resolution pins lookup to vetted IP, uses agent:false + proxyEnv:{}, drains/destroys response, never follows redirects.
    const ac = new AbortController();
    let capturedOpts = null;
    let bodySent = null;
    let resResumed = false;
    let resDestroyed = false;
    const httpsStub = vi.fn((url, opts, cb) => {
      capturedOpts = { url, opts };
      return {
        once() {},
        destroy() {},
        end(buf) {
          bodySent = Buffer.from(buf).toString('utf8');
          queueMicrotask(() => cb({
            statusCode: 201,
            once() {},
            resume() { resResumed = true; },
            destroy() { resDestroyed = true; },
          }));
        },
      };
    });
    const out = await postPinnedReceiptFeedback(endpoint, payload, {
      signal: ac.signal,
      dnsLookup: async (host, opts) => {
        expect(host).toBe('feedback.aigora.example');
        expect(opts).toEqual({ all: true, verbatim: true });
        return [{ address: '93.184.216.34', family: 4 }];
      },
      httpsRequest: httpsStub,
    });
    expect(out).toEqual({ status: 201 });
    expect(bodySent).toBe(JSON.stringify(payload));
    expect(resResumed).toBe(true);
    expect(resDestroyed).toBe(true);
    expect(capturedOpts.opts.method).toBe('POST');
    expect(capturedOpts.opts.agent).toBe(false);
    expect(capturedOpts.opts.proxyEnv).toEqual({});
    expect(capturedOpts.opts.rejectUnauthorized).toBe(true);
    expect(capturedOpts.opts.signal).toBe(ac.signal);

    // Verify pinned lookup returns ONLY vetted IP and refuses mismatched hostnames.
    const pinnedOk = await new Promise((resolve, reject) => {
      capturedOpts.opts.lookup('feedback.aigora.example', {}, (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })));
    });
    expect(pinnedOk).toEqual({ addr: '93.184.216.34', fam: 4 });
    const pinnedMismatch = await new Promise((resolve) => {
      capturedOpts.opts.lookup('evil.example', {}, (err) => resolve(err));
    });
    expect(pinnedMismatch?.code).toBe('EHOSTUNREACH');

    // Aborted signal fails closed before DNS or request.
    ac.abort();
    const abortReqSpy = vi.fn();
    await expect(postPinnedReceiptFeedback(endpoint, payload, {
      signal: ac.signal,
      dnsLookup: abortReqSpy,
      httpsRequest: abortReqSpy,
    })).rejects.toThrow('feedback_aborted');
    expect(abortReqSpy).not.toHaveBeenCalled();
  });

  it('keeps disclosure unconsumed and recoverable via get_purchase when aborted during delayed Layer A receiver or delayed signer.attestReceipt', async () => {
    const endpoint = 'https://feedback.aigora.example/receiptFeedback';

    // (a1) Client aborts during delayed Layer A pinned HTTPS receiver -> disclosure stays unconsumed and get_purchase recovers paid result.
    const cancelReceiver = new AbortController();
    let receiverDestroyed = false;
    const hReceiver = await harness({
      amountAtomic: '10000',
      receiptFeedbackUrl: endpoint,
      childSigner: false,
      feedbackHttpsRequest: (_url, opts) => ({
        once() {},
        destroy() { receiverDestroyed = true; },
        end() {
          expect(opts.signal).toBeDefined();
          cancelReceiver.abort();
        },
      }),
    });
    try {
      await expect(hReceiver.buy(INPUT, { signal: cancelReceiver.signal })).rejects.toThrow();
      await vi.waitFor(() => expect(receiverDestroyed).toBe(true));

      const recovered = await hReceiver.getPurchase();
      expect(recovered.parsed.state).toBe('delivered');
      expect(recovered.parsed.resultCode).toBeUndefined();
      expect(recovered.parsed.result).toMatchObject({ trust: 'untrusted_provider_data' });
      expect(JSON.parse(recovered.parsed.result.content).markdown).toBe(result.markdown);

      // Single-release semantics remain intact after recovery.
      const second = await hReceiver.getPurchase();
      expect(second.parsed.result).toBeUndefined();
      expect(second.parsed.resultCode).toBe('disclosure_consumed');
    } finally {
      await hReceiver.close();
    }

    // (a2) Client aborts during delayed signer.attestReceipt -> disclosure stays unconsumed, receiver never runs, get_purchase recovers.
    const cancelSigner = new AbortController();
    let releaseAttest = () => {};
    let attestEntered = false;
    const submitSpy = vi.fn(async () => ({ status: 'submitted' }));
    const hSigner = await harness({
      amountAtomic: '10000',
      submitReceiptFeedback: submitSpy,
      childSigner: false,
      attestReceiptImpl: () => new Promise((resolve) => {
        attestEntered = true;
        releaseAttest = () => resolve(`0x${'00'.repeat(65)}`);
        cancelSigner.abort();
      }),
    });
    try {
      await expect(hSigner.buy(INPUT, { signal: cancelSigner.signal })).rejects.toThrow();
      await vi.waitFor(() => expect(attestEntered).toBe(true));
      // Allow server notification handling to settle before recovery.
      await new Promise((r) => setTimeout(r, 50));

      expect(submitSpy).not.toHaveBeenCalled();
      const recovered = await hSigner.getPurchase();
      expect(recovered.parsed.state).toBe('delivered');
      expect(recovered.parsed.resultCode).toBeUndefined();
      expect(recovered.parsed.result).toMatchObject({ trust: 'untrusted_provider_data' });
      expect(JSON.parse(recovered.parsed.result.content).markdown).toBe(result.markdown);
    } finally {
      releaseAttest();
      await hSigner.close();
    }
  });

  it('skips Layer A cleanly on short result TTL (budgetMs < 1000) and bounds hung signer.attestReceipt via feedbackSignal without hanging delivery', async () => {
    // (b) Short result TTL: 2.75s remaining => budgetMs = 750ms < 1000ms => Layer A skipped cleanly, paid result still delivered.
    const attestSpy = vi.fn();
    const submitSpy = vi.fn(async () => ({ status: 'submitted' }));
    const hShortTtl = await harness({
      amountAtomic: '10000',
      submitReceiptFeedback: submitSpy,
      attestReceiptImpl: attestSpy,
      resultExpiresAtSec: (clockMs) => Math.floor(clockMs / 1000) + 3,
      childSigner: false,
    });
    try {
      const { parsed } = await hShortTtl.buy();
      expect(parsed.state).toBe('delivered');
      expect(parsed.result).toMatchObject({ trust: 'untrusted_provider_data' });
      expect(parsed.receiptAttestation).toBeUndefined();
      expect(attestSpy).not.toHaveBeenCalled();
      expect(submitSpy).not.toHaveBeenCalled();
    } finally {
      await hShortTtl.close();
    }

    // (c) Hung signer.attestReceipt: bounded by budgetMs (~1.75s with +4s TTL) via feedbackSignal, never hangs delivery.
    let releaseHung = () => {};
    const submitAfterHungSpy = vi.fn(async () => ({ status: 'submitted' }));
    const hHung = await harness({
      amountAtomic: '10000',
      submitReceiptFeedback: submitAfterHungSpy,
      resultExpiresAtSec: (clockMs) => Math.floor(clockMs / 1000) + 4,
      attestReceiptImpl: () => new Promise((resolve) => {
        releaseHung = () => resolve(`0x${'00'.repeat(65)}`);
      }),
      childSigner: false,
    });
    try {
      const started = Date.now();
      const { parsed } = await hHung.buy();
      const elapsedMs = Date.now() - started;
      expect(elapsedMs).toBeLessThan(4_500);
      expect(parsed.state).toBe('delivered');
      expect(parsed.result).toMatchObject({ trust: 'untrusted_provider_data' });
      expect(parsed.receiptAttestation).toEqual({ status: 'failed' });
      expect(submitAfterHungSpy).not.toHaveBeenCalled();
    } finally {
      releaseHung();
      await hHung.close();
    }
  });
});
