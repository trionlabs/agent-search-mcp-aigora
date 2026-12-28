// In-process local payment host (Provisional AD-410 + AD-419): owns the 4 model-facing payment tools
// (`wallet_status`, `quote_service`, `buy_service`, `get_purchase`), Tier 1 curated auto-pay,
// Tier 2 universal standard Celo x402 v1/v2 mandatory-approval flow, OA-485 65536 B boundary (8192 B quotes),
// isolated ~/.aigora/results/ 0600 cache + offline pagination, lazy retryable unlock across all keystores,
// and background Layer A feedback.
// Never imports cli.js, signer.js or keychain.js; never holds key material; never writes to stdout; never reads ambient globals.
import { createHash, randomBytes, randomUUID, webcrypto } from 'node:crypto';
import { join } from 'node:path';
import { CELO_X402_ASSET_PRIORITY, projectDirectResult, splitExcerptQualifiers } from '@aigora/sdk/direct';
import {
  checkUptoAllowance,
  verifiedUptoCharge,
  verifiedUptoUnused,
  createDirectContinuation,
  createNodeDirectStore,
  payStandardX402,
  probeStandardX402,
  selectStandardX402QuoteAsset,
} from '@aigora/sdk/direct/node';
import { openNodeHumanDecision, openNodeHumanPassphrase } from '@aigora/sdk/direct/node/review';
import { z } from 'zod';
import {
  PAGE_LIFETIME,
  MIN_PAGE_TIME,
  openBrowserFor,
  pageDisplay,
  reasonText,
  tier2PageDisplay,
} from './browser.js';
import {
  LEGACY_ROWS,
  MAINNET,
  ROW,
  ROWS,
  readAuthorizationState,
  rowAsset,
} from './chain.js';
import { CLIENTS, REFUSED_CLIENTS } from './config.js';
import { fundingStatus, readFunding } from './funding.js';
import { openLedgerAsync, payDir, resolvePayHome } from './ledger.js';
import {
  evaluate,
  evaluateTier2,
  fingerprint,
  inputDigest,
  listedPriceAtomic,
  policyGovernance,
  readPolicy,
  recheck,
  usdc,
  walletView,
} from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };
import {
  createFeedbackRunner,
  layerBFeedbackPrompt,
  parseReceiptFeedbackUrl,
} from './receiptFeedbackClient.js';
import {
  inspectSavedResult,
  readResultSlice,
  resultDirFor,
  saveResult,
  sliceUtf8Bytes,
} from './resultStore.js';
import { createSelectionSession } from './selection.js';
import { createUnlockController } from './unlockController.js';

export const LOCAL_PAY_TOOLS = Object.freeze(['wallet_status', 'quote_service', 'buy_service', 'get_purchase']);
export const RESPONSE_LIMIT = 65536;
export const QUOTE_RESPONSE_LIMIT = 8192;
const MAX_PURCHASE_CHUNK_LIMIT = 60_000;

const REFUSAL_GUIDANCE = Object.freeze({
  wallet_not_set_up: Object.freeze({
    message: 'No local Aigora burner wallet is set up on this computer.',
    nextStep: 'Ask the user to run `npx -y @aigora/mcp@0.7.4 onboard` (or `wallet init`) in their own terminal, then restart the MCP client.',
    retryable: false,
  }),
  wallet_locked: Object.freeze({
    message: 'The local wallet keystore is locked or human unlock confirmation was cancelled.',
    nextStep: 'Ask the user to unlock the keystore / passphrase prompt when retrying `buy_service`.',
    retryable: true,
  }),
  unlock_cancelled: Object.freeze({
    message: 'Human wallet unlock was cancelled before signing.',
    nextStep: 'Retry when the user is ready to confirm the unlock prompt.',
    retryable: true,
  }),
  wallet_frozen: Object.freeze({
    message: 'Payments are frozen by a human freeze on this local wallet.',
    nextStep: 'Ask the user to unfreeze the wallet from their own interactive terminal (`wallet unfreeze`).',
    retryable: false,
  }),
  burst_frozen: Object.freeze({
    message: 'Payments were auto-frozen after hitting the short-window burst limit.',
    nextStep: 'Ask the user to inspect recent activity (`wallet log`) and run `wallet unfreeze` in their own interactive terminal.',
    retryable: false,
  }),
  wallet_unavailable: Object.freeze({
    message: 'The local burner wallet storage directory or ledger is unavailable or unsafe.',
    nextStep: 'Ask the user to run `wallet status` in their own terminal to inspect the local wallet state.',
    retryable: false,
  }),
  host_unsupported: Object.freeze({
    message: 'Local payment tools are disabled for this MCP host client.',
    nextStep: 'Use a supported paying client (claude-code, codex, openclaw, opencode, antigravity) for payments.',
    retryable: false,
  }),
  network_unsupported: Object.freeze({
    message: 'The configured blockchain network is not supported for this local payment action.',
    nextStep: 'Verify wallet network (`wallet status`) and target service chain match Celo Mainnet (42220) or Sepolia RC.',
    retryable: false,
  }),
  network_mismatch: Object.freeze({
    message: 'The requested agent or service network does not match the local wallet network.',
    nextStep: 'Select a service on the same Celo network as the local wallet.',
    retryable: false,
  }),
  policy_invalid: Object.freeze({
    message: 'The local wallet policy file failed validation.',
    nextStep: 'Ask the user to run `wallet caps` or `wallet status` in their own terminal to inspect/repair policy.',
    retryable: false,
  }),
  policy_untrusted: Object.freeze({
    message: 'The local wallet policy signature does not match the trusted copy.',
    nextStep: 'Ask the user to inspect and re-save their policy from their own interactive terminal (`wallet caps`).',
    retryable: false,
  }),
  policy_expired: Object.freeze({
    message: 'The local burner wallet spending window has expired.',
    nextStep: 'Ask the user to renew the spending window in their own interactive terminal (`wallet caps --renew`).',
    retryable: false,
  }),
  policy_changed: Object.freeze({
    message: 'The local wallet policy changed during approval/execution.',
    nextStep: 'Re-run `quote_service` and review current limits before attempting a new call.',
    retryable: true,
  }),
  per_call_cap_exceeded: Object.freeze({
    message: 'Service price exceeds the per-call spending cap.',
    nextStep: 'Choose a cheaper service or ask the user to adjust limits in their own terminal (`wallet caps`).',
    retryable: false,
  }),
  daily_cap_exceeded: Object.freeze({
    message: 'Payment would exceed the rolling 24-hour spending cap.',
    nextStep: 'Wait for the rolling daily window to free capacity or ask the user to inspect `wallet status`.',
    retryable: false,
  }),
  total_cap_exceeded: Object.freeze({
    message: 'Payment would exceed the total window spending cap.',
    nextStep: 'Ask the user to renew/adjust limits in their own interactive terminal (`wallet caps --renew`).',
    retryable: false,
  }),
  confirmation_required: Object.freeze({
    message: 'User confirmation required before Tier 2/3 x402 payment. Show the seller/resourceUrl, amountUsdc, asset, and payTo address to the user and ask for explicit approval before retrying with confirmQuote.',
    nextStep: 'Show the payment terms to the user, get an explicit yes, then call `buy_service` with `confirmQuote`.',
    retryable: false,
  }),
  quote_expired: Object.freeze({
    message: 'The confirmation quoteHash has expired (> 5 minutes).',
    nextStep: 'Run `quote_service` again, show the updated price and payee to the user, and confirm the new `quoteHash`.',
    retryable: true,
  }),
  quote_mismatch: Object.freeze({
    message: 'The provided confirmQuote does not match the live payment terms (or was already used).',
    nextStep: 'Never reuse confirmQuote tokens; show the updated terms and `quoteHash` to the user for explicit approval.',
    retryable: false,
  }),
  tier2_allowlist_required: Object.freeze({
    message: 'Wallet policy requires external Tier 2 services to be allowlisted before paying.',
    nextStep: 'Ask the user to run `wallet allow --add <serviceKey>` in their own interactive terminal if they trust this seller.',
    retryable: false,
  }),
  tier3_disabled: Object.freeze({
    message: 'Unverified direct/Tier 3 payments are disabled in this wallet policy.',
    nextStep: 'Choose a Self-verified catalog service, or ask the user to explicitly enable Tier 3 in their own interactive terminal (`wallet caps --tier3`).',
    retryable: false,
  }),
  allow_unverified_required: Object.freeze({
    message: 'Unverified Tier 3 payment requires `allowUnverified: true` after explicit user confirmation.',
    nextStep: 'Warn the user that this endpoint is unverified, get explicit approval, then pass `allowUnverified: true` with `confirmQuote`.',
    retryable: false,
  }),
  payee_mismatch: Object.freeze({
    message: 'The x402 payment recipient (`payTo`) does not match the verified on-chain registration owner/wallet.',
    nextStep: 'Do not pay; abort and warn the user about the payee mismatch.',
    retryable: false,
  }),
  payee_not_set: Object.freeze({
    message: 'The registered agent has no on-chain payout address (`agentWallet`) set.',
    nextStep: 'Do not pay; the seller must set an `agentWallet` in their ERC-8004 registration first.',
    retryable: false,
  }),
  self_agent_required: Object.freeze({
    message: 'This seller requires Self Agent ID verification for autonomous payment.',
    nextStep: 'Treat as unverified or verify the seller before asking the user.',
    retryable: false,
  }),
  self_unverified: Object.freeze({
    message: 'On-chain Self Agent ID verification could not be confirmed for this seller.',
    nextStep: 'Do not auto-pay; verify the seller status first.',
    retryable: false,
  }),
  provider_unqualified: Object.freeze({
    message: 'This curated listing no longer meets autonomous Tier 1 qualification.',
    nextStep: 'Re-quote with `quote_service` to inspect current external tier and payee terms.',
    retryable: true,
  }),
  price_mismatch: Object.freeze({
    message: 'The live 402 price disagrees with the catalog listed price.',
    nextStep: 'Run `quote_service` to inspect the live terms and ask the user before paying.',
    retryable: false,
  }),
  price_exceeds_max: Object.freeze({
    message: 'The live x402 price exceeds `maxAmountUsdc`.',
    nextStep: 'Confirm whether the user wants to raise `maxAmountUsdc` or pick another service.',
    retryable: false,
  }),
  upto_limit_required: Object.freeze({
    message: 'Variable-price `upto` x402 calls require an explicit `maxAmountUsdc` ceiling.',
    nextStep: 'Show the quoted maximum to the user, confirm their ceiling, and pass `maxAmountUsdc`.',
    retryable: false,
  }),
  permit2_allowance_required: Object.freeze({
    message: 'Variable-price `upto` payment requires a pre-existing Celo Mainnet Permit2 allowance.',
    nextStep: 'Prefer an `exact` price service or ask the user to grant Permit2 allowance externally.',
    retryable: false,
  }),
  upto_proxy_unverified: Object.freeze({
    message: 'The `upto` Permit2 proxy contract could not be verified on-chain.',
    nextStep: 'Abort payment; choose an `exact` price service instead.',
    retryable: false,
  }),
  insufficient_balance: Object.freeze({
    message: 'Available local burner wallet balance (after pending reservations) is too low for this payment.',
    nextStep: 'Check `wallet_status` and ask the user to fund the verified wallet address in their terminal / `/fund`.',
    retryable: false,
  }),
  funding_unavailable: Object.freeze({
    message: 'Could not verify spendable wallet balance.',
    nextStep: 'Check `wallet_status` and pending `get_purchase` items before retrying.',
    retryable: true,
  }),
  asset_not_offered: Object.freeze({
    message: 'The requested stablecoin is not offered by this endpoint or supported on this wallet.',
    nextStep: 'Run `quote_service` to see supported assets (USDC, USD₮, USA₮ on Mainnet).',
    retryable: false,
  }),
  purchase_exists: Object.freeze({
    message: 'A matching prior purchase already exists for this service and input.',
    nextStep: 'Call `get_purchase` with the existing `purchaseId` (or service+input) before setting `repeat: true`.',
    retryable: false,
  }),
  purchase_not_found: Object.freeze({
    message: 'No matching purchase record was found in the local ledger.',
    nextStep: 'Verify the `purchaseId` (or `agentDocId` + `serviceDocId` + `input`).',
    retryable: false,
  }),
  selection_unavailable: Object.freeze({
    message: 'Could not load or verify the seller registration/catalog state.',
    nextStep: 'Retry `quote_service` after connectivity recovers.',
    retryable: true,
  }),
  challenge_unavailable: Object.freeze({
    message: 'Could not fetch a valid HTTP 402 payment challenge from the endpoint.',
    nextStep: 'Check endpoint URL/health via `quote_service` or `npx @aigora/mcp validate <url>`.',
    retryable: true,
  }),
  stale: Object.freeze({
    message: 'The seller registration or service listing changed before payment completed.',
    nextStep: 'Re-run `quote_service` to inspect current registration terms before paying.',
    retryable: true,
  }),
  unknown_service: Object.freeze({
    message: 'The requested service could not be found in the seller profile.',
    nextStep: 'Re-run `get_agent_profile` / `list_services` to fetch the current `serviceDocId`.',
    retryable: false,
  }),
  invalid_method: Object.freeze({
    message: 'Unsupported HTTP method for this x402 service (only GET and POST are permitted).',
    nextStep: 'Use GET or POST matching the endpoint specification.',
    retryable: false,
  }),
  invalid_input: Object.freeze({
    message: 'Invalid tool input or target URL.',
    nextStep: 'Check parameters (`url` must be HTTPS, non-SSRF) and try again.',
    retryable: false,
  }),
  request_aborted: Object.freeze({
    message: 'The operation was cancelled before signing/completion.',
    nextStep: 'Check `get_purchase` if a payment had started before assuming no spend occurred.',
    retryable: false,
  }),
  typed_data_refused: Object.freeze({
    message: 'The isolated signer refused to sign the x402 authorization.',
    nextStep: 'Verify network/asset/terms and wallet state (`wallet_status`).',
    retryable: false,
  }),
  payment_unavailable: Object.freeze({
    message: 'Local payment execution failed unexpectedly.',
    nextStep: 'Check `wallet_status` and `get_purchase` before retrying.',
    retryable: false,
  }),
  rpc_unavailable: Object.freeze({
    message: 'Celo RPC is temporarily unavailable.',
    nextStep: 'Wait briefly and retry `wallet_status` or `quote_service` (never blindly retry signed payments).',
    retryable: true,
  }),
  approval_unavailable: Object.freeze({
    message: 'Could not open local browser approval window.',
    nextStep: 'Ensure a local desktop browser is available or ask the user to configure headless/`auto` mode.',
    retryable: false,
  }),
});

function formatToolReply(out) {
  if (!out || typeof out !== 'object' || Array.isArray(out) || typeof out.code !== 'string' || out.state !== undefined) {
    return text(out);
  }
  const guide = REFUSAL_GUIDANCE[out.code] ?? {
    message: `Payment tool refused (${out.code}).`,
    nextStep: 'Inspect the code and wallet status; never blindly retry uncertain payments.',
    retryable: false,
  };
  const enriched = {
    ...out,
    ...(typeof out.message === 'string' ? {} : { message: guide.message }),
    ...(typeof out.nextStep === 'string' ? {} : { nextStep: guide.nextStep }),
    ...(typeof out.retryable === 'boolean' ? {} : { retryable: guide.retryable }),
  };
  return {
    content: [{ type: /** @type {'text'} */ ('text'), text: JSON.stringify(enriched) }],
    isError: true,
  };
}

const text = value => ({ content: [{ type: /** @type {'text'} */ ('text'), text: JSON.stringify(value) }] });
const policyHash = bytes => bytes ? createHash('sha256').update(bytes).digest('hex') : null;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const FRESH_SELECTION_TTL_MS = 15_000;
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST']);

function resolveCatalogHttpMethod(rawMethod) {
  if (rawMethod === undefined || rawMethod === null) return 'POST';
  if (typeof rawMethod !== 'string') return null;
  const trimmed = rawMethod.trim();
  if (!trimmed) return 'POST';
  const upper = trimmed.toUpperCase();
  return ALLOWED_HTTP_METHODS.has(upper) ? upper : null;
}

const canTier1StopFallBackToTier2 = (stopCode, listedPriceAtomicValue) =>
  stopCode === 'self_agent_required'
  || stopCode === 'provider_unqualified'
  || (stopCode === 'price_mismatch' && listedPriceAtomicValue === null);

function normalizeTier2Headers(rawHeaders, method = undefined, body = undefined) {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return undefined;
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const name = String(k).trim().toLowerCase();
    if (name) clean[name] = String(v);
  }
  if (String(method ?? '').toUpperCase() === 'POST' && body !== undefined && Object.hasOwn(clean, 'content-type')) {
    clean['content-type'] = 'application/json';
  }
  const keys = Object.keys(clean).sort();
  return keys.length > 0 ? Object.fromEntries(keys.map(k => [k, clean[k]])) : undefined;
}

const verdict = (decision, human = false) => decision.result === 'stop'
  ? { code: decision.code, by: 'policy', codes: [decision.code] }
  : { code: null, by: human ? 'human' : (decision.decidedBy ?? (decision.result === 'model_confirm' ? 'model_confirm' : 'policy')), codes: decision.codes };

const refusal = (decision, purchaseId) => ({
  ...(purchaseId ? { purchaseId } : {}),
  code: decision.code,
  decision: { by: decision.by, codes: decision.codes },
});
const ABORTED = { code: 'request_aborted', by: 'policy', codes: ['request_aborted'] };
const aborted = context => {
  if (context.signal?.aborted) {
    context.decision = ABORTED;
    throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  }
};
const payable = status => !status.hasAuthorization && ['unpaid', 'closed_unpaid'].includes(status.payment);

function report(status, context = {}) {
  const decision = context.decision && { by: context.decision.by, codes: context.decision.codes };
  const feedback = {
    ...(context.receiptAttestation ? { receiptAttestation: context.receiptAttestation } : {}),
    ...(context.feedbackPrompt ? { feedbackPrompt: context.feedbackPrompt } : {}),
  };
  if (status.error) {
    return {
      ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}),
      code: context.decision?.code ?? status.error,
      ...(decision ? { decision } : {}),
      ...feedback,
    };
  }
  return { ...status, ...(decision ? { decision } : {}), ...feedback };
}

/** Bytes of what the MCP client receives after text() wraps and escapes it. */
const responseBytes = value => Buffer.byteLength(JSON.stringify(text(value)), 'utf8');

/** Clamp an already-disclosed envelope together with status/decision/feedback within OA-485 65536 UTF-8 bytes
 * (Provisional AD-419). Reuses SDK `splitExcerptQualifiers` so `json_excerpt` clamping preserves qualifiers and valid JSON. */
function clampEnvelope(shown, envelope, { fallbackToText = false, savedMeta = null } = {}) {
  if (envelope.error) return { ...shown, resultCode: envelope.error };
  const fullTotalBytes = Number.isSafeInteger(savedMeta?.totalBytes)
    ? savedMeta.totalBytes
    : Buffer.byteLength(envelope.content, 'utf8');
  const savedPath = savedMeta?.saved === true ? savedMeta.savedPath : undefined;
  const topSaved = savedMeta?.saved === false ? { resultSaved: false } : {};
  const fallbackTooLarge = () => ({
    ...shown,
    ...(savedPath
      ? {
          resultAvailable: true,
          savedPath,
          totalBytes: fullTotalBytes,
          ...(savedMeta?.expiresAt ? { resultExpiresAt: savedMeta.expiresAt } : {}),
        }
      : topSaved),
    resultCode: 'result_too_large',
  });

  const whole = (content, forceTruncated = false, formatOverride = undefined) => {
    const effectiveFormat = formatOverride ?? envelope.format;
    const isTruncated = Boolean(forceTruncated || envelope.truncated || content !== envelope.content);
    const inlineBytes = Buffer.byteLength(content, 'utf8');
    const totalBytes = Math.max(fullTotalBytes, inlineBytes);
    let nextOffset;
    if (isTruncated && savedPath) {
      if (effectiveFormat === 'json_excerpt') {
        if (forceTruncated || content !== envelope.content || !savedMeta?.upstreamTruncated || inlineBytes < totalBytes) {
          nextOffset = 0;
        }
      } else if (inlineBytes < totalBytes) {
        nextOffset = inlineBytes;
      }
    }
    return {
      ...shown,
      ...topSaved,
      ...(savedPath ? { resultAvailable: true } : {}),
      result: {
        ...envelope,
        ...(formatOverride ? { format: formatOverride } : {}),
        content,
        truncated: isTruncated,
        ...(savedPath ? { savedPath } : {}),
        totalBytes,
        inlineBytes,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
      },
    };
  };
  if (responseBytes(whole(envelope.content)) <= RESPONSE_LIMIT) return whole(envelope.content);

  if (envelope.format === 'json_excerpt') {
    let parsed;
    let parseOk = true;
    try { parsed = JSON.parse(envelope.content); } catch { parseOk = false; }
    if (parseOk) {
      let qualifiers;
      let excerptSource;
      if (envelope.truncated === true && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && typeof parsed.excerpt === 'string' && parsed.qualifiers && typeof parsed.qualifiers === 'object') {
        qualifiers = parsed.qualifiers;
        excerptSource = parsed.excerpt;
      } else {
        ({ qualifiers, excerptSource } = splitExcerptQualifiers(envelope.operation, parsed));
      }
      const chars = [...excerptSource];
      const pack = count => whole(JSON.stringify({ qualifiers, excerpt: chars.slice(0, count).join('') }), true);
      if (responseBytes(pack(0)) <= RESPONSE_LIMIT) {
        let low = 0, high = chars.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (responseBytes(pack(middle)) <= RESPONSE_LIMIT) low = middle; else high = middle - 1;
        }
        const fitted = pack(low);
        return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : fallbackTooLarge();
      }
      if (!fallbackToText) return fallbackTooLarge();
    } else if (!fallbackToText) {
      return fallbackTooLarge();
    }
  }

  const formatOverride = envelope.format === 'json_excerpt' && fallbackToText ? 'text_excerpt' : undefined;
  const chars = [...envelope.content];
  let low = 0, high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (responseBytes(whole(chars.slice(0, middle).join(''), true, formatOverride)) <= RESPONSE_LIMIT) low = middle;
    else high = middle - 1;
  }
  const fitted = whole(chars.slice(0, low).join(''), true, formatOverride);
  return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : fallbackTooLarge();
}

async function permitCheck(rpc, wallet, amount) {
  try { await checkUptoAllowance(rpc, wallet, amount); }
  catch (error) {
    if (error.code === 'permit2_allowance_required') return { code:error.code,
      hint:'This variable price needs an existing USDC Permit2 allowance. No approval was created. Ask for an exact-price option.' };
    return { code:error.code === 'upto_proxy_unverified' ? error.code : 'rpc_unavailable' };
  }
  return null;
}

async function reconcileUpto(ledger, rpc, wallet, purchaseId) {
  const pending = ledger.pendingUpto(wallet, purchaseId);
  if (!pending) return null;
  if (pending.hash) {
    try {
      const actual = await verifiedUptoCharge(rpc, pending);
      if (actual && ledger.finalizeUpto(wallet, purchaseId, pending, actual)) return actual;
    } catch { /* Missing or unfinalized tx lookup never blocks independent unused-nonce verification below. */ }
  }
  try {
    if (await verifiedUptoUnused(rpc, pending) && ledger.finalizeUptoUnused(wallet, purchaseId, pending)) {
      return '0';
    }
  } catch { /* Missing finality or RPC failure cannot release any of the maximum. */ }
  return null;
}

async function checkFundingAtomic(ledger, rpc, wallet, row, amountAtomic, excludeRowId, signal, asset = undefined) {
  const { balance, inFlight } = await readFunding(ledger, rpc, wallet, row, excludeRowId, signal, asset);
  return balance >= BigInt(amountAtomic) + inFlight;
}

/** New purchases have no reservation to exclude. Recheck under reservation before signing. */
async function preflightFunding(ledger, rpc, wallet, row, amountAtomic, signal, asset = undefined) {
  const label = rowAsset(row, asset)?.label ?? 'USDC';
  try {
    if (await checkFundingAtomic(ledger, rpc, wallet, row, amountAtomic, undefined, signal, asset)) return null;
    return {
      code: 'funding_unavailable',
      hint: label === 'USDC'
        ? 'The available balance after pending payments is below this price. Ask the user to check wallet status in their own terminal.'
        : `The available balance after pending payments is below this ${label} price. Ask the user to check wallet status in their own terminal.`,
    };
  } catch (error) {
    if (error?.code === 'network_mismatch') return { code: 'network_mismatch' };
    if (error?.code !== 'rpc_unavailable') throw error;
    return {
      code: 'rpc_unavailable',
      hint: `The ${label} balance could not be read. Check wallet_status before suggesting a deposit.`,
    };
  }
}

/** When a Tier 2 seller offers multiple allowlisted Celo stablecoins (e.g. USDC, USD₮, USA₮) and the caller
 * did not pin `asset`, inspect USDC first and auto-fallback to the first funded token (`USDC -> USDT -> USAT`)
 * strictly from SDK-validated offers without adding extra RPC calls for single-asset sellers or funded USDC wallets. */
async function maybeAutoSelectTier2Asset(ledger, rpc, wallet, row, quote, requestedAsset, signal) {
  if (requestedAsset || !wallet || !rpc || !row || !quote || quote.requirement?.scheme === 'upto') return quote;
  if (!Array.isArray(quote.validatedOffers) || quote.validatedOffers.length <= 1) return quote;
  try {
    const primaryFunding = await readFunding(ledger, rpc, wallet, row, undefined, signal, quote.asset);
    if (primaryFunding.available >= BigInt(quote.amount)) return quote;
  } catch {
    return quote;
  }
  for (const offer of quote.validatedOffers) {
    if (!offer || typeof offer.asset !== 'string') continue;
    if (offer.asset.toLowerCase() === String(quote.asset).toLowerCase()) continue;
    let funds;
    try {
      funds = await readFunding(ledger, rpc, wallet, row, undefined, signal, offer.asset);
    } catch {
      continue;
    }
    if (funds.available < BigInt(offer.amount)) continue;
    const nextQuote = selectStandardX402QuoteAsset(quote, offer.asset);
    if (nextQuote) return nextQuote;
  }
  return quote;
}

/** Resolve the effective stablecoin for a Tier 1 curated candidate (honors explicit `requestedAsset`, else auto-falls back
 * across `selected.acceptedAssets` sorted in `USDC -> USDT -> USAT` priority order when the wallet holds an alternative token). */
async function resolveTier1Asset(ledger, rpc, wallet, row, selected, requestedAsset, signal) {
  const primary = rowAsset(row, selected.candidate.asset);
  const rawOffered = Array.isArray(selected.acceptedAssets) && selected.acceptedAssets.length > 0
    ? selected.acceptedAssets.map(a => {
      const info = rowAsset(row, a?.asset ?? a?.symbol);
      return {
        symbol: info?.symbol ?? a?.symbol ?? 'USDC',
        asset: info?.address ?? a?.asset,
        amount: selected.candidate.amount,
      };
    })
    : [{ symbol: primary?.symbol ?? 'USDC', asset: selected.candidate.asset, amount: selected.candidate.amount }];
  const seen = new Set();
  const offered = [];
  for (const entry of rawOffered) {
    if (typeof entry.asset !== 'string' || !entry.asset) continue;
    const key = entry.asset.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    offered.push(entry);
  }
  if (offered.length === 0) {
    offered.push({ symbol: primary?.symbol ?? 'USDC', asset: selected.candidate.asset, amount: selected.candidate.amount });
  }
  const priorityOf = symbol => {
    const idx = CELO_X402_ASSET_PRIORITY.indexOf(symbol);
    return idx === -1 ? CELO_X402_ASSET_PRIORITY.length : idx;
  };
  offered.sort((a, b) => priorityOf(a.symbol) - priorityOf(b.symbol));
  if (requestedAsset) {
    const wanted = rowAsset(row, requestedAsset);
    if (!wanted) return { code: 'asset_not_offered' };
    const matched = offered.find(o => o.asset.toLowerCase() === wanted.address.toLowerCase());
    if (!matched) return { code: 'asset_not_offered' };
    return { asset: wanted.address, assetSymbol: wanted.symbol, acceptedAssets: offered };
  }
  if (offered.length > 1 && ledger && rpc && wallet) {
    try {
      const primaryFunds = await readFunding(ledger, rpc, wallet, row, undefined, signal, offered[0].asset);
      if (primaryFunds.available >= BigInt(selected.candidate.amount)) {
        return { asset: offered[0].asset, assetSymbol: offered[0].symbol, acceptedAssets: offered };
      }
      for (const alt of offered.slice(1)) {
        try {
          const altFunds = await readFunding(ledger, rpc, wallet, row, undefined, signal, alt.asset);
          if (altFunds.available >= BigInt(selected.candidate.amount)) {
            return { asset: alt.asset, assetSymbol: alt.symbol, acceptedAssets: offered };
          }
        } catch { /* ignore unreadable alternative */ }
      }
    } catch { /* fall through to primary; preflightFunding surfaces rpc_unavailable/network_mismatch */ }
  }
  return { asset: offered[0].asset, assetSymbol: offered[0].symbol, acceptedAssets: offered };
}

const WALLET_STATUS_SCHEMA = z.strictObject({});
const QUOTE_SERVICE_SCHEMA = z.strictObject({
  url: z.string().min(1).max(2048).optional().describe('HTTPS endpoint URL of a Celo stablecoin (USDC/USDT/USAT) x402 v1/v2 service to quote without spending.'),
  method: z.enum(['GET', 'POST']).optional().describe('HTTP method for direct URL quote (GET or POST, default POST).'),
  body: z.unknown().optional().describe('Optional JSON request body for direct URL POST quote.'),
  headers: z.record(z.string(), z.string()).optional().describe('Optional non-sensitive request headers for direct URL quote.'),
  agentDocId: z.string().min(1).max(160).optional().describe('Catalog agent_doc_id (e.g. 42220_0x8004..._9993) on the wallet network.'),
  serviceDocId: z.string().min(1).max(256).optional().describe('Catalog service_doc_id from get_agent_profile.'),
  input: z.record(z.string(), z.unknown()).optional().describe('Optional service input payload when quoting a catalog service.'),
  asset: z.enum(['USDC', 'USDT', 'USAT']).optional().describe('Optional preferred Celo stablecoin (USDC, USDT, or USAT on Mainnet; defaults to USDC with automatic fallback to funded USDT/USAT).'),
});
const BUY_SERVICE_SCHEMA = z.strictObject({
  agentDocId: z.string().min(1).max(160).optional().describe('Catalog agent_doc_id (e.g. 42220_0x8004..._9993) on the wallet network.'),
  serviceDocId: z.string().min(1).max(256).optional().describe('Service service_doc_id from get_agent_profile.'),
  input: z.record(z.string(), z.unknown()).optional().describe('Service input object matching the service schema.'),
  repeat: z.literal(true).optional().describe('Set true only to explicitly buy the same service and input again after a prior finalized purchase.'),
  url: z.string().min(1).max(2048).optional().describe('Direct HTTPS URL of a standard Celo stablecoin (USDC/USDT/USAT) x402 v1/v2 endpoint (Tier 3 unverified direct URL: requires maxAmountUsdc + confirmQuote + allowUnverified after explicit user approval in auto mode, or local browser approval in browser mode).'),
  method: z.enum(['GET', 'POST']).optional().describe('HTTP method for direct x402 call (GET or POST, default POST).'),
  body: z.unknown().optional().describe('Optional JSON request body for direct POST call.'),
  headers: z.record(z.string(), z.string()).optional().describe('Optional non-sensitive request headers for direct x402 call.'),
  maxAmountUsdc: z.string().min(1).max(32).optional().describe('Maximum USD stablecoin decimal price ceiling (e.g. "0.05") for Tier 2/3 standard x402 calls; required for direct URL and all variable-price upto calls.'),
  asset: z.enum(['USDC', 'USDT', 'USAT']).optional().describe('Optional preferred Celo stablecoin (USDC, USDT, or USAT on Mainnet; defaults to USDC with automatic fallback to funded USDT/USAT).'),
  confirmQuote: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('Single-use quoteHash returned by quote_service (or confirmation_required) after showing the seller, price, asset, and payTo address to the user and obtaining explicit approval.'),
  allowUnverified: z.boolean().optional().describe('Explicit opt-in required alongside confirmQuote and wallet tier3Enabled=true for unverified Tier 3 x402 services.'),
});
const GET_PURCHASE_SCHEMA = z.strictObject({
  purchaseId: z.string().min(1).max(128).optional().describe('Ledger purchaseId returned by an earlier buy_service call for read-only status lookup or offline paginated cached-result reads.'),
  offset: z.number().int().min(0).optional().describe('Optional UTF-8 byte offset (>= 0) for offline paginated reading of a locally cached paid result. Valid only with purchaseId.'),
  limit: z.number().int().min(1).max(MAX_PURCHASE_CHUNK_LIMIT).optional().describe('Optional upper UTF-8 byte hint (1..60000) for a paginated cached-result chunk; dynamically clamped within 65536 bytes. Valid only with purchaseId.'),
  agentDocId: z.string().min(1).max(160).optional().describe('Catalog agent_doc_id for curated same-ID recovery.'),
  serviceDocId: z.string().min(1).max(256).optional().describe('Service service_doc_id for curated same-ID recovery.'),
  input: z.record(z.string(), z.unknown()).optional().describe('Original service input object for curated same-ID recovery.'),
});

function toMcpInputSchema(zodSchema) {
  const json = /** @type {Record<string, unknown>} */ (z.toJSONSchema(zodSchema));
  const { $schema: _ignored, ...rest } = json;
  return rest;
}

const TOOL_SPECS = Object.freeze([
  Object.freeze({
    name: 'wallet_status',
    description: 'Read the local wallet status, on-chain balance and available balance after pending payments. No signing or spending.',
    schema: WALLET_STATUS_SCHEMA,
    inputSchema: toMcpInputSchema(WALLET_STATUS_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: true }),
  }),
  Object.freeze({
    name: 'quote_service',
    description: 'Inspect the live price or maximum, network, payee and approval tier for a Celo stablecoin (USDC/USDT/USAT) x402 endpoint or catalog service without signing or spending. Direct URL quotes and catalog fallback probes send HTTP requests (GET or POST) including supplied inputs to the target endpoint. Do not send secrets.',
    schema: QUOTE_SERVICE_SCHEMA,
    inputSchema: toMcpInputSchema(QUOTE_SERVICE_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: false, idempotentHint: false, openWorldHint: true }),
  }),
  Object.freeze({
    name: 'buy_service',
    description: 'Buy one Celo x402 service with the local wallet under its rules: in default auto mode, Tier 1 curated Self-verified services run autonomously within caps, Tier 2 verified external services require confirmQuote (first show the seller, price, asset, and payTo address to the user and get an explicit yes before passing confirmQuote; or use wallet allow), and Tier 3 unverified services are disabled unless opted in (wallet caps --tier3 + allowUnverified + confirmQuote after explicit user approval); in opt-in/legacy browser mode, first calls and external endpoints require local 127.0.0.1 browser approval. A delivered result comes back inline (up to 64 KiB) as untrusted provider data and is cached locally for offline paginated reads via get_purchase.',
    schema: BUY_SERVICE_SCHEMA,
    inputSchema: toMcpInputSchema(BUY_SERVICE_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }),
  }),
  Object.freeze({
    name: 'get_purchase',
    description: 'Inspect, recover, or paginate an earlier purchase with no new payment: pass purchaseId for ledger status, purchaseId with offset/limit to read a locally cached paid result offline as untrusted provider data, or agentDocId+serviceDocId+input for curated recovery.',
    schema: GET_PURCHASE_SCHEMA,
    inputSchema: toMcpInputSchema(GET_PURCHASE_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }),
  }),
]);
const TOOL_SPEC_MAP = new Map(TOOL_SPECS.map(spec => [spec.name, spec]));

/**
 * Create the in-process local payment host consumed directly by both `packages/pay/src/server.js`
 * (standalone stdio MCP) and `packages/mcp/src/payServer.js` (multiplexed bridge without InMemoryTransport).
 * @param {{home?:string, rpc?:any, now?:()=>number, select?:any, mainnet?:{rpc:any, select:any}, fetchImpl?:typeof fetch, dnsLookup?:Function, sleepImpl?:(ms:number, signal?:AbortSignal)=>Promise<void>, signer?:any, profiles?:any[], clients?:readonly string[], refusedClients?:readonly string[], env?:Record<string,string|undefined>, openDecision?:typeof openNodeHumanDecision, openPassphrase?:typeof openNodeHumanPassphrase, showBrowser?:(url:string)=>unknown, receiptFeedbackUrl?:string, submitReceiptFeedback?:(payload:any, opts?:{signal?:AbortSignal})=>Promise<{status:string}|void>, feedbackDnsLookup?:Function, feedbackHttpsRequest?:Function}} [deps]
 */
export function createPayHost({
  home = undefined,
  rpc = undefined,
  now = Date.now,
  select = undefined,
  mainnet = undefined,
  fetchImpl = undefined,
  dnsLookup = undefined,
  sleepImpl = undefined,
  signer = undefined,
  profiles = PROFILES,
  clients = CLIENTS,
  refusedClients = REFUSED_CLIENTS,
  env = undefined,
  openDecision = openNodeHumanDecision,
  openPassphrase = openNodeHumanPassphrase,
  showBrowser = openBrowserFor(process.platform, env ?? {}),
  receiptFeedbackUrl = undefined,
  submitReceiptFeedback = undefined,
  feedbackDnsLookup = undefined,
  feedbackHttpsRequest = undefined,
} = {}) {
  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const dir = payDir(home);
  const resultsDir = resultDirFor(dir);
  const resultFsOptions = () => ({
    homeDir: home ?? resolvePayHome(env),
    env: env ?? {},
    now,
  });
  const feedbackEndpoint = parseReceiptFeedbackUrl(receiptFeedbackUrl);
  const processUuid = randomUUID();
  const inFlightAborts = new Map();
  const requestSettledListeners = new Set();
  let initializedClientName;

  const unlock = createUnlockController({ signer, openPassphrase, showBrowser });
  const feedback = createFeedbackRunner({ signer, feedbackEndpoint, submitReceiptFeedback, feedbackDnsLookup, feedbackHttpsRequest });

  const notifyRequestSettled = requestId => {
    for (const listener of [...requestSettledListeners]) {
      try { listener(requestId); } catch {}
    }
  };

  function withInFlightAbort(requestId, externalSignal, work) {
    if (requestId === undefined || requestId === null) {
      return externalSignal?.aborted ? Promise.resolve({ code: 'request_aborted' }) : work(externalSignal);
    }
    if (externalSignal?.aborted) {
      notifyRequestSettled(requestId);
      return Promise.resolve({ code: 'request_aborted' });
    }
    const local = new AbortController();
    const prev = inFlightAborts.get(requestId);
    if (prev) prev.abort();
    inFlightAborts.set(requestId, local);
    const combined = externalSignal ? AbortSignal.any([externalSignal, local.signal]) : local.signal;
    return Promise.resolve().then(() => work(combined)).finally(() => {
      if (inFlightAborts.get(requestId) === local) inFlightAborts.delete(requestId);
      notifyRequestSettled(requestId);
    });
  }

  const depsFor = row => row?.name === ROW.name ? { rpc, select }
    : row?.name === MAINNET.name || Object.hasOwn(LEGACY_ROWS, row?.name) ? mainnet : undefined;

  const isAdmittedHost = (clientName = initializedClientName) =>
    typeof clientName === 'string' && clientName.length > 0
    && !refusedClients.includes(clientName) && clients.includes(clientName);

  const hasNetworkMismatch = (agentDocId, chainId) => {
    const m = /^(\d+)_/.exec(agentDocId);
    return Boolean(m && Number(m[1]) !== chainId);
  };

  /** AD-8: the requesting call, `aigora-pay:<client>:<processUuid>:<requestId>`; null when it cannot be named. */
  const targetOf = (requestId, clientName) => {
    const id = String(requestId);
    return /^[\w.-]{1,64}$/.test(clientName ?? '') && /^[\w.-]{1,64}$/.test(id)
      ? `aigora-pay:${clientName}:${processUuid}:${id}`
      : null;
  };

  let store;
  const openStore = () => (store ??= createNodeDirectStore({
    directory: join(dir, 'store'),
    lockTimeoutMs: 30_000,
    ...(home ? { homeDir: home } : {}),
  }).catch(error => { store = undefined; throw error; }));

  function persistTier1Result({ policy, clientName, purchaseId, binding, priv }) {
    if (!priv || priv.purchaseId !== purchaseId || !priv.result) return null;
    let fullContent;
    try {
      fullContent = JSON.stringify(projectDirectResult(binding.service, binding.version, priv.result));
    } catch {
      return { saved: false, resultSaved: false, reason: 'projection_failed' };
    }
    return saveResult(resultsDir, {
      wallet: policy.wallet,
      chainId: policy.chainId,
      walletEpoch: policy.walletEpoch,
      clientName,
      purchaseId,
      tier: 'aigora_curated',
      operation: binding.service,
      serviceVersion: binding.version,
      mimeType: 'application/json',
      content: fullContent,
      resultExpiresAtSec: priv.resultExpiresAt,
      upstreamTruncated: Boolean(priv.result?.truncated),
    }, resultFsOptions());
  }

  async function withResult(continuation, request, status, context, opts = {}) {
    const {
      preDisclosed = undefined,
      policy = null,
      clientName = undefined,
      binding = null,
      savedMetaByPurchaseId = null,
    } = opts;
    let { priv = null } = opts;
    const shown = report(status, context);
    if (status.error || status.state !== 'delivered') return shown;
    const envelope = preDisclosed !== undefined ? preDisclosed : await continuation.disclose(request, { purchaseId: status.purchaseId });
    if (envelope.error === 'disclosure_consumed' && policy && clientName && status.purchaseId) {
      let cached = { available: false };
      let cacheError = false;
      try {
        cached = inspectSavedResult(resultsDir, {
          wallet: policy.wallet,
          chainId: policy.chainId,
          walletEpoch: policy.walletEpoch,
          clientName,
          purchaseId: status.purchaseId,
        }, resultFsOptions());
      } catch {
        cacheError = true;
      }
      if (cached.available) {
        return {
          ...shown,
          resultCode: 'disclosure_consumed',
          resultAvailable: true,
          nextOffset: 0,
          savedPath: cached.savedPath,
          totalBytes: cached.totalBytes,
          resultExpiresAt: cached.expiresAt,
        };
      }
      if (cacheError) {
        return { ...shown, resultCode: 'disclosure_consumed', resultAvailable: false };
      }
    }
    if (envelope.error) return { ...shown, resultCode: envelope.error };
    let savedMeta = status.purchaseId ? (savedMetaByPurchaseId?.get(status.purchaseId) ?? null) : null;
    if (!savedMeta && policy && clientName && binding && status.purchaseId) {
      if (!priv || priv.purchaseId !== status.purchaseId) {
        const candidatePriv = await continuation.getPrivate(request).catch(() => null);
        if (candidatePriv?.purchaseId === status.purchaseId) priv = candidatePriv;
      }
      savedMeta = persistTier1Result({ policy, clientName, purchaseId: status.purchaseId, binding, priv });
    }
    if (envelope.qualifiersOmitted === true) {
      if (savedMeta?.saved === true) {
        const inlineBytes = Buffer.byteLength(envelope.content, 'utf8');
        const out = {
          ...shown,
          truncated: true,
          resultAvailable: true,
          nextOffset: 0,
          savedPath: savedMeta.savedPath,
          totalBytes: savedMeta.totalBytes,
          ...(savedMeta.expiresAt ? { resultExpiresAt: savedMeta.expiresAt } : {}),
          result: {
            ...envelope,
            truncated: true,
            savedPath: savedMeta.savedPath,
            totalBytes: savedMeta.totalBytes,
            inlineBytes,
            nextOffset: 0,
          },
        };
        if (responseBytes(out) <= RESPONSE_LIMIT) return out;
        return {
          ...shown,
          truncated: true,
          resultAvailable: true,
          nextOffset: 0,
          savedPath: savedMeta.savedPath,
          totalBytes: savedMeta.totalBytes,
          ...(savedMeta.expiresAt ? { resultExpiresAt: savedMeta.expiresAt } : {}),
          resultCode: 'result_too_large',
        };
      }
      return { ...shown, resultCode: 'result_unavailable' };
    }
    return clampEnvelope(shown, envelope, { savedMeta });
  }

  /** Read-only wallet status; creates nothing. */
  async function walletStatus(signal) {
    let ledger;
    const readRows = { ...ROWS, ...LEGACY_ROWS };
    try { ledger = await openLedgerAsync(dir, { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
    try {
      const view = ledger.check(walletView(readRows));
      if (view.code) return view;
      const row = readRows[view.network];
      return await fundingStatus(ledger, depsFor(row)?.rpc, view, row, signal);
    } finally { ledger.close(); }
  }

  /** Paying/wallet flows: admitted host first, then open ledger + read policy (distinguishing `policy_invalid` from `wallet_not_set_up`). */
  async function withWallet(clientName, work, { allowLegacy = false, requireSelect = true } = {}) {
    if (!isAdmittedHost(clientName)) return { code: 'host_unsupported' };
    let ledger;
    try { ledger = await openLedgerAsync(dir, { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
    try {
      if (!ledger.currentWallet()) return { code: 'wallet_not_set_up' };
      const parsed = readPolicy(ledger.policyBytes());
      const policy = parsed.value;
      if (!policy) return { code: parsed.code ?? 'wallet_not_set_up' };
      const allowedRows = allowLegacy ? { ...ROWS, ...LEGACY_ROWS } : ROWS;
      const row = allowedRows[policy.network], deps = depsFor(row);
      if (!row || (requireSelect && typeof deps?.select !== 'function')) return { code: 'network_unsupported' };
      return await work(ledger, policy, row, deps ?? {});
    } catch (error) { return { code: typeof error?.code === 'string' ? error.code : 'payment_unavailable' }; }
    finally { ledger.close(); }
  }

  /** Check S1-S3, active window, policy-hash match, and live unlocked signer right before signing. */
  function checkConsentSync(ledger, reservedPolicySha256) {
    const checked = ledger.check(recheck(ROWS));
    if (checked.result === 'stop') return checked.code;
    if (!reservedPolicySha256 || checked.policySha256 !== reservedPolicySha256) return 'policy_changed';
    if (!ledger.currentWallet()) return 'wallet_not_set_up';
    const parsed = readPolicy(ledger.policyBytes());
    if (!parsed.value) return parsed.code ?? 'wallet_not_set_up';
    if (!unlock.isReady(parsed.value)) return 'wallet_locked';
    return null;
  }

  const QUOTE_TTL_MS = 5 * 60 * 1000;
  const MAX_QUOTE_CACHE = 64;
  const MAX_EXPIRED_QUOTES = 500;
  /** @type {Map<string, { quoteHash: string, termsDigest: string, expiresAtMs: number, trustTier: string }>} */
  const quoteCache = new Map();
  /** @type {Set<string>} */
  const expiredQuotes = new Set();

  function recordExpiredQuote(k) {
    if (expiredQuotes.has(k)) expiredQuotes.delete(k);
    while (expiredQuotes.size >= MAX_EXPIRED_QUOTES) {
      const oldest = expiredQuotes.values().next().value;
      if (oldest === undefined) break;
      expiredQuotes.delete(oldest);
    }
    expiredQuotes.add(k);
  }

  function computeQuoteHash({ chainId, asset, payTo, amount, resourceUrl, scheme, trustTier, inputHash }) {
    const canonical = JSON.stringify({
      amount: String(amount),
      asset: String(asset).toLowerCase(),
      chainId: Number(chainId),
      inputDigest: String(inputHash ?? ''),
      payTo: String(payTo).toLowerCase(),
      resourceUrl: String(resourceUrl),
      scheme: String(scheme ?? 'exact'),
      trustTier: String(trustTier),
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  function registerQuote(params) {
    const ts = now();
    for (const [k, entry] of quoteCache) {
      if (entry.expiresAtMs <= ts) {
        quoteCache.delete(k);
        recordExpiredQuote(k);
      }
    }
    const termsDigest = computeQuoteHash(params);
    // Nonce-bound opaque token: once consumed, the exact same terms never resurrect the spent confirmQuote.
    let quoteHash = randomBytes(32).toString('hex');
    while (quoteCache.has(quoteHash) || expiredQuotes.has(quoteHash)) {
      quoteHash = randomBytes(32).toString('hex');
    }
    const expiresAtMs = ts + QUOTE_TTL_MS;
    while (quoteCache.size >= MAX_QUOTE_CACHE) {
      const oldest = quoteCache.keys().next().value;
      if (oldest === undefined) break;
      quoteCache.delete(oldest);
    }
    quoteCache.set(quoteHash, { quoteHash, termsDigest, expiresAtMs, trustTier: params.trustTier });
    return { quoteHash, quoteExpiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** Open the loopback decision page, then verify human presence via `unlock.verifyPresence` (only when `approvalMode === 'browser'`). */
  async function askHumanPage(ledger, display, untilMs, signal) {
    const remaining = Math.min(PAGE_LIFETIME, untilMs - 60_000 - now());
    if (remaining < MIN_PAGE_TIME) return 'quote_window_too_short';
    const outcome = await openDecision({ display, expiresAtMs: Date.now() + remaining, showBrowser, signal });
    if (outcome === 'reject') return 'approval_rejected';
    if (outcome !== 'approve') return 'approval_unavailable';
    if (signal?.aborted) return 'request_aborted';
    const parsed = readPolicy(ledger.policyBytes());
    if (!parsed.value) return parsed.code ?? 'wallet_not_set_up';
    return unlock.verifyPresence(parsed.value, untilMs, signal, now);
  }

  async function askHumanTier1(ledger, context, codes, requestedAtomic, untilMs, signal) {
    const view = ledger.check(walletView(ROWS));
    if (view.code) return view.code;
    const known = ledger.approvals(view.address).some(row => row.seller === context.candidate.agentId && row.service_key === context.alias);
    const display = pageDisplay({ context, view, input: context.input, requestedAtomic, reasons: reasonText(codes, known) });
    return askHumanPage(ledger, display, untilMs, signal);
  }

  async function askHumanTier2(ledger, {
    row,
    quote,
    method,
    body,
    headers = undefined,
    inputSha256,
    sellerName,
    serviceName,
    payeeAssociation = 'unverified_direct_url',
    registration = undefined,
    codes,
    untilMs,
    signal,
  }) {
    const view = ledger.check(walletView(ROWS));
    if (view.code) return view.code;
    const display = tier2PageDisplay({
      row,
      view,
      quote,
      method,
      body,
      headers,
      inputSha256,
      sellerName,
      serviceName,
      payeeAssociation,
      registration,
      reasons: reasonText(codes, false),
    });
    return askHumanPage(ledger, display, untilMs, signal);
  }

  async function continuationFor(ledger, bindings, context, paying = false) {
    const getOwner = () => {
      if (!ledger.currentWallet()) throw new Error('owner_unavailable');
      const p = readPolicy(ledger.policyBytes()).value;
      if (!p) throw new Error('owner_unavailable');
      return { kind: 'wallet', wallet: p.wallet, chainId: p.chainId, epoch: p.walletEpoch };
    };
    return createDirectContinuation({
      bindings,
      store: await openStore(),
      getOwner,
      cryptoImpl: webcrypto,
      fetchImpl: effectiveFetch,
      now,
      maxEnvelopeBytes: RESPONSE_LIMIT,
      ...(context.policy && context.clientName ? {
        allowOversizedFallback: true,
        beforeConsumeDisclosure: ({ purchaseId, binding, view, projection }) => {
          const savedMeta = persistTier1Result({
            policy: context.policy,
            clientName: context.clientName,
            purchaseId,
            binding,
            priv: { ...view, purchaseId },
          });
          if (!context.savedMetaByPurchaseId) context.savedMetaByPurchaseId = new Map();
          context.savedMetaByPurchaseId.set(purchaseId, savedMeta);
          if (savedMeta?.saved === true) return true;
          // Without a durable cache copy, allow consumption ONLY if the complete result fits
          // inside the actual double-JSON-escaped MCP response envelope without truncation!
          if (projection?.truncated === true || projection?.qualifiersOmitted === true) return false;
          const probeShown = report({
            purchaseId,
            state: view?.state ?? 'delivered',
            payment: view?.payment,
            terms: view?.terms,
            ...(view?.resultExpiresAt !== undefined ? { resultExpiresAt: view.resultExpiresAt } : {}),
          }, context);
          const inlineBytes = Buffer.byteLength(String(projection?.content ?? ''), 'utf8');
          const probeReply = {
            ...probeShown,
            resultSaved: false,
            result: {
              ...projection,
              truncated: false,
              totalBytes: inlineBytes,
              inlineBytes,
            },
          };
          return responseBytes(probeReply) <= RESPONSE_LIMIT - 2048;
        },
      } : {}),
      async getResultTarget() {
        if (context.signal?.aborted || !context.target) throw new Error('target_unavailable');
        return context.target;
      },
      ...(paying ? {
        revalidate: async (_binding, opts) => {
          aborted(context);
          const combinedSignal = opts?.signal && context.signal
            ? AbortSignal.any([opts.signal, context.signal])
            : (opts?.signal ?? context.signal);
          const fresh = await context.session.revalidate({ signal: combinedSignal });
          // Sync session's updated candidate/listedPrice/seller/selfAgent onto context for decide()/pageDisplay().
          Object.assign(context, context.session.state);
          return fresh;
        },
        readAuthorization: params => {
          aborted(context);
          const readSignal = params?.signal && context.signal
            ? AbortSignal.any([params.signal, context.signal])
            : (params?.signal ?? context.signal);
          return readAuthorizationState(context.rpc, { ...params, signal: readSignal });
        },
        async confirm(details) {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          if (details.kind === 'disclosure') return details.target === context.target;
          if (details.kind !== 'payment') {
            const decision = ledger.check(evaluate({ row: context.row, kind: details.kind, context, profiles }));
            if (decision.result === 'stop') { context.decision = verdict(decision); return false; }
            if (policyGovernance(context.policy).approvalMode !== 'browser') {
              if (details.kind === 'terms_refresh' || details.kind === 'buy_again') {
                context.decision = verdict(decision, false);
                return true;
              }
              context.decision = { code: 'approval_unavailable', by: 'policy', codes: decision.codes };
              return false;
            }
            const refused = await askHumanTier1(ledger, context, decision.codes, context.candidate.amount, Infinity, context.signal);
            context.session.invalidate();
            context.decision = refused ? { code: refused, by: 'human', codes: decision.codes } : verdict(decision, true);
            if (refused) return false;
            if (details.kind === 'terms_refresh') {
              ledger.approve({ wallet: context.wallet, seller: context.candidate.agentId, alias: context.alias, fingerprint: fingerprint(context.candidate) });
            }
            return true;
          }
          context.session.beginPreSign();
          const pre = context.preApproval;
          delete context.preApproval;
          const currentPolicySha256 = policyHash(ledger.policyBytes());
          const human = !!pre && !!currentPolicySha256 && pre.policySha256 === currentPolicySha256
            && pre.purchaseId === details.purchaseId && pre.fingerprint === fingerprint(context.candidate)
            && pre.amount === details.terms.amount && pre.payTo === details.terms.payTo
            && pre.payeeAssociation === details.payeeAssociation && pre.inputSha256 === context.inputSha256;
          const { decision, rowId, policySha256 } = ledger.reserve(evaluate({ row: context.row, kind: 'payment', context, profiles, details }), {
            purchaseId: details.purchaseId,
            intentDigest: context.intentDigest,
            nonce: details.nonce,
            validBefore: details.validBefore,
            serviceDocId: context.reference.serviceDocId,
            inputSha256: context.inputSha256,
            termsHash: details.termsHash,
            human,
          });
          context.decision = verdict(decision, decision.result === 'ask');
          if (rowId === undefined) return false;
          context.reservedPolicySha256 = policySha256;
          context.rowIds.push(rowId);
          context.rowId = rowId;
          return true;
        },
        async checkConsentCurrent() {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          const err = checkConsentSync(ledger, context.reservedPolicySha256);
          if (err) {
            context.decision = { code: err, by: 'policy', codes: [err] };
            return false;
          }
          return true;
        },
        createSigner: async ({ owner }) => ({
          address: owner.wallet,
          signTypedData: async data => {
            aborted(context);
            try { return await signer.sign(data, context.rowId); }
            catch (error) {
              if (error?.code === 'wallet_locked' || error?.code === 'signer_unavailable') unlock.clearCache();
              throw error;
            }
          },
        }),
        async checkFunding({ owner, binding, signal }) {
          aborted(context);
          const fundingSignal = signal && context.signal
            ? AbortSignal.any([signal, context.signal])
            : (signal ?? context.signal);
          return checkFundingAtomic(ledger, context.rpc, owner.wallet, context.row, binding.amount, context.rowId, fundingSignal, binding.asset);
        },
      } : {
        confirm: async details => details.kind === 'disclosure' && !context.signal?.aborted && details.target === context.target,
      }),
    });
  }

  const MAX_QUOTE_INPUT_SCHEMA_BYTES = 8_192;
  const MAX_QUOTE_INPUT_SCHEMA_DEPTH = 12;
  const MAX_QUOTE_INPUT_SCHEMA_NODES = 512;
  const FORBIDDEN_QUOTE_SCHEMA_KEYS = new Set(['$ref', '$dynamicRef', '$recursiveRef']);
  const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const UNSAFE_SCHEMA_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C\u2028\u2029]/g;

  function sanitizeQuoteSchemaNode(value, depth, budget) {
    if (depth > MAX_QUOTE_INPUT_SCHEMA_DEPTH) throw new Error('schema_too_deep');
    if ((budget.nodes += 1) > MAX_QUOTE_INPUT_SCHEMA_NODES) throw new Error('schema_too_large');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('schema_invalid');
      return value;
    }
    if (typeof value === 'string') {
      if (value.length > MAX_QUOTE_INPUT_SCHEMA_BYTES) throw new Error('schema_too_large');
      return value.replace(UNSAFE_SCHEMA_CHARS_RE, ' ');
    }
    if (Array.isArray(value)) return value.map(item => sanitizeQuoteSchemaNode(item, depth + 1, budget));
    if (typeof value === 'object') {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new Error('schema_invalid');
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (PROTO_KEYS.has(k)) continue;
        if (FORBIDDEN_QUOTE_SCHEMA_KEYS.has(k)) throw new Error('schema_ref_forbidden');
        const cleanKey = k.replace(UNSAFE_SCHEMA_CHARS_RE, '');
        if (!cleanKey || PROTO_KEYS.has(cleanKey) || FORBIDDEN_QUOTE_SCHEMA_KEYS.has(cleanKey)) {
          throw new Error('schema_invalid');
        }
        out[cleanKey] = sanitizeQuoteSchemaNode(v, depth + 1, budget);
      }
      return out;
    }
    throw new Error('schema_invalid');
  }

  /** Enforce bounded, ref-free, proto-safe, BiDi/control-stripped plain-object inputSchema for quote_service. */
  function sanitizeQuoteInputSchema(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) return undefined;
    try {
      const cleaned = sanitizeQuoteSchemaNode(raw, 0, { nodes: 0 });
      if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return undefined;
      const serialized = JSON.stringify(cleaned);
      if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_QUOTE_INPUT_SCHEMA_BYTES) {
        return undefined;
      }
      return cleaned;
    } catch {
      return undefined;
    }
  }

  function normalizeQuoteHttpMethod(candidate) {
    if (typeof candidate !== 'string') return null;
    const upper = candidate.trim().toUpperCase();
    return upper === 'GET' || upper === 'POST' ? upper : null;
  }

  function isPlainSchemaRecord(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  }

  function extractBazaarDeclaredMethod(bazaar) {
    if (!isPlainSchemaRecord(bazaar)) return null;
    const direct = normalizeQuoteHttpMethod(bazaar?.info?.input?.method ?? bazaar?.input?.method);
    if (direct) return direct;
    const methodProp = bazaar?.schema?.properties?.input?.properties?.method;
    if (isPlainSchemaRecord(methodProp)) {
      const fromConst = normalizeQuoteHttpMethod(methodProp.const);
      if (fromConst) return fromConst;
      if (Array.isArray(methodProp.enum) && methodProp.enum.length === 1) {
        return normalizeQuoteHttpMethod(methodProp.enum[0]);
      }
    }
    return null;
  }

  /** Mirror SDK dynamicDescriptor.js unwrapPayloadSchema + v1FieldsToSchema for method-consistent Tier-2 quote hints. */
  function unwrapMethodBazaarSchema(rawSchema, method) {
    if (!isPlainSchemaRecord(rawSchema)) return undefined;
    const inputWrapper = rawSchema.properties?.input;
    if (isPlainSchemaRecord(inputWrapper)) {
      const inputProps = inputWrapper.properties;
      if (isPlainSchemaRecord(inputProps)) {
        const candidate = method === 'GET'
          ? (inputProps.queryParams ?? inputProps.query ?? null)
          : (inputProps.body ?? null);
        if (candidate !== null && candidate !== undefined) return candidate;
        const isHttpEnvelope = inputProps.type?.const === 'http'
          || inputProps.method !== undefined
          || inputProps.bodyType !== undefined;
        if (isHttpEnvelope) {
          return method === 'GET' ? { type: 'object', properties: {}, required: [] } : undefined;
        }
      }
    }
    if (isPlainSchemaRecord(rawSchema.properties)) {
      const propKeys = Object.keys(rawSchema.properties);
      const isDirectHttpEnvelope = propKeys.length > 0
        && propKeys.every(k => ['type', 'method', 'bodyType', 'body', 'queryParams', 'query'].includes(k));
      if (isDirectHttpEnvelope) {
        const directCandidate = method === 'GET'
          ? (isPlainSchemaRecord(rawSchema.properties.queryParams) && rawSchema.properties.queryParams.type === 'object'
            ? rawSchema.properties.queryParams
            : (isPlainSchemaRecord(rawSchema.properties.query) && rawSchema.properties.query.type === 'object' ? rawSchema.properties.query : null))
          : (isPlainSchemaRecord(rawSchema.properties.body) && rawSchema.properties.body.type === 'object'
            ? rawSchema.properties.body
            : null);
        return directCandidate ?? (method === 'GET' ? { type: 'object', properties: {}, required: [] } : undefined);
      }
    }
    return rawSchema;
  }

  function convertV1BazaarInput(v1Input, method) {
    if (!isPlainSchemaRecord(v1Input)) return undefined;
    const looksV1Http = v1Input.type === 'http'
      || isPlainSchemaRecord(v1Input.bodyFields)
      || isPlainSchemaRecord(v1Input.queryParams)
      || typeof v1Input.method === 'string';
    if (!looksV1Http) return v1Input;
    const source = method === 'GET'
      ? (isPlainSchemaRecord(v1Input.queryParams) ? v1Input.queryParams : null)
      : (isPlainSchemaRecord(v1Input.bodyFields) ? v1Input.bodyFields : null);
    if (!source) {
      return method === 'GET' && v1Input.type === 'http' && v1Input.queryParams === undefined
        ? { type: 'object', properties: {}, required: [] }
        : undefined;
    }
    /** @type {Record<string, unknown>} */
    const properties = {};
    /** @type {string[]} */
    const required = [];
    for (const [name, def] of Object.entries(source)) {
      if (PROTO_KEYS.has(name)) continue;
      if (!isPlainSchemaRecord(def)) return undefined;
      const prop = { ...def };
      if (prop.required === true) required.push(name);
      delete prop.required;
      properties[name] = prop;
    }
    return { type: 'object', properties, required };
  }

  function extractQuoteInputSchema(quote, effectiveMethod, catalogService = null) {
    const method = normalizeQuoteHttpMethod(effectiveMethod) ?? 'POST';
    const bazaar = quote?.bazaar ?? quote?.rawChallenge?.extensions?.bazaar ?? quote?.requirement?.outputSchema;
    const declaredMethod = extractBazaarDeclaredMethod(bazaar);
    /** @type {unknown[]} */
    const candidates = [];
    if (!declaredMethod || declaredMethod === method) {
      if (bazaar?.schema !== undefined) candidates.push(unwrapMethodBazaarSchema(bazaar.schema, method));
      if (bazaar?.input !== undefined) candidates.push(convertV1BazaarInput(bazaar.input, method));
    }
    candidates.push(catalogService?.service?.input_schema, catalogService?.service?.inputSchema);
    for (const candidate of candidates) {
      const cleaned = sanitizeQuoteInputSchema(candidate);
      if (cleaned) return cleaned;
    }
    return undefined;
  }

  /** Project a verified Tier-1 descriptor schema into the caller-facing contract accepted by encodeDirectOperationInput
   * (omits SDK-managed request_id and documents the strict https:// requirement without mutating the verified descriptor). */
  function projectTier1CallerInputSchema(cleaned) {
    if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return undefined;
    const out = { ...cleaned };
    if (isPlainSchemaRecord(out.properties)) {
      /** @type {Record<string, unknown>} */
      const nextProps = {};
      for (const [key, val] of Object.entries(out.properties)) {
        if (key === 'request_id') continue;
        if (key === 'url' && isPlainSchemaRecord(val) && typeof val.description === 'string') {
          nextProps[key] = { ...val, description: val.description.replace(/http\(s\)/gi, 'https') };
        } else {
          nextProps[key] = val;
        }
      }
      out.properties = nextProps;
    }
    if (Array.isArray(out.required)) {
      out.required = out.required.filter(field => field !== 'request_id');
    }
    return out;
  }

  /** Format a normalized read-only quote_service response bounded to OA-485 8192 UTF-8 bytes. */
  function formatQuote({
    tier,
    quote,
    trustTier = undefined,
    confirmRequired = undefined,
    quoteHash = undefined,
    quoteExpiresAt = undefined,
    method = undefined,
    inputSchema = undefined,
    inputSchemaTrust = undefined,
    sellerName = undefined,
    serviceName = undefined,
    payeeAssociation = undefined,
    expectedPayee = undefined,
    registrationBlockNumber = undefined,
    requiresHumanApproval,
    recoveryGuaranteed,
    wouldRefuse = undefined,
  }) {
    const out = {
      tier,
      ...(trustTier ? { trustTier } : {}),
      ...(quoteHash ? { quoteHash } : {}),
      ...(quoteExpiresAt ? { quoteExpiresAt } : {}),
      ...(confirmRequired !== undefined ? { confirmRequired } : {}),
      protocolVersion: quote.protocolVersion,
      network: quote.network,
      chainId: quote.chainId,
      asset: quote.asset,
      ...(quote.assetSymbol ? { assetSymbol: quote.assetSymbol } : {}),
      ...(Array.isArray(quote.acceptedAssets) && quote.acceptedAssets.length > 0 ? { acceptedAssets: quote.acceptedAssets } : {}),
      payTo: quote.payTo,
      ...(payeeAssociation ? { payeeAssociation } : {}),
      ...(expectedPayee ? { expectedPayee } : {}),
      ...(registrationBlockNumber ? { registrationBlockNumber } : {}),
      scheme: tier === 'aigora_curated' ? 'exact' : quote.requirement.scheme,
      ...(quote.requirement?.scheme === 'upto' ? { maximumUsdc:usdc(quote.amount), requiresPermit2Allowance:true } : {}),
      amountAtomic: quote.amount,
      amountUsdc: usdc(quote.amount),
      maxTimeoutSeconds: quote.maxTimeoutSeconds,
      resourceUrl: quote.resourceUrl,
      ...(method ? { method } : {}),
      ...(sellerName ? { sellerName } : {}),
      ...(serviceName ? { serviceName } : {}),
      ...(quote.description ? { description: quote.description } : {}),
      ...(quote.mimeType ? { mimeType: quote.mimeType } : {}),
      ...(inputSchema ? { inputSchema } : {}),
      ...(inputSchema && inputSchemaTrust ? { inputSchemaTrust } : {}),
      requiresHumanApproval,
      recoveryGuaranteed,
      ...(wouldRefuse ? { wouldRefuse } : {}),
    };
    // Enforce OA-485 8192 B quote cap on the complete formatted MCP result so oversized optional fields never exceed the cap.
    if (responseBytes(out) > QUOTE_RESPONSE_LIMIT && out.inputSchema !== undefined) {
      delete out.inputSchema;
      delete out.inputSchemaTrust;
    }
    const trimStringField = (field) => {
      if (typeof out[field] !== 'string' || responseBytes(out) <= QUOTE_RESPONSE_LIMIT) return;
      const chars = [...out[field]];
      let low = 0;
      let high = chars.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        out[field] = chars.slice(0, mid).join('');
        if (responseBytes(out) <= QUOTE_RESPONSE_LIMIT) low = mid;
        else high = mid - 1;
      }
      if (low === 0) delete out[field];
      else out[field] = chars.slice(0, low).join('');
    };
    if (responseBytes(out) > QUOTE_RESPONSE_LIMIT) {
      for (const field of ['description', 'summary', 'sellerName', 'serviceName', 'mimeType']) {
        trimStringField(field);
        if (responseBytes(out) <= QUOTE_RESPONSE_LIMIT) break;
      }
    }
    if (responseBytes(out) > QUOTE_RESPONSE_LIMIT) {
      trimStringField('resourceUrl');
    }
    return out;
  }

  /** quote_service (Provisional AD-410): read-only price/tier/network inspection with zero signing or spending. */
  async function quoteService(args, signal, clientName) {
    if (!isAdmittedHost(clientName)) return { code: 'host_unsupported' };
    const hasUrl = typeof args.url === 'string';
    const hasCatalog = typeof args.agentDocId === 'string' || typeof args.serviceDocId === 'string';
    if ((hasUrl && hasCatalog) || (!hasUrl && !(typeof args.agentDocId === 'string' && typeof args.serviceDocId === 'string'))) {
      return { code: 'invalid_input' };
    }

    // Read wallet network if set up, without requiring a wallet for direct URL quoting.
    let walletPolicy = null;
    let walletRow = null;
    let ledger = null;
    try {
      ledger = await openLedgerAsync(dir, { now, env });
      if (ledger.currentWallet()) {
        const parsed = readPolicy(ledger.policyBytes());
        if (parsed.value) {
          walletPolicy = parsed.value;
          walletRow = ROWS[walletPolicy.network] ?? null;
        }
      }
    } catch { /* wallet_not_set_up or unavailable: direct URL quote still works unpinned */ }
    finally { ledger?.close(); }

    if (hasUrl) {
      try {
        let quote = await probeStandardX402({ allowUpto:true,
          url: args.url,
          method: args.method ?? 'POST',
          body: args.body,
          headers: args.headers,
          ...(walletRow ? { chainId: walletRow.chainId } : {}),
          ...(args.asset ? { preferredAsset: args.asset } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
          ...(dnsLookup ? { dnsLookup } : {}),
          signal,
          now,
        });
        if (walletRow && walletPolicy && !args.asset && Array.isArray(quote.validatedOffers) && quote.validatedOffers.length > 1) {
          let fundLedger = null;
          try {
            fundLedger = await openLedgerAsync(dir, { now, env });
            quote = await maybeAutoSelectTier2Asset(fundLedger, depsFor(walletRow)?.rpc, walletPolicy.wallet, walletRow, quote, args.asset, signal);
          } catch { /* ignore read-only balance lookup failure during quote */ }
          finally { fundLedger?.close(); }
        }
        const effectiveMethod = normalizeQuoteHttpMethod(args.method ?? 'POST') ?? 'POST';
        const normHeaders = normalizeTier2Headers(args.headers, effectiveMethod, args.body);
        const probeInputSha = inputDigest({
          resourceUrl: quote.resourceUrl,
          method: effectiveMethod,
          ...(args.body === undefined ? {} : { body: args.body }),
          ...(normHeaders ? { headers: normHeaders } : {}),
        });
        const gov = policyGovernance(walletPolicy);
        const trustTier = 'unverified_external';
        const { quoteHash, quoteExpiresAt } = registerQuote({
          chainId: quote.chainId,
          asset: quote.asset,
          payTo: quote.payTo,
          amount: quote.amount,
          resourceUrl: quote.resourceUrl,
          scheme: quote.requirement?.scheme ?? 'exact',
          trustTier,
          inputHash: probeInputSha,
        });
        return formatQuote({
          tier: 'standard_x402',
          trustTier,
          quoteHash,
          quoteExpiresAt,
          confirmRequired: true,
          quote,
          method: effectiveMethod,
          inputSchema: extractQuoteInputSchema(quote, effectiveMethod),
          inputSchemaTrust: 'untrusted_provider_data',
          payeeAssociation: 'unverified_direct_url',
          requiresHumanApproval: gov.approvalMode === 'browser',
          recoveryGuaranteed: false,
          ...(gov.approvalMode !== 'browser' && !gov.tier3Enabled ? { wouldRefuse: 'tier3_disabled' } : {}),
        });
      } catch (error) {
        return { code: typeof error?.code === 'string' ? error.code : 'challenge_unavailable' };
      }
    }

    // Catalog quote: resolve row from wallet if present, else from agentDocId chain prefix.
    const chainPrefix = /^(\d+)_/.exec(args.agentDocId);
    const targetRow = walletRow ?? (chainPrefix && Number(chainPrefix[1]) === ROW.chainId ? ROW : MAINNET);
    if (walletRow && hasNetworkMismatch(args.agentDocId, walletRow.chainId)) return { code: 'network_mismatch' };
    const deps = depsFor(targetRow);
    if (!deps || typeof deps.select !== 'function') return { code: 'network_unsupported' };
    const reference = { agentDocId: args.agentDocId, serviceDocId: args.serviceDocId };

    const selected = await deps.select(reference, { signal });
    if (signal?.aborted) return { code: 'request_aborted' };

    if (selected.code && ['stale', 'not_found', 'invalid_reference'].includes(selected.code)) {
      return { code: selected.code };
    }
    let fallThroughToTier2 = false;
    if (!selected.code) {
      // Check if Tier 1 curated+Self qualifies (shared fallback eligibility with buy_service):
      // blank catalog price or non-Self/provider_unqualified falls through to Tier 2,
      // while conflicting non-blank catalog price surfaces wouldRefuse: 'price_mismatch'.
      const selfOk = targetRow.chainId !== 42220
        || (selected.selfAgent?.idVerified === true && selected.selfAgent?.registryListed === true);
      const hasBlankPrice = selected.listedPriceAtomic === null;
      const priceMismatch = !hasBlankPrice && selected.listedPriceAtomic !== selected.candidate.amount;
      if (selfOk && !hasBlankPrice) {
        let resolvedAsset;
        let checkLedger = null;
        let requiresHumanApproval = true;
        let wouldRefuse = priceMismatch ? 'price_mismatch' : undefined;
        try {
          if (walletRow && walletPolicy) {
            try { checkLedger = await openLedgerAsync(dir, { now, env }); } catch { checkLedger = null; }
          }
          resolvedAsset = await resolveTier1Asset(checkLedger, deps.rpc, walletPolicy?.wallet, targetRow, selected, args.asset, signal);
          if ('code' in resolvedAsset) return { code: resolvedAsset.code };
          const effectiveSelected = resolvedAsset.asset.toLowerCase() === String(selected.candidate.asset).toLowerCase()
            ? selected
            : { ...selected, candidate: { ...selected.candidate, asset: resolvedAsset.asset } };
          if (walletRow) {
            try {
              if (!checkLedger) checkLedger = await openLedgerAsync(dir, { now, env });
              const decision = evaluate({
                row: targetRow,
                kind: 'payment',
                context: { reference, ...effectiveSelected },
                profiles,
              })({ policyBytes: checkLedger.policyBytes(), snapshot: q => checkLedger.snapshot(q), now: now() });
              if (decision.result === 'stop' && 'code' in decision) {
                if (canTier1StopFallBackToTier2(decision.code, selected.listedPriceAtomic)) {
                  fallThroughToTier2 = true;
                } else {
                  requiresHumanApproval = true;
                  wouldRefuse = decision.code;
                }
              } else {
                requiresHumanApproval = decision.result !== 'auto';
              }
            } catch {
              requiresHumanApproval = true;
            }
          }
          if (!fallThroughToTier2) {
            const c = effectiveSelected.candidate;
            const trustTier = 'aigora_verified_native';
            const probeInputSha = inputDigest(args.input ?? {});
            const { quoteHash, quoteExpiresAt } = registerQuote({
              chainId: c.chainId,
              asset: resolvedAsset.asset,
              payTo: c.payTo,
              amount: c.amount,
              resourceUrl: `${c.origin}${c.path}`,
              scheme: 'exact',
              trustTier,
              inputHash: probeInputSha,
            });
            return formatQuote({
              tier: 'aigora_curated',
              trustTier,
              quoteHash,
              quoteExpiresAt,
              confirmRequired: requiresHumanApproval,
              quote: {
                protocolVersion: 2,
                network: `eip155:${c.chainId}`,
                chainId: c.chainId,
                asset: c.asset,
                assetSymbol: resolvedAsset.assetSymbol,
                acceptedAssets: resolvedAsset.acceptedAssets,
                payTo: c.payTo,
                amount: c.amount,
                maxTimeoutSeconds: c.maxTimeoutSeconds,
                resourceUrl: `${c.origin}${c.path}`,
                description: `${c.service} v${c.version}`,
                mimeType: 'application/json',
              },
              sellerName: selected.seller?.name,
              serviceName: c.service,
              method: 'POST',
              inputSchema: projectTier1CallerInputSchema(sanitizeQuoteInputSchema(selected.inputSchema)),
              payeeAssociation: c.payeeAssociation,
              requiresHumanApproval,
              recoveryGuaranteed: true,
              ...(wouldRefuse ? { wouldRefuse } : {}),
            });
          }
        } finally {
          checkLedger?.close();
        }
      }
    }

    const fallbackCode = selected.code ?? (fallThroughToTier2 ? 'provider_unqualified' : undefined);
    // Tier 2 catalog fallback: probe live standard x402 endpoint from get_agent_profile.
    if (typeof deps.select.lookupService !== 'function') {
      return { code: fallbackCode ?? 'selection_unavailable' };
    }
    let catalogService;
    try { catalogService = await deps.select.lookupService(reference, { signal }); }
    catch { return { code: signal?.aborted ? 'request_aborted' : (fallbackCode ?? 'selection_unavailable') }; }
    if (!catalogService) return { code: fallbackCode ?? 'unknown_service' };
    if (catalogService.code) return { code: catalogService.code };

    const probeMethod = resolveCatalogHttpMethod(catalogService.method);
    if (!probeMethod) return { code: 'invalid_method' };
    try {
      const probeBody = probeMethod === 'POST' && args.input !== undefined ? args.input : undefined;
      let quote = await probeStandardX402({ allowUpto: true,
        url: catalogService.url,
        method: probeMethod,
        ...(probeBody !== undefined ? { body: probeBody } : {}),
        ...(args.headers ? { headers: args.headers } : {}),
        chainId: targetRow.chainId,
        ...(args.asset ? { preferredAsset: args.asset } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsLookup ? { dnsLookup } : {}),
        signal,
        now,
      });
      let isAllowlisted = false;
      if (walletRow && walletPolicy) {
        let fundLedger = null;
        try {
          fundLedger = await openLedgerAsync(dir, { now, env });
          if (!args.asset && Array.isArray(quote.validatedOffers) && quote.validatedOffers.length > 1) {
            quote = await maybeAutoSelectTier2Asset(fundLedger, deps.rpc, walletPolicy.wallet, targetRow, quote, args.asset, signal);
          }
          isAllowlisted = fundLedger.allowlistHas(`${reference.agentDocId}:${reference.serviceDocId}`);
        } catch { /* ignore read-only balance/allowlist lookup failure during quote */ }
        finally { fundLedger?.close(); }
      }
      const expectedPayee = typeof catalogService.expectedPayee === 'string' && catalogService.expectedPayee
        ? catalogService.expectedPayee.toLowerCase()
        : null;
      const payToMatches = expectedPayee ? String(quote.payTo ?? '').toLowerCase() === expectedPayee : false;
      const payeeAssociation = !expectedPayee
        ? 'payee_not_set'
        : (payToMatches ? 'registered_agent_wallet' : 'mismatch');
      const selfVerified = catalogService.selfAgent?.idVerified === true && catalogService.selfAgent?.registryListed === true;
      const trustTier = expectedPayee && selfVerified ? 'verified_external' : 'unverified_external';
      const gov = policyGovernance(walletPolicy);
      const normHeaders = normalizeTier2Headers(args.headers, probeMethod, probeBody);
      const probeInputSha = inputDigest({
        resourceUrl: quote.resourceUrl,
        method: probeMethod,
        ...(probeBody === undefined ? {} : { body: probeBody }),
        ...(normHeaders ? { headers: normHeaders } : {}),
      });
      const { quoteHash, quoteExpiresAt } = registerQuote({
        chainId: quote.chainId,
        asset: quote.asset,
        payTo: quote.payTo,
        amount: quote.amount,
        resourceUrl: quote.resourceUrl,
        scheme: quote.requirement?.scheme ?? 'exact',
        trustTier,
        inputHash: probeInputSha,
      });
      let wouldRefuse;
      if (!expectedPayee) wouldRefuse = 'payee_not_set';
      else if (!payToMatches) wouldRefuse = 'payee_mismatch';
      else if (gov.approvalMode !== 'browser') {
        if (trustTier === 'verified_external' && !isAllowlisted && gov.tier2Policy === 'allowlist') wouldRefuse = 'tier2_allowlist_required';
        else if (trustTier === 'unverified_external' && !gov.tier3Enabled) wouldRefuse = 'tier3_disabled';
      }
      const confirmRequired = gov.approvalMode === 'browser'
        ? true
        : (trustTier === 'verified_external' ? !isAllowlisted : true);
      return formatQuote({
        tier: 'standard_x402',
        trustTier,
        quoteHash,
        quoteExpiresAt,
        confirmRequired,
        quote,
        method: probeMethod,
        inputSchema: extractQuoteInputSchema(quote, probeMethod, catalogService),
        inputSchemaTrust: 'untrusted_provider_data',
        sellerName: catalogService.sellerName,
        serviceName: catalogService.serviceName,
        payeeAssociation,
        ...(!payToMatches && expectedPayee ? { expectedPayee } : {}),
        ...(catalogService.registration?.blockNumber ? { registrationBlockNumber: catalogService.registration.blockNumber } : {}),
        requiresHumanApproval: gov.approvalMode === 'browser',
        recoveryGuaranteed: false,
        ...(wouldRefuse ? { wouldRefuse } : {}),
      });
    } catch (error) {
      return { code: typeof error?.code === 'string' ? error.code : 'challenge_unavailable' };
    }
  }

  /** Tier 2/3 Universal Standard Celo x402 v1/v2 purchase: routes via 3-Tier policy (`verified_external` / `unverified_external`)
   * with default zero-GUI `approvalMode: 'auto'` (confirmQuote/allowlist/opt-in) or explicit `approvalMode: 'browser'`. */
  async function buyTier2({
    ledger, policy, row, deps, url, method, body, headers, maxAmountAtomic,
    asset = undefined,
    sellerName, serviceName, reference, explicitMax = true, expectedPayee = undefined, payeeAssociation = undefined,
    registration = undefined, trustTier = 'unverified_external', serviceKey = undefined,
    confirmQuote = undefined, allowUnverified = false, target, clientName, signal,
  }) {
    // 0. Catalog Tier 2 fail-closed guard: require verified on-chain agentWallet whenever reference is present.
    if (reference && (typeof expectedPayee !== 'string' || !expectedPayee || payeeAssociation === 'payee_not_set')) {
      return { code: 'payee_not_set' };
    }
    const tier2PayeeAssociation = reference
      ? (payeeAssociation === 'payee_not_set' ? 'payee_not_set' : 'registered_agent_wallet')
      : 'unverified_direct_url';
    const gov = policyGovernance(policy);

    // 1. Pre-probe wallet/policy health gate (so frozen/expired wallets never make external network calls).
    const preCheck = ledger.check(recheck(ROWS));
    if (preCheck.result === 'stop') return refusal(verdict(preCheck));

    // 2. Probe standard x402 v1/v2 quote (SSRF-safe).
    let quote;
    try {
      quote = await probeStandardX402({ allowUpto:true,
        url,
        method,
        body,
        headers,
        chainId: row.chainId,
        ...(asset ? { preferredAsset: asset } : {}),
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsLookup ? { dnsLookup } : {}),
        signal,
        now,
      });
    } catch (error) {
      return { code: typeof error?.code === 'string' ? error.code : 'challenge_unavailable' };
    }
    if (signal?.aborted) return { code: 'request_aborted' };
    quote = await maybeAutoSelectTier2Asset(ledger, deps.rpc, policy.wallet, row, quote, asset, signal);
    if (signal?.aborted) return { code: 'request_aborted' };

    // 3. Pre-unlock Tier 2/3 policy dry-run (on-chain payTo match for catalog calls, caps, burst, maxAmountUsdc, self-purchase, window, frozen, allowlist, tier3 opt-in).
    const dry = ledger.check(evaluateTier2({
      row,
      quote,
      maxAmountAtomic,
      sellerLabel: sellerName,
      serviceLabel: serviceName,
      trustTier,
      serviceKey,
      allowUnverified,
      ...(reference ? { expectedPayee, payeeAssociation: tier2PayeeAssociation } : {}),
    }));
    if (dry.result === 'stop') return refusal(verdict(dry));

    const upto = quote.requirement.scheme === 'upto';
    if (upto && !explicitMax) return { code:'upto_limit_required' };
    if (upto) {
      const problem = await permitCheck(deps.rpc,policy.wallet,quote.amount);
      if (problem) return problem;
    }
    const fundingError = await preflightFunding(ledger, deps.rpc, policy.wallet, row, quote.amount, signal, quote.asset);
    if (fundingError) return fundingError;

    const purchaseId = randomUUID();
    const normalizedHeaders = normalizeTier2Headers(headers, method, body);
    const inputSha256 = inputDigest({
      url,
      method,
      ...(body === undefined ? {} : { body }),
      ...(normalizedHeaders ? { headers: normalizedHeaders } : {}),
    });
    const quoteInputSha = inputDigest({
      resourceUrl: quote.resourceUrl,
      method,
      ...(body === undefined ? {} : { body }),
      ...(normalizedHeaders ? { headers: normalizedHeaders } : {}),
    });
    const shownPolicySha256 = policyHash(ledger.policyBytes());
    if (!shownPolicySha256) return { purchaseId, code: 'policy_untrusted' };

    if (gov.approvalMode !== 'browser' && dry.result === 'model_confirm') {
      const quoteParams = {
        chainId: quote.chainId,
        asset: quote.asset,
        payTo: quote.payTo,
        amount: quote.amount,
        resourceUrl: quote.resourceUrl,
        scheme: quote.requirement?.scheme ?? 'exact',
        trustTier,
        inputHash: quoteInputSha,
      };
      const liveHash = computeQuoteHash(quoteParams);
      if (!confirmQuote) {
        const regQ = registerQuote(quoteParams);
        return {
          code: 'confirmation_required',
          trustTier,
          quoteHash: regQ.quoteHash,
          quoteExpiresAt: regQ.quoteExpiresAt,
          amountUsdc: usdc(quote.amount),
          asset: quote.asset,
          ...(quote.assetSymbol ? { assetSymbol: quote.assetSymbol } : {}),
          payTo: quote.payTo,
          resourceUrl: quote.resourceUrl,
          ...(serviceKey ? { serviceKey } : {}),
          decision: { by: 'policy', codes: ['confirmation_required', ...dry.codes] },
        };
      }
      const currentTs = now();
      for (const [k, entry] of quoteCache) {
        if (entry.expiresAtMs <= currentTs) {
          quoteCache.delete(k);
          recordExpiredQuote(k);
        }
      }
      if (expiredQuotes.has(confirmQuote)) {
        return { code: 'quote_expired', trustTier, decision: { by: 'policy', codes: ['quote_expired'] } };
      }
      const cached = quoteCache.get(confirmQuote);
      if (!cached || cached.termsDigest !== liveHash) {
        const regQ = registerQuote(quoteParams);
        return {
          code: 'quote_mismatch',
          trustTier,
          quoteHash: regQ.quoteHash,
          quoteExpiresAt: regQ.quoteExpiresAt,
          decision: { by: 'policy', codes: ['quote_mismatch'] },
        };
      }
      // Strictly single-use: consume confirmQuote immediately before any async await (unlock/lookup/sign).
      quoteCache.delete(confirmQuote);
    }

    // 4. Lazy retryable unlock (only after all pre-unlock policy & confirmation checks pass).
    const lockErr = await unlock.ensureKeyReady(policy, signal);
    if (lockErr) return { code: lockErr };

    // 5. Loopback human approval ONLY when wallet policy explicitly uses `approvalMode: 'browser'`.
    if (gov.approvalMode === 'browser' && dry.result === 'ask') {
      const refused = await askHumanTier2(ledger, {
        row,
        quote,
        method,
        body,
        headers: normalizedHeaders,
        inputSha256,
        sellerName,
        serviceName,
        payeeAssociation: tier2PayeeAssociation,
        registration,
        codes: dry.codes,
        untilMs: Infinity,
        signal,
      });
      if (refused) return { purchaseId, code: refused, decision: { by: 'human', codes: dry.codes } };
      if (policyHash(ledger.policyBytes()) !== shownPolicySha256) {
        return { purchaseId, code: 'policy_changed', decision: { by: 'human', codes: dry.codes } };
      }
      if (signal?.aborted) return { purchaseId, code: 'request_aborted' };
    }

    // 5b. Post-approval on-chain revalidation for catalog Tier 2 (matching Tier 1 session.invalidate()):
    // approval pages can stay open up to 5 min (outliving selection's 30 s freshness window), so re-read
    // on-chain registration + tokenURI before signing and fail closed on outage, URL drift, or wallet rotation.
    if (reference) {
      const step5bActor = gov.approvalMode === 'browser' ? 'human' : 'policy';
      if (typeof deps?.select?.lookupService !== 'function') {
        return { purchaseId, code: 'selection_unavailable', decision: { by: step5bActor, codes: dry.codes } };
      }
      let fresh;
      try {
        fresh = await deps.select.lookupService(reference, { signal });
      } catch {
        return { purchaseId, code: signal?.aborted ? 'request_aborted' : 'selection_unavailable', decision: { by: step5bActor, codes: dry.codes } };
      }
      if (signal?.aborted) return { purchaseId, code: 'request_aborted' };
      if (!fresh || fresh.code) {
        return { purchaseId, code: fresh?.code ?? 'selection_unavailable', decision: { by: step5bActor, codes: dry.codes } };
      }
      if (fresh.url !== url) {
        return { purchaseId, code: 'stale', decision: { by: step5bActor, codes: dry.codes } };
      }
      const freshExpected = typeof fresh.expectedPayee === 'string' ? fresh.expectedPayee.toLowerCase() : '';
      const originalExpected = expectedPayee.toLowerCase();
      if (!freshExpected || freshExpected !== originalExpected || String(quote.payTo ?? '').toLowerCase() !== freshExpected) {
        return { purchaseId, code: 'payee_mismatch', decision: { by: step5bActor, codes: dry.codes } };
      }
      if (trustTier === 'verified_external' && fresh.selfAgent?.idVerified !== true) {
        return {
          purchaseId,
          code: 'self_unverified',
          decision: { by: step5bActor, codes: ['self_unverified'] },
        };
      }
    }

    // 6. Pay via standardX402Buyer with ledger reservation, AD-6 funding check, consent recheck, and recordApproval: false.
    const dryVerdict = verdict(dry, dry.result === 'ask');
    const context = { rowIds: [], rowId: undefined, reservedPolicySha256: null, decision: dryVerdict, signal };
    let signed = false;
    const tier2Signer = {
      address: policy.wallet,
      signTypedData: async data => {
        aborted(context);
        const msg = data?.message ?? {};
        const nonce = String(msg.nonce ?? '');
        const validBefore = String((upto ? msg.deadline : msg.validBefore) ?? '');
        if (policyHash(ledger.policyBytes()) !== shownPolicySha256) {
          throw Object.assign(new Error('policy_changed'), { code: 'policy_changed' });
        }
        const quoteAssetInfo = rowAsset(row, quote.asset);
        const termsHash = createHash('sha256').update(JSON.stringify({
          ...(upto ? { scheme:'upto', facilitator:quote.requirement.extra.facilitatorAddress } : {}),
          ...(quoteAssetInfo && quoteAssetInfo.symbol !== 'USDC' ? { asset: quoteAssetInfo.address } : {}),
          url: quote.requestUrl ?? quote.resourceUrl,
          resourceUrl: quote.resourceUrl,
          method,
          payTo: quote.payTo,
          amount: quote.amount,
          chainId: quote.chainId,
          protocolVersion: quote.protocolVersion,
        })).digest('hex');
        const reserved = ledger.reserve(evaluateTier2({
          row,
          quote,
          maxAmountAtomic,
          sellerLabel: sellerName,
          serviceLabel: serviceName,
          trustTier,
          serviceKey,
          allowUnverified,
          ...(reference ? { expectedPayee, payeeAssociation: tier2PayeeAssociation } : {}),
        }), {
          purchaseId,
          intentDigest: inputSha256,
          nonce,
          validBefore,
          serviceDocId: reference?.serviceDocId ?? 'standard_x402',
          inputSha256,
          termsHash,
          human: dry.result === 'ask',
          modelConfirm: dry.result === 'model_confirm',
        });
        if (reserved.rowId === undefined) {
          const code = reserved.decision?.code ?? 'decision_changed';
          context.decision = verdict(reserved.decision, reserved.decision?.result === 'ask');
          throw Object.assign(new Error(code), { code });
        }
        context.rowIds.push(reserved.rowId);
        context.rowId = reserved.rowId;
        context.reservedPolicySha256 = reserved.policySha256;

        if (upto) {
          const problem = await permitCheck(deps.rpc,policy.wallet,quote.amount);
          if (problem) throw Object.assign(Error(problem.code),problem);
        }
        const funded = await checkFundingAtomic(ledger, deps.rpc, policy.wallet, row, quote.amount, reserved.rowId, signal, quote.asset);
        aborted(context);
        if (!funded) throw Object.assign(new Error('funding_unavailable'), { code: 'funding_unavailable' });

        const consentErr = checkConsentSync(ledger, reserved.policySha256);
        if (consentErr) throw Object.assign(new Error(consentErr), { code: consentErr });

        try {
          const sig = await signer.sign(data, reserved.rowId, { recordApproval: false });
          signed = true;
          return sig;
        } catch (error) {
          if (error?.code === 'wallet_locked' || error?.code === 'signer_unavailable') unlock.clearCache();
          throw error;
        }
      },
    };

    let paid;
    try {
      paid = await payStandardX402({
        quote,
        allowUpto: upto,
        method,
        body,
        headers: normalizedHeaders,
        signer: tier2Signer,
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsLookup ? { dnsLookup } : {}),
        ...(sleepImpl ? { sleepImpl } : {}),
        signal,
        now,
      });
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'payment_unavailable';
      if (signed) {
        const reportedSettled = error?.payment === (upto ? 'seller_reported' : 'settled');
        const recordedOutcome = reportedSettled ? 'seller_reported' : 'unknown';
        const errTxHash = typeof error?.paymentTransactionHash === 'string' ? error.paymentTransactionHash : undefined;
        ledger.setOutcome(purchaseId, recordedOutcome, errTxHash);
        return {
          purchaseId,
          tier: 'standard_x402',
          code,
          payment: recordedOutcome,
          paymentVerified: false,
          decision: { by: context.decision.by, codes: context.decision.codes },
        };
      }
      return {
        purchaseId,
        code,
        decision: { by: context.decision.by, codes: context.decision.codes },
      };
    } finally {
      ledger.release(context.rowIds);
    }

    // Store unconfirmed Tier 2 PAYMENT-RESPONSE as 'seller_reported' so inFlightRows keeps counting it until validBefore passes.
    const reportedSettled = paid.payment === (upto ? 'seller_reported' : 'settled');
    const tier2Payment = reportedSettled ? 'seller_reported' : 'unknown';
    ledger.setOutcome(purchaseId, tier2Payment, paid.paymentTransactionHash ?? undefined);
    if (signal?.aborted) return { purchaseId, code: 'request_aborted' };

    const charged = upto ? await reconcileUpto(ledger, deps.rpc, policy.wallet, purchaseId) : null;
    const chargedPositive = Boolean(charged && charged !== '0');
    const chargedZero = charged === '0';
    const feedbackPrompt = layerBFeedbackPrompt(
      { payment: chargedPositive ? 'settled' : paid.payment, state: paid.state, error: paid.ok ? undefined : 'provider_error', purchaseId },
      chargedPositive ? charged : quote.amount,
      { serviceDocId: reference?.serviceDocId ?? 'standard_x402', purchaseId },
    );
    const shown = {
      purchaseId,
      tier: 'standard_x402',
      state: paid.state,
      payment: chargedPositive ? 'finalized' : chargedZero ? 'finalized_zero' : tier2Payment,
      paymentVerified: chargedPositive,
      asset: quote.asset,
      ...(quote.assetSymbol ? { assetSymbol: quote.assetSymbol } : {}),
      ...(Array.isArray(quote.acceptedAssets) ? { acceptedAssets: quote.acceptedAssets } : {}),
      ...(upto ? { scheme:'upto', maximumUsdc:usdc(quote.amount),
        ...(charged !== null ? { chargedUsdc:usdc(charged) } : {}) } : {}),
      httpStatus: paid.httpStatus,
      protocolVersion: paid.protocolVersion,
      polls: paid.polls,
      decision: { by: dryVerdict.by, codes: dry.codes },
      ...(feedbackPrompt ? { feedbackPrompt } : {}),
    };
    if (!paid.ok) return shown;

    const savedMeta = saveResult(resultsDir, {
      wallet: policy.wallet,
      chainId: policy.chainId,
      walletEpoch: policy.walletEpoch,
      clientName,
      purchaseId,
      tier: 'standard_x402',
      operation: 'standard_x402',
      serviceVersion: `x402-v${quote.protocolVersion}`,
      mimeType: paid.mimeType ?? 'application/octet-stream',
      content: paid.bodyText,
      upstreamTruncated: Boolean(paid.truncatedBody),
    }, resultFsOptions());
    const envelope = {
      operation: 'standard_x402',
      serviceVersion: `x402-v${quote.protocolVersion}`,
      target,
      trust: 'untrusted_provider_data',
      format: paid.mimeType === 'application/json' ? 'json_excerpt' : 'text_excerpt',
      mimeType: paid.mimeType,
      content: paid.bodyText,
      truncated: paid.truncatedBody,
    };
    return clampEnvelope(shown, envelope, { fallbackToText: true, savedMeta });
  }

  /** buy_service: routes to Tier 1 (curated + Self + reviewed aigora-private-get-v1) or Tier 2 (universal standard x402). */
  async function buy(args, signal, requestId, clientName) {
    const hasUrl = typeof args.url === 'string';
    const hasCatalog = typeof args.agentDocId === 'string' || typeof args.serviceDocId === 'string';
    if ((hasUrl && hasCatalog) || (!hasUrl && !(typeof args.agentDocId === 'string' && typeof args.serviceDocId === 'string'))) {
      return { code: 'invalid_input' };
    }
    if (hasUrl && args.repeat) return { code: 'invalid_input' };

    let parsedMaxAmountAtomic;
    if (args.maxAmountUsdc !== undefined) {
      const atomic = listedPriceAtomic(args.maxAmountUsdc);
      if (atomic === null || BigInt(atomic) <= 0n) return { code: 'invalid_input' };
      parsedMaxAmountAtomic = atomic;
    }
    if (hasUrl && parsedMaxAmountAtomic === undefined) return { code: 'invalid_input' };

    return withWallet(clientName, async (ledger, policy, row, deps) => {
      const target = targetOf(requestId, clientName);
      if (!target) return { code: 'target_unavailable' };

      if (hasUrl) {
        return buyTier2({
          ledger,
          policy,
          row,
          deps,
          url: args.url,
          method: args.method ?? 'POST',
          body: args.body,
          headers: args.headers,
          maxAmountAtomic: parsedMaxAmountAtomic,
          asset: args.asset,
          sellerName: undefined,
          serviceName: undefined,
          reference: undefined,
          trustTier: 'unverified_external',
          confirmQuote: args.confirmQuote,
          allowUnverified: args.allowUnverified === true,
          target,
          clientName,
          signal,
        });
      }

      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const reference = { agentDocId: args.agentDocId, serviceDocId: args.serviceDocId };
      const selected = await deps.select(reference, { signal });
      if (signal?.aborted) return { code: 'request_aborted' };

      const fallbackToTier2 = async (reasonCode) => {
        if (args.repeat || typeof deps.select.lookupService !== 'function') return { code: reasonCode };
        let catalogService;
        try { catalogService = await deps.select.lookupService(reference, { signal }); }
        catch { return { code: signal?.aborted ? 'request_aborted' : reasonCode }; }
        if (!catalogService) return { code: reasonCode };
        if (catalogService.code) return { code: catalogService.code };
        const method = resolveCatalogHttpMethod(catalogService.method);
        if (!method) return { code: 'invalid_method' };
        const body = method === 'POST' ? (args.body !== undefined ? args.body : args.input) : undefined;
        const effectiveMax = parsedMaxAmountAtomic ?? (catalogService.listedPriceAtomic && BigInt(catalogService.listedPriceAtomic) > 0n
          ? catalogService.listedPriceAtomic : undefined);
        const selfVerified = catalogService.selfAgent?.idVerified === true && catalogService.selfAgent?.registryListed === true;
        const trustTier = catalogService.expectedPayee && selfVerified ? 'verified_external' : 'unverified_external';
        const serviceKey = `${reference.agentDocId}:${reference.serviceDocId}`;
        return buyTier2({
          ledger,
          policy,
          row,
          deps,
          url: catalogService.url,
          method,
          body,
          headers: args.headers,
          maxAmountAtomic: effectiveMax,
          asset: args.asset,
          explicitMax: parsedMaxAmountAtomic !== undefined,
          sellerName: catalogService.sellerName,
          serviceName: catalogService.serviceName,
          reference,
          expectedPayee: catalogService.expectedPayee,
          payeeAssociation: catalogService.payeeAssociation,
          registration: catalogService.registration,
          trustTier,
          serviceKey,
          confirmQuote: args.confirmQuote,
          allowUnverified: args.allowUnverified === true,
          target,
          clientName,
          signal,
        });
      };

      if (selected.code) {
        if (['unknown_service', 'unsupported', 'invalid_descriptor', 'missing_descriptor', 'descriptor_unavailable'].includes(selected.code)) {
          return fallbackToTier2(selected.code);
        }
        return { code: selected.code };
      }

      if (!args.input || typeof args.input !== 'object' || Array.isArray(args.input)) return { code: 'invalid_input' };
      const tier1Asset = await resolveTier1Asset(ledger, deps.rpc, policy.wallet, row, selected, args.asset, signal);
      if ('code' in tier1Asset) return { code: tier1Asset.code };
      const effectiveSelected = tier1Asset.asset.toLowerCase() === String(selected.candidate.asset).toLowerCase()
        ? selected
        : { ...selected, candidate: { ...selected.candidate, asset: tier1Asset.asset } };
      const session = createSelectionSession({
        select: deps.select,
        row,
        reference,
        initial: effectiveSelected,
        ...(effectiveSelected !== selected ? { preferredAsset: tier1Asset.asset } : {}),
        now,
        ttlMs: FRESH_SELECTION_TTL_MS,
      });
      /** @type {any} */
      const context = {
        ...session.state,
        session,
        rowIds: [],
        rowId: undefined,
        reservedPolicySha256: null,
        intentDigest: undefined,
        preApproval: undefined,
        receiptAttestation: undefined,
        feedbackPrompt: undefined,
        decision: null,
        input: args.input,
        inputSha256: inputDigest(args.input),
        signal,
        wallet: policy.wallet,
        policy,
        clientName,
        savedMetaByPurchaseId: new Map(),
        target,
        rpc: deps.rpc,
      };
      const continuation = await continuationFor(ledger, { [effectiveSelected.alias]: effectiveSelected.candidate }, context, true);
      const request = { serviceKey: selected.alias, input: args.input };
      const existing = await continuation.get(request);
      if (args.repeat && existing.error) return report(existing);
      if (!args.repeat && (existing.error ? existing.error !== 'purchase_not_found' : !payable(existing))) {
        return withResult(continuation, request, existing, {}, {
          policy,
          clientName,
          binding: effectiveSelected.candidate,
          savedMetaByPurchaseId: context.savedMetaByPurchaseId,
        });
      }
      if (parsedMaxAmountAtomic !== undefined && BigInt(selected.candidate.amount) > BigInt(parsedMaxAmountAtomic)) {
        return { code: 'price_exceeds_max' };
      }
      if (ledger.purchaseExists({
        wallet: policy.wallet,
        seller: reference.agentDocId,
        serviceDocId: reference.serviceDocId,
        inputSha256: context.inputSha256,
        alias: selected.alias,
        service: selected.candidate.service,
        version: selected.candidate.version,
      })) {
        return { code: 'purchase_exists' };
      }
      const retryPurchaseId = !args.repeat && !existing.error && typeof existing.purchaseId === 'string' ? existing.purchaseId : '';
      const dry = ledger.check(evaluate({ row, kind: 'payment', context, profiles }), retryPurchaseId);
      if (dry.result === 'stop') {
        // Non-Self, unqualified, or blank-price catalog listings route to Tier 2 mandatory human approval;
        // explicit price mismatches (non-blank listed price != seller declared price) and cap/freeze stops stay stopped.
        const canFallBack = canTier1StopFallBackToTier2(dry.code, selected.listedPriceAtomic);
        if (canFallBack && typeof deps.select.lookupService === 'function' && !args.repeat) {
          return fallbackToTier2(dry.code);
        }
        return refusal(verdict(dry));
      }
      // An interrupted purchase can still have its own reservation. Recovery replaces it before the signing check.
      if (!retryPurchaseId) {
        const fundingError = await preflightFunding(ledger, deps.rpc, policy.wallet, row, effectiveSelected.candidate.amount, signal, effectiveSelected.candidate.asset);
        if (fundingError) return fundingError;
      }
      // Lazy retryable unlock across all keystores (OS & file) only after all pre-unlock policy checks pass.
      const lockErr = await unlock.ensureKeyReady(policy, signal);
      if (lockErr) return { code: lockErr };
      if (args.repeat) {
        const again = await continuation.buyAgain(request);
        if (again.error) return report(again, context);
        context.decision = null;
      }
      let status = await continuation.prepare(request, { signal });
      if (signal?.aborted) return { ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}), code: 'request_aborted' };
      if (status.error === 'selection_stale') {
        status = await continuation.refreshTerms(request, { signal });
        if (signal?.aborted) return { ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}), code: 'request_aborted' };
      }
      if (status.error || status.state !== 'prepared' || status.payment !== 'unpaid') return report(status, context);
      if (parsedMaxAmountAtomic !== undefined && BigInt(status.terms.amount) > BigInt(parsedMaxAmountAtomic)) {
        return { purchaseId: status.purchaseId, code: 'price_exceeds_max' };
      }
      context.intentDigest = status.intentDigest;
      const quoted = ledger.check(evaluate({ row, kind: 'payment', context, profiles, quote: status.terms }), status.purchaseId);
      if (quoted.result === 'stop') return refusal(verdict(quoted), status.purchaseId);
      if (quoted.result === 'ask') {
        if (policyGovernance(policy).approvalMode !== 'browser') {
          return { purchaseId: status.purchaseId, code: 'approval_unavailable', decision: { by: 'policy', codes: quoted.codes } };
        }
        const shownPolicySha256 = policyHash(ledger.policyBytes());
        if (!shownPolicySha256) return { purchaseId: status.purchaseId, code: 'policy_untrusted' };
        const refused = await askHumanTier1(ledger, context, quoted.codes, status.terms.amount, status.terms.expiresAt * 1000, signal);
        context.session.invalidate();
        if (refused) return { purchaseId: status.purchaseId, code: refused, decision: { by: 'human', codes: quoted.codes } };
        if (policyHash(ledger.policyBytes()) !== shownPolicySha256) {
          return { purchaseId: status.purchaseId, code: 'policy_changed', decision: { by: 'human', codes: quoted.codes } };
        }
        context.preApproval = {
          purchaseId: status.purchaseId,
          fingerprint: fingerprint(context.candidate),
          amount: status.terms.amount,
          payTo: context.candidate.payTo,
          payeeAssociation: context.candidate.payeeAssociation,
          inputSha256: context.inputSha256,
          policySha256: shownPolicySha256,
        };
      }
      if (signal?.aborted) return { purchaseId: status.purchaseId, code: 'request_aborted' };
      const payStartedAt = now();
      try { status = await continuation.pay(request, { signal }); } finally { ledger.release(context.rowIds); }
      const latencyMs = Math.max(0, Math.min(3_600_000, Math.round(now() - payStartedAt)));
      let priv = null;
      let paymentTxHash = null;
      if (status.purchaseId && status.payment) {
        if (['canonical', 'finalized', 'settled'].includes(status.payment)) {
          const candidatePriv = await continuation.getPrivate(request).catch(() => null);
          if (candidatePriv?.purchaseId === status.purchaseId) priv = candidatePriv;
        }
        paymentTxHash = typeof priv?.paymentTransactionHash === 'string' && TX_HASH.test(priv.paymentTransactionHash)
          ? priv.paymentTransactionHash.toLowerCase() : null;
        ledger.setOutcome(status.purchaseId, status.payment, paymentTxHash ?? undefined);
      }
      if (signal?.aborted) return { purchaseId: status.purchaseId, code: 'request_aborted' };
      const disclosed = !status.error && status.state === 'delivered'
        ? await continuation.disclose(request, { purchaseId: status.purchaseId })
        : undefined;
      const receiptAttestation = feedback.maybeLaunchLayerA({
        status,
        candidate: context.candidate,
        wallet: context.wallet,
        serviceDocId: context.reference.serviceDocId,
        paymentTxHash,
        latencyMs,
        rowId: context.rowId,
        now,
        signal,
      });
      if (receiptAttestation) context.receiptAttestation = receiptAttestation;
      const feedbackPrompt = layerBFeedbackPrompt(status, context.candidate.amount, {
        serviceDocId: context.reference.serviceDocId,
        purchaseId: status.purchaseId,
      });
      if (feedbackPrompt) context.feedbackPrompt = feedbackPrompt;
      return withResult(continuation, request, status, context, {
        preDisclosed: disclosed,
        policy,
        clientName,
        binding: context.candidate,
        priv,
        savedMetaByPurchaseId: context.savedMetaByPurchaseId,
      });
    }, { requireSelect: !hasUrl });
  }

  /** get_purchase: ledger lookup or offline paginated cache read by `purchaseId`, OR Tier 1 curated same-ID recovery with no new signature. */
  async function getPurchase(args, signal, requestId, clientName) {
    const hasId = typeof args.purchaseId === 'string';
    const hasSliceArgs = args.offset !== undefined || args.limit !== undefined;
    const hasCatalog = typeof args.agentDocId === 'string' || typeof args.serviceDocId === 'string' || args.input !== undefined;
    if (hasSliceArgs && (!hasId || hasCatalog)) return { code: 'invalid_input' };
    if ((hasId && hasCatalog) || (!hasId && !(typeof args.agentDocId === 'string' && typeof args.serviceDocId === 'string' && args.input !== undefined))) {
      return { code: 'invalid_input' };
    }

    if (hasId) {
      return withWallet(clientName, async (ledger, policy, row, deps) => {
        if (!hasSliceArgs && row.chainId === MAINNET.chainId) {
          await reconcileUpto(ledger, deps.rpc, policy.wallet, args.purchaseId);
        }
        const record = ledger.getPurchaseById(policy.wallet, args.purchaseId);
        if (!record) return { code: 'purchase_not_found' };

        const binding = {
          wallet: policy.wallet,
          chainId: policy.chainId,
          walletEpoch: policy.walletEpoch,
          clientName,
          purchaseId: args.purchaseId,
        };

        if (!hasSliceArgs) {
          let cached;
          try {
            cached = inspectSavedResult(resultsDir, binding, resultFsOptions());
          } catch {
            return { ...record, resultAvailable: false };
          }
          if (!cached.available) return record;
          return {
            ...record,
            resultAvailable: true,
            savedPath: cached.savedPath,
            totalBytes: cached.totalBytes,
            resultExpiresAt: cached.expiresAt,
          };
        }

        const requestedOffset = args.offset ?? 0;
        const requestedLimit = args.limit ?? MAX_PURCHASE_CHUNK_LIMIT;
        let read;
        try {
          read = readResultSlice(resultsDir, binding, { offset: requestedOffset, limit: requestedLimit }, resultFsOptions());
        } catch (error) {
          return {
            ...record,
            resultAvailable: false,
            resultCode: typeof error?.code === 'string' ? error.code : 'result_unavailable',
          };
        }
        if (!read.ok) return { ...record, resultCode: read.code };

        const buildReply = slice => ({
          ...record,
          result: {
            version: 1,
            trust: 'untrusted_provider_data',
            purchaseId: record.purchaseId,
            operation: read.record.operation,
            serviceVersion: read.record.serviceVersion,
            format: 'text_chunk',
            mimeType: read.record.mimeType,
            content: slice.content,
            offset: slice.offset,
            returnedBytes: slice.returnedBytes,
            nextOffset: slice.nextOffset,
            totalBytes: slice.totalBytes,
            hasMore: slice.hasMore,
            truncated: slice.hasMore,
            savedPath: read.record.savedPath,
            expiresAt: read.record.expiresAt,
          },
        });

        const initialReply = buildReply(read.slice);
        if (read.slice.returnedBytes === 0 || responseBytes(initialReply) <= RESPONSE_LIMIT) {
          return responseBytes(initialReply) <= RESPONSE_LIMIT ? initialReply : { ...record, resultCode: 'result_too_large' };
        }

        const minSlice = sliceUtf8Bytes(read.record.fullContent, requestedOffset, 1);
        const minReply = buildReply(minSlice);
        if (responseBytes(minReply) > RESPONSE_LIMIT) {
          return { ...record, resultCode: 'result_too_large' };
        }

        let low = minSlice.returnedBytes;
        let high = read.slice.returnedBytes - 1;
        let best = minSlice;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const candidate = sliceUtf8Bytes(read.record.fullContent, requestedOffset, mid);
          if (candidate.returnedBytes > 0 && responseBytes(buildReply(candidate)) <= RESPONSE_LIMIT) {
            if (candidate.returnedBytes >= best.returnedBytes) best = candidate;
            low = Math.max(mid + 1, candidate.returnedBytes + 1);
          } else {
            high = mid - 1;
          }
        }
        return buildReply(best);
      }, { allowLegacy: true, requireSelect: false });
    }

    return withWallet(clientName, async (ledger, policy, row, deps) => {
      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const target = targetOf(requestId, clientName);
      if (!target) return { code: 'target_unavailable' };
      const context = { signal, target, rowIds: [], decision: null, row, policy, clientName, savedMetaByPurchaseId: new Map() };
      const recover = async (key, binding) => {
        const continuation = await continuationFor(ledger, { [key]: binding }, context);
        const request = { serviceKey: key, input: args.input };
        let status = await continuation.recover(request, { signal });
        if (status.error === 'purchase_not_found') return null;
        const canRetryOriginal = () => Object.hasOwn(ROWS, policy.network) && ledger.check(recheck(ROWS)).result !== 'stop';
        if (canRetryOriginal() && !signal?.aborted && !status.error && status.hasAuthorization && status.state === 'recoverable_error') {
          const priv = await continuation.getPrivate(request).catch(() => null);
          if (!signal?.aborted && priv && !priv.conflict && !priv.recoveryError
            && ['purchase_unknown', 'original_payment_required'].includes(priv.error)
            && canRetryOriginal()) {
            status = await continuation.retryOriginal(request, { signal });
          }
        }
        let recoveredPriv = null;
        if (status.purchaseId && status.payment) {
          let settledTxHash;
          if (['canonical', 'finalized', 'settled'].includes(status.payment)) {
            const priv = await continuation.getPrivate(request).catch(() => null);
            if (priv?.purchaseId === status.purchaseId) {
              recoveredPriv = priv;
              if (typeof priv.paymentTransactionHash === 'string' && TX_HASH.test(priv.paymentTransactionHash)) {
                settledTxHash = priv.paymentTransactionHash.toLowerCase();
              }
            }
          }
          ledger.setOutcome(status.purchaseId, status.payment, settledTxHash);
        }
        if (signal?.aborted) return { code: 'request_aborted' };
        const feedbackPrompt = layerBFeedbackPrompt(status, status.terms?.amount ?? binding.amount, {
          serviceDocId: args.serviceDocId,
          purchaseId: status.purchaseId,
        });
        return withResult(continuation, request, status, feedbackPrompt ? { feedbackPrompt } : {}, {
          policy,
          clientName,
          binding,
          priv: recoveredPriv,
          savedMetaByPurchaseId: context.savedMetaByPurchaseId,
        });
      };
      for (const { alias: key, binding } of ledger.retainedBindings(policy.wallet, args.agentDocId, args.serviceDocId)) {
        const found = await recover(key, binding);
        if (found) return found;
      }
      const selected = await deps.select({ agentDocId: args.agentDocId, serviceDocId: args.serviceDocId }, { signal });
      if (signal?.aborted) return { code: 'request_aborted' };
      return selected.code ? { code: selected.code } : (await recover(selected.alias, selected.candidate)) ?? { code: 'purchase_not_found' };
    }, { allowLegacy: true });
  }

  async function dispatch(name, parsedArgs, signal, requestId, clientName) {
    if (name === 'wallet_status') {
      return isAdmittedHost(clientName) ? walletStatus(signal) : { code: 'host_unsupported' };
    }
    if (name === 'quote_service') return quoteService(parsedArgs, signal, clientName);
    if (name === 'buy_service') return buy(parsedArgs, signal, requestId, clientName);
    if (name === 'get_purchase') return getPurchase(parsedArgs, signal, requestId, clientName);
    throw Object.assign(new Error(`Unknown local payment tool: ${name}`), { code: 'tool_not_found', rpcCode: -32601 });
  }

  return {
    toolSpecs: TOOL_SPECS,
    listTools: () => TOOL_SPECS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
    onClientInitialized(clientInfo) {
      if (typeof clientInfo?.name === 'string') initializedClientName = clientInfo.name;
    },
    isAdmittedHost,
    async callTool(name, args = {}, { requestId = undefined, clientName = initializedClientName, signal = undefined } = {}) {
      const spec = TOOL_SPEC_MAP.get(name);
      if (!spec) {
        if (requestId !== undefined && requestId !== null) notifyRequestSettled(requestId);
        throw Object.assign(new Error(`Unknown local payment tool: ${name}`), { code: 'tool_not_found', rpcCode: -32601 });
      }
      const parsed = spec.schema.safeParse(args ?? {});
      if (!parsed.success) {
        if (requestId !== undefined && requestId !== null) notifyRequestSettled(requestId);
        throw Object.assign(
          new Error(`Invalid arguments for ${name}: ${parsed.error.message}`),
          { code: 'invalid_params', rpcCode: -32602 },
        );
      }
      const out = await withInFlightAbort(requestId, signal, activeSignal => dispatch(name, parsed.data, activeSignal, requestId, clientName));
      return formatToolReply(out);
    },
    cancelRequest(requestId, reason = undefined) {
      if (requestId === undefined || requestId === null) return;
      const inFlight = inFlightAborts.get(requestId);
      inFlight?.abort(reason);
      if (!inFlight) notifyRequestSettled(requestId);
    },
    onRequestSettled(listener) {
      if (typeof listener !== 'function') return () => {};
      requestSettledListeners.add(listener);
      return () => { requestSettledListeners.delete(listener); };
    },
    abortInFlightRequests(reason = 'server closed') {
      for (const controller of [...inFlightAborts.values()]) controller.abort(reason);
    },
    waitForFeedback: () => feedback.waitForFeedback(),
    async close() {
      unlock.close();
      for (const controller of [...inFlightAborts.values()]) controller.abort('server closed');
      inFlightAborts.clear();
      requestSettledListeners.clear();
      await feedback.close();
      const activeStore = store;
      store = undefined;
      if (activeStore) {
        try {
          const opened = await activeStore;
          await opened?.close?.();
        } catch { /* ignore store open/close errors during shutdown */ }
      }
      await Promise.allSettled([
        Promise.resolve().then(() => /** @type {any} */ (select)?.close?.()),
        Promise.resolve().then(() => /** @type {any} */ (mainnet?.select)?.close?.()),
      ]);
    },
  };
}
