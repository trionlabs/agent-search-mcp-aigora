// Provisional AD-406 — `usebuy` receipt-verification + 0-CELO-gas EIP-712 off-chain feedback attestation
// primitives + Layer B exception-only prompt evaluator.
//
// Strictly isolated from canonical ERC-8004 on-chain NewFeedback indexer counts (AD-076),
// preserves AD-079 C1 scoring parity (0..100 @ valueDecimals=0, tag1='starred', tag2='service'),
// and never introduces Aigora gas subsidy (AD-188).
import { getAddress, recoverTypedDataAddress } from 'viem';
import {
  CELO_CHAIN_IDS,
  CELO_MAINNET_USDC,
  CELO_SEPOLIA_USDC,
  celoNetwork,
  decodePaymentResponse,
  validateSettlement,
} from './x402.js';

export const RECEIPT_FEEDBACK_DOMAIN_NAME = 'AigoraReceiptFeedback';
export const RECEIPT_FEEDBACK_DOMAIN_VERSION = '1';
export const RECEIPT_FEEDBACK_PRIMARY_TYPE = /** @type {const} */ ('ReceiptFeedbackAttestation');
export const RECEIPT_FEEDBACK_VALUE_DECIMALS = 0;
export const RECEIPT_FEEDBACK_TAG1 = 'starred';
export const RECEIPT_FEEDBACK_TAG2 = 'service';
export const RECEIPT_FEEDBACK_MAX_LATENCY_MS = 3_600_000;
export const RECEIPT_FEEDBACK_MAX_HEADER_BYTES = 32_768;
export const RECEIPT_FEEDBACK_DEFAULT_CLOCK_SKEW_SECONDS = 300;
export const RECEIPT_FEEDBACK_DEFAULT_MAX_AGE_SECONDS = 86_400;
/** Layer B exception-only prompt threshold: > $0.50 USDC (6 decimals). Routine $0.01 calls never prompt. */
export const LAYER_B_HIGH_VALUE_THRESHOLD_ATOMIC = 500_000n;

export const CANONICAL_IDENTITY_REGISTRIES = Object.freeze({
  42220: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  11142220: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
});

export const CANONICAL_USDC_BY_CHAIN = Object.freeze({
  42220: CELO_MAINNET_USDC,
  11142220: CELO_SEPOLIA_USDC,
});

export const RECEIPT_FEEDBACK_TYPES = Object.freeze({
  ReceiptFeedbackAttestation: Object.freeze([
    Object.freeze({ name: 'agentId', type: 'uint256' }),
    Object.freeze({ name: 'serviceDocId', type: 'string' }),
    Object.freeze({ name: 'paymentTxHash', type: 'bytes32' }),
    Object.freeze({ name: 'payer', type: 'address' }),
    Object.freeze({ name: 'payTo', type: 'address' }),
    Object.freeze({ name: 'amountAtomic', type: 'uint256' }),
    Object.freeze({ name: 'httpStatus', type: 'uint16' }),
    Object.freeze({ name: 'schemaValid', type: 'bool' }),
    Object.freeze({ name: 'latencyMs', type: 'uint32' }),
    Object.freeze({ name: 'value', type: 'uint8' }),
    Object.freeze({ name: 'valueDecimals', type: 'uint8' }),
    Object.freeze({ name: 'tag1', type: 'string' }),
    Object.freeze({ name: 'tag2', type: 'string' }),
    Object.freeze({ name: 'issuedAt', type: 'uint64' }),
  ]),
});

const RECEIPT_FEEDBACK_TYPES_JSON = JSON.stringify(RECEIPT_FEEDBACK_TYPES.ReceiptFeedbackAttestation);
const DOMAIN_KEYS_JSON = JSON.stringify(['chainId', 'name', 'verifyingContract', 'version']);
const MESSAGE_KEYS_JSON = JSON.stringify(
  RECEIPT_FEEDBACK_TYPES.ReceiptFeedbackAttestation.map((field) => field.name).sort(),
);

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const UINT_RE = /^(0|[1-9]\d{0,77})$/;
const POSITIVE_AMOUNT_RE = /^[1-9]\d{0,11}$/;
const SERVICE_DOC_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const RESERVED_DOC_ID_RE = /^__.*__$/;
const isValidServiceDocId = (value) =>
  typeof value === 'string'
  && SERVICE_DOC_ID_RE.test(value)
  && value !== '.'
  && value !== '..'
  && !RESERVED_DOC_ID_RE.test(value);
const UINT256_MAX = (1n << 256n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAddress(value, code) {
  if (typeof value !== 'string' || !ADDRESS_RE.test(value)) fail(code);
  const checksummed = getAddress(value);
  if (checksummed.toLowerCase() === ZERO_ADDRESS) fail(code);
  return checksummed;
}

function sameAddress(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (!ADDRESS_RE.test(left) || !ADDRESS_RE.test(right)) return false;
  return left.toLowerCase() === right.toLowerCase();
}

function parseChainId(value) {
  const chainId = Number(value);
  if (!Number.isSafeInteger(chainId) || !CELO_CHAIN_IDS.includes(chainId)) fail('invalid_chain');
  return chainId;
}

function parsePositiveUint256(value, code) {
  if (typeof value === 'bigint') {
    if (value <= 0n || value > UINT256_MAX) fail(code);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) fail(code);
    return BigInt(value);
  }
  if (typeof value !== 'string' || !UINT_RE.test(value)) fail(code);
  const parsed = BigInt(value);
  if (parsed <= 0n || parsed > UINT256_MAX) fail(code);
  return parsed;
}

function parseAmountAtomic(value) {
  const raw = typeof value === 'bigint' ? value.toString() : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== 'string' || !POSITIVE_AMOUNT_RE.test(raw)) fail('invalid_amount');
  return BigInt(raw);
}

function parseIssuedAt(value) {
  const raw = typeof value === 'bigint' ? value.toString() : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== 'string' || !UINT_RE.test(raw)) fail('invalid_issued_at');
  const parsed = BigInt(raw);
  if (parsed <= 0n || parsed > UINT64_MAX) fail('invalid_issued_at');
  return parsed;
}

/** Normalize 65-byte ECDSA signatures to canonical low-s, v ∈ {27, 28} form. */
export function normalizeAttestationSignature(signature) {
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return null;
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const rawV = Number.parseInt(signature.slice(130, 132), 16);
  const v = rawV === 0 || rawV === 1 ? rawV + 27 : rawV;
  if (r <= 0n || s <= 0n || s > SECP256K1_HALF_N || (v !== 27 && v !== 28)) return null;
  return /** @type {`0x${string}`} */ (`0x${signature.slice(2, 130).toLowerCase()}${v.toString(16).padStart(2, '0')}`);
}

/** Deterministic canonical document ID enforcing 1 attestation per settled paymentTxHash per chain. */
export function receiptFeedbackAttestationId(chainId, paymentTxHash) {
  const id = parseChainId(chainId);
  if (typeof paymentTxHash !== 'string' || !TX_HASH_RE.test(paymentTxHash)) fail('invalid_payment_tx_hash');
  return `${id}_${paymentTxHash.toLowerCase()}`;
}

/**
 * `usebuy`-pattern objective receipt verification: validates PAYMENT-RESPONSE / settlement receipt
 * against exact expected Celo network, canonical USDC asset, payer === signer, to === agent.payTo,
 * HTTP status, latency, and response schema validity.
 */
export function verifySettledReceipt({
  paymentResponseHeader = undefined,
  settlement = undefined,
  expected,
  signerAddress,
  httpStatus,
  schemaValid,
  latencyMs,
}) {
  if (!isPlainObject(expected)) return { ok: false, reason: 'invalid_expected_terms' };
  let chainId, identityRegistry, agentId, payer, payTo, amountAtomic;
  try {
    chainId = parseChainId(expected.chainId);
    const canonicalRegistry = CANONICAL_IDENTITY_REGISTRIES[chainId];
    identityRegistry = parseAddress(expected.identityRegistry ?? canonicalRegistry, 'invalid_registry');
    if (!sameAddress(identityRegistry, canonicalRegistry)) fail('invalid_registry');
    agentId = parsePositiveUint256(expected.agentId, 'invalid_agent_id');
    if (!isValidServiceDocId(expected.serviceDocId)) {
      fail('invalid_service_doc_id');
    }
    const canonicalUsdc = CANONICAL_USDC_BY_CHAIN[chainId];
    if (!sameAddress(expected.asset ?? canonicalUsdc, canonicalUsdc)) fail('invalid_asset');
    payer = parseAddress(signerAddress, 'invalid_payer');
    payTo = parseAddress(expected.payTo, 'invalid_pay_to');
    if (sameAddress(payer, payTo)) fail('self_attestation_refused');
    amountAtomic = parseAmountAtomic(expected.amount);
  } catch (error) {
    return { ok: false, reason: error?.code ?? 'invalid_expected_terms' };
  }

  const network = celoNetwork(chainId);
  if (expected.network !== undefined && expected.network !== network) {
    return { ok: false, reason: 'settlement_network_mismatch' };
  }
  if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) {
    return { ok: false, reason: 'invalid_http_status' };
  }
  if (typeof schemaValid !== 'boolean') {
    return { ok: false, reason: 'invalid_schema_valid' };
  }
  if (!Number.isSafeInteger(latencyMs) || latencyMs < 0 || latencyMs > RECEIPT_FEEDBACK_MAX_LATENCY_MS) {
    return { ok: false, reason: 'invalid_latency' };
  }

  let candidate = settlement;
  if (candidate === undefined) {
    if (typeof paymentResponseHeader !== 'string' || !paymentResponseHeader || paymentResponseHeader.length > RECEIPT_FEEDBACK_MAX_HEADER_BYTES) {
      return { ok: false, reason: 'settlement_invalid' };
    }
    try {
      candidate = decodePaymentResponse(paymentResponseHeader);
    } catch {
      return { ok: false, reason: 'settlement_invalid' };
    }
  }

  const checked = validateSettlement(
    candidate,
    { network, amount: amountAtomic.toString() },
    payer,
  );
  if (!checked.ok) return { ok: false, reason: checked.reason };

  const receiptRecipient = candidate?.payTo ?? candidate?.recipient;
  if (receiptRecipient !== undefined && !sameAddress(receiptRecipient, payTo)) {
    return { ok: false, reason: 'settlement_payto_mismatch' };
  }

  const paymentTxHash = /** @type {`0x${string}`} */ (String(candidate.transaction).toLowerCase());
  return {
    ok: true,
    receipt: {
      chainId,
      identityRegistry,
      agentId: agentId.toString(),
      serviceDocId: expected.serviceDocId,
      paymentTxHash,
      payer,
      payTo,
      amountAtomic: amountAtomic.toString(),
      httpStatus,
      schemaValid,
      latencyMs,
    },
  };
}

/**
 * Deterministic objective score (0..100 @ valueDecimals=0, tag1='starred', tag2='service')
 * aligned with AD-079 C1.
 */
export function computeObjectiveReceiptScore({ httpStatus, schemaValid, latencyMs }) {
  if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) fail('invalid_http_status');
  if (typeof schemaValid !== 'boolean') fail('invalid_schema_valid');
  if (!Number.isSafeInteger(latencyMs) || latencyMs < 0 || latencyMs > RECEIPT_FEEDBACK_MAX_LATENCY_MS) {
    fail('invalid_latency');
  }
  let value;
  if (httpStatus < 200 || httpStatus >= 300) {
    value = 0;
  } else if (!schemaValid) {
    value = 20;
  } else if (latencyMs <= 5_000) {
    value = 100;
  } else if (latencyMs <= 15_000) {
    value = 90;
  } else if (latencyMs <= 30_000) {
    value = 80;
  } else if (latencyMs <= 60_000) {
    value = 70;
  } else {
    value = 60;
  }
  return {
    value,
    valueDecimals: RECEIPT_FEEDBACK_VALUE_DECIMALS,
    tag1: RECEIPT_FEEDBACK_TAG1,
    tag2: RECEIPT_FEEDBACK_TAG2,
  };
}

/** Build canonical EIP-712 typed data for a receipt-bound off-chain feedback attestation (0 CELO gas). */
export function buildReceiptFeedbackTypedData(input) {
  if (!isPlainObject(input)) fail('invalid_attestation');
  const chainId = parseChainId(input.chainId);
  const canonicalRegistry = CANONICAL_IDENTITY_REGISTRIES[chainId];
  const verifyingContract = parseAddress(input.identityRegistry ?? canonicalRegistry, 'invalid_registry');
  if (!sameAddress(verifyingContract, canonicalRegistry)) fail('invalid_registry');

  const agentId = parsePositiveUint256(input.agentId, 'invalid_agent_id');
  if (!isValidServiceDocId(input.serviceDocId)) {
    fail('invalid_service_doc_id');
  }
  if (typeof input.paymentTxHash !== 'string' || !TX_HASH_RE.test(input.paymentTxHash)) {
    fail('invalid_payment_tx_hash');
  }
  const paymentTxHash = /** @type {`0x${string}`} */ (input.paymentTxHash.toLowerCase());
  const payer = parseAddress(input.payer, 'invalid_payer');
  const payTo = parseAddress(input.payTo, 'invalid_pay_to');
  if (sameAddress(payer, payTo)) fail('self_attestation_refused');
  const amountAtomic = parseAmountAtomic(input.amountAtomic);

  if (!Number.isInteger(input.httpStatus) || input.httpStatus < 100 || input.httpStatus > 599) {
    fail('invalid_http_status');
  }
  if (typeof input.schemaValid !== 'boolean') fail('invalid_schema_valid');
  if (!Number.isSafeInteger(input.latencyMs) || input.latencyMs < 0 || input.latencyMs > RECEIPT_FEEDBACK_MAX_LATENCY_MS) {
    fail('invalid_latency');
  }

  const value = input.value;
  if (!Number.isInteger(value) || value < 0 || value > 100) fail('invalid_value');
  const valueDecimals = input.valueDecimals ?? RECEIPT_FEEDBACK_VALUE_DECIMALS;
  if (valueDecimals !== RECEIPT_FEEDBACK_VALUE_DECIMALS) fail('invalid_value_decimals');
  const tag1 = input.tag1 ?? RECEIPT_FEEDBACK_TAG1;
  const tag2 = input.tag2 ?? RECEIPT_FEEDBACK_TAG2;
  if (tag1 !== RECEIPT_FEEDBACK_TAG1 || tag2 !== RECEIPT_FEEDBACK_TAG2) fail('invalid_tag');
  const issuedAt = parseIssuedAt(input.issuedAt);

  return {
    domain: {
      name: RECEIPT_FEEDBACK_DOMAIN_NAME,
      version: RECEIPT_FEEDBACK_DOMAIN_VERSION,
      chainId,
      verifyingContract,
    },
    types: RECEIPT_FEEDBACK_TYPES,
    primaryType: RECEIPT_FEEDBACK_PRIMARY_TYPE,
    message: {
      agentId,
      serviceDocId: input.serviceDocId,
      paymentTxHash,
      payer,
      payTo,
      amountAtomic,
      httpStatus: input.httpStatus,
      schemaValid: input.schemaValid,
      latencyMs: input.latencyMs,
      value,
      valueDecimals,
      tag1,
      tag2,
      issuedAt,
    },
  };
}

/** Validate a wire typedData object strictly (exact domain, primaryType, types, and message keys) and rebuild canonical BigInt fields. */
export function validateReceiptFeedbackTypedData(typedData) {
  if (!isPlainObject(typedData)) fail('typed_data_refused');
  if (typedData.primaryType !== RECEIPT_FEEDBACK_PRIMARY_TYPE) fail('typed_data_refused');
  if (!isPlainObject(typedData.domain) || JSON.stringify(Object.keys(typedData.domain).sort()) !== DOMAIN_KEYS_JSON) {
    fail('typed_data_refused');
  }
  if (typedData.domain.name !== RECEIPT_FEEDBACK_DOMAIN_NAME || typedData.domain.version !== RECEIPT_FEEDBACK_DOMAIN_VERSION) {
    fail('typed_data_refused');
  }
  if (
    !isPlainObject(typedData.types)
    || JSON.stringify(Object.keys(typedData.types)) !== JSON.stringify([RECEIPT_FEEDBACK_PRIMARY_TYPE])
    || JSON.stringify(typedData.types.ReceiptFeedbackAttestation) !== RECEIPT_FEEDBACK_TYPES_JSON
  ) {
    fail('typed_data_refused');
  }
  if (!isPlainObject(typedData.message) || JSON.stringify(Object.keys(typedData.message).sort()) !== MESSAGE_KEYS_JSON) {
    fail('typed_data_refused');
  }
  try {
    return buildReceiptFeedbackTypedData({
      chainId: typedData.domain.chainId,
      identityRegistry: typedData.domain.verifyingContract,
      ...typedData.message,
    });
  } catch {
    fail('typed_data_refused');
  }
}

/** Serialize a signed EIP-712 receipt-feedback attestation to JSON-safe wire payload (BigInt -> decimal string). */
export function serializeReceiptFeedbackPayload({ typedData, signature }) {
  const canonical = validateReceiptFeedbackTypedData(typedData);
  const normalizedSignature = normalizeAttestationSignature(signature);
  if (!normalizedSignature) fail('invalid_signature');
  return {
    domain: { ...canonical.domain },
    primaryType: canonical.primaryType,
    message: {
      agentId: canonical.message.agentId.toString(),
      serviceDocId: canonical.message.serviceDocId,
      paymentTxHash: canonical.message.paymentTxHash,
      payer: canonical.message.payer,
      payTo: canonical.message.payTo,
      amountAtomic: canonical.message.amountAtomic.toString(),
      httpStatus: canonical.message.httpStatus,
      schemaValid: canonical.message.schemaValid,
      latencyMs: canonical.message.latencyMs,
      value: canonical.message.value,
      valueDecimals: canonical.message.valueDecimals,
      tag1: canonical.message.tag1,
      tag2: canonical.message.tag2,
      issuedAt: canonical.message.issuedAt.toString(),
    },
    signature: normalizedSignature,
  };
}

/** Verify an off-chain EIP-712 receipt-feedback attestation signature and field invariants. */
export async function verifyReceiptFeedbackAttestation({
  typedData,
  signature,
  expectedPayer = undefined,
  expectedPayTo = undefined,
  expectedChainId = undefined,
  expectedIdentityRegistry = undefined,
  nowSeconds = undefined,
  maxClockSkewSeconds = RECEIPT_FEEDBACK_DEFAULT_CLOCK_SKEW_SECONDS,
  maxAgeSeconds = RECEIPT_FEEDBACK_DEFAULT_MAX_AGE_SECONDS,
}) {
  let canonical;
  try {
    canonical = validateReceiptFeedbackTypedData(typedData);
  } catch (error) {
    return { ok: false, reason: error?.code ?? 'typed_data_refused' };
  }

  if (expectedChainId !== undefined && canonical.domain.chainId !== Number(expectedChainId)) {
    return { ok: false, reason: 'chain_mismatch' };
  }
  if (expectedIdentityRegistry !== undefined && !sameAddress(canonical.domain.verifyingContract, expectedIdentityRegistry)) {
    return { ok: false, reason: 'registry_mismatch' };
  }
  if (expectedPayer !== undefined && !sameAddress(canonical.message.payer, expectedPayer)) {
    return { ok: false, reason: 'payer_mismatch' };
  }
  if (expectedPayTo !== undefined && !sameAddress(canonical.message.payTo, expectedPayTo)) {
    return { ok: false, reason: 'payto_mismatch' };
  }

  if (nowSeconds !== undefined) {
    if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) {
      return { ok: false, reason: 'invalid_clock' };
    }
    const nowBig = BigInt(nowSeconds);
    if (canonical.message.issuedAt > nowBig + BigInt(maxClockSkewSeconds)) {
      return { ok: false, reason: 'issued_at_in_future' };
    }
    if (nowBig > BigInt(maxAgeSeconds) && canonical.message.issuedAt < nowBig - BigInt(maxAgeSeconds)) {
      return { ok: false, reason: 'attestation_expired' };
    }
  }

  const normalizedSignature = normalizeAttestationSignature(signature);
  if (!normalizedSignature) return { ok: false, reason: 'invalid_signature' };

  let recovered;
  try {
    recovered = await recoverTypedDataAddress({
      domain: canonical.domain,
      types: canonical.types,
      primaryType: canonical.primaryType,
      message: canonical.message,
      signature: normalizedSignature,
    });
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }

  if (!sameAddress(recovered, canonical.message.payer)) {
    return { ok: false, reason: 'signer_mismatch' };
  }

  return {
    ok: true,
    signer: getAddress(recovered),
    attestationId: receiptFeedbackAttestationId(canonical.domain.chainId, canonical.message.paymentTxHash),
    typedData: canonical,
    signature: normalizedSignature,
  };
}

/**
 * Layer B — Exception-only quality prompt eligibility (Provisional AD-406).
 * Routine <= $0.50 USDC calls that delivered cleanly never prompt (including $0.01 micro-calls).
 * Optional on-chain ReputationRegistry.giveFeedback or Merkle/IPFS anchor is strictly user-funded CELO (AD-188).
 */
export function evaluateLayerBFeedbackPrompt({
  amountAtomic,
  delivered = true,
  failed = false,
  lowConfidence = false,
}) {
  let amount;
  try {
    amount = parseAmountAtomic(amountAtomic);
  } catch {
    return { prompt: false, reason: null };
  }
  if (failed === true || delivered === false) {
    return {
      prompt: true,
      reason: 'execution_failure',
      thresholdAtomic: LAYER_B_HIGH_VALUE_THRESHOLD_ATOMIC.toString(),
      anchorFunding: 'user_funded_celo_only',
      optionalTool: 'give_feedback_intent',
    };
  }
  if (lowConfidence === true) {
    return {
      prompt: true,
      reason: 'low_confidence',
      thresholdAtomic: LAYER_B_HIGH_VALUE_THRESHOLD_ATOMIC.toString(),
      anchorFunding: 'user_funded_celo_only',
      optionalTool: 'give_feedback_intent',
    };
  }
  if (amount > LAYER_B_HIGH_VALUE_THRESHOLD_ATOMIC) {
    return {
      prompt: true,
      reason: 'high_value',
      thresholdAtomic: LAYER_B_HIGH_VALUE_THRESHOLD_ATOMIC.toString(),
      anchorFunding: 'user_funded_celo_only',
      optionalTool: 'give_feedback_intent',
    };
  }
  return { prompt: false, reason: null };
}
