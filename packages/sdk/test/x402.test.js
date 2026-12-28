import { describe, expect, it, vi } from 'vitest';
import {
  celoNetwork,
  CELO_MAINNET_USDC,
  CELO_MAINNET_USDT,
  CELO_MAINNET_USAT,
  CELO_SEPOLIA_USDC,
  CELO_USDC_DECIMALS,
  createExactEvmPaymentPayload,
  decodePaymentRequired,
  decodePaymentResponse,
  encodePaymentSignature,
  findCeloX402Asset,
  matchPaymentRequired,
  proposalPaymentExpectation,
  selectCeloX402Offer,
  validatePaymentPayload,
  validateSettlement,
  X402_ASSET_TRANSFER_METHOD,
} from '../src/index.js';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';

const NOW = 1_700_000_000;
const PAYER = `0x${'1'.repeat(40)}`;
const PAY_TO = `0x${'2'.repeat(40)}`;
const ASSET = CELO_SEPOLIA_USDC;
const TX = `0x${'a'.repeat(64)}`;

const proposal = (over = {}) => ({
  service: { endpoint: 'https://agent.example.com/run' },
  price: { amount: '5.00', currency: 'USDC', chainId: 11142220, tokenAddress: ASSET },
  expires_at: NOW + 600,
  ...over,
});

function challenge(over = {}) {
  return {
    x402Version: 2,
    resource: { url: 'https://agent.example.com/run', description: 'Run service', mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact', network: 'eip155:11142220', amount: '5000000', asset: ASSET,
      payTo: PAY_TO, maxTimeoutSeconds: 60,
      extra: { name: 'USDC', version: '2', assetTransferMethod: X402_ASSET_TRANSFER_METHOD },
    }],
    extensions: {},
    ...over,
  };
}

describe('x402 v2 proposal/challenge binding', () => {
  it('derives CAIP-2, atomic amount, asset and payTo from the proposal + registered DM peer', () => {
    expect(celoNetwork(42220)).toBe('eip155:42220');
    expect(proposalPaymentExpectation({ proposal: proposal(), payTo: PAY_TO })).toEqual({
      resourceUrl: 'https://agent.example.com/run', amount: '5000000', asset: ASSET.toLowerCase(),
      network: 'eip155:11142220', payTo: PAY_TO, expiresAt: NOW + 600,
      tokenName: 'USDC', tokenVersion: '2',
    });
    expect(CELO_USDC_DECIMALS).toBe(6);
    expect(() => proposalPaymentExpectation({
      proposal: proposal({ price: { ...proposal().price, tokenAddress: `0x${'3'.repeat(40)}` } }),
      payTo: PAY_TO,
    })).toThrow('proposal_asset_unsupported');
  });

  it('rejects empty, zero, negative, over-precision and malformed USDC amounts', () => {
    const invalid = ['', '0', '0.000000', '-1', '+1', '1.0000001', '1.', '.1', '1e2', ' 1', '1 ', 'NaN', 5, null, undefined];
    for (const amount of invalid) {
      expect(() => proposalPaymentExpectation({
        proposal: proposal({ price: { ...proposal().price, amount } }),
        payTo: PAY_TO,
      })).toThrow('proposal_amount_invalid');
    }
    expect(proposalPaymentExpectation({
      proposal: proposal({ price: { ...proposal().price, amount: '0.000001' } }),
      payTo: PAY_TO,
    }).amount).toBe('1');
  });

  it('rejects malformed expiry values at the unsigned challenge boundary', () => {
    for (const expires_at of [1.5, NaN, Infinity, '1700000600', null, undefined]) {
      const expected = proposalPaymentExpectation({ proposal: proposal({ expires_at }), payTo: PAY_TO });
      expect(matchPaymentRequired(challenge(), expected, NOW)).toEqual({ ok: false, reason: 'proposal_expiry_invalid' });
    }
    const nonPositive = proposalPaymentExpectation({ proposal: proposal({ expires_at: 0 }), payTo: PAY_TO });
    expect(matchPaymentRequired(challenge(), nonPositive, NOW)).toEqual({ ok: false, reason: 'proposal_expired' });
  });

  it('accepts one exact EIP-3009 choice and rejects every proposal-critical mismatch before signing', () => {
    const expected = proposalPaymentExpectation({ proposal: proposal(), payTo: PAY_TO });
    expect(matchPaymentRequired(challenge(), expected, NOW)).toMatchObject({ ok: true });
    const cases = [
      challenge({ resource: { url: 'https://evil.example/run' } }),
      challenge({ accepts: [{ ...challenge().accepts[0], amount: '5000001' }] }),
      challenge({ accepts: [{ ...challenge().accepts[0], asset: `0x${'4'.repeat(40)}` }] }),
      challenge({ accepts: [{ ...challenge().accepts[0], network: 'eip155:42220' }] }),
      challenge({ accepts: [{ ...challenge().accepts[0], payTo: `0x${'5'.repeat(40)}` }] }),
      challenge({ accepts: [{ ...challenge().accepts[0], extra: { ...challenge().accepts[0].extra, assetTransferMethod: 'permit2' } }] }),
      challenge({ accepts: [{ ...challenge().accepts[0], maxTimeoutSeconds: 601 }] }),
      challenge({ accepts: [{ ...challenge().accepts[0], extra: { ...challenge().accepts[0].extra, name: 'USD Coin' } }] }),
      challenge({ accepts: [{ ...challenge().accepts[0], extra: { ...challenge().accepts[0].extra, version: '1' } }] }),
    ];
    for (const value of cases) expect(matchPaymentRequired(value, expected, NOW).ok).toBe(false);
  });

  it('rejects expired or over-10-minute unsigned proposal windows before signing', () => {
    const expired = proposalPaymentExpectation({ proposal: proposal({ expires_at: NOW }), payTo: PAY_TO });
    expect(matchPaymentRequired(challenge(), expired, NOW)).toEqual({ ok: false, reason: 'proposal_expired' });

    const tooLong = proposalPaymentExpectation({ proposal: proposal({ expires_at: NOW + 601 }), payTo: PAY_TO });
    expect(matchPaymentRequired(challenge(), tooLong, NOW)).toEqual({ ok: false, reason: 'proposal_expiry_invalid' });
  });

  it('round-trips official base64 PAYMENT-* header values', () => {
    const required = challenge();
    const settlement = { success: true, transaction: TX, network: 'eip155:11142220', payer: PAYER };
    expect(decodePaymentRequired(encodePaymentRequiredHeader(/** @type {any} */ (required)))).toEqual(required);
    expect(decodePaymentResponse(encodePaymentResponseHeader(/** @type {any} */ (settlement)))).toEqual(settlement);
  });
});

describe('x402 v2 official exact/EIP-3009 buyer payload', () => {
  it('uses TransferWithAuthorization and emits a base64 PAYMENT-SIGNATURE payload', async () => {
    const signTypedData = vi.fn(async () => `0x${'b'.repeat(130)}`);
    const required = challenge();
    const matched = matchPaymentRequired(
      required,
      proposalPaymentExpectation({ proposal: proposal(), payTo: PAY_TO }),
      NOW,
    );
    expect(matched.ok).toBe(true);
    const payload = await createExactEvmPaymentPayload({
      paymentRequired: required,
      requirement: matched.requirement,
      signer: { address: PAYER, signTypedData },
    });

    expect(signTypedData).toHaveBeenCalledWith(expect.objectContaining({ primaryType: 'TransferWithAuthorization' }));
    expect(payload).toMatchObject({
      x402Version: 2,
      resource: required.resource,
      accepted: required.accepts[0],
      payload: { authorization: { from: PAYER, to: PAY_TO, value: '5000000' } },
    });
    expect(typeof encodePaymentSignature(payload)).toBe('string');
    expect(encodePaymentSignature(payload)).not.toContain('{');
    const expected = proposalPaymentExpectation({ proposal: proposal(), payTo: PAY_TO });
    expect(validatePaymentPayload(payload, expected, PAYER)).toEqual({ ok: true });
    const evmPayload = /** @type {any} */ (payload);
    expect(validatePaymentPayload({
      ...evmPayload,
      payload: { ...evmPayload.payload, authorization: { ...evmPayload.payload.authorization, value: '1' } },
    }, expected, PAYER)).toMatchObject({ ok: false });
  });
});

describe('x402 settlement validation', () => {
  const expected = proposalPaymentExpectation({ proposal: proposal(), payTo: PAY_TO });

  it('accepts only a successful receipt for the expected network/payer/amount', () => {
    expect(validateSettlement({ success: true, transaction: TX, network: expected.network, payer: PAYER, amount: expected.amount }, expected, PAYER).ok).toBe(true);
  });

  it('does not treat success=true with a bad tx/network/payer/amount as Paid', () => {
    const values = [
      { success: true, transaction: '', network: expected.network },
      { success: true, transaction: TX, network: 'eip155:42220' },
      { success: true, transaction: TX, network: expected.network },
      { success: true, transaction: TX, network: expected.network, payer: `0x${'9'.repeat(40)}` },
      { success: true, transaction: TX, network: expected.network, amount: '1' },
      { success: false, transaction: '', network: expected.network, errorReason: 'insufficient_funds' },
    ];
    for (const value of values) expect(validateSettlement(value, expected, PAYER).ok).toBe(false);
  });

  it('accepts only a matching transaction-free failure as explicit known-uncharged', () => {
    expect(validateSettlement({
      success: false, transaction: '', network: expected.network, payer: PAYER,
      amount: expected.amount, errorReason: 'insufficient_funds',
    }, expected, PAYER)).toMatchObject({ ok: false, settled: false });
    expect(validateSettlement({
      success: false, transaction: TX, network: expected.network, payer: PAYER,
      amount: expected.amount, errorReason: 'failed',
    }, expected, PAYER)).toMatchObject({ ok: false, settled: 'unknown' });
    expect(validateSettlement({
      success: false, transaction: '', network: expected.network, payer: PAYER,
      amount: expected.amount,
    }, expected, PAYER)).toMatchObject({ ok: false, settled: 'unknown' });
  });
});

describe('Celo multi-stablecoin EIP-3009 allowlist and @celo/buy selection (Provisional AD-418)', () => {
  it('resolves USDC, USDT, and USAT on Celo Mainnet and USDC-only on Celo Sepolia', () => {
    expect(findCeloX402Asset(42220, 'USDC')).toMatchObject({
      symbol: 'USDC', address: CELO_MAINNET_USDC, eip712Name: 'USDC', eip712Version: '2',
    });
    expect(findCeloX402Asset(42220, 'USD₮')).toMatchObject({
      symbol: 'USDT', address: CELO_MAINNET_USDT, eip712Name: 'Tether USD', eip712Version: '1',
    });
    expect(findCeloX402Asset(42220, CELO_MAINNET_USAT.toLowerCase())).toMatchObject({
      symbol: 'USAT', address: CELO_MAINNET_USAT, eip712Name: 'Tether America USD', eip712Version: '1',
    });
    expect(findCeloX402Asset(11142220, 'USDC')?.address).toBe(CELO_SEPOLIA_USDC);
    expect(findCeloX402Asset(11142220, 'USDT')).toBeNull();
    expect(findCeloX402Asset(11142220, 'USAT')).toBeNull();
    expect(findCeloX402Asset(42220, '0x765DE816845861e75A25fCA122bb6898B8B1282a')).toBeNull(); // USDm out of scope
  });

  it('prefers USDC by default, auto-falls back to funded USDT/USAT, honors explicit asset, and rejects duplicate same-asset offers', () => {
    const usdcOffer = { net: { chainId: 42220 }, assetInfo: findCeloX402Asset(42220, 'USDC'), amount: '10000' };
    const usdtOffer = { net: { chainId: 42220 }, assetInfo: findCeloX402Asset(42220, 'USDT'), amount: '10000' };
    const usatOffer = { net: { chainId: 42220 }, assetInfo: findCeloX402Asset(42220, 'USAT'), amount: '10000' };

    // Default without balances prefers USDC even when seller lists USDT/USAT first.
    const def = selectCeloX402Offer([usatOffer, usdtOffer, usdcOffer]);
    expect(def.ok).toBe(true);
    if (def.ok) expect(def.selected.assetInfo.symbol).toBe('USDC');

    // Auto-fallback to USDT when USDC is 0 and USDT covers the price.
    const autoUsdt = selectCeloX402Offer([usdcOffer, usdtOffer, usatOffer], {
      balancesByAsset: { USDC: '0', USDT: '50000', USAT: '50000' },
    });
    expect(autoUsdt.ok && autoUsdt.selected.assetInfo.symbol).toBe('USDT');

    // Auto-fallback to USAT when only USAT covers the price.
    const autoUsat = selectCeloX402Offer([usdcOffer, usdtOffer, usatOffer], {
      balancesByAsset: { USDC: '0', USDT: '5000', USAT: '10000' },
    });
    expect(autoUsat.ok && autoUsat.selected.assetInfo.symbol).toBe('USAT');

    // Explicit asset selection succeeds when offered and fails closed with asset_not_offered when absent.
    const pinned = selectCeloX402Offer([usdcOffer, usdtOffer], { preferredAsset: 'USDT' });
    expect(pinned.ok && pinned.selected.assetInfo.symbol).toBe('USDT');
    expect(selectCeloX402Offer([usdcOffer, usdtOffer], { preferredAsset: 'USAT' })).toEqual({
      ok: false, code: 'asset_not_offered',
    });

    // Duplicate offers for the same asset remain ambiguous.
    expect(selectCeloX402Offer([usdcOffer, { ...usdcOffer, amount: '20000' }])).toEqual({
      ok: false, code: 'ambiguous_payment_requirement',
    });
  });

  it('derives exact EIP-712 Tether domain parameters for USDT and USAT proposals', () => {
    const usdtExpected = proposalPaymentExpectation({
      proposal: proposal({ price: { amount: '1.50', currency: 'USDT', chainId: 42220, tokenAddress: CELO_MAINNET_USDT } }),
      payTo: PAY_TO,
    });
    expect(usdtExpected).toMatchObject({
      asset: CELO_MAINNET_USDT.toLowerCase(),
      tokenName: 'Tether USD',
      tokenVersion: '1',
      amount: '1500000',
    });
    const usatExpected = proposalPaymentExpectation({
      proposal: proposal({ price: { amount: '0.05', currency: 'USAT', chainId: 42220, tokenAddress: CELO_MAINNET_USAT } }),
      payTo: PAY_TO,
    });
    expect(usatExpected).toMatchObject({
      asset: CELO_MAINNET_USAT.toLowerCase(),
      tokenName: 'Tether America USD',
      tokenVersion: '1',
      amount: '50000',
    });
  });
});
