// Provisional AD-406 Layer A DNS-pinned off-chain receipt attestation client & Layer B exception prompt helper.
// Strictly off the buy_service response critical path; never leaks private keys or follows redirects.
import dns from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  evaluateLayerBFeedbackPrompt,
  serializeReceiptFeedbackPayload,
} from '@aigora/sdk/direct';
import {
  assertHttpsUrl,
  isPrivateIp,
  makePinnedLookup,
} from '@aigora/sdk/direct/node';

export const FEEDBACK_TIMEOUT_MS = 5_000;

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

export function raceWithSignal(work, feedbackSignal) {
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

/** DNS-pinned HTTPS POST for AD-406 Layer A receipt feedback: resolves DNS once, rejects any private IP,
 * uses an explicit single-use `https.Agent` with `proxyEnv: {}` + pinned `lookup` (disabling env proxies & keepAlive),
 * enforces signal timeout, and drains/destroys both response and agent on completion.
 * @param {string} endpointUrl
 * @param {unknown} payload
 * @param {{ signal?: AbortSignal, dnsLookup?: any, httpsRequest?: any }} [opts] */
export async function postPinnedReceiptFeedback(endpointUrl, payload, { signal = undefined, dnsLookup = dns.lookup, httpsRequest = https.request } = {}) {
  const safeUrl = parseReceiptFeedbackUrl(endpointUrl);
  if (!safeUrl) throw new Error('feedback_unsafe_target');
  const parsed = new URL(safeUrl);
  const hostname = parsed.hostname.toLowerCase();
  if (signal?.aborted) throw new Error('feedback_aborted');

  const resolved = await raceWithSignal(() => dnsLookup(hostname, { all: true, verbatim: true }), signal);
  if (!Array.isArray(resolved) || resolved.length < 1 || resolved.length > 32) {
    throw new Error('feedback_unsafe_target');
  }
  const vetted = [];
  for (const entry of resolved) {
    const address = typeof entry?.address === 'string' ? entry.address.trim() : '';
    const family = isIP(address);
    if ((family !== 4 && family !== 6) || (entry.family != null && Number(entry.family) !== family) || isPrivateIp(address)) {
      throw new Error('feedback_unsafe_target');
    }
    vetted.push({ address, family });
  }
  if (signal?.aborted) throw new Error('feedback_aborted');

  const lookup = makePinnedLookup(hostname, vetted);
  const agent = new https.Agent(/** @type {any} */ ({
    keepAlive: false,
    maxSockets: 1,
    proxyEnv: {},
    lookup,
    autoSelectFamily: true,
  }));
  const bodyBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const finish = (err, status = 0) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      try { agent.destroy(); } catch {}
      if (err) reject(err);
      else resolve({ status });
    };
    const onAbort = () => {
      req?.destroy();
      finish(new Error('feedback_aborted'));
    };
    if (signal?.aborted) { finish(new Error('feedback_aborted')); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      req = httpsRequest(parsed, /** @type {any} */ ({
        method: 'POST',
        agent,
        lookup,
        rejectUnauthorized: true,
        autoSelectFamily: true,
        signal,
        headers: {
          'content-type': 'application/json',
          'content-length': String(bodyBytes.length),
          'accept-encoding': 'identity',
        },
      }), (res) => {
        const statusCode = Number(res?.statusCode ?? 0);
        res?.once?.('error', () => {});
        res?.resume?.();
        res?.destroy?.();
        finish(null, statusCode);
      });
      req.once('error', (err) => finish(err));
      req.end(bodyBytes);
    } catch (err) {
      finish(err);
    }
  });
}

export function applyLayerBFeedbackPrompt(status, amountAtomic, context) {
  if (!['canonical', 'finalized', 'settled'].includes(status.payment) || status.state === 'paid_pending') return;
  const layerB = evaluateLayerBFeedbackPrompt({
    amountAtomic,
    delivered: !status.error && status.state === 'delivered',
    failed: Boolean(status.error) || status.state === 'recoverable_error',
  });
  if (layerB.prompt) {
    context.feedbackPrompt = {
      reason: layerB.reason,
      anchorFunding: layerB.anchorFunding,
      optionalTool: layerB.optionalTool,
    };
  }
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

  return {
    launch,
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
