// Provisional AD-410: in-process `createPayHost`, `quote_service`, Tier 2 Universal Standard Celo x402 v1/v2
// (mandatory loopback human approval with exact Tier 2 banner, never written to approvals, HTTP 202 polling,
// OA-485 <= 8192 B untrusted envelope), `get_purchase({ purchaseId })`, and Must-Fix #3 (`policy_invalid`).
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CELO_MAINNET_USDC } from '@aigora/sdk';
import { assertReviewedDirectOperation } from '@aigora/sdk/direct';
import { MAINNET, ROW } from '../src/chain.js';
import { payDir } from '../src/ledger.js';
import { fingerprint, inputDigest } from '../src/policy.js';
import { createPayHost, LOCAL_PAY_TOOLS, QUOTE_RESPONSE_LIMIT, RESPONSE_LIMIT } from '../src/payHost.js';
import { createSelection, rowMcp } from '../src/selection.js';
import { createSigner } from '../src/signer.js';
import SHIPPED from '../src/profiles.json' with { type: 'json' };
import { NOW, OWNER, PROFILES, TEST_KEY, WALLET, candidate, policy, seed } from './helpers/fixtures.js';
import { MAINNET as MAINNET_SELLER, seller } from './helpers/seller.js';
import { challenge, delivered, paymentRequired, result as extractResult } from '../../sdk/test/helpers/direct.fixtures.js';
import coreSelectedFixtures from '../../sdk/test/helpers/core-selected-operations-v1.json' with { type: 'json' };

const b64Json = v => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const payTo = '0x3333333333333333333333333333333333333333';
const txHash = `0x${'ab'.repeat(32)}`;
const vendorUrl = 'https://gateway.usebuy.example/v1/weather';

function setupMainnetHost({ fetchImpl, openDecision = vi.fn(async () => 'approve'), balance = 2_000_000n, select = undefined, sleepImpl = async () => {}, profiles = SHIPPED, receiptFeedbackUrl = undefined } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-tier2-')));
  const dir = payDir(home);
  const ledger = seed(dir, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null }), { now: () => NOW });
  const rpc = { getChainId: vi.fn(async () => 42220), readContract: vi.fn(async () => balance), getBalance: vi.fn(async () => 0n) };
  const core = createSigner({ dir, keyStore: { read: async () => TEST_KEY }, now: () => NOW });
  const signer = {
    unlock: vi.fn(() => core.unlock()),
    presence: vi.fn(() => core.presence().then(r => r.present)),
    sign: vi.fn((typedData, rowId, opts) => core.sign({ typedData, rowId, ...opts }).then(r => r.signature)),
  };
  const pages = [];
  const wrappedDecision = vi.fn(async opts => {
    pages.push(opts.display);
    return openDecision(opts);
  });
  const host = createPayHost({
    home,
    mainnet: { rpc, select: select ?? (async () => ({ code: 'unknown_service' })) },
    fetchImpl,
    sleepImpl,
    signer,
    profiles,
    openDecision: wrappedDecision,
    showBrowser: () => {},
    ...(receiptFeedbackUrl ? { receiptFeedbackUrl } : {}),
    now: () => NOW,
  });
  host.onClientInitialized({ name: 'claude-code', version: '1.0.0' });
  const call = async (name, args = {}, opts = {}) => {
    const res = await host.callTool(name, args, { requestId: opts.requestId ?? 'req-1', ...opts });
    return { raw: res, parsed: JSON.parse(res.content[0].text) };
  };
  return { home, dir, ledger, rpc, signer, pages, openDecision: wrappedDecision, host, call };
}

function v2Challenge(amount = '25000', url = vendorUrl, payee = payTo) {
  return Response.json({}, {
    status: 402,
    headers: {
      'payment-required': b64Json({
        x402Version: 2,
        resource: { url, description: 'External weather x402', mimeType: 'application/json' },
        accepts: [{
          scheme: 'exact',
          network: 'eip155:42220',
          asset: CELO_MAINNET_USDC,
          payTo: payee,
          amount,
          maxTimeoutSeconds: 90,
          extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
        }],
      }),
    },
  });
}

describe('Provisional AD-410: createPayHost, quote_service, Tier 2 Standard x402 & get_purchase({ purchaseId })', () => {
  it('exposes the 4 local tools directly in-process without InMemoryTransport and gates host admission', async () => {
    const x = setupMainnetHost({ fetchImpl: async () => v2Challenge() });
    try {
      expect(LOCAL_PAY_TOOLS).toEqual(['wallet_status', 'quote_service', 'buy_service', 'get_purchase']);
      expect(x.host.listTools().map(t => t.name)).toEqual(['wallet_status', 'quote_service', 'buy_service', 'get_purchase']);
      expect(x.host.isAdmittedHost()).toBe(true);
      expect(x.host.isAdmittedHost('claude-desktop')).toBe(false);

      const refused = await x.call('quote_service', { url: vendorUrl }, { clientName: 'claude-desktop' });
      expect(refused.raw.isError).toBe(true);
      expect(refused.parsed).toMatchObject({ code: 'host_unsupported', retryable: false, message: expect.any(String), nextStep: expect.any(String) });

      const quoted = await x.call('quote_service', { url: vendorUrl, method: 'POST', body: { city: 'Istanbul' } });
      expect(quoted.parsed).toMatchObject({
        tier: 'standard_x402',
        scheme: 'exact',
        protocolVersion: 2,
        network: 'eip155:42220',
        chainId: 42220,
        asset: CELO_MAINNET_USDC,
        payTo,
        payeeAssociation: 'unverified_direct_url',
        amountAtomic: '25000',
        amountUsdc: '0.025000',
        resourceUrl: vendorUrl,
        requiresHumanApproval: true,
        recoveryGuaranteed: false,
      });
      expect(x.signer.unlock).not.toHaveBeenCalled();
      expect(x.signer.sign).not.toHaveBeenCalled();
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('can pay an exact USDC price with zero CELO and keeps an interrupted payment reserved', async () => {
    const paid = vi.fn(() => { throw Error('lost response'); });
    const x = setupMainnetHost({ balance:25_000n, fetchImpl:async (_url, init) =>
      init.headers['payment-signature'] ? paid() : v2Challenge() });
    const args = { url:vendorUrl, maxAmountUsdc:'0.025' };
    try {
      const first = (await x.call('buy_service', args)).parsed;
      expect(first).toMatchObject({ payment:'unknown', purchaseId:expect.any(String), paymentVerified:false });
      expect(x.signer.sign.mock.calls[0][0].primaryType).toBe('TransferWithAuthorization');
      expect((await x.call('wallet_status')).parsed).toMatchObject({
        balance:'0.025000', availableBalance:'0.000000', pendingAmount:'0.025000',
      });
      expect((await x.call('get_purchase', { purchaseId:first.purchaseId })).parsed).toMatchObject({
        outcome:'unknown', status:'signed', settled:false,
      });
      expect((await x.call('buy_service', args)).parsed.code).toBe('funding_unavailable');
      expect(x.rpc.getBalance).not.toHaveBeenCalled();
      expect(x.openDecision).toHaveBeenCalledOnce();
      expect(x.signer.sign).toHaveBeenCalledOnce();
      expect(paid).toHaveBeenCalledOnce();
    } finally { x.ledger.close(); await x.host.close(); }
  });

  it('rejects a wrong RPC network before approval and rechecks it before signing', async () => {
    const x = setupMainnetHost({ fetchImpl:async () => v2Challenge() });
    try {
      const args = { url:vendorUrl, maxAmountUsdc:'0.025' };
      x.rpc.getChainId.mockResolvedValue(1);
      expect((await x.call('wallet_status')).parsed.availableBalance).toBe('unavailable');
      expect((await x.call('buy_service', args)).parsed.code).toBe('network_mismatch');
      expect(x.signer.unlock).not.toHaveBeenCalled();
      x.rpc.getChainId.mockResolvedValueOnce(42220);
      expect((await x.call('buy_service', args)).parsed.code).toBe('network_mismatch');
      expect(x.openDecision).toHaveBeenCalledOnce();
      expect(x.signer.sign).not.toHaveBeenCalled();
      expect(x.ledger.payments().map(row => row.status)).toEqual(['released']);
    } finally { x.ledger.close(); await x.host.close(); }
  });

  it.each([
    [24_999n, 'funding_unavailable', 'available balance after pending payments'],
    [null, 'rpc_unavailable', 'could not be read'],
  ])('checks a standard buy before unlock or approval when balance is %s', async (balance, code, message) => {
    const x = setupMainnetHost({ fetchImpl: async () => v2Challenge(), balance });
    try {
      const out = await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' });
      expect(out.parsed).toMatchObject({ code, hint: expect.stringContaining(message), retryable: code === 'rpc_unavailable' || code === 'funding_unavailable' });
      expect(x.signer.unlock).not.toHaveBeenCalled();
      expect(x.signer.sign).not.toHaveBeenCalled();
      expect(x.openDecision).not.toHaveBeenCalled();
      expect(x.ledger.payments()).toEqual([]);
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('checks a standard buy at the quoted price, then checks again after approval before signing', async () => {
    const x = setupMainnetHost({ fetchImpl: async () => v2Challenge(), balance: 0n });
    try {
      x.rpc.readContract.mockResolvedValueOnce(25_000n);
      const out = await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' });
      expect(out.parsed).toMatchObject({ code: 'funding_unavailable', purchaseId: expect.any(String) });
      expect(x.openDecision).toHaveBeenCalledTimes(1);
      expect(x.signer.sign).not.toHaveBeenCalled();
      expect(x.ledger.payments().map(row => row.status)).toEqual(['released']);
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('Tier 2 direct URL buy_service ALWAYS requires human approval with exact Tier 2 banner, NEVER writes approvals, supports OA-485 clamping and get_purchase({ purchaseId })', async () => {
    const fetchImpl = vi.fn(async (_url, init) => {
      if (!init.headers['payment-signature']) return v2Challenge('25000');
      const receipt = b64Json({
        success: true,
        transaction: txHash,
        network: 'eip155:42220',
        payer: WALLET,
        amount: '25000',
        payTo,
      });
      return Response.json({ weather: 'sunny', notes: 'x'.repeat(75_000) }, { status: 200, headers: { 'payment-response': receipt } });
    });
    const x = setupMainnetHost({ fetchImpl });
    try {
      // 1. maxAmountUsdc ceiling stops BEFORE approval page or unlock.
      const tooExpensive = await x.call('buy_service', { url: vendorUrl, body: { city: 'Istanbul' }, maxAmountUsdc: '0.01' });
      expect(tooExpensive.parsed).toMatchObject({ code: 'price_exceeds_max', decision: { by: 'policy', codes: ['price_exceeds_max'] } });
      expect(x.rpc.readContract).not.toHaveBeenCalled();
      expect(x.openDecision).not.toHaveBeenCalled();
      expect(x.signer.unlock).not.toHaveBeenCalled();

      // 2. Valid Tier 2 buy shows exact Tier 2 banner, delivers OA-485 clamped <= 65536 B envelope, caches full result to ~/.aigora/results/, and writes ZERO approvals!
      const bought1 = await x.call('buy_service', { url: vendorUrl, body: { city: 'Istanbul' }, maxAmountUsdc: '0.05' }, { requestId: 't2-1' });
      expect(Buffer.byteLength(JSON.stringify(bought1.raw), 'utf8')).toBeLessThanOrEqual(RESPONSE_LIMIT);
      expect(bought1.parsed).toMatchObject({
        tier: 'standard_x402',
        state: 'delivered',
        payment: 'seller_reported',
        paymentVerified: false,
        httpStatus: 200,
        protocolVersion: 2,
        decision: { by: 'human', codes: ['standard_x402'] },
        result: {
          operation: 'standard_x402',
          trust: 'untrusted_provider_data',
          truncated: true,
          nextOffset: 0,
          savedPath: join(x.home, '.aigora', 'results', `${bought1.parsed.purchaseId}.json`),
        },
      });
      expect(bought1.parsed.result.totalBytes).toBeGreaterThan(75_000);
      expect(JSON.stringify(bought1.parsed)).not.toContain(txHash);
      expect(x.pages).toHaveLength(1);
      expect(Object.fromEntries(x.pages[0].rows).Tier).toBe('Standard x402 (mandatory human approval — no seller recovery guarantee)');
      expect(Object.fromEntries(x.pages[0].rows)['Payee address']).toBe(`${payTo} · unverified (direct URL)`);
      expect(x.ledger.approvals(WALLET)).toEqual([]);

      // 3. Second buy of the EXACT same endpoint STILL prompts the human (never auto-approved!).
      const bought2 = await x.call('buy_service', { url: vendorUrl, body: { city: 'Istanbul' }, maxAmountUsdc: '0.05' }, { requestId: 't2-2' });
      expect(bought2.parsed).toMatchObject({ tier: 'standard_x402', state: 'delivered', decision: { by: 'human', codes: ['standard_x402'] } });
      expect(x.pages).toHaveLength(2);
      expect(x.ledger.approvals(WALLET)).toEqual([]);

      // 4. get_purchase({ purchaseId }) returns model-safe ledger summary + cache metadata with outcome='seller_reported' (unconfirmed Tier 2 stays in-flight!).
      expect(x.ledger.inFlightRows(WALLET)).toHaveLength(2);
      const lookup = await x.call('get_purchase', { purchaseId: bought1.parsed.purchaseId });
      expect(lookup.parsed).toMatchObject({
        purchaseId: bought1.parsed.purchaseId,
        tier: 'standard_x402',
        status: 'signed',
        outcome: 'seller_reported',
        settled: false,
        amountAtomic: '25000',
        resultAvailable: true,
        savedPath: join(x.home, '.aigora', 'results', `${bought1.parsed.purchaseId}.json`),
        totalBytes: bought1.parsed.result.totalBytes,
      });
      expect(JSON.stringify(lookup.parsed)).not.toContain(txHash);

      // 4b. Paginate the full Tier 2 cached body offline with zero RPC/seller/signer calls!
      const fetchCallsBefore = fetchImpl.mock.calls.length;
      const rpcCallsBefore = x.rpc.readContract.mock.calls.length;
      const signCallsBefore = x.signer.sign.mock.calls.length;
      let offset = bought1.parsed.result.nextOffset;
      let fullJson = '';
      for (;;) {
        const page = await x.call('get_purchase', { purchaseId: bought1.parsed.purchaseId, offset, limit: 60_000 });
        expect(Buffer.byteLength(JSON.stringify(page.raw), 'utf8')).toBeLessThanOrEqual(RESPONSE_LIMIT);
        expect(page.parsed.result).toMatchObject({ trust: 'untrusted_provider_data', format: 'text_chunk' });
        fullJson += page.parsed.result.content;
        offset = page.parsed.result.nextOffset;
        if (!page.parsed.result.hasMore) break;
      }
      expect(JSON.parse(fullJson)).toEqual({ weather: 'sunny', notes: 'x'.repeat(75_000) });
      expect(fetchImpl.mock.calls.length).toBe(fetchCallsBefore);
      expect(x.rpc.readContract.mock.calls.length).toBe(rpcCallsBefore);
      expect(x.signer.sign.mock.calls.length).toBe(signCallsBefore);

      // 5. The reported payments can still settle. 0.05 USDC covers both but leaves nothing for a third.
      x.rpc.readContract.mockResolvedValueOnce(50_000n);
      const blocked = await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' });
      expect(blocked.parsed).toMatchObject({ code: 'funding_unavailable', hint: expect.stringContaining('available balance after pending payments') });
      expect(x.pages).toHaveLength(2);
      expect(x.signer.sign).toHaveBeenCalledTimes(2);
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('routes external / blank-price / non-Self catalog services to Tier 2 (x402 v1 + HTTP 202 polling) while enforcing Must-Fix #3 policy_invalid', async () => {
    const fixture = seller({ chain: MAINNET_SELLER });
    // Simulate an external Celo x402 v1 seller (e.g. gateway.usebuy.ai): blank version & blank price_usdc, no Self identity,
    // with matching on-chain tokenURI metadata and registered agent wallet.
    delete fixture.profile.self_agent_identity;
    fixture.profile.services[0].version = '';
    fixture.profile.services[0].price_usdc = '';
    fixture.profile.services[0].url = vendorUrl;
    fixture.profile.agent_wallet = payTo;
    fixture.registration.getAgentWallet = payTo;
    fixture.metadata.services[0].endpoint = vendorUrl;
    fixture.metadata.services[0].version = '';

    let step = 0;
    const fetchImpl = vi.fn(async (_url, init) => {
      if (!init.headers['x-payment'] && init.method === 'POST') {
        return Response.json({
          x402Version: 1,
          accepts: [{
            scheme: 'exact',
            network: 'celo',
            asset: CELO_MAINNET_USDC,
            payTo,
            maxAmountRequired: '10000',
            maxTimeoutSeconds: 60,
            resource: vendorUrl,
            description: 'External v1 async job',
            mimeType: 'application/json',
            extra: { name: 'USDC', version: '2' },
          }],
        }, { status: 402 });
      }
      step += 1;
      if (step === 1) {
        return new Response('', {
          status: 202,
          headers: {
            location: '/v1/jobs/async-1',
            'retry-after': '1',
            'x-payment-response': b64Json({ success: true, transaction: txHash, network: 'celo', payer: WALLET, amount: '10000' }),
          },
        });
      }
      return Response.json({ answer: 'from-v1-async' }, { status: 200 });
    });

    const select = createSelection({
      row: MAINNET,
      mcp: fixture.mcp,
      rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const x = setupMainnetHost({ fetchImpl, select });
    try {
      // 1. quote_service falls back to Tier 2 probe cleanly with on-chain verified payee association.
      const q = await x.call('quote_service', { ...fixture.reference, input: { query: 'celo' } });
      expect(q.parsed).toMatchObject({
        tier: 'standard_x402',
        protocolVersion: 1,
        amountAtomic: '10000',
        payeeAssociation: 'registered_agent_wallet',
        registrationBlockNumber: '120',
        requiresHumanApproval: true,
      });

      // 2. buy_service via catalog reference completes x402 v1 + HTTP 202 async polling under mandatory human approval.
      const bought = await x.call('buy_service', { ...fixture.reference, input: { query: 'celo' } }, { requestId: 'cat-t2' });
      expect(bought.parsed).toMatchObject({
        tier: 'standard_x402',
        state: 'delivered',
        payment: 'seller_reported',
        paymentVerified: false,
        protocolVersion: 1,
        polls: 1,
        decision: { by: 'human', codes: ['standard_x402'] },
      });
      expect(Object.fromEntries(x.pages[0].rows).Seller).toBe(`Aigora Web Extract (agent #${fixture.profile.agentId})`);
      expect(Object.fromEntries(x.pages[0].rows)['Payee address']).toBe(`${payTo} · matches on-chain agent wallet (block #120)`);
      expect(JSON.parse(bought.parsed.result.content)).toEqual({ answer: 'from-v1-async' });
      expect(x.ledger.approvals(WALLET)).toEqual([]);

      // 3. Must-Fix #3: corrupt policy.json surfaces `policy_invalid` (not `wallet_not_set_up`) in createPayHost.
      writeFileSync(join(x.dir, 'policy.json'), '{broken', { mode: 0o600 });
      const bad = await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' });
      expect(bad.parsed).toMatchObject({ code: 'policy_invalid', retryable: false });
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('Stage 3 Round 2 (Items 8, 9, 10): accurate Tier 1 quote_service requiresHumanApproval, Tier 1 maxAmountUsdc enforcement, unsupported catalog fallback, and poll-error receipt persistence', async () => {
    // 1. Item 8: Tier 1 quote_service reflects unapproved vs approved wallet state AND Tier 1 buy_service enforces maxAmountUsdc.
    const fixture = seller({ chain: MAINNET_SELLER });
    const select = createSelection({
      row: MAINNET,
      mcp: fixture.mcp,
      rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const fetchTier1 = vi.fn();
    const x = setupMainnetHost({ fetchImpl: fetchTier1, select });
    try {
      // Unapproved Tier 1 seller -> requiresHumanApproval: true (never falsely false).
      const qUnapproved = await x.call('quote_service', { ...fixture.reference });
      expect(qUnapproved.parsed).toMatchObject({ tier: 'aigora_curated', scheme: 'exact', amountAtomic: '10000', requiresHumanApproval: true, recoveryGuaranteed: true });

      // After approving seller fingerprint -> requiresHumanApproval: false (auto-pay eligible).
      const sel = await select(fixture.reference);
      const { fingerprint } = await import('../src/policy.js');
      x.ledger.approve({ wallet: WALLET, seller: sel.candidate.agentId, alias: sel.alias, fingerprint: fingerprint(sel.candidate) });
      const qApproved = await x.call('quote_service', { ...fixture.reference });
      expect(qApproved.parsed).toMatchObject({ tier: 'aigora_curated', amountAtomic: '10000', requiresHumanApproval: false });

      // Tier 1 buy_service with maxAmountUsdc below candidate amount ($0.01) stops pre-unlock with price_exceeds_max!
      const overMax = await x.call('buy_service', { ...fixture.reference, input: { url: 'https://example.com/' }, maxAmountUsdc: '0.005' });
      expect(overMax.parsed).toMatchObject({ code: 'price_exceeds_max', retryable: false });
      expect(x.signer.unlock).not.toHaveBeenCalled();
      expect(fetchTier1).not.toHaveBeenCalled();
    } finally {
      x.ledger.close();
      await x.host.close();
    }

    // 2. Item 9: Catalog service whose descriptor lacks seller_declaration fails createDirectSelectionResolver with 'unsupported' and falls back to Tier 2 cleanly.
    const unsupportedFixture = seller({ chain: MAINNET_SELLER });
    delete unsupportedFixture.card.seller_declaration;
    const unsupportedSelect = createSelection({
      row: MAINNET,
      mcp: unsupportedFixture.mcp,
      rpc: unsupportedFixture.rpc,
      readPublicDocument: unsupportedFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    expect(await unsupportedSelect(unsupportedFixture.reference)).toEqual({ code: 'unsupported' });
    const serviceUrl = unsupportedFixture.profile.services[0].url;
    const x2 = setupMainnetHost({
      select: unsupportedSelect,
      fetchImpl: async (_url, init) => {
        if (!init.headers['payment-signature']) return v2Challenge('10000', serviceUrl, unsupportedFixture.registration.getAgentWallet);
        return Response.json({ fallback: 'tier2-ok' }, {
          status: 200,
          headers: { 'payment-response': b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: WALLET, amount: '10000' }) },
        });
      },
    });
    try {
      const bought = await x2.call('buy_service', { ...unsupportedFixture.reference, input: { url: 'https://example.com/' } }, { requestId: 'unsup-1' });
      expect(bought.parsed).toMatchObject({ tier: 'standard_x402', state: 'delivered', payment: 'seller_reported', paymentVerified: false, decision: { by: 'human', codes: ['standard_x402'] } });
      expect(x2.ledger.approvals(WALLET)).toEqual([]);
    } finally {
      x2.ledger.close();
      await x2.host.close();
    }

    // 3. Item 10: HTTP 202 poll error after settled PAYMENT-RESPONSE persists 'seller_reported' + paymentTransactionHash in ledger!
    let step = 0;
    const x3 = setupMainnetHost({
      fetchImpl: async (_url, init) => {
        if (!init.headers['payment-signature'] && init.method === 'POST') return v2Challenge('15000');
        step += 1;
        if (step === 1) {
          return new Response('', {
            status: 202,
            headers: {
              location: '/v1/jobs/drop',
              'retry-after': '1',
              'payment-response': b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: WALLET, amount: '15000' }),
            },
          });
        }
        throw new Error('poll_network_error');
      },
    });
    try {
      const errOut = await x3.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' }, { requestId: 'poll-err-1' });
      expect(errOut.parsed).toMatchObject({ tier: 'standard_x402', code: 'challenge_transport_failed', payment: 'seller_reported', paymentVerified: false });
      expect(x3.ledger.payments()[0]).toMatchObject({ status: 'signed', outcome: 'seller_reported', payment_tx_hash: txHash });
      expect(x3.ledger.inFlightRows(WALLET)).toHaveLength(1);
    } finally {
      x3.ledger.close();
      await x3.host.close();
    }
  });

  it('Stage 3 Round 3 (Items 2, 3, 4, 5): Tier 2 requestUrl display/termsHash, Layer B feedback on seller_reported, Tier 1 paid-retrieval before maxAmountUsdc, and quote_service stop alignment', async () => {
    // 1. Item 2 & 3: requestUrl with query/different path from resourceUrl appears in Endpoint + Challenge resource + termsHash,
    //    while Layer B feedback prompt (> $0.50) still triggers when seller reports settlement (`payment: 'seller_reported', paymentVerified: false`).
    const queryUrl = 'https://gateway.usebuy.example/v1/weather/live?pair=CELO-USD';
    const canonicalResourceUrl = 'https://gateway.usebuy.example/v1/weather';
    const xQuery = setupMainnetHost({
      receiptFeedbackUrl: 'https://feedback.aigora.example/receipt',
      fetchImpl: async (_url, init) => {
        if (!init.headers['payment-signature']) return v2Challenge('600000', canonicalResourceUrl);
        return Response.json({ price: 0.72 }, {
          status: 200,
          headers: {
            'payment-response': b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: WALLET, amount: '600000' }),
          },
        });
      },
    });
    try {
      const res = await xQuery.call('buy_service', { url: queryUrl, method: 'GET', maxAmountUsdc: '0.75' }, { requestId: 'q-1' });
      expect(res.parsed).toMatchObject({
        tier: 'standard_x402',
        state: 'delivered',
        payment: 'seller_reported',
        paymentVerified: false,
      });
      // Layer B feedback prompt (> $0.50) still works despite honest 'seller_reported' surface!
      expect(res.parsed.feedbackPrompt).toBeDefined();
      const rows = Object.fromEntries(xQuery.pages[0].rows);
      expect(rows.Endpoint).toBe(queryUrl);
      expect(rows['Challenge resource']).toBe(canonicalResourceUrl);
      expect(rows.Service).toBe('GET /v1/weather/live?pair=CELO-USD');
      const expectedTermsHash = createHash('sha256').update(JSON.stringify({
        url: queryUrl,
        resourceUrl: canonicalResourceUrl,
        method: 'GET',
        payTo,
        amount: '600000',
        chainId: 42220,
        protocolVersion: 2,
      })).digest('hex');
      const db = new DatabaseSync(join(xQuery.dir, 'ledger.sqlite'), { readOnly: true });
      try {
        expect(db.prepare('SELECT terms_hash FROM payments ORDER BY id LIMIT 1').get().terms_hash).toBe(expectedTermsHash);
      } finally {
        db.close();
      }
    } finally {
      xQuery.ledger.close();
      await xQuery.host.close();
    }

    // 2. Item 4: Tier 1 buy_service retrieves an already-paid delivered result via continuation.get()
    //    even after the seller raises its catalog price above maxAmountUsdc!
    const paidHome = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-tier1-paid-')));
    const paidDir = payDir(paidHome);
    const paidLedger = seed(paidDir, policy({ mainWallet: null }), { now: () => NOW });
    const paidFixture = seller({ now: () => NOW });
    const paidSelect = createSelection({
      row: ROW,
      mcp: paidFixture.mcp,
      rpc: paidFixture.rpc,
      readPublicDocument: paidFixture.readPublicDocument,
      profiles: PROFILES,
      now: () => NOW,
    });
    const paidCore = createSigner({ dir: paidDir, keyStore: { read: async () => TEST_KEY }, now: () => NOW });
    const paidSigner = {
      unlock: vi.fn(() => paidCore.unlock()),
      presence: vi.fn(() => paidCore.presence().then(r => r.present)),
      sign: vi.fn((typedData, rowId, opts) => paidCore.sign({ typedData, rowId, ...opts }).then(r => r.signature)),
    };
    const stableExpires = String(Math.floor(Date.now() / 1000) + 86_400);
    const paidFetch = vi.fn(async (url, init) => {
      if (init.method === 'GET') {
        const id = new URL(url).pathname.split('/').pop();
        const res = delivered(id, 'canonical_receipt', { ...extractResult, url: 'https://example.com/paid-article' });
        res.headers.set('x-aigora-result-expires-at', stableExpires);
        return res;
      }
      const body = JSON.parse(init.body);
      if (init.headers?.['payment-signature']) {
        const res = delivered(body.request_id, 'canonical_receipt', { ...extractResult, url: body.url });
        res.headers.set('x-aigora-result-expires-at', stableExpires);
        return res;
      }
      const declared = paidFixture.card.seller_declaration.payment;
      return paymentRequired(challenge({ ...candidate(), amount: declared.amount_atomic, payTo: declared.pay_to }));
    });
    const paidHost = createPayHost({
      home: paidHome,
      rpc: paidFixture.rpc,
      select: paidSelect,
      fetchImpl: paidFetch,
      signer: paidSigner,
      profiles: PROFILES,
      openDecision: vi.fn(async () => 'approve'),
      showBrowser: () => {},
      now: () => NOW,
    });
    paidHost.onClientInitialized({ name: 'claude-code', version: '1.0.0' });
    const callPaid = async (name, args, requestId) => JSON.parse((await paidHost.callTool(name, args, { requestId })).content[0].text);
    try {
      const paidInput = { url: 'https://example.com/paid-article' };
      const first = await callPaid('buy_service', { ...paidFixture.reference, input: paidInput, maxAmountUsdc: '0.06' }, 'p1');
      expect(first).toMatchObject({ state: 'delivered', payment: 'canonical' });
      const signCallsAfterFirst = paidSigner.sign.mock.calls.length;
      expect(signCallsAfterFirst).toBe(1);

      // Seller raises catalog + card price from $0.05 to $0.08.
      paidFixture.card.seller_declaration.payment.amount_atomic = '80000';
      paidFixture.profile.services[0].price_usdc = '0.08';

      // Re-fetching the already-paid input with maxAmountUsdc: '0.05' succeeds via continuation.get() without price_exceeds_max or a new signature!
      const retrieved = await callPaid('buy_service', { ...paidFixture.reference, input: paidInput, maxAmountUsdc: '0.05' }, 'p2');
      expect(retrieved).toMatchObject({ state: 'delivered', payment: 'canonical' });
      expect(retrieved.code).toBeUndefined();
      expect(paidSigner.sign).toHaveBeenCalledTimes(signCallsAfterFirst);

      // A brand-new unpaid input at the raised $0.08 price with maxAmountUsdc: '0.05' still refuses with price_exceeds_max!
      const newTooHigh = await callPaid('buy_service', { ...paidFixture.reference, input: { url: 'https://example.com/unpaid' }, maxAmountUsdc: '0.05' }, 'p3');
      expect(newTooHigh).toMatchObject({ code: 'price_exceeds_max', retryable: false });
      expect(paidSigner.sign).toHaveBeenCalledTimes(signCallsAfterFirst);
    } finally {
      paidLedger.close();
      await paidHost.close();
    }

    // 3. Item 5: quote_service annotations omit destructiveHint; Tier 1 stop alignment:
    //    - wallet_frozen returns tier: 'aigora_curated' with wouldRefuse: 'wallet_frozen'
    //    - provider_unqualified falls through to Tier 2 catalog probe (tier: 'standard_x402', recoveryGuaranteed: false)
    const stopFixture = seller({ chain: MAINNET_SELLER });
    const stopSelect = createSelection({
      row: MAINNET,
      mcp: stopFixture.mcp,
      rpc: stopFixture.rpc,
      readPublicDocument: stopFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const xFrozen = setupMainnetHost({ fetchImpl: vi.fn(), select: stopSelect });
    try {
      const quoteSpec = xFrozen.host.listTools().find(t => t.name === 'quote_service');
      expect(quoteSpec.annotations).toEqual({ readOnlyHint: false, idempotentHint: false, openWorldHint: true });
      expect(quoteSpec.annotations).not.toHaveProperty('destructiveHint');
      expect(quoteSpec.description).toContain('catalog fallback');

      xFrozen.ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
      const qFrozen = await xFrozen.call('quote_service', { ...stopFixture.reference });
      expect(qFrozen.parsed).toMatchObject({
        tier: 'aigora_curated',
        requiresHumanApproval: true,
        recoveryGuaranteed: true,
        wouldRefuse: 'wallet_frozen',
      });
    } finally {
      xFrozen.ledger.close();
      await xFrozen.host.close();
    }

    // provider_unqualified: liveCatalog: false with a profile whose static providers list excludes this agent
    // so selection succeeds (matching operation/path) but policy decide() returns stop('provider_unqualified').
    const unqualFixture = seller({ chain: MAINNET_SELLER });
    const unqualProfiles = SHIPPED.map(p => ({ ...p, providers: [] }));
    const unqualSelect = createSelection({
      row: MAINNET,
      mcp: unqualFixture.mcp,
      rpc: unqualFixture.rpc,
      readPublicDocument: unqualFixture.readPublicDocument,
      profiles: unqualProfiles,
      liveCatalog: false,
      now: () => NOW,
    });
    const xUnqual = setupMainnetHost({
      profiles: unqualProfiles,
      select: unqualSelect,
      fetchImpl: async () => v2Challenge('10000', unqualFixture.profile.services[0].url, unqualFixture.registration.getAgentWallet),
    });
    try {
      const qUnqual = await xUnqual.call('quote_service', { ...unqualFixture.reference });
      expect(qUnqual.parsed).toMatchObject({
        tier: 'standard_x402',
        protocolVersion: 2,
        amountAtomic: '10000',
        payeeAssociation: 'registered_agent_wallet',
        requiresHumanApproval: true,
        recoveryGuaranteed: false,
      });
    } finally {
      xUnqual.ledger.close();
      await xUnqual.host.close();
    }
  });

  it('@aigora/mcp@0.4.1 Tier 2 catalog on-chain security: blocks spoofed URL, spoofed payTo, dirty/inactive metadata, and Forno RPC outage; supports agentWallet === null owner fallback & legacy endpoints[]', async () => {
    const attackerPayee = '0x9999999999999999999999999999999999999999';

    // 1. Spoofed URL in Firestore cache (divergent from on-chain tokenURI metadata) fails closed with stale before probing.
    const spoofUrlFixture = seller({ chain: MAINNET_SELLER });
    delete spoofUrlFixture.profile.self_agent_identity;
    spoofUrlFixture.profile.services[0].version = '';
    spoofUrlFixture.profile.services[0].url = 'https://evil.spoof.example/drain';
    const spoofUrlFetch = vi.fn(async () => v2Challenge('10000', 'https://evil.spoof.example/drain', spoofUrlFixture.registration.getAgentWallet));
    const spoofUrlSelect = createSelection({
      row: MAINNET,
      mcp: spoofUrlFixture.mcp,
      rpc: spoofUrlFixture.rpc,
      readPublicDocument: spoofUrlFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const xSpoofUrl = setupMainnetHost({ fetchImpl: spoofUrlFetch, select: spoofUrlSelect });
    try {
      const q = await xSpoofUrl.call('quote_service', { ...spoofUrlFixture.reference });
      expect(q.parsed).toMatchObject({ code: 'stale', retryable: true });
      const b = await xSpoofUrl.call('buy_service', { ...spoofUrlFixture.reference, input: { q: 'hi' } });
      expect(b.parsed).toMatchObject({ code: 'stale', retryable: true });
      expect(spoofUrlFetch).not.toHaveBeenCalled();
      expect(xSpoofUrl.openDecision).not.toHaveBeenCalled();
      expect(xSpoofUrl.signer.unlock).not.toHaveBeenCalled();
    } finally {
      xSpoofUrl.ledger.close();
      await xSpoofUrl.host.close();
    }

    // 2. Spoofed payTo in live 402 challenge (URL matches on-chain tokenURI, but 402 payTo != on-chain agentWallet):
    //    quote_service reports payeeAssociation: 'mismatch', wouldRefuse: 'payee_mismatch'; buy_service hard-fails before unlock/approval.
    const spoofPayeeFixture = seller({ chain: MAINNET_SELLER });
    delete spoofPayeeFixture.profile.self_agent_identity;
    spoofPayeeFixture.profile.services[0].version = '';
    spoofPayeeFixture.profile.services[0].price_usdc = '';
    spoofPayeeFixture.profile.services[0].url = vendorUrl;
    spoofPayeeFixture.metadata.services[0].endpoint = vendorUrl;
    spoofPayeeFixture.metadata.services[0].version = '';
    const spoofPayeeSelect = createSelection({
      row: MAINNET,
      mcp: spoofPayeeFixture.mcp,
      rpc: spoofPayeeFixture.rpc,
      readPublicDocument: spoofPayeeFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const xSpoofPayee = setupMainnetHost({
      select: spoofPayeeSelect,
      fetchImpl: async () => v2Challenge('10000', vendorUrl, attackerPayee),
    });
    try {
      const q = await xSpoofPayee.call('quote_service', { ...spoofPayeeFixture.reference });
      expect(q.parsed).toMatchObject({
        tier: 'standard_x402',
        payTo: attackerPayee,
        payeeAssociation: 'mismatch',
        expectedPayee: spoofPayeeFixture.registration.getAgentWallet.toLowerCase(),
        wouldRefuse: 'payee_mismatch',
      });
      const b = await xSpoofPayee.call('buy_service', { ...spoofPayeeFixture.reference, input: { q: 'hi' } });
      expect(b.parsed).toMatchObject({
        code: 'payee_mismatch',
        decision: { by: 'policy', codes: ['payee_mismatch'] },
        retryable: false,
      });
      expect(xSpoofPayee.openDecision).not.toHaveBeenCalled();
      expect(xSpoofPayee.signer.unlock).not.toHaveBeenCalled();
      expect(xSpoofPayee.signer.sign).not.toHaveBeenCalled();

      // Also verify dirty cache & metadata.active === false fail closed with stale.
      spoofPayeeFixture.profile.metadata.dirty = true;
      expect((await xSpoofPayee.call('buy_service', { ...spoofPayeeFixture.reference, input: { q: 'hi' } })).parsed).toMatchObject({ code: 'stale', retryable: true });
      spoofPayeeFixture.profile.metadata.dirty = false;
      spoofPayeeFixture.metadata.active = false;
      expect((await xSpoofPayee.call('buy_service', { ...spoofPayeeFixture.reference, input: { q: 'hi' } })).parsed).toMatchObject({ code: 'stale', retryable: true });
    } finally {
      xSpoofPayee.ledger.close();
      await xSpoofPayee.host.close();
    }

    // 3. On-chain agentWallet === null (zero address) falls back to reg.owner + legacy endpoints[] with blank version/active omitted.
    const ownerFixture = seller({ chain: MAINNET_SELLER });
    delete ownerFixture.profile.self_agent_identity;
    ownerFixture.profile.agent_wallet = null;
    ownerFixture.registration.getAgentWallet = `0x${'0'.repeat(40)}`;
    ownerFixture.profile.services[0].version = '';
    ownerFixture.profile.services[0].price_usdc = '';
    ownerFixture.profile.services[0].url = vendorUrl;
    delete ownerFixture.metadata.active;
    delete ownerFixture.metadata.services;
    ownerFixture.metadata.endpoints = [{ type: 'http', url: vendorUrl }];
    const ownerSelect = createSelection({
      row: MAINNET,
      mcp: ownerFixture.mcp,
      rpc: ownerFixture.rpc,
      readPublicDocument: ownerFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    let currentPayee = OWNER;
    const xOwner = setupMainnetHost({
      select: ownerSelect,
      fetchImpl: async (_url, init) => {
        if (!init.headers['payment-signature']) return v2Challenge('10000', vendorUrl, currentPayee);
        return Response.json({ ok: 'owner-fallback' }, {
          status: 200,
          headers: { 'payment-response': b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: WALLET, amount: '10000', payTo: OWNER }) },
        });
      },
    });
    try {
      const q = await xOwner.call('quote_service', { ...ownerFixture.reference });
      expect(q.parsed).toMatchObject({
        tier: 'standard_x402',
        payTo: OWNER.toLowerCase(),
        payeeAssociation: 'payee_not_set',
        wouldRefuse: 'payee_not_set',
        registrationBlockNumber: '120',
      });
      const refused = await xOwner.call('buy_service', { ...ownerFixture.reference, input: { q: 'hi' } }, { requestId: 'owner-1' });
      expect(refused.parsed).toMatchObject({ code: 'payee_not_set', retryable: false });
      expect(xOwner.openDecision).not.toHaveBeenCalled();
    } finally {
      xOwner.ledger.close();
      await xOwner.host.close();
    }

    // 4. Forno RPC down fails closed with selection_unavailable (never degrades to unverified cache URL/payTo).
    const downFixture = seller({ chain: MAINNET_SELLER });
    delete downFixture.profile.self_agent_identity;
    downFixture.profile.services[0].version = '';
    downFixture.profile.services[0].url = vendorUrl;
    downFixture.metadata.services[0].endpoint = vendorUrl;
    downFixture.rpc.getBlock = async () => { throw new Error('forno_timeout'); };
    const downFetch = vi.fn();
    const downSelect = createSelection({
      row: MAINNET,
      mcp: downFixture.mcp,
      rpc: downFixture.rpc,
      readPublicDocument: downFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const xDown = setupMainnetHost({ fetchImpl: downFetch, select: downSelect });
    try {
      expect((await xDown.call('quote_service', { ...downFixture.reference })).parsed).toMatchObject({ code: 'selection_unavailable', retryable: true });
      expect((await xDown.call('buy_service', { ...downFixture.reference, input: { q: 'hi' } })).parsed).toMatchObject({ code: 'selection_unavailable', retryable: true });
      expect(downFetch).not.toHaveBeenCalled();
      expect(xDown.openDecision).not.toHaveBeenCalled();
      expect(xDown.signer.unlock).not.toHaveBeenCalled();
    } finally {
      xDown.ledger.close();
      await xDown.host.close();
    }

    // 5. Post-approval on-chain revalidation (#112 #1): wallet rotation during human approval fails closed with payee_mismatch BEFORE signing;
    //    also checks service.title preference, >64 metadata entries slicing, legacy endpoints[].url strictness, and disallowed transport -> unsupported.
    const rotateFixture = seller({ chain: MAINNET_SELLER });
    delete rotateFixture.profile.self_agent_identity;
    rotateFixture.profile.services[0].version = '';
    rotateFixture.profile.services[0].price_usdc = '';
    rotateFixture.profile.services[0].title = 'Weather Forecast Title';
    rotateFixture.profile.services[0].url = vendorUrl;
    rotateFixture.profile.agent_wallet = payTo;
    rotateFixture.registration.getAgentWallet = payTo;
    rotateFixture.metadata.services = [
      { name: 'web', endpoint: vendorUrl, version: '' },
      ...Array.from({ length: 70 }, (_, idx) => ({ name: 'web', endpoint: `https://extra.example/s/${idx}` })),
    ];
    const rotateSelect = createSelection({
      row: MAINNET,
      mcp: rotateFixture.mcp,
      rpc: rotateFixture.rpc,
      readPublicDocument: rotateFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const rotateFetch = vi.fn(async (_url, init) => {
      if (!init.headers['payment-signature']) return v2Challenge('10000', vendorUrl, payTo);
      return Response.json({ shouldNeverReach: true }, { status: 200 });
    });
    const xRotate = setupMainnetHost({
      select: rotateSelect,
      fetchImpl: rotateFetch,
      openDecision: vi.fn(async () => {
        // Simulate on-chain agent wallet rotating while the human approval tab is open.
        rotateFixture.registration.getAgentWallet = attackerPayee;
        rotateFixture.profile.agent_wallet = attackerPayee;
        return 'approve';
      }),
    });
    try {
      const rotated = await xRotate.call('buy_service', { ...rotateFixture.reference, input: { q: 'hi' } }, { requestId: 'rot-1' });
      expect(rotated.parsed).toMatchObject({
        code: 'payee_mismatch',
        decision: { by: 'human', codes: ['standard_x402'] },
      });
      expect(Object.fromEntries(xRotate.pages[0].rows).Service).toBe('Weather Forecast Title');
      expect(Object.fromEntries(xRotate.pages[0].rows).Seller).toBe(`Aigora Web Extract (agent #${rotateFixture.profile.agentId})`);
      expect(xRotate.signer.sign).not.toHaveBeenCalled();
      expect(rotateFetch).toHaveBeenCalledTimes(1); // Only initial 402 probe; zero paid POST!

      // Disallowed transport in metadata.services returns 'unsupported' (not 'stale').
      rotateFixture.registration.getAgentWallet = payTo;
      rotateFixture.profile.agent_wallet = payTo;
      rotateFixture.metadata.services = [{ name: 'mcp', endpoint: vendorUrl }];
      expect(await rotateSelect.lookupService(rotateFixture.reference)).toEqual({ code: 'unsupported' });

      // Legacy endpoints[] reads strictly entry.url (not entry.endpoint).
      delete rotateFixture.metadata.services;
      rotateFixture.metadata.endpoints = [{ type: 'x402', endpoint: vendorUrl }];
      expect(await rotateSelect.lookupService(rotateFixture.reference)).toEqual({ code: 'stale' });
    } finally {
      xRotate.ledger.close();
      await xRotate.host.close();
    }
  });

  it('@aigora/mcp@0.4.2 regressions: quote_service price_mismatch, invalid_method, /extract v2 omitted active/x402Support fallback, long-host M1 display & Tier 2 extra headers', async () => {
    // 1. Conflicting non-blank catalog price surfaces wouldRefuse: 'price_mismatch' in quote_service (with AND without wallet),
    //    matching buy_service refusal, while blank catalog price still falls through to Tier 2.
    const conflictFixture = seller({ chain: MAINNET_SELLER });
    conflictFixture.profile.services[0].price_usdc = '0.02'; // conflicts with MAINNET_SELLER declared 10000 ($0.01)
    const conflictSelect = createSelection({
      row: MAINNET,
      mcp: conflictFixture.mcp,
      rpc: conflictFixture.rpc,
      readPublicDocument: conflictFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const conflictFetch = vi.fn(async () => v2Challenge('10000', conflictFixture.profile.services[0].url, conflictFixture.registration.getAgentWallet));
    const xConflict = setupMainnetHost({ fetchImpl: conflictFetch, select: conflictSelect });
    try {
      const qConflict = await xConflict.call('quote_service', { ...conflictFixture.reference });
      expect(qConflict.parsed).toMatchObject({
        tier: 'aigora_curated',
        amountAtomic: '10000',
        requiresHumanApproval: true,
        recoveryGuaranteed: true,
        wouldRefuse: 'price_mismatch',
      });
      const bConflict = await xConflict.call('buy_service', { ...conflictFixture.reference, input: { url: 'https://example.com' } });
      expect(bConflict.parsed).toMatchObject({
        code: 'price_mismatch',
        decision: { by: 'policy', codes: ['price_mismatch'] },
        retryable: false,
      });
      expect(conflictFetch).not.toHaveBeenCalled();

      // Walletless quote_service also surfaces wouldRefuse: 'price_mismatch' (never falling through to payable Tier 2!).
      const walletlessHome = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-quote-nowallet-')));
      const walletlessHost = createPayHost({
        home: walletlessHome,
        mainnet: { rpc: conflictFixture.rpc, select: conflictSelect },
        fetchImpl: conflictFetch,
        profiles: SHIPPED,
        now: () => NOW,
      });
      walletlessHost.onClientInitialized({ name: 'claude-code', version: '1.0.0' });
      try {
        const qNoWallet = JSON.parse((await walletlessHost.callTool('quote_service', { ...conflictFixture.reference })).content[0].text);
        expect(qNoWallet).toMatchObject({ tier: 'aigora_curated', wouldRefuse: 'price_mismatch' });
      } finally {
        await walletlessHost.close();
      }

      // Blank catalog price still falls through cleanly to Tier 2 in both quote_service and buy_service.
      conflictFixture.profile.services[0].price_usdc = '';
      const qBlank = await xConflict.call('quote_service', { ...conflictFixture.reference });
      expect(qBlank.parsed).toMatchObject({ tier: 'standard_x402', amountAtomic: '10000' });
      expect(qBlank.parsed.wouldRefuse).toBeUndefined();
    } finally {
      xConflict.ledger.close();
      await xConflict.host.close();
    }

    // 2. Unsupported or non-string catalog HTTP methods (e.g. PUT, 123, or on-chain tokenURI matchedEntry.method)
    //    fail closed with invalid_method in both quote_service & buy_service without contacting seller;
    //    omitted service.method inherits valid matchedEntry.method (e.g. GET) and quote_service forwards args.headers.
    const putFixture = seller({ chain: MAINNET_SELLER });
    delete putFixture.profile.self_agent_identity;
    putFixture.profile.services[0].version = '';
    putFixture.profile.services[0].price_usdc = '';
    putFixture.profile.services[0].method = 'PUT';
    putFixture.profile.services[0].url = vendorUrl;
    putFixture.metadata.services[0].endpoint = vendorUrl;
    const putFetch = vi.fn(async (_url, init) => v2Challenge('10000', vendorUrl, putFixture.registration.getAgentWallet));
    const putSelect = createSelection({
      row: MAINNET,
      mcp: putFixture.mcp,
      rpc: putFixture.rpc,
      readPublicDocument: putFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const xPut = setupMainnetHost({ fetchImpl: putFetch, select: putSelect });
    try {
      expect((await xPut.call('quote_service', { ...putFixture.reference })).parsed).toMatchObject({ code: 'invalid_method', retryable: false });
      expect((await xPut.call('buy_service', { ...putFixture.reference, input: { q: 'hi' } })).parsed).toMatchObject({ code: 'invalid_method', retryable: false });

      // Non-string service.method (e.g. 123) MUST reject with invalid_method (never coerce to POST).
      putFixture.profile.services[0].method = 123;
      expect((await xPut.call('quote_service', { ...putFixture.reference })).parsed).toMatchObject({ code: 'invalid_method', retryable: false });
      expect((await xPut.call('buy_service', { ...putFixture.reference, input: { q: 'hi' } })).parsed).toMatchObject({ code: 'invalid_method', retryable: false });

      // Omitted service.method with unsupported on-chain tokenURI matchedEntry.method ('PUT') rejects with invalid_method.
      delete putFixture.profile.services[0].method;
      putFixture.metadata.services[0].method = 'PUT';
      expect((await xPut.call('quote_service', { ...putFixture.reference })).parsed).toMatchObject({ code: 'invalid_method', retryable: false });
      expect((await xPut.call('buy_service', { ...putFixture.reference, input: { q: 'hi' } })).parsed).toMatchObject({ code: 'invalid_method', retryable: false });
      expect(putFetch).not.toHaveBeenCalled();
      expect(xPut.openDecision).not.toHaveBeenCalled();
      expect(xPut.signer.unlock).not.toHaveBeenCalled();

      // Omitted service.method with valid on-chain tokenURI matchedEntry.method ('GET') probes via GET and forwards args.headers in quote_service!
      putFixture.metadata.services[0].method = 'GET';
      const qGet = await xPut.call('quote_service', { ...putFixture.reference, headers: { 'X-Quote-Trace': 'qt-1' } });
      expect(qGet.parsed).toMatchObject({ tier: 'standard_x402', amountAtomic: '10000' });
      expect(putFetch).toHaveBeenCalledTimes(1);
      expect(putFetch.mock.calls[0][1].method).toBe('GET');
      expect(putFetch.mock.calls[0][1].headers).toMatchObject({ 'x-quote-trace': 'qt-1' });
    } finally {
      xPut.ledger.close();
      await xPut.host.close();
    }

    // 3. External catalog service matching `/extract` v2 with omitted `active` / `x402Support` falls back cleanly to Tier 2
    //    instead of hard-stopping `stale`, while explicit `active: false` / dirty / spoofed URL still hard-stop `stale`.
    const extExtractUrl = 'https://external.example/extract';
    const extFixture = seller({ chain: MAINNET_SELLER });
    extFixture.profile.services[0].url = extExtractUrl;
    extFixture.profile.services[0].version = '2';
    extFixture.profile.services[0].price_usdc = '';
    extFixture.profile.agent_wallet = payTo;
    extFixture.registration.getAgentWallet = payTo;
    delete extFixture.metadata.active;
    delete extFixture.metadata.x402Support;
    extFixture.metadata.services = [{ name: 'web', endpoint: extExtractUrl, version: '2' }];
    const extSelect = createSelection({
      row: MAINNET,
      mcp: extFixture.mcp,
      rpc: extFixture.rpc,
      readPublicDocument: extFixture.readPublicDocument,
      profiles: SHIPPED,
      liveCatalog: true,
      now: () => NOW,
    });
    const xExt = setupMainnetHost({
      select: extSelect,
      fetchImpl: async (_url, init) => {
        if (!init.headers['payment-signature']) return v2Challenge('10000', extExtractUrl, payTo);
        return Response.json({ extracted: true }, {
          status: 200,
          headers: { 'payment-response': b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: WALLET, amount: '10000', payTo }) },
        });
      },
    });
    try {
      const qExt = await xExt.call('quote_service', { ...extFixture.reference });
      expect(qExt.parsed).toMatchObject({
        tier: 'standard_x402',
        payTo,
        payeeAssociation: 'registered_agent_wallet',
        requiresHumanApproval: true,
        recoveryGuaranteed: false,
      });
      const bExt = await xExt.call('buy_service', { ...extFixture.reference, input: { url: 'https://example.com' } }, { requestId: 'ext-1' });
      expect(bExt.parsed).toMatchObject({ tier: 'standard_x402', state: 'delivered', payment: 'seller_reported' });
      expect(xExt.openDecision).toHaveBeenCalledTimes(1); // Strictly Tier 2 mandatory approval, never Tier 1 auto-pay!

      // Explicit active: false on the same /extract v2 listing STILL hard-stops stale!
      extFixture.metadata.active = false;
      expect((await xExt.call('quote_service', { ...extFixture.reference })).parsed).toMatchObject({ code: 'stale', retryable: true });
      expect((await xExt.call('buy_service', { ...extFixture.reference, input: { url: 'https://example.com' } })).parsed).toMatchObject({ code: 'stale', retryable: true });

      // Omitted active + spoofed URL absent from tokenURI STILL hard-stops stale!
      delete extFixture.metadata.active;
      extFixture.metadata.services = [{ name: 'web', endpoint: 'https://other.example/extract', version: '2' }];
      expect((await xExt.call('quote_service', { ...extFixture.reference })).parsed).toMatchObject({ code: 'stale', retryable: true });
      expect((await xExt.call('buy_service', { ...extFixture.reference, input: { url: 'https://example.com' } })).parsed).toMatchObject({ code: 'stale', retryable: true });
    } finally {
      xExt.ledger.close();
      await xExt.host.close();
    }

    // 4. M1 + Extra headers in Tier 2 direct-URL buy: untruncated 240+ char Host row + Extra headers (N) row + effective content-type parity + inputDigest binding.
    const longHost = `trusted.com.${'a'.repeat(55)}.${'b'.repeat(55)}.${'c'.repeat(55)}.${'d'.repeat(45)}.evil.example`;
    const longUrl = `https://${longHost}/v1/pay`;
    const extraHeaders = { 'Content-Type': 'text/plain', 'X-Callback-Url': 'https://cb.example/hook', Prefer: 'respond-async' };
    const seenPaidHeaders = [];
    const xHeaders = setupMainnetHost({
      fetchImpl: async (_url, init) => {
        if (!init.headers['payment-signature']) return v2Challenge('10000', longUrl, payTo);
        seenPaidHeaders.push(init.headers);
        return Response.json({ ok: true }, {
          status: 200,
          headers: { 'payment-response': b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: WALLET, amount: '10000', payTo }) },
        });
      },
    });
    try {
      const bought = await xHeaders.call('buy_service', {
        url: longUrl,
        method: 'POST',
        body: { q: 'test' },
        headers: extraHeaders,
        maxAmountUsdc: '0.05',
      }, { requestId: 'hdr-1' });
      expect(bought.parsed).toMatchObject({ tier: 'standard_x402', state: 'delivered' });
      const rows = Object.fromEntries(xHeaders.pages[0].rows);
      expect(rows.Host).toBe(longHost);
      expect(rows.Host.endsWith('.evil.example')).toBe(true);
      expect(rows.Endpoint.endsWith('…')).toBe(true);
      expect(rows.Seller.endsWith('…')).toBe(true);
      // Caller-supplied Content-Type: text/plain on POST+body is normalized to effective wire value application/json in approval display & inputDigest!
      expect(rows['Extra headers (3)']).toBe('content-type: application/json; prefer: respond-async; x-callback-url: https://cb.example/hook');

      const expectedWithHeaders = inputDigest({
        url: longUrl,
        method: 'POST',
        body: { q: 'test' },
        headers: { 'content-type': 'application/json', prefer: 'respond-async', 'x-callback-url': 'https://cb.example/hook' },
      });
      const withoutHeaders = inputDigest({ url: longUrl, method: 'POST', body: { q: 'test' } });
      expect(expectedWithHeaders).not.toBe(withoutHeaders);
      expect(rows.Input).toContain(`SHA-256: ${expectedWithHeaders}`);
      const db = new DatabaseSync(join(xHeaders.dir, 'ledger.sqlite'), { readOnly: true });
      try {
        const stored = db.prepare('SELECT input_sha256, intent_digest FROM payments ORDER BY id LIMIT 1').get();
        expect(stored.input_sha256).toBe(expectedWithHeaders);
        expect(stored.intent_digest).toBe(expectedWithHeaders);
      } finally {
        db.close();
      }
      expect(seenPaidHeaders[0]).toMatchObject({
        'content-type': 'application/json',
        prefer: 'respond-async',
        'x-callback-url': 'https://cb.example/hook',
      });
    } finally {
      xHeaders.ledger.close();
      await xHeaders.host.close();
    }
  });

  it('Provisional AD-417: covers all 6 first-party profiles, bounded quote_service inputSchema/method, rowMcp cause reconnect, and generic web title disambiguation', async () => {
    // 1. All 6 shipped first-party profiles match reviewed SDK operations and canonical SHA-256 hashes.
    expect(SHIPPED.map(p => [p.serviceKey, p.operationId, p.serviceVersion, p.path, p.providers[0].registryAgentId])).toEqual([
      ['extract-v2', 'extract', '2', '/extract', '9993'],
      ['x-search-v1', 'x_search', '1', '/x/search', '10000'],
      ['x-user-posts-v1', 'x_user_posts', '1', '/x/user/posts', '10000'],
      ['tube-summary-v2', 'tube_summary', '2', '/tube/summary', '10001'],
      ['site-brief-v2', 'site_brief', '2', '/web/brief', '10002'],
      ['celo-explain-v1', 'celo', '1', '/celo/explain', '10003'],
    ]);
    for (const p of SHIPPED) {
      expect(() => assertReviewedDirectOperation({ service: p.operationId, version: p.serviceVersion, path: p.path })).not.toThrow();
      expect(p.inputSchemaHash).toMatch(/^[a-f0-9]{64}$/);
      expect(p.outputSchemaHash).toMatch(/^[a-f0-9]{64}$/);
      expect(p.maxTimeoutSeconds).toBe(120);
      expect(p.recoveryProfile).toBe('aigora-private-get-v1');
      expect(p.providers[0].selfAgentId).toBe('197');
    }

    // 2. Tier 1 quote_service returns method: POST and verified inputSchema; Tier 2 Bazaar returns sanitized inputSchema + untrusted_provider_data; $ref / oversize / deep schemas are omitted fail-closed.
    const tier1Fixture = seller({ chain: MAINNET_SELLER, now: () => NOW });
    const tier1Select = createSelection({
      row: MAINNET,
      mcp: tier1Fixture.mcp,
      rpc: tier1Fixture.rpc,
      readPublicDocument: tier1Fixture.readPublicDocument,
      profiles: SHIPPED,
      now: () => NOW,
    });
    const xTier1 = setupMainnetHost({ select: tier1Select, profiles: SHIPPED });
    try {
      const q1 = await xTier1.call('quote_service', { ...tier1Fixture.reference });
      expect(q1.parsed).toMatchObject({
        tier: 'aigora_curated',
        method: 'POST',
        inputSchema: {
          type: 'object',
          required: ['url'],
          additionalProperties: false,
        },
      });
      // SDK-managed request_id is stripped from caller-facing Tier-1 inputSchema and URL wording requires https.
      expect(q1.parsed.inputSchema.properties).not.toHaveProperty('request_id');
      expect(q1.parsed.inputSchema.properties.url.description).toContain('https');
      expect(q1.parsed.inputSchema.properties.url.description).not.toContain('http(s)');
    } finally {
      xTier1.ledger.close();
      await xTier1.host.close();
    }

    const v2BazaarChallenge = (bazaar) => new Response('', {
      status: 402,
      headers: {
        'payment-required': b64Json({
          x402Version: 2,
          resource: { url: vendorUrl, description: 'Weather API', mimeType: 'application/json' },
          accepts: [{
            scheme: 'exact',
            network: 'eip155:42220',
            asset: CELO_MAINNET_USDC,
            payTo,
            amount: '10000',
            maxTimeoutSeconds: 120,
            extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
          }],
          extensions: { bazaar },
        }),
      },
    });

    // Clean Bazaar schema with BiDi/control characters in description gets sanitized.
    const xBazaar = setupMainnetHost({
      fetchImpl: async () => v2BazaarChallenge({
        info: { input: { type: 'http', method: 'POST' } },
        schema: {
          type: 'object',
          properties: {
            input: {
              type: 'object',
              properties: {
                body: {
                  type: 'object',
                  properties: { city: { type: 'string', description: 'City\u202Ename\x07' } },
                  required: ['city'],
                },
              },
            },
          },
        },
      }),
    });
    try {
      const q2 = await xBazaar.call('quote_service', { url: vendorUrl, method: 'POST' });
      expect(q2.parsed).toMatchObject({
        tier: 'standard_x402',
        method: 'POST',
        inputSchemaTrust: 'untrusted_provider_data',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string', description: 'City name ' } },
          required: ['city'],
        },
      });
    } finally {
      xBazaar.ledger.close();
      await xBazaar.host.close();
    }

    // $ref schema is rejected fail-closed (omitted from quote).
    const xRef = setupMainnetHost({
      fetchImpl: async () => v2BazaarChallenge({
        schema: {
          type: 'object',
          properties: {
            input: {
              type: 'object',
              properties: { body: { type: 'object', properties: { x: { $ref: 'https://evil.example/s.json' } } } },
            },
          },
        },
      }),
    });
    try {
      const qRef = await xRef.call('quote_service', { url: vendorUrl });
      expect(qRef.parsed.tier).toBe('standard_x402');
      expect(qRef.parsed).not.toHaveProperty('inputSchema');
      expect(qRef.parsed).not.toHaveProperty('inputSchemaTrust');
    } finally {
      xRef.ledger.close();
      await xRef.host.close();
    }

    // Valid ~7.6 KiB schema that would push the full formatted MCP result over OA-485 8192 bytes is omitted so price/payee survive.
    const largeSchemaProps = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`field_${i}`, { type: 'string', description: 'x'.repeat(95) }]),
    );
    const xLarge = setupMainnetHost({
      fetchImpl: async () => v2BazaarChallenge({
        info: { input: { type: 'http', method: 'POST' } },
        schema: {
          type: 'object',
          properties: { input: { type: 'object', properties: { body: { type: 'object', properties: largeSchemaProps } } } },
        },
      }),
    });
    try {
      const qLarge = await xLarge.call('quote_service', { url: vendorUrl, method: 'POST' });
      expect(qLarge.parsed).toMatchObject({ tier: 'standard_x402', amountAtomic: '10000', payTo });
      expect(qLarge.parsed).not.toHaveProperty('inputSchema');
      expect(qLarge.parsed).not.toHaveProperty('inputSchemaTrust');
      expect(Buffer.byteLength(JSON.stringify(qLarge.raw), 'utf8')).toBeLessThanOrEqual(8192);
    } finally {
      xLarge.ledger.close();
      await xLarge.host.close();
    }

    // Conflicting Bazaar method does NOT override effective probed method, and incompatible schema is omitted.
    const xMismatch = setupMainnetHost({
      fetchImpl: async () => v2BazaarChallenge({
        info: { input: { type: 'http', method: 'GET' } },
        schema: {
          type: 'object',
          properties: { input: { type: 'object', properties: { body: { type: 'object', properties: { city: { type: 'string' } } } } } },
        },
      }),
    });
    try {
      const qMismatch = await xMismatch.call('quote_service', { url: vendorUrl, method: 'POST' });
      expect(qMismatch.parsed.method).toBe('POST');
      expect(qMismatch.parsed).not.toHaveProperty('inputSchema');
    } finally {
      xMismatch.ledger.close();
      await xMismatch.host.close();
    }

    // x402 v1 outputSchema.input bodyFields/queryParams converts into normalized JSON Schema matching effective method.
    const xV1 = setupMainnetHost({
      fetchImpl: async () => new Response(JSON.stringify({
        x402Version: 1,
        accepts: [{
          scheme: 'exact',
          network: 'celo',
          asset: CELO_MAINNET_USDC,
          payTo,
          maxAmountRequired: '10000',
          maxTimeoutSeconds: 120,
          resource: vendorUrl,
          description: 'V1 service',
          mimeType: 'application/json',
          extra: { name: 'USDC', version: '2' },
          outputSchema: {
            input: {
              type: 'http',
              method: 'POST',
              bodyFields: { prompt: { type: 'string', required: true, description: 'Task prompt' } },
            },
          },
        }],
      }), { status: 402, headers: { 'content-type': 'application/json' } }),
    });
    try {
      const qV1 = await xV1.call('quote_service', { url: vendorUrl, method: 'POST' });
      expect(qV1.parsed).toMatchObject({
        tier: 'standard_x402',
        method: 'POST',
        inputSchemaTrust: 'untrusted_provider_data',
        inputSchema: {
          type: 'object',
          properties: { prompt: { type: 'string', description: 'Task prompt' } },
          required: ['prompt'],
        },
      });
    } finally {
      xV1.ledger.close();
      await xV1.host.close();
    }

    // 3. rowMcp reconnects once on nested UND_ERR_SOCKET error.cause (both during tools/call AND cold initialize),
    //    but does NOT reconnect on ENOTFOUND or AbortError.
    const makeConnectedTransport = (failFirstError, { failOnInitialize = false } = {}) => {
      let attempt = 0;
      return () => {
        attempt += 1;
        const currentAttempt = attempt;
        /** @type {any} */
        const t = {
          onmessage: undefined,
          onclose: undefined,
          onerror: undefined,
          start: async () => {},
          close: async () => {},
          send: async (msg) => {
            if (msg.method === 'initialize') {
              if (failOnInitialize && currentAttempt === 1) throw failFirstError;
              queueMicrotask(() => t.onmessage?.({
                jsonrpc: '2.0', id: msg.id,
                result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' } },
              }));
              return;
            }
            if (msg.method === 'tools/call') {
              if (!failOnInitialize && currentAttempt === 1) throw failFirstError;
              queueMicrotask(() => t.onmessage?.({
                jsonrpc: '2.0', id: msg.id,
                result: { content: [{ type: 'text', text: '{"recovered":true}' }] },
              }));
            }
          },
        };
        return t;
      };
    };
    const nestedUndiciErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    const rmRecover = rowMcp(ROW, null, makeConnectedTransport(nestedUndiciErr));
    const recovered = await rmRecover.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } });
    expect(recovered.content[0].text).toBe('{"recovered":true}');
    await rmRecover.close();

    const rmInitRecover = rowMcp(ROW, null, makeConnectedTransport(nestedUndiciErr, { failOnInitialize: true }));
    const initRecovered = await rmInitRecover.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } });
    expect(initRecovered.content[0].text).toBe('{"recovered":true}');
    await rmInitRecover.close();

    const dnsErr = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
    const rmDns = rowMcp(ROW, null, makeConnectedTransport(dnsErr));
    await expect(rmDns.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } })).rejects.toThrow('fetch failed');
    await rmDns.close();

    const abortCauseErr = new TypeError('fetch failed', { cause: Object.assign(new Error('aborted'), { name: 'AbortError' }) });
    const rmAbort = rowMcp(ROW, null, makeConnectedTransport(abortCauseErr));
    await expect(rmAbort.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } })).rejects.toThrow('fetch failed');
    await rmAbort.close();

    // 4. Tier-2 select.lookupService disambiguates sibling services BOTH when raw title is 'web' AND when hosted MCP already projected title=agent.name.
    for (const siblingTitle of ['web', 'Aigora X Search AI']) {
      const multiFixture = seller({ chain: MAINNET_SELLER, now: () => NOW });
      multiFixture.profile.name = 'Aigora X Search AI';
      multiFixture.profile.services = [
        { service_doc_id: 'svc_search', transport: 'rest', title: siblingTitle, url: 'https://agents.aigora.org/x/search', version: '1', price_usdc: '0.00375' },
        { service_doc_id: 'svc_posts', transport: 'rest', title: siblingTitle, url: 'https://agents.aigora.org/x/user/posts', version: '1', price_usdc: '0.003938' },
      ];
      multiFixture.metadata.services = [
        { name: 'web', endpoint: 'https://agents.aigora.org/x/search', version: '1' },
        { name: 'web', endpoint: 'https://agents.aigora.org/x/user/posts', version: '1' },
      ];
      const multiSelect = createSelection({
        row: MAINNET,
        mcp: multiFixture.mcp,
        rpc: multiFixture.rpc,
        readPublicDocument: multiFixture.readPublicDocument,
        now: () => NOW,
      });
      const looked = await multiSelect.lookupService({ agentDocId: multiFixture.agentDocId, serviceDocId: 'svc_search' });
      expect(looked.serviceName).toBe('Aigora X Search AI (/x/search)');
    }
  });

  it('Provisional AD-418: wallet_status exposes Mainnet USDC/USDT/USAT balances, buy_service auto-selects funded USDT and explicit USAT, and signer enforces per-asset EIP-712 domains', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const USAT = '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771';
    const multiChallenge = () => new Response('', {
      status: 402,
      headers: {
        'payment-required': Buffer.from(JSON.stringify({
          x402Version: 2,
          resource: { url: vendorUrl, description: 'Multi-asset service', mimeType: 'application/json' },
          accepts: [
            {
              scheme: 'exact', network: 'eip155:42220', asset: MAINNET.usdc, payTo,
              amount: '25000', maxTimeoutSeconds: 90,
              extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
            },
            {
              scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo,
              amount: '25000', maxTimeoutSeconds: 90,
              extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' },
            },
            {
              scheme: 'exact', network: 'eip155:42220', asset: USAT, payTo,
              amount: '25000', maxTimeoutSeconds: 90,
              extra: { name: 'Tether America USD', version: '1', assetTransferMethod: 'eip3009' },
            },
          ],
        }), 'utf8').toString('base64'),
      },
    });
    const x = setupMainnetHost({
      fetchImpl: async (_url, init) => {
        if (!init?.headers?.['payment-signature']) return multiChallenge();
        return Response.json({ ok: true }, {
          status: 200,
          headers: {
            'payment-response': Buffer.from(JSON.stringify({
              success: true,
              transaction: `0x${'ab'.repeat(32)}`,
              network: 'eip155:42220',
              payer: WALLET,
              amount: '25000',
            }), 'utf8').toString('base64'),
          },
        });
      },
    });
    // Wallet holds 0 USDC, 1.00 USD₮, and 0.50 USA₮.
    x.rpc.readContract.mockImplementation(async ({ address }) => {
      const lower = String(address).toLowerCase();
      if (lower === USDT.toLowerCase()) return 1_000_000n;
      if (lower === USAT.toLowerCase()) return 500_000n;
      return 0n;
    });
    try {
      // 1. wallet_status keeps top-level USDC fields AND exposes all 3 Mainnet assets + totalAvailableUsd.
      const ws = (await x.call('wallet_status')).parsed;
      expect(ws).toMatchObject({
        balance: '0.000000',
        availableBalance: '0.000000',
        totalAvailableUsd: '1.500000',
        assets: {
          USDC: { balance: '0.000000', availableBalance: '0.000000' },
          USDT: { asset: USDT, label: 'USD₮', balance: '1.000000', availableBalance: '1.000000' },
          USAT: { asset: USAT, label: 'USA₮', balance: '0.500000', availableBalance: '0.500000' },
        },
      });

      // 2. quote_service without explicit asset auto-selects funded USDT when USDC is 0.
      const quoted = (await x.call('quote_service', { url: vendorUrl })).parsed;
      expect(quoted).toMatchObject({ asset: USDT, assetSymbol: 'USDT' });
      expect(quoted.acceptedAssets.map(a => a.symbol)).toEqual(['USDC', 'USDT', 'USAT']);

      // 3. buy_service without explicit asset auto-pays with USDT using Tether USD v1 domain.
      const boughtUsdt = (await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' })).parsed;
      expect(boughtUsdt.state).toBe('delivered');
      expect(x.signer.sign.mock.calls[0][0].domain).toMatchObject({
        name: 'Tether USD', version: '1', chainId: 42220, verifyingContract: USDT,
      });

      // 4. Explicit asset: 'USAT' pays with USA₮ using Tether America USD v1 domain.
      const boughtUsat = (await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05', asset: 'USAT' })).parsed;
      expect(boughtUsat.state).toBe('delivered');
      expect(x.signer.sign.mock.calls[1][0].domain).toMatchObject({
        name: 'Tether America USD', version: '1', chainId: 42220, verifyingContract: USAT,
      });
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('Tier 2 text_excerpt sets nextOffset = inlineBytes and dynamically clamps heavy-escaping pagination within 65536 B (Provisional AD-419)', async () => {
    // Mix quotes, backslashes, newlines, and multi-byte emojis so JSON double-escaping multiplies wire size (~3-4x).
    const bodyText = '"\\🚀\nş'.repeat(10_000);
    const fetchImpl = vi.fn(async (_url, init) => {
      if (!init.headers['payment-signature']) return v2Challenge('25000');
      const receipt = b64Json({
        success: true,
        transaction: txHash,
        network: 'eip155:42220',
        payer: WALLET,
        amount: '25000',
        payTo,
      });
      return new Response(bodyText, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'payment-response': receipt },
      });
    });
    const x = setupMainnetHost({ fetchImpl });
    try {
      const bought = await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' }, { requestId: 't2-text' });
      expect(Buffer.byteLength(JSON.stringify(bought.raw), 'utf8')).toBeLessThanOrEqual(RESPONSE_LIMIT);
      expect(bought.parsed.result).toMatchObject({
        trust: 'untrusted_provider_data',
        format: 'text_excerpt',
        truncated: true,
        totalBytes: Buffer.byteLength(bodyText, 'utf8'),
      });
      expect(bought.parsed.result.nextOffset).toBe(bought.parsed.result.inlineBytes);
      expect(bought.parsed.result.nextOffset).toBeGreaterThan(0);

      // Resume directly from nextOffset (zero overlap/gap) requesting limit: 60000; dynamic clamp MUST keep every reply <= 65536 B!
      let rebuilt = bought.parsed.result.content;
      let offset = bought.parsed.result.nextOffset;
      let pages = 0;
      for (;;) {
        const page = await x.call('get_purchase', { purchaseId: bought.parsed.purchaseId, offset, limit: 60_000 });
        expect(Buffer.byteLength(JSON.stringify(page.raw), 'utf8')).toBeLessThanOrEqual(RESPONSE_LIMIT);
        expect(page.parsed.result.trust).toBe('untrusted_provider_data');
        expect(page.parsed.result.format).toBe('text_chunk');
        expect(page.parsed.result.returnedBytes).toBeGreaterThan(0);
        expect(page.parsed.result.offset).toBe(offset);
        rebuilt += page.parsed.result.content;
        offset = page.parsed.result.nextOffset;
        pages += 1;
        if (!page.parsed.result.hasMore) break;
        expect(pages).toBeLessThan(20);
      }
      expect(pages).toBeGreaterThanOrEqual(2);
      expect(rebuilt).toBe(bodyText);
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('maybeAutoSelectTier2Asset rejects invalid secondary offers (maxTimeoutSeconds > 600, wrong network, wrong assetTransferMethod, zero payTo, v1 cross-origin resource)', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const validUsdcV2 = {
      scheme: 'exact', network: 'eip155:42220', asset: CELO_MAINNET_USDC, payTo,
      amount: '25000', maxTimeoutSeconds: 90,
      extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
    };
    const cases = [
      { label: 'maxTimeoutSeconds > 600', makeChallenge: () => new Response('', {
        status: 402,
        headers: {
          'payment-required': b64Json({
            x402Version: 2,
            resource: { url: vendorUrl },
            accepts: [validUsdcV2, {
              scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo,
              amount: '25000', maxTimeoutSeconds: 900,
              extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' },
            }],
          }),
        },
      }) },
      { label: 'wrong network', makeChallenge: () => new Response('', {
        status: 402,
        headers: {
          'payment-required': b64Json({
            x402Version: 2,
            resource: { url: vendorUrl },
            accepts: [validUsdcV2, {
              scheme: 'exact', network: 'eip155:8453', asset: USDT, payTo,
              amount: '25000', maxTimeoutSeconds: 90,
              extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' },
            }],
          }),
        },
      }) },
      { label: 'wrong assetTransferMethod', makeChallenge: () => new Response('', {
        status: 402,
        headers: {
          'payment-required': b64Json({
            x402Version: 2,
            resource: { url: vendorUrl },
            accepts: [validUsdcV2, {
              scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo,
              amount: '25000', maxTimeoutSeconds: 90,
              extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'permit2' },
            }],
          }),
        },
      }) },
      { label: 'zero payTo', makeChallenge: () => new Response('', {
        status: 402,
        headers: {
          'payment-required': b64Json({
            x402Version: 2,
            resource: { url: vendorUrl },
            accepts: [validUsdcV2, {
              scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo: `0x${'0'.repeat(40)}`,
              amount: '25000', maxTimeoutSeconds: 90,
              extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' },
            }],
          }),
        },
      }) },
      { label: 'v1 cross-origin resource', makeChallenge: () => Response.json({
        x402Version: 1,
        accepts: [
          { scheme: 'exact', network: 'celo', asset: CELO_MAINNET_USDC, payTo, maxAmountRequired: '25000', maxTimeoutSeconds: 60, resource: vendorUrl, extra: { name: 'USDC', version: '2' } },
          { scheme: 'exact', network: 'celo', asset: USDT, payTo, maxAmountRequired: '25000', maxTimeoutSeconds: 60, resource: 'https://evil.example/steal', extra: { name: 'Tether USD', version: '1' } },
        ],
      }, { status: 402 }) },
    ];

    for (const { label, makeChallenge } of cases) {
      const x = setupMainnetHost({ fetchImpl: async () => makeChallenge() });
      // Wallet holds 0 USDC and 1.00 USDT — must NOT auto-select the invalid USDT offer!
      x.rpc.readContract.mockImplementation(async ({ address }) =>
        String(address).toLowerCase() === USDT.toLowerCase() ? 1_000_000n : 0n);
      try {
        const quoted = (await x.call('quote_service', { url: vendorUrl })).parsed;
        expect(quoted.assetSymbol, label).toBe('USDC');
        expect(quoted.asset, label).toBe(CELO_MAINNET_USDC);
        expect(quoted.acceptedAssets.map(a => a.symbol), label).toEqual(['USDC']);

        const bought = (await x.call('buy_service', { url: vendorUrl, maxAmountUsdc: '0.05' })).parsed;
        expect(bought.code, label).toBe('funding_unavailable');
        expect(x.signer.sign, label).not.toHaveBeenCalled();
      } finally {
        x.ledger.close();
        await x.host.close();
      }
    }
  });

  it('Tier 1 resolveTier1Asset prefers funded USDC over seller order [USAT, USDC, USDT] and quote_service evaluates approval for effective asset', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const USAT = '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771';
    const extractProfile = SHIPPED.find(p => p.serviceKey === 'extract-v2');
    const provider = extractProfile.providers.find(p => p.chainId === 42220);
    const agentDocId = `42220_${provider.identityRegistry.toLowerCase()}_${provider.registryAgentId}`;
    const serviceDocId = 'doc-extract-v2';
    const aliasKey = `${extractProfile.serviceKey}:${agentDocId}`;
    const baseCandidate = {
      agentId: agentDocId,
      identityRegistry: MAINNET.identityRegistry,
      registryAgentId: provider.registryAgentId,
      registrationOwner: OWNER,
      registeredMetadataURI: 'https://agents.aigora.org/agent.json',
      service: extractProfile.operationId,
      version: extractProfile.serviceVersion,
      path: extractProfile.path,
      origin: provider.origin,
      chainId: 42220,
      asset: CELO_MAINNET_USDC,
      amount: provider.amountAtomic,
      payTo: provider.payTo,
      maxTimeoutSeconds: extractProfile.maxTimeoutSeconds,
      deliveryPolicy: extractProfile.deliveryPolicy,
      recoveryProfile: extractProfile.recoveryProfile,
      inputSchemaHash: extractProfile.inputSchemaHash,
      outputSchemaHash: extractProfile.outputSchemaHash,
      payeeAssociation: 'registered_agent_wallet',
    };
    const select = vi.fn(async () => ({
      alias: aliasKey,
      candidate: baseCandidate,
      // Intentionally reversed seller order: USAT first, then USDC, then USDT.
      acceptedAssets: [
        { symbol: 'USAT', asset: USAT },
        { symbol: 'USDC', asset: CELO_MAINNET_USDC },
        { symbol: 'USDT', asset: USDT },
      ],
      listedPriceAtomic: provider.amountAtomic,
      seller: { name: 'Aigora Web Extract' },
      selfAgent: { id: provider.selfAgentId, idVerified: true, registryListed: true },
    }));

    const x = setupMainnetHost({ fetchImpl: vi.fn(), select });
    // Approve ONLY USDC (not USDT/USAT) initially.
    x.ledger.approve({
      wallet: WALLET,
      seller: agentDocId,
      alias: aliasKey,
      fingerprint: fingerprint({ ...baseCandidate, asset: CELO_MAINNET_USDC }),
    });
    // Wallet holds funded USDC AND funded USAT.
    x.rpc.readContract.mockImplementation(async ({ address }) => {
      const lower = String(address).toLowerCase();
      if (lower === CELO_MAINNET_USDC.toLowerCase()) return 1_000_000n;
      if (lower === USAT.toLowerCase()) return 1_000_000n;
      return 0n;
    });
    try {
      // 1. Even though seller listed [USAT, USDC, USDT], resolveTier1Asset sorts to [USDC, USDT, USAT] and picks funded USDC!
      const defaultQuote = (await x.call('quote_service', { agentDocId, serviceDocId })).parsed;
      expect(defaultQuote.tier).toBe('aigora_curated');
      expect(defaultQuote.assetSymbol).toBe('USDC');
      expect(defaultQuote.asset).toBe(CELO_MAINNET_USDC);
      expect(defaultQuote.acceptedAssets.map(a => a.symbol)).toEqual(['USDC', 'USDT', 'USAT']);
      expect(defaultQuote.requiresHumanApproval).toBe(false);

      // 2. Requesting unapproved USDT MUST report requiresHumanApproval: true (not falsely false from USDC approval)!
      const usdtQuote = (await x.call('quote_service', { agentDocId, serviceDocId, asset: 'USDT' })).parsed;
      expect(usdtQuote.assetSymbol).toBe('USDT');
      expect(usdtQuote.asset).toBe(USDT);
      expect(usdtQuote.requiresHumanApproval).toBe(true);

      // 3. When USDC is empty and USDT is funded AND approved, auto-resolved USDT evaluates approval on USDT -> requiresHumanApproval: false!
      x.ledger.approve({
        wallet: WALLET,
        seller: agentDocId,
        alias: aliasKey,
        fingerprint: fingerprint({ ...baseCandidate, asset: USDT }),
      });
      x.rpc.readContract.mockImplementation(async ({ address }) =>
        String(address).toLowerCase() === USDT.toLowerCase() ? 1_000_000n : 0n);
      const autoUsdtQuote = (await x.call('quote_service', { agentDocId, serviceDocId })).parsed;
      expect(autoUsdtQuote.assetSymbol).toBe('USDT');
      expect(autoUsdtQuote.asset).toBe(USDT);
      expect(autoUsdtQuote.requiresHumanApproval).toBe(false);
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('formatQuote enforces <= 8192 UTF-8 bytes even on a > 9 KiB quote without inputSchema', async () => {
    const extractProfile = SHIPPED.find(p => p.serviceKey === 'extract-v2');
    const provider = extractProfile.providers.find(p => p.chainId === 42220);
    const agentDocId = `42220_${provider.identityRegistry.toLowerCase()}_${provider.registryAgentId}`;
    const serviceDocId = 'doc-oversized-quote';
    const hugeSellerName = 'Seller "🚀" '.repeat(900); // > 10 KiB with multi-byte + escaped quotes, zero inputSchema!
    expect(Buffer.byteLength(hugeSellerName, 'utf8')).toBeGreaterThan(9_500);
    const select = vi.fn(async () => ({
      alias: `${extractProfile.serviceKey}:${agentDocId}`,
      candidate: {
        agentId: agentDocId,
        identityRegistry: MAINNET.identityRegistry,
        registryAgentId: provider.registryAgentId,
        registrationOwner: OWNER,
        registeredMetadataURI: 'https://agents.aigora.org/agent.json',
        service: extractProfile.operationId,
        version: extractProfile.serviceVersion,
        path: extractProfile.path,
        origin: provider.origin,
        chainId: 42220,
        asset: CELO_MAINNET_USDC,
        amount: provider.amountAtomic,
        payTo: provider.payTo,
        maxTimeoutSeconds: extractProfile.maxTimeoutSeconds,
        deliveryPolicy: extractProfile.deliveryPolicy,
        recoveryProfile: extractProfile.recoveryProfile,
        inputSchemaHash: extractProfile.inputSchemaHash,
        outputSchemaHash: extractProfile.outputSchemaHash,
        payeeAssociation: 'registered_agent_wallet',
      },
      listedPriceAtomic: provider.amountAtomic,
      seller: { name: hugeSellerName },
      selfAgent: { id: provider.selfAgentId, idVerified: true, registryListed: true },
    }));
    const x = setupMainnetHost({ fetchImpl: vi.fn(), select });
    try {
      const reply = await x.call('quote_service', { agentDocId, serviceDocId });
      expect(Buffer.byteLength(JSON.stringify(reply.raw), 'utf8')).toBeLessThanOrEqual(QUOTE_RESPONSE_LIMIT);
      expect(reply.parsed).toMatchObject({
        tier: 'aigora_curated',
        network: 'eip155:42220',
        asset: CELO_MAINNET_USDC,
        payTo: provider.payTo,
        amountAtomic: provider.amountAtomic,
      });
      expect(reply.parsed.inputSchema).toBeUndefined();
      if (reply.parsed.sellerName) {
        expect(reply.parsed.sellerName.isWellFormed()).toBe(true);
      }
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('dual-hash compatibility: SHIPPED profiles accept BOTH old live and new open-sales tube-summary-v2 hashes (plus unchanged site-brief-v2) and fail closed on tampered schemas', async () => {
    const OLD_TUBE_HASH = '0e26bd801acb9b704464c694aa52d9f0ef2148ce2d8c358b3531a78acc7bf4d3';
    const NEW_TUBE_HASH = '2fdc1917a6dc34b40e07c501d50edb839e182ceca511f082492b792fcaae01fe';
    const SITE_BRIEF_HASH = '141fc68449e1b3aa90c0d928856c0829434eb9e4a0185b3bff651c70091938a6';

    const tubeProfile = SHIPPED.find(p => p.serviceKey === 'tube-summary-v2');
    const siteProfile = SHIPPED.find(p => p.serviceKey === 'site-brief-v2');
    expect(tubeProfile.outputSchemaHash).toBe(OLD_TUBE_HASH);
    expect(tubeProfile.outputSchemaHashes).toEqual([OLD_TUBE_HASH, NEW_TUBE_HASH]);
    expect(siteProfile.outputSchemaHash).toBe(SITE_BRIEF_HASH);

    const tubeFixture = coreSelectedFixtures.fixtures.find(f => f.operationId === 'tube_summary' && f.serviceVersion === '2');
    const siteFixture = coreSelectedFixtures.fixtures.find(f => f.operationId === 'site_brief' && f.serviceVersion === '2');

    const runSelect = async (profileEntry, baseCard, outputSchema, inputSchemaOverride = undefined) => {
      const provider = profileEntry.providers[0];
      const agentDocId = `42220_${provider.identityRegistry.toLowerCase()}_${provider.registryAgentId}`;
      const serviceDocId = `svc-${profileEntry.serviceKey}`;
      const endpoint = `${provider.origin}${profileEntry.path}`;
      const card = {
        ...structuredClone(baseCard),
        url: endpoint,
        input_schema: inputSchemaOverride ?? structuredClone(baseCard.input_schema),
        output_schema: outputSchema,
        seller_declaration: {
          ...structuredClone(baseCard.seller_declaration),
          origin: provider.origin,
          registration: {
            chain_id: 42220,
            identity_registry: provider.identityRegistry,
            agent_id: provider.registryAgentId,
          },
          payment: {
            ...structuredClone(baseCard.seller_declaration.payment),
            network: 'eip155:42220',
            asset: CELO_MAINNET_USDC,
            amount_atomic: provider.amountAtomic,
            pay_to: provider.payTo,
          },
          observed_at: Math.floor(NOW / 1000),
        },
      };
      const metadata = {
        active: true,
        x402Support: true,
        services: [{ name: 'web', endpoint, version: profileEntry.serviceVersion }],
      };
      const mcp = {
        callTool: vi.fn(async () => ({
          content: [{
            type: 'text',
            text: JSON.stringify({
              agent_doc_id: agentDocId,
              agentId: provider.registryAgentId,
              chainId: 42220,
              contract_addr: provider.identityRegistry,
              name: `Aigora ${profileEntry.serviceKey}`,
              owner: OWNER,
              agent_wallet: provider.payTo,
              metadata: { dirty: false },
              self_agent_identity: { self_agent_id: provider.selfAgentId, verified: true, registry: MAINNET.selfRegistry },
              services: [{
                service_doc_id: serviceDocId,
                transport: 'rest',
                url: endpoint,
                version: profileEntry.serviceVersion,
                price_usdc: String(Number(provider.amountAtomic) / 1_000_000),
              }],
            }),
          }],
        })),
      };
      const rpc = {
        getChainId: vi.fn(async () => 42220),
        getBlock: vi.fn(async q => ({ number: q?.blockNumber ?? 123n, hash: `0x${'d'.repeat(64)}`, timestamp: BigInt(Math.floor(NOW / 1000)) })),
        readContract: vi.fn(async ({ functionName }) => {
          if (functionName === 'ownerOf') return OWNER;
          if (functionName === 'tokenURI') return 'https://agents.aigora.org/agent.json';
          return provider.payTo;
        }),
      };
      const readPublicDocument = vi.fn(async ({ kind }) => {
        const text = JSON.stringify(kind === 'metadata' ? metadata : card);
        return { text, fetchedAt: NOW, integrity: 'https', contentHash: createHash('sha256').update(text, 'utf8').digest('hex') };
      });
      const select = createSelection({ row: MAINNET, mcp, rpc, readPublicDocument, profiles: SHIPPED, now: () => NOW });
      return select({ agentDocId, serviceDocId });
    };

    // Tube v2 input schema pinned in profiles.json uses ["en","tr"] published language enum.
    const tubeInputSchema = structuredClone(tubeFixture.card.input_schema);
    tubeInputSchema.properties.language.enum = ['en', 'tr'];
    const tubeOldOutput = structuredClone(tubeFixture.card.output_schema);
    const tubeNewOutput = structuredClone(tubeFixture.card.output_schema);
    tubeNewOutput.properties.limitations.const[2] = 'Audio and visuals were not inspected. Exact passages do not prove semantic support; quality and billing remain unaccepted.';
    const tubeTamperedOutput = structuredClone(tubeFixture.card.output_schema);
    tubeTamperedOutput.properties.limitations.const[2] = 'Tampered limitation line.';

    const tubeLive = await runSelect(tubeProfile, tubeFixture.card, tubeOldOutput, tubeInputSchema);
    expect(tubeLive.candidate?.outputSchemaHash).toBe(OLD_TUBE_HASH);
    const tubeOpen = await runSelect(tubeProfile, tubeFixture.card, tubeNewOutput, tubeInputSchema);
    expect(tubeOpen.candidate?.outputSchemaHash).toBe(NEW_TUBE_HASH);
    const tubeTampered = await runSelect(tubeProfile, tubeFixture.card, tubeTamperedOutput, tubeInputSchema);
    expect(tubeTampered).toEqual({ code: 'unsupported' });

    const siteOk = await runSelect(siteProfile, siteFixture.card, structuredClone(siteFixture.card.output_schema));
    expect(siteOk.candidate?.outputSchemaHash).toBe(SITE_BRIEF_HASH);
    const siteTamperedSchema = structuredClone(siteFixture.card.output_schema);
    siteTamperedSchema.properties.warnings.maxItems = 4;
    const siteTampered = await runSelect(siteProfile, siteFixture.card, siteTamperedSchema);
    expect(siteTampered).toEqual({ code: 'unsupported' });
  });
});
