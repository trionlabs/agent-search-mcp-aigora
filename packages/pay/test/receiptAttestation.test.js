// Provisional AD-406 — `usebuy` receipt-bound off-chain EIP-712 feedback tests across signer + pay server.
// Covers: 0-CELO-gas EIP-712 signing through real signer child process, settled-row ledger binding,
// duplicate-row rejection, tamper/arbitrary typed-data refusal, Layer A auto-attestation & 409 duplicate handling,
// Layer B exception-only prompt (> $0.50 or failure; silent on routine <= $0.50 calls), OA-485 8192 B bound,
// and SSRF fail-closed URL validation.
import https from 'node:https';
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
import { createServer } from '../src/server.js';
import { RESPONSE_LIMIT } from '../src/payHost.js';
import { createSelection } from '../src/selection.js';
import {
  buildSuggestedX402CycleId,
  parseReceiptFeedbackUrl,
  postPinnedReceiptFeedback,
} from '../src/receiptFeedbackClient.js';
import { signerClient } from '../src/signerClient.js';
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

  it('signs a 0-CELO-gas EIP-712 attestation strictly for a signed + settled ledger row with exact payment_tx_hash, durably once even across signer restart', async () => {
    const { dir, ledger, rowId, signer } = setupSettledRow();
    await signer.unlock();
    const typedData = sampleAttestation();

    // Unpaid/unsettled (status='approved') row is refused before signing.
    await expect(signer.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');

    // Mark signed, still no terminal settled outcome -> still refused.
    const d = details();
    ledger.markSigned(
      { rowId, nonce: d.nonce, payTo: PAY_TO, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: d.validBefore },
      () => ({ result: 'ok', wallet: WALLET, chainId: 11142220 }),
    );
    await expect(signer.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');

    // Settled outcome WITHOUT recorded payment_tx_hash -> refused fail-closed.
    ledger.setOutcome(d.purchaseId, 'canonical');
    await expect(signer.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');

    // Record settled payment_tx_hash -> mismatched/forged paymentTxHash still refused!
    ledger.setOutcome(d.purchaseId, 'canonical', TX_HASH);
    await expect(signer.attestReceipt({ typedData: sampleAttestation({ paymentTxHash: `0x${'cd'.repeat(32)}` }), rowId }))
      .rejects.toThrow('reservation_mismatch');

    // Exact matching paymentTxHash signs cleanly and verifies under SDK EIP-712 verifier.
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

    // Same row cannot be attested a second time in the same signer process...
    await expect(signer.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');
    signer.close();

    // ...AND cannot be replayed after a signer process restart (durable attested_at in SQLite)!
    const restartedSigner = createSigner({ dir, keyStore: { read: vi.fn(async () => TEST_KEY) }, now: () => NOW });
    await restartedSigner.unlock();
    await expect(restartedSigner.attestReceipt({ typedData, rowId })).rejects.toThrow('reservation_mismatch');
    restartedSigner.close();
    ledger.close();
  });

  it('refuses frozen wallets, mismatched payTo/amount/service/agentId/txHash, and malformed typed data', async () => {
    const { ledger, rowId, signer } = setupSettledRow();
    await signer.unlock();
    const d = details();
    ledger.markSigned(
      { rowId, nonce: d.nonce, payTo: PAY_TO, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: d.validBefore },
      () => ({ result: 'ok', wallet: WALLET, chainId: 11142220 }),
    );
    ledger.setOutcome(d.purchaseId, 'finalized', TX_HASH);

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
    getResponse = undefined,
    childSigner = true,
    autoApprove = false,
    feedbackStatus = undefined,
    feedbackThrow = false,
    feedbackStall = false,
    signerStallAttest = false,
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

    const defaultExpires = String(Math.floor(NOW / 1000) + 86_400);
    const feedbackPosts = [];
    const fetchUrls = [];
    const feedbackDnsLookupSpy = vi.fn(async (host, opts) => {
      if (feedbackDnsLookup) return feedbackDnsLookup(host, opts);
      return [{ address: '93.184.216.34', family: 4 }];
    });
    let stalledHttpsDestroyed = false;
    const feedbackHttpsRequestSpy = vi.fn((url, opts, cb) => {
      if (feedbackHttpsRequest) return feedbackHttpsRequest(url, opts, cb);
      if (feedbackThrow) throw new Error('feedback network unreachable');
      if (feedbackStall) {
        return {
          once() {},
          destroy() { stalledHttpsDestroyed = true; },
          end() {},
        };
      }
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
      if (init.method === 'GET') {
        const id = new URL(url).pathname.split('/').pop();
        if (getResponse) return getResponse(id);
        const resp = delivered(id, 'canonical_receipt', {
          ...result,
          url: INPUT.url,
          ...(markdown ? { markdown } : {}),
        });
        resp.headers.set('x-aigora-result-expires-at', defaultExpires);
        return resp;
      }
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
      : signerStallAttest
        ? { ...baseSigner, attestReceipt: () => new Promise(() => {}) }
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

    return {
      dir,
      client,
      server,
      signer,
      ledger,
      feedbackPosts,
      fetchUrls,
      feedbackDnsLookupSpy,
      feedbackHttpsRequestSpy,
      isStalledHttpsDestroyed: () => stalledHttpsDestroyed,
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
      expect(rawBytes).toBeLessThanOrEqual(RESPONSE_LIMIT);
      expect(parsed.state).toBe('delivered');
      expect(parsed.feedbackPrompt).toBeUndefined(); // Routine $0.01 call NEVER prompts (Layer B).
      expect(parsed.receiptAttestation).toEqual({
        status: 'queued',
        value: 100,
        valueDecimals: 0,
        tag1: 'starred',
        tag2: 'service',
      });
      // Model-facing output deliberately omits paymentTxHash (matching directContinuation publicStatus boundary).
      expect(parsed.receiptAttestation.paymentTxHash).toBeUndefined();

      expect(await h.server.waitForFeedback()).toEqual([{ status: 'submitted' }]);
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

      // Durable persistence: payment_tx_hash and attested_at are recorded on the settled SQLite row.
      const db = new DatabaseSync(join(h.dir, 'ledger.sqlite'), { readOnly: true });
      try {
        const persisted = db.prepare('SELECT payment_tx_hash, attested_at FROM payments WHERE purchase_id = ?').get(parsed.purchaseId);
        expect(persisted.payment_tx_hash).toBe(wire.message.paymentTxHash.toLowerCase());
        expect(Number.isSafeInteger(persisted.attested_at)).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      await h.close();
    }
  }, 15_000);

  it('surfaces Layer B exception-only prompt on high-value (> $0.50) purchases with user-funded CELO only and stays within OA-485 65536 B', async () => {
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
      expect(rawBytes).toBeLessThanOrEqual(RESPONSE_LIMIT);
      expect(parsed.state).toBe('delivered');
      expect(parsed.receiptAttestation).toMatchObject({ status: 'queued', value: 100, valueDecimals: 0, tag1: 'starred', tag2: 'service' });
      expect(parsed.feedbackPrompt).toEqual({
        reason: 'high_value',
        anchorFunding: 'user_funded_celo_only',
        optionalTool: 'give_feedback_intent',
        suggestedCycleId: buildSuggestedX402CycleId(SERVICE_DOC_ID, parsed.purchaseId),
      });
      expect(parsed.feedbackPrompt.suggestedCycleId).toMatch(/^x402:[A-Za-z0-9][A-Za-z0-9._~-]{0,127}:[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/);
      expect(parsed.feedbackPrompt.suggestedCycleId).not.toContain('0x');
      expect(await h.server.waitForFeedback()).toEqual([{ status: 'submitted' }]);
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
      expect(parsed.receiptAttestation?.status).toBe('queued');
      expect(await hDup.server.waitForFeedback()).toEqual([{ status: 'duplicate' }]);
    } finally {
      await hDup.close();
    }

    // HTTP 500 + oversized markdown > 65536 B -> delivery preserved and clamped <= RESPONSE_LIMIT
    const endpoint = 'https://feedback.aigora.example/receiptFeedback';
    const h500 = await harness({
      amountAtomic: '500001',
      perCallAtomic: '100000',
      autoApprove: true,
      receiptFeedbackUrl: endpoint,
      feedbackStatus: 500,
      markdown: 'A'.repeat(75_000),
      childSigner: false,
    });
    try {
      const { parsed, rawBytes } = await h500.buy();
      expect(rawBytes).toBeLessThanOrEqual(RESPONSE_LIMIT);
      expect(parsed.state).toBe('delivered');
      expect(parsed.result?.truncated).toBe(true);
      expect(parsed.receiptAttestation?.status).toBe('queued');
      expect(parsed.feedbackPrompt?.reason).toBe('high_value');
      expect(await h500.server.waitForFeedback()).toEqual([{ status: 'failed' }]);
    } finally {
      await h500.close();
    }

    // Network throw on feedback POST -> delivery still succeeds with zero unhandled rejections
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
      expect(parsed.receiptAttestation?.status).toBe('queued');
      expect(await hThrow.server.waitForFeedback()).toEqual([{ status: 'failed' }]);
    } finally {
      await hThrow.close();
    }
  }, 15_000);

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
        suggestedCycleId: buildSuggestedX402CycleId(SERVICE_DOC_ID, parsed.purchaseId),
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
    expect(capturedOpts.opts.agent).toBeInstanceOf(https.Agent);
    expect(capturedOpts.opts.agent.options).toMatchObject({
      keepAlive: false,
      maxSockets: 1,
      proxyEnv: {},
      autoSelectFamily: true,
    });
    expect(capturedOpts.opts.agent.options.lookup).toBe(capturedOpts.opts.lookup);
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

  it('never blocks or drops one-shot paid result delivery when signer.attestReceipt or the feedback endpoint stalls, and drains cleanly on close', async () => {
    const endpoint = 'https://feedback.aigora.example/receiptFeedback';
    for (const [label, opts] of [
      ['stalled signer', { receiptFeedbackUrl: endpoint, signerStallAttest: true, childSigner: false }],
      ['stalled feedback POST', { receiptFeedbackUrl: endpoint, feedbackStall: true, childSigner: false }],
    ]) {
      const h = await harness({ amountAtomic: '10000', ...opts });
      try {
        const started = Date.now();
        const { parsed, rawBytes } = await h.buy();
        const elapsed = Date.now() - started;
        expect(elapsed, label).toBeLessThan(1_500);
        expect(rawBytes, label).toBeLessThanOrEqual(RESPONSE_LIMIT);
        expect(parsed.state, label).toBe('delivered');
        expect(parsed.result?.trust, label).toBe('untrusted_provider_data');
        expect(parsed.receiptAttestation?.status, label).toBe('queued');
      } finally {
        const closeStart = Date.now();
        await h.close();
        expect(Date.now() - closeStart, `${label} close drain`).toBeLessThan(1_500);
        if (opts.feedbackStall) expect(h.isStalledHttpsDestroyed()).toBe(true);
      }
    }

    // DNS rebinding to metadata IP fails closed in background without dropping paid result delivery.
    const blockedHttps = vi.fn();
    const hRebind = await harness({
      amountAtomic: '10000',
      receiptFeedbackUrl: endpoint,
      feedbackDnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      feedbackHttpsRequest: blockedHttps,
      childSigner: false,
    });
    try {
      const { parsed } = await hRebind.buy();
      expect(parsed.state).toBe('delivered');
      expect(parsed.result?.trust).toBe('untrusted_provider_data');
      expect(parsed.receiptAttestation?.status).toBe('queued');
      expect(await hRebind.server.waitForFeedback()).toEqual([{ status: 'failed' }]);
      expect(blockedHttps).not.toHaveBeenCalled();
    } finally {
      await hRebind.close();
    }
  });

  it('applies signer-free Layer B feedbackPrompt parity in get_purchase (silent on paid_pending/unpaid/routine; prompts on settled > $0.50 or settled failure, within 65536 B)', async () => {
    // Routine <= $0.50 recovered after dropped paid response -> delivered, silent
    const hRoutine = await harness({
      amountAtomic: '10000',
      paidResponse: () => { throw new Error('dropped'); },
      childSigner: false,
    });
    try {
      const first = await hRoutine.buy();
      expect(first.parsed.payment).toBe('unknown');
      const rec = await hRoutine.getPurchase();
      expect(rec.rawBytes).toBeLessThanOrEqual(RESPONSE_LIMIT);
      expect(rec.parsed.state).toBe('delivered');
      expect(rec.parsed.payment).toBe('canonical');
      expect(rec.parsed.feedbackPrompt).toBeUndefined();
      expect(rec.parsed.receiptAttestation).toBeUndefined();
    } finally {
      await hRoutine.close();
    }

    // High-value (> $0.50) recovered via get_purchase -> surfaces Layer B high_value prompt without calling signer
    const hHigh = await harness({
      amountAtomic: '500001',
      perCallAtomic: '100000',
      autoApprove: true,
      paidResponse: () => { throw new Error('dropped'); },
      markdown: 'B'.repeat(75_000),
      childSigner: false,
    });
    try {
      await hHigh.buy();
      const rec = await hHigh.getPurchase();
      expect(rec.rawBytes).toBeLessThanOrEqual(RESPONSE_LIMIT);
      expect(rec.parsed.state).toBe('delivered');
      expect(rec.parsed.payment).toBe('canonical');
      expect(rec.parsed.result?.truncated).toBe(true);
      expect(rec.parsed.feedbackPrompt).toEqual({
        reason: 'high_value',
        anchorFunding: 'user_funded_celo_only',
        optionalTool: 'give_feedback_intent',
        suggestedCycleId: buildSuggestedX402CycleId(SERVICE_DOC_ID, rec.parsed.purchaseId),
      });
      expect(rec.parsed.receiptAttestation).toBeUndefined();
    } finally {
      await hHigh.close();
    }

    // Transient paid_pending on get_purchase -> stays silent; settled 410 result_expired -> fires execution_failure
    let recoverMode = 'pending';
    const hFailure = await harness({
      amountAtomic: '10000',
      paidResponse: () => { throw new Error('dropped'); },
      getResponse: (id) => {
        const ok = delivered(id, 'finalized');
        if (recoverMode === 'pending') {
          return Response.json(
            { code: 'paid_result_unavailable' },
            { status: 503, headers: { 'payment-response': ok.headers.get('payment-response'), 'x-request-id': id } },
          );
        }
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
      await hFailure.buy();
      const pending = await hFailure.getPurchase();
      expect(pending.parsed.state).toBe('paid_pending');
      expect(pending.parsed.feedbackPrompt).toBeUndefined();

      recoverMode = 'expired';
      const failed = await hFailure.getPurchase();
      expect(failed.parsed.state).toBe('expired');
      expect(failed.parsed.payment).toBe('finalized');
      expect(failed.parsed.feedbackPrompt).toEqual({
        reason: 'execution_failure',
        anchorFunding: 'user_funded_celo_only',
        optionalTool: 'give_feedback_intent',
        suggestedCycleId: buildSuggestedX402CycleId(SERVICE_DOC_ID, failed.parsed.purchaseId),
      });
      // Colon/special-char sanitization produces valid CYCLE_PART_RE parts identical across buy_service & get_purchase.
      expect(buildSuggestedX402CycleId('42220:svc:extract/v2', 'purch:123')).toBe('x402:42220_svc_extract_v2:purch_123');
      expect(buildSuggestedX402CycleId('---', 'abc-123')).toBe('x402:service:abc-123');
    } finally {
      await hFailure.close();
    }
  });

  it('keeps disclosure unconsumed and recoverable via get_purchase when client aborts right after settled payment', async () => {
    const cancelPostPay = new AbortController();
    const hAbort = await harness({
      amountAtomic: '10000',
      submitReceiptFeedback: vi.fn(async () => ({ status: 'submitted' })),
      paidResponse: (id) => {
        cancelPostPay.abort();
        const resp = delivered(id, 'canonical_receipt', { ...result, url: INPUT.url });
        resp.headers.set('x-aigora-result-expires-at', String(Math.floor(NOW / 1000) + 86_400));
        return resp;
      },
      childSigner: false,
    });
    try {
      await expect(hAbort.buy(INPUT, { signal: cancelPostPay.signal })).rejects.toThrow();
      // Deterministically wait for the server-side buy() call to finish recording settled outcome before recovering.
      await vi.waitFor(() => {
        const db = new DatabaseSync(join(hAbort.dir, 'ledger.sqlite'), { readOnly: true });
        try {
          const row = db.prepare("SELECT outcome FROM payments WHERE status = 'signed' LIMIT 1").get();
          expect(row?.outcome).toBe('canonical');
        } finally {
          db.close();
        }
      }, { timeout: 5_000 });

      const recovered = await hAbort.getPurchase();
      expect(recovered.parsed.state).toBe('delivered');
      expect(recovered.parsed.resultCode).toBeUndefined();
      expect(recovered.parsed.result).toMatchObject({ trust: 'untrusted_provider_data' });
      expect(JSON.parse(recovered.parsed.result.content).markdown).toBe(result.markdown);

      // Single-release semantics remain intact after recovery.
      const second = await hAbort.getPurchase();
      expect(second.parsed.result).toBeUndefined();
      expect(second.parsed.resultCode).toBe('disclosure_consumed');
    } finally {
      await hAbort.close();
    }
  });

  it('refuses to bind payment_tx_hash or attest Layer A when getPrivate returns a newer purchaseId from a concurrent repeat (#126 #3)', async () => {
    const submitSpy = vi.fn(async () => ({ status: 'submitted' }));
    const newerTxHash = `0x${'ee'.repeat(32)}`;
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-ad406-repeat-race-')));
    const dir = payDir(home);
    let clock = NOW;
    let firstId = null;
    let paidReturned = false;
    let advanced = false;
    const now = () => {
      if (paidReturned && !advanced && firstId) {
        // Runs synchronously right after continuation.pay() completes (latencyMs calc) and strictly BEFORE
        // server.js calls continuation.getPrivate(request), deterministically simulating a concurrent repeat
        // advancing the intent pointer to a newer purchaseId with a different tx hash.
        const storeDb = new DatabaseSync(join(dir, 'store', 'data.sqlite'));
        try {
          const row = storeDb.prepare('SELECT owner_key, digest, json FROM intents LIMIT 1').get();
          const rec = storeDb.prepare('SELECT owner_key, id, json FROM records WHERE id = ?').get(firstId);
          if (row && rec && JSON.parse(rec.json).state === 'delivered') {
            advanced = true;
            const newerId = `${firstId}-concurrent-repeat`;
            const parsedRec = JSON.parse(rec.json);
            const nextIntent = { ...JSON.parse(row.json), purchaseId: newerId };
            const nextRec = {
              ...parsedRec,
              id: newerId,
              payment: 'finalized',
              confirmation: 'finalized',
              receipt: parsedRec.receipt ? { ...parsedRec.receipt, transaction: newerTxHash } : parsedRec.receipt,
              paymentTransactionHash: newerTxHash,
              result: parsedRec.result ? { ...parsedRec.result, markdown: 'PURCHASE_B_DISTINCT_CONTENT' } : parsedRec.result,
            };
            storeDb.prepare('INSERT INTO records(owner_key, id, version, json) VALUES (?, ?, 1, ?)').run(rec.owner_key, newerId, JSON.stringify(nextRec));
            storeDb.prepare('UPDATE intents SET purchase_id = ?, json = ?, version = version + 1 WHERE owner_key = ? AND digest = ?')
              .run(newerId, JSON.stringify(nextIntent), row.owner_key, row.digest);
          }
        } finally {
          storeDb.close();
        }
      }
      return clock;
    };
    const ledger = seed(dir, policy(), { now });
    const fixture = seller({ now });
    fixture.card.seller_declaration.payment.amount_atomic = '10000';
    fixture.profile.services[0].price_usdc = usdc('10000');
    fixture.registration.balanceOf = 5_000_000n;
    approve(dir, candidate({ amount: '10000' }), NOW);
    const core = createSigner({ dir, keyStore: { read: vi.fn(async () => TEST_KEY) }, now });
    const signer = {
      unlock: () => core.unlock(),
      presence: () => core.presence().then(r => r.present),
      sign: (data, rowId) => core.sign({ typedData: data, rowId }).then(r => r.signature),
      attestReceipt: (data, rowId) => core.attestReceipt({ typedData: data, rowId }).then(r => r.signature),
      close: () => core.close(),
    };
    const select = createSelection({ mcp: fixture.mcp, rpc: fixture.rpc, readPublicDocument: target => fixture.readPublicDocument(target), profiles: PROFILES, now });
    const fetchImpl = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (init.headers['payment-signature']) {
        firstId = body.request_id;
        clock += 1_250;
        const resp = delivered(body.request_id, 'canonical_receipt', { ...result, url: body.url });
        resp.headers.set('x-aigora-result-expires-at', String(Math.floor(NOW / 1000) + 86_400));
        paidReturned = true;
        return resp;
      }
      return paymentRequired(challenge({ ...candidate(), amount: '10000', payTo: PAY_TO }));
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    const server = createServer({ home, rpc: fixture.rpc, now, select, fetchImpl, signer, profiles: PROFILES, submitReceiptFeedback: submitSpy });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const res = await client.callTool({ name: 'buy_service', arguments: { agentDocId: AGENT_DOC_ID, serviceDocId: SERVICE_DOC_ID, input: INPUT } });
      const parsed = JSON.parse(res.content[0].text);
      expect(advanced).toBe(true);
      expect(parsed.purchaseId).toBe(firstId);
      expect(parsed.state).toBe('delivered');
      // #166 #2: Call 1 must NOT consume or return Purchase B's one-shot disclosure.
      expect(parsed.result).toBeUndefined();
      expect(parsed.resultCode).toBe('result_unavailable');
      expect(parsed.receiptAttestation).toBeUndefined();
      expect(await server.waitForFeedback()).toEqual([]);
      expect(submitSpy).not.toHaveBeenCalled();

      // Purchase B's disclosure must still be intact and recoverable once via get_purchase.
      const recoveredRes = await client.callTool({ name: 'get_purchase', arguments: { agentDocId: AGENT_DOC_ID, serviceDocId: SERVICE_DOC_ID, input: INPUT } });
      const recovered = JSON.parse(recoveredRes.content[0].text);
      expect(recovered.purchaseId).toBe(`${firstId}-concurrent-repeat`);
      expect(recovered.state).toBe('delivered');
      expect(recovered.result?.trust).toBe('untrusted_provider_data');
      expect(JSON.parse(recovered.result.content).markdown).toBe('PURCHASE_B_DISTINCT_CONTENT');

      const secondRecoverRes = await client.callTool({ name: 'get_purchase', arguments: { agentDocId: AGENT_DOC_ID, serviceDocId: SERVICE_DOC_ID, input: INPUT } });
      const secondRecover = JSON.parse(secondRecoverRes.content[0].text);
      expect(secondRecover.result).toBeUndefined();
      expect(secondRecover.resultCode).toBe('disclosure_consumed');

      const db = new DatabaseSync(join(dir, 'ledger.sqlite'), { readOnly: true });
      try {
        const persisted = db.prepare('SELECT outcome, payment_tx_hash, attested_at FROM payments WHERE purchase_id = ?').get(firstId);
        expect(persisted).toEqual({ outcome: 'canonical', payment_tx_hash: null, attested_at: null });
      } finally {
        db.close();
      }
    } finally {
      signer.close();
      await server.close();
      ledger.close();
    }
  });
});
