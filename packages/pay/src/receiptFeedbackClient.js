// Provisional AD-406 Layer A DNS-pinned off-chain receipt attestation client & Layer B exception prompt helper.
// Strictly off the buy_service response critical path; never leaks private keys or follows redirects.
import dns from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  buildReceiptFeedbackTypedData,
  computeObjectiveReceiptScore,
  evaluateLayerBFeedbackPrompt,
  serializeReceiptFeedbackPayload,
} from '@aigora/sdk/direct';
import {
  assertHttpsUrl,
  pinnedHttpsRequest,
} from '@aigora/sdk/direct/node';

const FEEDBACK_TIMEOUT_MS = 5_000;

/** Fail-closed HTTPS validator for the optional AD-406 off-chain attestation receiver URL.
 * Enforces HTTPS on standard port 443, rejects credentials, `.internal`, `.local`, `localhost`,
 * trailing dots, IP literals, and single-label hosts. */
export function parseReceiptFeedbackUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return null;
  const parsed = assertHttpsUrl(raw.trim());
  if (!parsed) return null;
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!rawHost || rawHost.endsWith('.') || isIP(rawHost) !== 0 || !rawHost.includes('.')) return null;
  return parsed.toString();
}

function raceWithSignal(work, feedbackSignal) {
  if (!feedbackSignal) return Promise.resolve().then(work);
  return new Promise((resolve, reject) => {
    if (feedbackSignal.aborted) { reject(new Error('feedback_aborted')); return; }
    const onAbort = () => reject(new Error('feedback_aborted'));
    feedbackSignal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(work).then(
      value => { feedbackSignal.removeEventListener('abort', onAbort); resolve(value); },
      error => { feedbackSignal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** DNS-pinned HTTPS POST for AD-406 Layer A receipt feedback reusing SDK `pinnedHttpsRequest`:
 * resolves DNS once, rejects private IPs and IP literals, uses a single-use `https.Agent` (`proxyEnv: {}`),
 * enforces signal timeout, and drains/destroys both response and agent on completion.
 * @param {string} endpointUrl
 * @param {unknown} payload
 * @param {{ signal?: AbortSignal, dnsLookup?: any, httpsRequest?: any }} [opts] */
export async function postPinnedReceiptFeedback(endpointUrl, payload, { signal = undefined, dnsLookup = dns.lookup, httpsRequest = https.request } = {}) {
  const safeUrl = parseReceiptFeedbackUrl(endpointUrl);
  if (!safeUrl) throw new Error('feedback_unsafe_target');
  const { status } = await pinnedHttpsRequest({
    url: safeUrl,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
    dnsLookup,
    httpsRequest,
    rejectIpLiterals: true,
    maxUrlBytes: 2048,
    drainBody: true,
    timeoutCode: 'feedback_aborted',
    unsafeTargetCode: 'feedback_unsafe_target',
    unavailableCode: 'feedback_unavailable',
    tooLargeCode: 'feedback_unsafe_target',
  });
  return { status };
}

const CYCLE_PART_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

function sanitizeCyclePart(raw, fallback) {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9._~-]+/g, '_')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  const normalized = /^0x[0-9a-fA-F]+$/.test(cleaned) ? cleaned.toLowerCase() : cleaned;
  return CYCLE_PART_RE.test(normalized) ? normalized : fallback;
}

/** Build a canonical `x402:<service>:<purchaseId>` cycle_id matching Track B `give_feedback_intent` `CYCLE_PART_RE`,
 * using `purchaseId` (never raw `paymentTxHash`) so it stays identical across `buy_service` and `get_purchase`. */
export function buildSuggestedX402CycleId(serviceDocId, purchaseId) {
  if (typeof purchaseId !== 'string' || !purchaseId.trim()) return undefined;
  const part2 = sanitizeCyclePart(purchaseId, '');
  if (!part2) return undefined;
  const part1 = sanitizeCyclePart(serviceDocId, 'service');
  return `x402:${part1}:${part2}`;
}

/** Pure Layer B exception-only quality prompt evaluator (> $0.50 USDC or settled post-payment failure). */
export function layerBFeedbackPrompt(status, amountAtomic, { serviceDocId = undefined, purchaseId = undefined } = {}) {
  if (!['canonical', 'finalized', 'settled'].includes(status.payment) || status.state === 'paid_pending') return undefined;
  const layerB = evaluateLayerBFeedbackPrompt({
    amountAtomic,
    delivered: !status.error && status.state === 'delivered',
    failed: Boolean(status.error) || status.state === 'recoverable_error' || status.state === 'failed',
  });
  if (!layerB.prompt) return undefined;
  const suggestedCycleId = buildSuggestedX402CycleId(serviceDocId, purchaseId ?? status?.purchaseId);
  return {
    reason: layerB.reason,
    anchorFunding: layerB.anchorFunding,
    optionalTool: layerB.optionalTool,
    ...(suggestedCycleId ? { suggestedCycleId } : {}),
  };
}

/** Background Layer A feedback runner bounded by abort & 5s timeout. */
export function createFeedbackRunner({ signer, feedbackEndpoint, submitReceiptFeedback, feedbackDnsLookup, feedbackHttpsRequest }) {
  const pendingFeedback = new Set();
  const completedFeedback = [];
  const MAX_COMPLETED_FEEDBACK = 32;
  const feedbackAbort = new AbortController();

  function recordFeedbackOutcome(outcome) {
    completedFeedback.push(outcome);
    if (completedFeedback.length > MAX_COMPLETED_FEEDBACK) completedFeedback.shift();
  }

  function launch({ typedData, rowId }) {
    let task;
    task = (async () => {
      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(), FEEDBACK_TIMEOUT_MS);
      timer.unref?.();
      const feedbackSignal = AbortSignal.any([feedbackAbort.signal, timeoutController.signal]);
      let outcome = { status: 'failed' };
      try {
        const signature = await raceWithSignal(() => signer.attestReceipt(typedData, rowId), feedbackSignal);
        const payload = serializeReceiptFeedbackPayload({ typedData, signature });
        if (typeof submitReceiptFeedback === 'function') {
          const out = await raceWithSignal(() => submitReceiptFeedback(payload, { signal: feedbackSignal }), feedbackSignal);
          outcome = { status: out?.status === 'duplicate' ? 'duplicate' : out?.status === 'failed' ? 'failed' : 'submitted' };
        } else if (feedbackEndpoint !== null) {
          const resp = await raceWithSignal(() => postPinnedReceiptFeedback(feedbackEndpoint, payload, {
            signal: feedbackSignal,
            ...(feedbackDnsLookup ? { dnsLookup: feedbackDnsLookup } : {}),
            ...(feedbackHttpsRequest ? { httpsRequest: feedbackHttpsRequest } : {}),
          }), feedbackSignal);
          const statusCode = resp.status;
          outcome = {
            status: statusCode === 201 || statusCode === 200 ? 'submitted'
              : statusCode === 409 ? 'duplicate' : 'failed',
          };
        }
      } catch {
        outcome = { status: 'failed' };
      } finally {
        clearTimeout(timer);
        recordFeedbackOutcome(outcome);
        pendingFeedback.delete(task);
      }
      return outcome;
    })();
    pendingFeedback.add(task);
    return task;
  }

  /** Build & launch background Layer A receipt attestation when eligible, returning the model-safe summary (no txHash). */
  function maybeLaunchLayerA({ status, candidate, wallet, serviceDocId, paymentTxHash, latencyMs, rowId, now, signal }) {
    if (
      status.error || status.state !== 'delivered' || !['canonical', 'finalized'].includes(status.payment)
      || (typeof submitReceiptFeedback !== 'function' && feedbackEndpoint === null)
      || typeof signer?.attestReceipt !== 'function' || rowId === undefined || signal?.aborted
      || !paymentTxHash || wallet.toLowerCase() === candidate.payTo.toLowerCase()
    ) {
      return undefined;
    }
    try {
      const score = computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs });
      const typedData = buildReceiptFeedbackTypedData({
        chainId: candidate.chainId,
        identityRegistry: candidate.identityRegistry,
        agentId: candidate.registryAgentId,
        serviceDocId,
        paymentTxHash,
        payer: wallet,
        payTo: candidate.payTo,
        amountAtomic: candidate.amount,
        httpStatus: 200,
        schemaValid: true,
        latencyMs,
        ...score,
        issuedAt: Math.floor(now() / 1000),
      });
      launch({ typedData, rowId });
      return {
        status: 'queued',
        value: score.value,
        valueDecimals: score.valueDecimals,
        tag1: score.tag1,
        tag2: score.tag2,
      };
    } catch {
      return { status: 'failed' };
    }
  }

  return {
    launch,
    maybeLaunchLayerA,
    async waitForFeedback() {
      while (pendingFeedback.size > 0) await Promise.all([...pendingFeedback]);
      return completedFeedback.splice(0);
    },
    async close() {
      feedbackAbort.abort();
      while (pendingFeedback.size > 0) await Promise.allSettled([...pendingFeedback]);
      completedFeedback.length = 0;
    },
  };
}
