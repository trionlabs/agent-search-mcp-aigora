import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CANONICAL_IDENTITY_REGISTRIES,
  CANONICAL_USDC_BY_CHAIN,
  LAYER_B_HIGH_VALUE_THRESHOLD_ATOMIC,
  RECEIPT_FEEDBACK_DOMAIN_NAME,
  RECEIPT_FEEDBACK_DOMAIN_VERSION,
  RECEIPT_FEEDBACK_PRIMARY_TYPE,
  RECEIPT_FEEDBACK_TAG1,
  RECEIPT_FEEDBACK_TAG2,
  RECEIPT_FEEDBACK_VALUE_DECIMALS,
  buildReceiptFeedbackTypedData,
  computeObjectiveReceiptScore,
  evaluateLayerBFeedbackPrompt,
  normalizeAttestationSignature,
  receiptFeedbackAttestationId,
  serializeReceiptFeedbackPayload,
  validateReceiptFeedbackTypedData,
  verifyReceiptFeedbackAttestation,
  verifySettledReceipt,
} from '../src/direct.js';

const BUYER_ACCOUNT = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const OTHER_ACCOUNT = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const PAY_TO = '0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const TX_HASH = `0x${'ab'.repeat(32)}`;
const NOW_SEC = 1_793_235_600;

const encodeHeader = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');

const expectedTerms = (over = {}) => ({
  chainId: 42220,
  network: 'eip155:42220',
  identityRegistry: CANONICAL_IDENTITY_REGISTRIES[42220],
  agentId: '7',
  serviceDocId: 'svc-extract-v2',
  asset: CANONICAL_USDC_BY_CHAIN[42220],
  payTo: PAY_TO,
  amount: '10000',
  ...over,
});

const settledHeader = (over = {}) => encodeHeader({
  success: true,
  transaction: TX_HASH,
  network: 'eip155:42220',
  payer: BUYER_ACCOUNT.address,
  amount: '10000',
  ...over,
});

describe('Provisional AD-406 — SDK receipt verification (usebuy pattern)', () => {
  it('accepts a settled PAYMENT-RESPONSE header matching payer, payTo, network, asset, and schema', () => {
    const res = verifySettledReceipt({
      paymentResponseHeader: settledHeader(),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 1200,
    });
    expect(res).toEqual({
      ok: true,
      receipt: {
        chainId: 42220,
        identityRegistry: CANONICAL_IDENTITY_REGISTRIES[42220],
        agentId: '7',
        serviceDocId: 'svc-extract-v2',
        paymentTxHash: TX_HASH,
        payer: BUYER_ACCOUNT.address,
        payTo: getAddress(PAY_TO),
        amountAtomic: '10000',
        httpStatus: 200,
        schemaValid: true,
        latencyMs: 1200,
      },
    });
  });

  it('rejects mismatched payer, payTo, network, failed settlement, invalid txHash, and self-attestation', () => {
    expect(verifySettledReceipt({
      paymentResponseHeader: settledHeader({ payer: OTHER_ACCOUNT.address }),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'settlement_payer_mismatch' });

    expect(verifySettledReceipt({
      paymentResponseHeader: settledHeader({ payTo: OTHER_ACCOUNT.address }),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'settlement_payto_mismatch' });

    expect(verifySettledReceipt({
      paymentResponseHeader: settledHeader({ payTo: PAY_TO, recipient: OTHER_ACCOUNT.address }),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'settlement_payto_mismatch' });

    expect(verifySettledReceipt({
      paymentResponseHeader: settledHeader(),
      expected: expectedTerms({ payTo: BUYER_ACCOUNT.address }),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'self_attestation_refused' });

    expect(verifySettledReceipt({
      paymentResponseHeader: settledHeader({ network: 'eip155:11142220' }),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'settlement_network_mismatch' });

    expect(verifySettledReceipt({
      paymentResponseHeader: settledHeader({ success: false, transaction: '', errorReason: 'insufficient_funds' }),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 402,
      schemaValid: false,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'insufficient_funds' });

    expect(verifySettledReceipt({
      paymentResponseHeader: settledHeader({ transaction: '0x1234' }),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'settlement_transaction_invalid' });

    expect(verifySettledReceipt({
      paymentResponseHeader: 'x'.repeat(32_769),
      expected: expectedTerms(),
      signerAddress: BUYER_ACCOUNT.address,
      httpStatus: 200,
      schemaValid: true,
      latencyMs: 500,
    })).toEqual({ ok: false, reason: 'settlement_invalid' });
  });
});

describe('Provisional AD-406 — objective score (AD-079 C1 parity)', () => {
  it('computes deterministic 0..100 score with valueDecimals=0, tag1=starred, tag2=service', () => {
    expect(computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs: 1_200 }))
      .toEqual({ value: 100, valueDecimals: 0, tag1: 'starred', tag2: 'service' });
    expect(computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs: 12_000 }).value).toBe(90);
    expect(computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs: 25_000 }).value).toBe(80);
    expect(computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs: 45_000 }).value).toBe(70);
    expect(computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs: 75_000 }).value).toBe(60);
    expect(computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: false, latencyMs: 200 }).value).toBe(20);
    expect(computeObjectiveReceiptScore({ httpStatus: 503, schemaValid: false, latencyMs: 200 }).value).toBe(0);
  });
});

describe('Provisional AD-406 — EIP-712 attestation sign & verify', () => {
  const sampleTypedData = (over = {}) => buildReceiptFeedbackTypedData({
    chainId: 42220,
    identityRegistry: CANONICAL_IDENTITY_REGISTRIES[42220],
    agentId: '7',
    serviceDocId: 'svc-extract-v2',
    paymentTxHash: TX_HASH,
    payer: BUYER_ACCOUNT.address,
    payTo: PAY_TO,
    amountAtomic: '10000',
    httpStatus: 200,
    schemaValid: true,
    latencyMs: 1200,
    value: 100,
    valueDecimals: RECEIPT_FEEDBACK_VALUE_DECIMALS,
    tag1: RECEIPT_FEEDBACK_TAG1,
    tag2: RECEIPT_FEEDBACK_TAG2,
    issuedAt: NOW_SEC,
    ...over,
  });

  it('signs and verifies an EIP-712 ReceiptFeedbackAttestation with 0 CELO gas', async () => {
    const typedData = sampleTypedData();
    expect(typedData.domain).toEqual({
      name: RECEIPT_FEEDBACK_DOMAIN_NAME,
      version: RECEIPT_FEEDBACK_DOMAIN_VERSION,
      chainId: 42220,
      verifyingContract: CANONICAL_IDENTITY_REGISTRIES[42220],
    });
    expect(typedData.primaryType).toBe(RECEIPT_FEEDBACK_PRIMARY_TYPE);

    const signature = await BUYER_ACCOUNT.signTypedData(typedData);
    // Cross-package golden EIP-712 parity vector (pinned identically in packages/pay and functions/test).
    expect(signature).toBe('0x8ccc229ed00681b9f97f46df3a7dd2550b6ad53362e649d686674ee621f4180b691a934e5ad53eaf4d85a455d59d4090100632ee130fad7379570751acc16c211b');
    const verified = await verifyReceiptFeedbackAttestation({
      typedData,
      signature,
      expectedPayer: BUYER_ACCOUNT.address,
      expectedPayTo: PAY_TO,
      expectedChainId: 42220,
      nowSeconds: NOW_SEC + 30,
    });
    expect(verified.ok).toBe(true);
    expect(verified.signer).toBe(BUYER_ACCOUNT.address);
    expect(verified.attestationId).toBe(receiptFeedbackAttestationId(42220, TX_HASH));

    const serialized = serializeReceiptFeedbackPayload({ typedData, signature });
    expect(serialized.message.agentId).toBe('7');
    expect(serialized.message.amountAtomic).toBe('10000');
    expect(serialized.message.issuedAt).toBe(String(NOW_SEC));
  });

  it('rejects tampered message, wrong signer, extra keys, bad tags/decimals, high-s malleability, and stale clocks', async () => {
    const typedData = sampleTypedData();
    const signature = await BUYER_ACCOUNT.signTypedData(typedData);

    // Mutated score fails signer recovery against payer
    const tampered = sampleTypedData({ value: 50 });
    expect(await verifyReceiptFeedbackAttestation({ typedData: tampered, signature, nowSeconds: NOW_SEC }))
      .toEqual({ ok: false, reason: 'signer_mismatch' });

    // Signed by another account fails signer recovery against message.payer
    const otherSig = await OTHER_ACCOUNT.signTypedData(typedData);
    expect(await verifyReceiptFeedbackAttestation({ typedData, signature: otherSig, nowSeconds: NOW_SEC }))
      .toEqual({ ok: false, reason: 'signer_mismatch' });

    // Future / expired timestamp rejected
    expect(await verifyReceiptFeedbackAttestation({ typedData, signature, nowSeconds: NOW_SEC - 301 }))
      .toEqual({ ok: false, reason: 'issued_at_in_future' });
    expect(await verifyReceiptFeedbackAttestation({ typedData, signature, nowSeconds: NOW_SEC + 86_401 }))
      .toEqual({ ok: false, reason: 'attestation_expired' });

    // Extra domain or message keys rejected
    expect(() => validateReceiptFeedbackTypedData({
      ...typedData,
      domain: { ...typedData.domain, salt: TX_HASH },
    })).toThrow('typed_data_refused');
    expect(() => validateReceiptFeedbackTypedData({
      ...typedData,
      message: { ...typedData.message, extra: 'nope' },
    })).toThrow('typed_data_refused');

    // Non-canonical AD-079 C1 fields rejected
    expect(() => sampleTypedData({ value: 101 })).toThrow('invalid_value');
    expect(() => sampleTypedData({ valueDecimals: 2 })).toThrow('invalid_value_decimals');
    expect(() => sampleTypedData({ tag1: 'custom' })).toThrow('invalid_tag');
    expect(() => sampleTypedData({ tag2: 'bounty' })).toThrow('invalid_tag');
    expect(() => sampleTypedData({ identityRegistry: OTHER_ACCOUNT.address })).toThrow('invalid_registry');
    expect(() => sampleTypedData({ serviceDocId: 'a/b' })).toThrow('invalid_service_doc_id');
    expect(() => sampleTypedData({ serviceDocId: '..' })).toThrow('invalid_service_doc_id');
    expect(() => sampleTypedData({ serviceDocId: '__reserved__' })).toThrow('invalid_service_doc_id');

    // High-s signature rejected by canonical ECDSA normalizer
    const highS = `0x${'11'.repeat(32)}${'ff'.repeat(32)}1b`;
    expect(normalizeAttestationSignature(highS)).toBeNull();
    expect(await verifyReceiptFeedbackAttestation({ typedData, signature: highS, nowSeconds: NOW_SEC }))
      .toEqual({ ok: false, reason: 'invalid_signature' });
  });
});

describe('Provisional AD-406 — Layer B exception-only quality prompt', () => {
  it('never prompts on routine $0.01 or <= $0.50 delivered calls', () => {
    expect(LAYER_B_HIGH_VALUE_THRESHOLD_ATOMIC).toBe(500_000n);
    expect(evaluateLayerBFeedbackPrompt({ amountAtomic: '10000', delivered: true })).toEqual({ prompt: false, reason: null });
    expect(evaluateLayerBFeedbackPrompt({ amountAtomic: '500000', delivered: true })).toEqual({ prompt: false, reason: null });
  });

  it('prompts only on > $0.50 high-value jobs, failures, or low confidence with user-funded CELO only', () => {
    expect(evaluateLayerBFeedbackPrompt({ amountAtomic: '500001', delivered: true })).toEqual({
      prompt: true,
      reason: 'high_value',
      thresholdAtomic: '500000',
      anchorFunding: 'user_funded_celo_only',
      optionalTool: 'give_feedback_intent',
    });
    expect(evaluateLayerBFeedbackPrompt({ amountAtomic: '10000', delivered: false, failed: true })).toEqual({
      prompt: true,
      reason: 'execution_failure',
      thresholdAtomic: '500000',
      anchorFunding: 'user_funded_celo_only',
      optionalTool: 'give_feedback_intent',
    });
    expect(evaluateLayerBFeedbackPrompt({ amountAtomic: '10000', delivered: true, lowConfidence: true })).toEqual({
      prompt: true,
      reason: 'low_confidence',
      thresholdAtomic: '500000',
      anchorFunding: 'user_funded_celo_only',
      optionalTool: 'give_feedback_intent',
    });
  });
});
