// Official x402 v2 buyer primitives for Aigora M5. The x402 SDK creates the exact/EIP-3009
// authorization; this module adds Aigora's stricter proposal-to-402 policy before the wallet is
// asked to sign. The EIP-3009 signature itself intentionally remains standards-compatible: URL and
// request_id are application bindings, not custom fields in TransferWithAuthorization (AD-035).

import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { getAddress, parseUnits } from 'viem';

export const X402_VERSION = 2;
export const X402_SCHEME = 'exact';
export const X402_ASSET_TRANSFER_METHOD = 'eip3009';
export const X402_PAYMENT_REQUIRED = 'PAYMENT-REQUIRED';
export const X402_PAYMENT_SIGNATURE = 'PAYMENT-SIGNATURE';
export const X402_PAYMENT_RESPONSE = 'PAYMENT-RESPONSE';
export const X402_IDEMPOTENCY_KEY = 'X-IDEMPOTENCY-KEY';
export const CELO_CHAIN_IDS = Object.freeze([42220, 11142220]);
export const CELO_MAINNET_USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
export const CELO_SEPOLIA_USDC = '0x01C5C0122039549AD1493B8220cABEdD739BC44E';
export const CELO_MAINNET_USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
export const CELO_MAINNET_USAT = '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771';
export const CELO_MAINNET_USDC_FEE_ADAPTER = '0x2F25deB3848C207fc8E0c34035B3Ba7fC157602B';
export const CELO_MAINNET_USDT_FEE_ADAPTER = '0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72';
export const CELO_MAINNET_USAT_FEE_ADAPTER = '0x0357EE22278c922e1D36cFe6b899269b161880C4';
export const CELO_USDC_DECIMALS = 6;
export const CELO_USDC_NAME = 'USDC';
export const CELO_USDC_VERSION = '2';
export const CELO_USDT_NAME = 'Tether USD';
export const CELO_USDT_VERSION = '1';
export const CELO_USAT_NAME = 'Tether America USD';
export const CELO_USAT_VERSION = '1';
export const X402_PROPOSAL_TTL_SECONDS = 10 * 60;

/** @typedef {{ symbol: 'USDC' | 'USDT' | 'USAT', label: string, address: string, decimals: 6, eip712Name: string, eip712Version: string, feeAdapter: string | null }} CeloX402Asset */

export const CELO_X402_ASSET_PRIORITY = Object.freeze(/** @type {const} */ (['USDC', 'USDT', 'USAT']));

/** Canonical Celo EIP-3009 6-decimal USD stablecoin allowlist per chain (Provisional AD-418).
 * Celo Sepolia's x402 facilitator settles USDC only; Mainnet settles USDC, USD₮ (USDT), and USA₮ (USAT).
 * @type {Readonly<Record<number, readonly CeloX402Asset[]>>} */
export const CELO_X402_ASSETS_BY_CHAIN = Object.freeze({
  42220: Object.freeze([
    Object.freeze({
      symbol: /** @type {const} */ ('USDC'),
      label: 'USDC',
      address: CELO_MAINNET_USDC,
      decimals: /** @type {const} */ (6),
      eip712Name: CELO_USDC_NAME,
      eip712Version: CELO_USDC_VERSION,
      feeAdapter: CELO_MAINNET_USDC_FEE_ADAPTER,
    }),
    Object.freeze({
      symbol: /** @type {const} */ ('USDT'),
      label: 'USD₮',
      address: CELO_MAINNET_USDT,
      decimals: /** @type {const} */ (6),
      eip712Name: CELO_USDT_NAME,
      eip712Version: CELO_USDT_VERSION,
      feeAdapter: CELO_MAINNET_USDT_FEE_ADAPTER,
    }),
    Object.freeze({
      symbol: /** @type {const} */ ('USAT'),
      label: 'USA₮',
      address: CELO_MAINNET_USAT,
      decimals: /** @type {const} */ (6),
      eip712Name: CELO_USAT_NAME,
      eip712Version: CELO_USAT_VERSION,
      feeAdapter: CELO_MAINNET_USAT_FEE_ADAPTER,
    }),
  ]),
  11142220: Object.freeze([
    Object.freeze({
      symbol: /** @type {const} */ ('USDC'),
      label: 'USDC',
      address: CELO_SEPOLIA_USDC,
      decimals: /** @type {const} */ (6),
      eip712Name: CELO_USDC_NAME,
      eip712Version: CELO_USDC_VERSION,
      feeAdapter: null,
    }),
  ]),
});

const ASSET_SYMBOL_ALIASES = Object.freeze({
  usdc: 'USDC',
  usdt: 'USDT',
  'usd₮': 'USDT',
  usat: 'USAT',
  'usa₮': 'USAT',
});

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const HTTPS_RE = /^https:\/\/[^\s]+$/i;
const USDC_AMOUNT_RE = /^\d+(?:\.\d{1,6})?$/;

/** Look up an allowlisted Celo x402 EIP-3009 asset by contract address or symbol (`USDC`, `USDT`, `USAT`).
 * @param {number} chainId
 * @param {unknown} assetOrSymbol
 * @returns {CeloX402Asset | null} */
export function findCeloX402Asset(chainId, assetOrSymbol) {
  const list = CELO_X402_ASSETS_BY_CHAIN[Number(chainId)];
  if (!list || typeof assetOrSymbol !== 'string') return null;
  const trimmed = assetOrSymbol.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const alias = Object.hasOwn(ASSET_SYMBOL_ALIASES, lower) ? ASSET_SYMBOL_ALIASES[lower] : null;
  if (alias) {
    return list.find((item) => item.symbol === alias) ?? null;
  }
  const addr = normalizedAddress(trimmed);
  if (!addr) return null;
  return list.find((item) => item.address.toLowerCase() === addr) ?? null;
}

function parseAtomicBalance(raw) {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : null;
  if (typeof raw === 'string' && /^(0|[1-9]\d{0,77})$/.test(raw.trim())) return BigInt(raw.trim());
  return null;
}

function readBalanceForAsset(balancesByAsset, assetInfo) {
  if (!balancesByAsset || typeof balancesByAsset !== 'object') return null;
  const candidates = [
    balancesByAsset[assetInfo.symbol],
    balancesByAsset[assetInfo.symbol.toLowerCase()],
    balancesByAsset[assetInfo.address.toLowerCase()],
    balancesByAsset[assetInfo.address],
  ];
  for (const val of candidates) {
    const parsed = parseAtomicBalance(val);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Select one offer from allowlisted Celo x402 exact offers (Provisional AD-418 / `@celo/buy` priority):
 * - Rejects duplicate offers for the same asset or mixed chains (`ambiguous_payment_requirement`).
 * - Honors an explicit `preferredAsset` (`USDC` | `USDT` | `USAT` or address), failing with `asset_not_offered` if absent.
 * - Otherwise prefers `USDC -> USDT -> USAT`, auto-selecting the first token with `balancesByAsset >= amount` when balances are supplied.
 * @template {{ net: { chainId: number }, assetInfo: CeloX402Asset, amount: string }} T
 * @param {readonly T[]} offers
 * @param {{ preferredAsset?: string | null, balancesByAsset?: Record<string, string | bigint> | null }} [opts]
 * @returns {{ ok: true, selected: T, ordered: T[] } | { ok: false, code: 'unsupported_network' | 'ambiguous_payment_requirement' | 'asset_not_offered' }}
 */
export function selectCeloX402Offer(offers, { preferredAsset = undefined, balancesByAsset = undefined } = {}) {
  if (!Array.isArray(offers) || offers.length === 0) {
    return { ok: false, code: 'unsupported_network' };
  }
  const chainId = offers[0].net.chainId;
  const seenAssets = new Set();
  for (const offer of offers) {
    if (offer.net.chainId !== chainId) {
      return { ok: false, code: 'ambiguous_payment_requirement' };
    }
    const key = offer.assetInfo.address.toLowerCase();
    if (seenAssets.has(key)) {
      return { ok: false, code: 'ambiguous_payment_requirement' };
    }
    seenAssets.add(key);
  }
  const ordered = [...offers].sort((a, b) =>
    CELO_X402_ASSET_PRIORITY.indexOf(a.assetInfo.symbol) - CELO_X402_ASSET_PRIORITY.indexOf(b.assetInfo.symbol),
  );
  if (preferredAsset !== undefined && preferredAsset !== null && String(preferredAsset).trim() !== '') {
    const wanted = findCeloX402Asset(chainId, String(preferredAsset));
    if (!wanted) return { ok: false, code: 'asset_not_offered' };
    const matched = ordered.find((offer) => offer.assetInfo.address.toLowerCase() === wanted.address.toLowerCase());
    if (!matched) return { ok: false, code: 'asset_not_offered' };
    return { ok: true, selected: matched, ordered };
  }
  if (balancesByAsset && typeof balancesByAsset === 'object') {
    for (const offer of ordered) {
      const bal = readBalanceForAsset(balancesByAsset, offer.assetInfo);
      if (bal !== null && bal >= BigInt(offer.amount)) {
        return { ok: true, selected: offer, ordered };
      }
    }
  }
  return { ok: true, selected: ordered[0], ordered };
}

export function celoNetwork(chainId) {
  const id = Number(chainId);
  if (!Number.isSafeInteger(id) || !CELO_CHAIN_IDS.includes(id)) {
    throw new Error('unsupported_celo_network');
  }
  return `eip155:${id}`;
}

function normalizedAddress(value) {
  try {
    return getAddress(String(value)).toLowerCase();
  } catch {
    return null;
  }
}

function sameAddress(a, b) {
  const left = normalizedAddress(a);
  return left != null && left === normalizedAddress(b);
}

function atomicUsdcAmount(value) {
  if (typeof value !== 'string' || !USDC_AMOUNT_RE.test(value)) {
    throw new Error('proposal_amount_invalid');
  }
  const amount = parseUnits(value, CELO_USDC_DECIMALS);
  if (amount <= 0n) throw new Error('proposal_amount_invalid');
  return amount.toString();
}

/**
 * Convert the XMTP proposal + registered DM peer into the exact values a 402 challenge must offer.
 * `payTo` comes from the registered agent wallet that owns the DM, not from an unsigned redirect.
 */
export function proposalPaymentExpectation({ proposal, payTo }) {
  const endpoint = String(proposal?.service?.endpoint ?? '');
  if (!HTTPS_RE.test(endpoint)) throw new Error('proposal_endpoint_not_https');
  const rawCurrency = String(proposal?.price?.currency ?? '');
  const normalizedCurrency = Object.hasOwn(ASSET_SYMBOL_ALIASES, rawCurrency.trim().toLowerCase())
    ? ASSET_SYMBOL_ALIASES[rawCurrency.trim().toLowerCase()]
    : null;
  if (!normalizedCurrency) throw new Error('proposal_currency_unsupported');
  const chainId = Number(proposal?.price?.chainId);
  if (!Number.isSafeInteger(chainId) || !CELO_CHAIN_IDS.includes(chainId)) {
    throw new Error('unsupported_celo_network');
  }
  const canonicalAsset = findCeloX402Asset(chainId, normalizedCurrency);
  const asset = normalizedAddress(proposal?.price?.tokenAddress);
  const recipient = normalizedAddress(payTo);
  if (!asset) throw new Error('proposal_asset_invalid');
  if (!canonicalAsset || !sameAddress(asset, canonicalAsset.address)) throw new Error('proposal_asset_unsupported');
  if (!recipient) throw new Error('proposal_pay_to_invalid');
  return Object.freeze({
    resourceUrl: endpoint,
    amount: atomicUsdcAmount(proposal.price.amount),
    asset,
    network: celoNetwork(chainId),
    payTo: recipient,
    // Temporal validation belongs to `matchPaymentRequired`: signed-payload recovery intentionally
    // reconstructs this expectation after quote expiry and must remain possible under AD-035.
    expiresAt: proposal?.expires_at,
    tokenName: canonicalAsset.eip712Name,
    tokenVersion: canonicalAsset.eip712Version,
  });
}

/**
 * Select one standards-compatible challenge option only when every money/resource field matches the
 * proposal exactly. No match means no wallet prompt. Missing assetTransferMethod defaults to EIP-3009
 * under the official exact-EVM spec; an explicit Permit2/other method is rejected for Aigora M5.
 */
export function matchPaymentRequired(paymentRequired, expected, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0 || !Number.isSafeInteger(expected?.expiresAt)) {
    return { ok: false, reason: 'proposal_expiry_invalid' };
  }
  const remainingTtl = expected.expiresAt - nowSeconds;
  if (remainingTtl <= 0) return { ok: false, reason: 'proposal_expired' };
  // OQ-M5-3: an unsigned quote is valid for at most ten minutes. Signed-payload recovery deliberately
  // does not call this matcher, so a lost response remains retryable after quote expiry (AD-035).
  if (remainingTtl > X402_PROPOSAL_TTL_SECONDS) {
    return { ok: false, reason: 'proposal_expiry_invalid' };
  }
  if (!paymentRequired || paymentRequired.x402Version !== X402_VERSION) {
    return { ok: false, reason: 'unsupported_x402_version' };
  }
  if (paymentRequired?.resource?.url !== expected.resourceUrl || !HTTPS_RE.test(paymentRequired.resource.url)) {
    return { ok: false, reason: 'resource_mismatch' };
  }
  const accepts = Array.isArray(paymentRequired.accepts) ? paymentRequired.accepts : [];
  // Reject duplicate offers for the same (network, scheme, asset) BEFORE filtering by price/payee,
  // matching standardX402 multi-asset ambiguity rules (Provisional AD-418).
  const sameAssetOffers = accepts.filter((entry) =>
    entry?.scheme === X402_SCHEME
    && entry?.network === expected.network
    && sameAddress(entry?.asset, expected.asset));
  if (sameAssetOffers.length > 1) {
    return { ok: false, reason: 'ambiguous_payment_requirement' };
  }
  const matches = sameAssetOffers.filter((entry) => {
    const transferMethod = entry?.extra?.assetTransferMethod ?? X402_ASSET_TRANSFER_METHOD;
    return String(entry?.amount ?? '') === expected.amount
      && sameAddress(entry?.payTo, expected.payTo)
      && transferMethod === X402_ASSET_TRANSFER_METHOD
      && Number.isSafeInteger(entry?.maxTimeoutSeconds)
      && entry.maxTimeoutSeconds > 0
      && entry.maxTimeoutSeconds <= remainingTtl
      && entry?.extra?.name === expected.tokenName
      && entry?.extra?.version === expected.tokenVersion;
  });
  if (matches.length !== 1) {
    return { ok: false, reason: matches.length > 1 ? 'ambiguous_payment_requirement' : 'proposal_challenge_mismatch' };
  }
  return { ok: true, requirement: matches[0] };
}

/** Build the official v2 exact/EIP-3009 PaymentPayload after strict matching has already passed. */
export async function createExactEvmPaymentPayload({ paymentRequired, requirement, signer }) {
  if (!signer?.address || typeof signer?.signTypedData !== 'function') throw new Error('wallet_not_ready');
  const client = x402Client.fromConfig({
    schemes: [{
      network: requirement.network,
      client: new ExactEvmScheme({
        address: getAddress(signer.address),
        signTypedData: (typedData) => signer.signTypedData(typedData),
      }),
    }],
    spendControls: {
      allowedAssets: [{
        network: requirement.network,
        asset: requirement.asset,
        maxAmountPerPayment: String(requirement.amount),
      }],
    },
  });
  return client.createPaymentPayload({
    ...paymentRequired,
    accepts: [requirement],
  });
}

export const encodePaymentSignature = (paymentPayload) => encodePaymentSignatureHeader(paymentPayload);
export const decodePaymentRequired = (header) => decodePaymentRequiredHeader(header);
export const decodePaymentResponse = (header) => decodePaymentResponseHeader(header);

/**
 * Re-authenticate a previously signed payload before replaying it from local session state. This
 * deliberately ignores the current clock: an already-issued EIP-3009 authorization must be retried
 * byte-for-byte under the original request_id even after the proposal card expires.
 */
export function validatePaymentPayload(paymentPayload, expected, expectedPayer) {
  const accepted = paymentPayload?.accepted;
  const auth = paymentPayload?.payload?.authorization;
  const transferMethod = accepted?.extra?.assetTransferMethod ?? X402_ASSET_TRANSFER_METHOD;
  const ok = paymentPayload?.x402Version === X402_VERSION
    && paymentPayload?.resource?.url === expected.resourceUrl
    && accepted?.scheme === X402_SCHEME
    && accepted?.network === expected.network
    && String(accepted?.amount ?? '') === expected.amount
    && sameAddress(accepted?.asset, expected.asset)
    && sameAddress(accepted?.payTo, expected.payTo)
    && transferMethod === X402_ASSET_TRANSFER_METHOD
    && Number.isSafeInteger(accepted?.maxTimeoutSeconds)
    && accepted.maxTimeoutSeconds > 0
    && accepted.maxTimeoutSeconds <= 600
    && accepted?.extra?.name === expected.tokenName
    && accepted?.extra?.version === expected.tokenVersion
    && sameAddress(auth?.from, expectedPayer)
    && sameAddress(auth?.to, expected.payTo)
    && String(auth?.value ?? '') === expected.amount
    && /^0x[0-9a-fA-F]{64}$/.test(String(auth?.nonce ?? ''))
    && /^\d+$/.test(String(auth?.validAfter ?? ''))
    && /^\d+$/.test(String(auth?.validBefore ?? ''))
    && /^0x[0-9a-fA-F]{130}$/.test(String(paymentPayload?.payload?.signature ?? ''));
  return ok ? { ok: true } : { ok: false, reason: 'payment_payload_mismatch' };
}

/** A successful HTTP status is not enough: Paid requires a valid successful settlement receipt. */
export function validateSettlement(settlement, expected, expectedPayer = null) {
  if (!settlement || typeof settlement.success !== 'boolean') {
    return { ok: false, reason: 'settlement_invalid', settled: 'unknown' };
  }
  if (settlement.network !== expected.network) {
    return { ok: false, reason: 'settlement_network_mismatch', settled: 'unknown' };
  }
  if (settlement.amount != null && String(settlement.amount) !== expected.amount) {
    return { ok: false, reason: 'settlement_amount_mismatch', settled: 'unknown' };
  }
  if (expectedPayer != null && !sameAddress(settlement.payer, expectedPayer)) {
    return { ok: false, reason: 'settlement_payer_mismatch', settled: 'unknown' };
  }
  if (settlement.success !== true) {
    if (String(settlement.transaction ?? '') !== '') {
      return { ok: false, reason: 'settlement_failure_transaction_present', settled: 'unknown' };
    }
    if (typeof settlement.errorReason !== 'string' || settlement.errorReason.length === 0) {
      return { ok: false, reason: 'settlement_failure_reason_invalid', settled: 'unknown' };
    }
    return { ok: false, reason: settlement.errorReason, settled: false };
  }
  if (!TX_HASH_RE.test(String(settlement.transaction ?? ''))) {
    return { ok: false, reason: 'settlement_transaction_invalid', settled: 'unknown' };
  }
  return { ok: true, settlement };
}
