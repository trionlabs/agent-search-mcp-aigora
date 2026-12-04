// The model-facing stdio MCP server (spine AD-2, AD-11, AD-16). It never imports cli.js, signer.js
// or keychain.js, never holds key bytes, and nothing but the MCP transport writes to stdout.
// profiles.json is append-only and lists only reviewed operations with their qualified providers;
// it stays empty until the trial seller (T2) is reviewed.
import { execFile, spawn } from 'node:child_process';
import { randomUUID, webcrypto } from 'node:crypto';
import dns from 'node:dns/promises';
import { existsSync } from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  buildReceiptFeedbackTypedData,
  computeObjectiveReceiptScore,
  createDirectSelectionResolver,
  evaluateLayerBFeedbackPrompt,
  serializeReceiptFeedbackPayload,
} from '@aigora/sdk/direct';
import {
  assertHttpsUrl,
  createDirectContinuation,
  createNodeDirectDocumentReader,
  createNodeDirectStore,
  isPrivateIp,
  makePinnedLookup,
} from '@aigora/sdk/direct/node';
import { openNodeHumanDecision, openNodeHumanPassphrase } from '@aigora/sdk/direct/node/review';
import { promisify } from 'node:util';
import { z } from 'zod';
import { LEGACY_ROWS, MAINNET, ROW, ROWS, publicClient, registrationReader, usdcBalance } from './chain.js';
import { CLIENTS, REFUSED_CLIENTS } from './config.js';
import { openLedger, payDir, resolvePayHome } from './ledger.js';
import { alias, evaluate, fingerprint, inputDigest, listedPriceAtomic, readPolicy, usdc, walletView, withBalance } from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };

const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const pathOf = url => { try { return new URL(url).pathname; } catch { return null; } };

/** Address, network, balance, caps, spend, frozen state and window; never a path, URL, key or row. Creates nothing. */
async function walletStatus({ home, depsFor, now, env }) {
  let ledger;
  const readRows = { ...ROWS, ...LEGACY_ROWS };
  try { ledger = openLedger(payDir(home), { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
  try {
    const view = ledger.check(walletView(readRows));
    if (view.code) return view;
    const row = readRows[view.network];
    return withBalance(view, await usdcBalance(depsFor(row)?.rpc, view.address, row));
  } finally { ledger.close(); }
}

const PURCHASE = { agentDocId: z.string().min(1).max(160), serviceDocId: z.string().min(1).max(256),
  input: z.record(z.string(), z.unknown()) };
/** A ledger decision as reported to the model: a stop names its code; a human-approved ask is `by: 'human'`. */
const verdict = (decision, human = false) => decision.result === 'stop' ? { code: decision.code, by: 'policy', codes: [decision.code] }
  : { code: null, by: human ? 'human' : 'policy', codes: decision.codes };
const PAGE_LIFETIME = 5 * 60_000, MIN_PAGE_TIME = 20_000;
const comma = text => text.replace('.', ',');
const atomicOf = sixDecimals => BigInt(sixDecimals.replace('.', ''));
const REASONS = { payee_unverified: 'doğrulanmamış ödeme adresi', over_per_call_cap: 'çağrı tavanını aşan ödeme',
  buy_again: 'aynı alımın tekrarı', terms_refresh: 'koşul ya da kimlik değişikliği' };
/** The page's "Neden soruluyor" row in the approved Q3 wording. A3 reads as a first payment unless this seller
 * and alias were approved before, then as a terms or identity change. A code with no phrase shows as itself. */
export const reasonText = (codes, knownSeller) => codes.map(code => code === 'new_seller_or_terms'
  ? knownSeller ? 'koşul ya da kimlik değişikliği' : 'bu satıcıya ilk ödeme' : REASONS[code] ?? code).join(', ');
/** The decision page the owner approved for the trial (Q3, 2026-10-29): exactly these fields and buttons. */
function pageDisplay({ context, view, input, requestedAtomic, reasons }) {
  const row = context.row, self = context.selfAgent?.idVerified === true && context.selfAgent?.registryListed === true;
  const c = context.candidate, remaining = (cap, spent) => {
    const left = atomicOf(cap) - atomicOf(spent);
    return comma(usdc(String(left > 0n ? left : 0n)));
  };
  const summary = JSON.stringify(input), listed = context.listedPriceAtomic;
  return { lang: 'tr', title: 'Aigora — ödeme onayı (yerel)', reject: 'Reddet', approve: 'Onayla', rows: [
    ['Satıcı', `${context.seller?.name || c.agentId} (#${c.registryAgentId})`],
    ['Servis', c.service],
    ['İlan/istenen', `${listed ? comma(usdc(listed)) : '—'} / ${comma(usdc(requestedAtomic))} USDC`],
    ['Ağ', `${row.label} (${row.chainId}) · Self: ${self ? 'doğrulandı' : 'doğrulanmadı'}`],
    ['Girdi', `${summary.length > 80 ? `${summary.slice(0, 79)}…` : summary} · SHA-256: ${context.inputSha256}`],
    ['Ödeme adresi', `${c.payTo} · ${c.payeeAssociation === 'registered_agent_wallet' ? 'kayıtlı adresle eşleşiyor' : 'doğrulanmamış'}`],
    ['Son 24 saat', `${comma(view.spentLast24h)} / ${comma(view.caps.daily)} $`],
    ['Dönem', `${comma(view.spentSinceStart)} / ${comma(view.caps.total)} $`],
    ['Kalan', `24 saat ${remaining(view.caps.daily, view.spentLast24h)} $ · dönem ${remaining(view.caps.total, view.spentSinceStart)} $`],
    ['Neden soruluyor', reasons],
  ] };
}
const refusal = (decision, purchaseId) => ({ ...(purchaseId ? { purchaseId } : {}), code: decision.code, decision: { by: decision.by, codes: decision.codes } });
const ABORTED = { code: 'request_aborted', by: 'policy', codes: ['request_aborted'] };
const aborted = context => { if (context.signal?.aborted) { context.decision = ABORTED; throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' }); } };
const payable = status => !status.hasAuthorization && ['unpaid', 'closed_unpaid'].includes(status.payment);
/** What the model sees: the SDK's content-free public status and this call's decision. A delivered result is
 * added only as the bounded envelope (see `withResult`). Never a payload, signature, key, capability URL or path. */
function report(status, context = {}) {
  const decision = context.decision && { by: context.decision.by, codes: context.decision.codes };
  const feedback = {
    ...(context.receiptAttestation ? { receiptAttestation: context.receiptAttestation } : {}),
    ...(context.feedbackPrompt ? { feedbackPrompt: context.feedbackPrompt } : {}),
  };
  if (status.error) return { ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}),
    code: context.decision?.code ?? status.error, ...(decision ? { decision } : {}), ...feedback };
  return { ...status, ...(decision ? { decision } : {}), ...feedback };
}
/** Owner Q2 (2026-10-29): a delivered result goes straight back to the call that asked, as the SDK's envelope
 * (at most 8192 UTF-8 bytes, provider content marked untrusted), released once. Any other target is refused. */
const RESPONSE_LIMIT = 8192;
/** Bytes of what the client really receives: the tool object after text() wraps and escapes it. */
const responseBytes = value => Buffer.byteLength(JSON.stringify(text(value)), 'utf8');
/** Clamp an already-disclosed envelope together with status/decision/feedback within OA-485 8192 UTF-8 bytes. */
function clampEnvelope(shown, envelope) {
  if (envelope.error) return { ...shown, resultCode: envelope.error };
  // OA-485: the WHOLE returned tool result (status, terms, decision, feedback and result, wrapped) stays within 8192 UTF-8 bytes.
  const whole = content => ({ ...shown, result: { ...envelope, content, truncated: envelope.truncated || content !== envelope.content } });
  if (responseBytes(whole(envelope.content)) <= RESPONSE_LIMIT) return whole(envelope.content);
  const chars = [...envelope.content];
  let low = 0, high = chars.length;   // the longest prefix that fits
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (responseBytes(whole(chars.slice(0, middle).join(''))) <= RESPONSE_LIMIT) low = middle; else high = middle - 1;
  }
  const fitted = whole(chars.slice(0, low).join(''));
  return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : { ...shown, resultCode: 'result_too_large' };
}
async function withResult(continuation, request, status, context) {
  const shown = report(status, context);
  if (status.error || status.state !== 'delivered') return shown;
  const envelope = await continuation.disclose(request);
  return clampEnvelope(shown, envelope);
}

const REVIEW_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/#[a-f0-9]{64}$/;
/** Cross-OS loopback review page launcher; validates loopback URL shape before spawning without a shell. */
export function openBrowserFor(platform = process.platform, env = {}, runExec = promisify(execFile), spawnProc = spawn) {
  return async url => {
    if (typeof url !== 'string' || !REVIEW_URL.test(url)) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
    if (platform === 'darwin') return runExec('/usr/bin/open', [url], { timeout: 5000 });
    if (platform === 'linux') {
      if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
      const child = spawnProc('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child?.on?.('error', () => {});
      child?.unref?.();
      return;
    }
    if (platform === 'win32') {
      const root = env?.SystemRoot ?? env?.SYSTEMROOT;
      if (typeof root !== 'string' || !/^[A-Za-z]:\\/.test(root) || /[\0\r\n]/.test(root) || root.split(/[\\/]+/).includes('..')) {
        throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
      }
      const rundll = `${root.replace(/\\+$/, '')}\\System32\\rundll32.exe`;
      return runExec(rundll, ['url.dll,FileProtocolHandler', url], { timeout: 5000, windowsHide: true });
    }
    throw Object.assign(new Error('platform_unsupported'), { code: 'platform_unsupported' });
  };
}

const isFileKeystore = service => typeof service === 'string' && service.startsWith('org.aigora.pay.file.');
const FEEDBACK_TIMEOUT_MS = 5_000;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

const SIGNER_ENV_ALLOWLIST = new Set([
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'USER', 'USERNAME', 'USERDOMAIN', 'LOGNAME',
  'PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC',
  'TMPDIR', 'TMP', 'TEMP',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM',
]);
const SIGNER_ENV_ALLOWLIST_LOWER = new Set([...SIGNER_ENV_ALLOWLIST].map(k => k.toLowerCase()));

/** Allowlist only minimal OS/home/display/DBus/SystemRoot/PATH/temp/locale vars for the isolated signer subprocess. */
export function scrubSignerEnv(env = {}) {
  const clean = {};
  if (!env || typeof env !== 'object') return clean;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && SIGNER_ENV_ALLOWLIST_LOWER.has(k.toLowerCase())) {
      clean[k] = v;
    }
  }
  return clean;
}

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

/** DNS-pinned HTTPS POST for AD-406 Layer A receipt feedback: resolves DNS once, rejects any private IP,
 * pins the socket lookup, disables proxy env / redirects, enforces signal timeout, and drains/destroys body. */
export async function postPinnedReceiptFeedback(endpointUrl, payload, { signal, dnsLookup = dns.lookup, httpsRequest = https.request } = {}) {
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
  const bodyBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const finish = (err, status) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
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
      req = httpsRequest(parsed, {
        method: 'POST',
        agent: false,
        proxyEnv: {},
        lookup,
        rejectUnauthorized: true,
        autoSelectFamily: true,
        signal,
        headers: {
          'content-type': 'application/json',
          'content-length': String(bodyBytes.length),
          'accept-encoding': 'identity',
        },
      }, (res) => {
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

function passphraseDisplay({ wallet, reason }) {
  return {
    lang: 'tr',
    title: 'Aigora — cüzdan kilidi aç (yerel)',
    rows: [['Cüzdan', wallet], ['İşlem', reason]],
    prompt: 'Keystore parolası',
    submit: 'Kilidi aç',
    cancel: 'İptal',
    submitted: 'Gönderildi',
    cancelled: 'İptal edildi',
    unavailable: 'Kullanılamıyor',
  };
}

/** `rpc` and `select` serve the Sepolia row; `mainnet` ({rpc, select}) serves the Celo Mainnet row.
 * @param {{home?:string, rpc?:any, now?:()=>number, select?:Function, mainnet?:{rpc:any, select:Function}, fetchImpl?:typeof fetch, signer?:any, profiles?:any[], clients?:readonly string[], refusedClients?:readonly string[], env?:Record<string,string|undefined>, openDecision?:typeof openNodeHumanDecision, openPassphrase?:typeof openNodeHumanPassphrase, showBrowser?:(url:string)=>unknown, receiptFeedbackUrl?:string, submitReceiptFeedback?:(payload:any)=>Promise<{status:string}|void>, feedbackDnsLookup?:Function, feedbackHttpsRequest?:Function}} [deps] */
export function createServer({ home = undefined, rpc = undefined, now = Date.now, select = undefined, mainnet = undefined, fetchImpl = undefined,
  signer = undefined, profiles = PROFILES, clients = CLIENTS, refusedClients = REFUSED_CLIENTS, env = {}, openDecision = openNodeHumanDecision,
  openPassphrase = openNodeHumanPassphrase, showBrowser = openBrowserFor(process.platform, env),
  receiptFeedbackUrl = undefined, submitReceiptFeedback = undefined, feedbackDnsLookup = undefined, feedbackHttpsRequest = undefined } = {}) {
  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const dir = payDir(home);
  const feedbackEndpoint = parseReceiptFeedbackUrl(receiptFeedbackUrl);
  const server = new McpServer({ name: 'aigora-pay', version: '0.0.0' });
  const processUuid = randomUUID();
  const depsFor = row => row?.name === ROW.name ? { rpc, select }
    : row?.name === MAINNET.name || Object.hasOwn(LEGACY_ROWS, row?.name) ? mainnet : undefined;
  const allowedHost = () => {
    const clientName = server.server.getClientVersion()?.name;
    return Boolean(clientName) && !refusedClients.includes(clientName) && clients.includes(clientName);
  };
  const hasNetworkMismatch = (agentDocId, chainId) => {
    const m = /^(\d+)_/.exec(agentDocId);
    return Boolean(m && Number(m[1]) !== chainId);
  };
  /** AD-8: the requesting call, `aigora-pay:<client>:<processUuid>:<requestId>`; null when it cannot be named. */
  const targetOf = requestId => {
    const client = server.server.getClientVersion()?.name, id = String(requestId);
    return /^[\w.-]{1,64}$/.test(client ?? '') && /^[\w.-]{1,64}$/.test(id) ? `aigora-pay:${client}:${processUuid}:${id}` : null;
  };
  let store;
  const openStore = () => (store ??= createNodeDirectStore({ directory: join(dir, 'store'), lockTimeoutMs: 30_000 })
    .catch(error => { store = undefined; throw error; }));

  /** Paying flows: a pinned host (never claude-ai/claude-desktop), then an existing wallet. Every error leaves as a code. */
  async function withWallet(work, { allowLegacy = false } = {}) {
    if (!allowedHost()) return { code: 'host_unsupported' };
    let ledger;
    try { ledger = openLedger(dir, { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
    try {
      const policy = readPolicy(ledger.policyBytes()).value;
      if (!policy || !ledger.currentWallet()) return { code: 'wallet_not_set_up' };
      // The row comes from the trusted policy; decide() re-checks that the policy still names it.
      const allowedRows = allowLegacy ? { ...ROWS, ...LEGACY_ROWS } : ROWS;
      const row = allowedRows[policy.network], deps = depsFor(row);
      if (!row || typeof deps?.select !== 'function') return { code: 'network_unsupported' };
      return await work(ledger, policy, row, deps);
    } catch (error) { return { code: typeof error?.code === 'string' ? error.code : 'payment_unavailable' }; }
    finally { ledger.close(); }
  }
  /** Open the decision page for these ask codes, then the OS password (a fresh keychain read by the signer).
   * Null means approved; otherwise the refusal code. The page never outlives `untilMs` (in this clock) − 60 s. */
  async function askHuman(ledger, context, codes, requestedAtomic, untilMs, signal) {
    const remaining = Math.min(PAGE_LIFETIME, untilMs - 60_000 - now());
    if (remaining < MIN_PAGE_TIME) return 'quote_window_too_short';
    const view = ledger.check(walletView(ROWS));
    if (view.code) return view.code;
    const known = ledger.approvals(view.address).some(row => row.seller === context.candidate.agentId && row.service_key === context.alias);
    const outcome = await openDecision({ display: pageDisplay({ context, view, input: context.input, requestedAtomic, reasons: reasonText(codes, known) }),
      expiresAtMs: Date.now() + remaining, showBrowser, signal });
    if (outcome === 'reject') return 'approval_rejected';
    if (outcome !== 'approve') return 'approval_unavailable';
    if (signal?.aborted) return 'request_aborted';
    const currentPolicy = readPolicy(ledger.policyBytes()).value;
    if (isFileKeystore(currentPolicy?.keychain?.service)) {
      const presenceRemaining = Math.min(PAGE_LIFETIME, untilMs - 60_000 - now());
      if (presenceRemaining < MIN_PAGE_TIME) return 'quote_window_too_short';
      let entered = await openPassphrase({
        display: passphraseDisplay({ wallet: currentPolicy.wallet, reason: 'zorunlu ödeme onayı' }),
        expiresAtMs: Date.now() + presenceRemaining,
        showBrowser,
        signal,
      });
      if (!entered?.ok || typeof entered.passphrase !== 'string') {
        return signal?.aborted ? 'request_aborted' : entered?.code === 'unavailable' ? 'approval_unavailable' : 'presence_denied';
      }
      try {
        if (await signer.presence(entered.passphrase).catch(() => false) !== true) return 'presence_denied';
      } finally { entered = null; }
    } else if (await signer.presence().catch(() => false) !== true) {
      return 'presence_denied';
    }
    // AD-14: a request cancelled while the human answered gets no approval, durable or one-shot.
    return signal?.aborted ? 'request_aborted' : null;
  }
  /** One continuation per call over this call's bindings. With a context it may pay; without, it only recovers. */
  async function continuationFor(ledger, bindings, context, paying = false) {
    const getOwner = () => {
      const p = readPolicy(ledger.policyBytes()).value;
      if (!p) throw new Error('owner_unavailable');
      return { kind: 'wallet', wallet: p.wallet, chainId: p.chainId, epoch: p.walletEpoch };
    };
    return createDirectContinuation({ bindings, store: await openStore(), getOwner, cryptoImpl: webcrypto, fetchImpl: effectiveFetch, now,
      // AD-8: names this call; after a cancellation it throws, so nothing is consumed into a dead request.
      async getResultTarget() {
        if (context.signal?.aborted || !context.target) throw new Error('target_unavailable');
        return context.target;
      },
      ...(paying ? {
        // AD-14: a cancelled request stops here, the last hook before the SDK's signing marker.
        revalidate: async () => { aborted(context); return revalidator(context.select, context)(); },
        /** AD-1/AD-5: decide() plus the reservation, in one ledger transaction; never a page here. */
        async confirm(details) {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          if (details.kind === 'disclosure') return details.target === context.target;
          if (details.kind !== 'payment') {
            // terms_refresh and buy_again always ask (A1), on the page inside confirm (AD-5).
            const decision = ledger.check(evaluate({ row: context.row, kind: details.kind, context, profiles }));
            if (decision.result === 'stop') { context.decision = verdict(decision); return false; }
            const refused = await askHuman(ledger, context, decision.codes, context.candidate.amount, Infinity, context.signal);
            context.decision = refused ? { code: refused, by: 'human', codes: decision.codes } : verdict(decision, true);
            if (refused) return false;
            // AD-9: an approved terms refresh is an approval of the new terms, so the payment needs no second page.
            if (details.kind === 'terms_refresh') ledger.approve({ wallet: context.wallet, seller: context.candidate.agentId,
              alias: context.alias, fingerprint: fingerprint(context.candidate) });
            return true;
          }
          // A one-shot pre-approval from the page counts only for exactly what was shown.
          const pre = context.preApproval;
          delete context.preApproval;
          const human = !!pre && pre.purchaseId === details.purchaseId && pre.fingerprint === fingerprint(context.candidate)
            && pre.amount === details.terms.amount && pre.payTo === details.terms.payTo
            && pre.payeeAssociation === details.payeeAssociation && pre.inputSha256 === context.inputSha256;
          const { decision, rowId } = ledger.reserve(evaluate({ row: context.row, kind: 'payment', context, profiles, details }), {
            purchaseId: details.purchaseId, intentDigest: context.intentDigest, nonce: details.nonce, validBefore: details.validBefore,
            serviceDocId: context.reference.serviceDocId, inputSha256: context.inputSha256, termsHash: details.termsHash, human });
          context.decision = verdict(decision, decision.result === 'ask');
          if (rowId === undefined) return false;
          context.rowIds.push(rowId);
          context.rowId = rowId;
          return true;
        },
        createSigner: async ({ owner }) => ({ address: owner.wallet, signTypedData: async data => { aborted(context); return signer.sign(data, context.rowId); } }),
        /** AD-6: the balance must cover this amount plus every signed authorization still in flight. */
        async checkFunding({ owner, binding }) {
          const balance = await usdcBalance(context.rpc, owner.wallet, context.row);
          return balance !== null && BigInt(balance) >= BigInt(binding.amount) + BigInt(ledger.inFlightAtomic(owner.wallet));
        },
      } : { confirm: async details => details.kind === 'disclosure' && !context.signal?.aborted && details.target === context.target }) });
  }

  /** buy_service (Story 4.4): select, guard, dry-run stops, prepare, decide on the quote (an ask opens the page),
   * then pay under the table. A repeat asks buy_again first (Story 4.8). */
  async function buy(args, signal, requestId) {
    return withWallet(async (ledger, policy, row, deps) => {
      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const reference = { agentDocId: args.agentDocId, serviceDocId: args.serviceDocId };
      const selected = await deps.select(reference);
      if (selected.code) return { code: selected.code };
      const context = { reference, ...selected, rowIds: [], decision: null, input: args.input, inputSha256: inputDigest(args.input),
        signal, wallet: policy.wallet, target: targetOf(requestId), row, rpc: deps.rpc, select: deps.select };
      const continuation = await continuationFor(ledger, { [selected.alias]: selected.candidate }, context, true);
      const request = { serviceKey: selected.alias, input: args.input };
      const existing = await continuation.get(request);
      if (args.repeat && existing.error) return report(existing);
      if (!args.repeat && (existing.error ? existing.error !== 'purchase_not_found' : !payable(existing))) {
        return withResult(continuation, request, existing, {});
      }
      // From here this call may pay. The key was read once at program open; a payment never prompts for it.
      if (!await keyReady()) return { code: 'wallet_locked' };
      if (args.repeat) {
        const again = await continuation.buyAgain(request);
        if (again.error) return report(again, context);
        context.decision = null;
      }
      if (ledger.purchaseExists({ wallet: policy.wallet, seller: reference.agentDocId, serviceDocId: reference.serviceDocId,
        inputSha256: context.inputSha256, alias: selected.alias, service: selected.candidate.service, version: selected.candidate.version })) {
        return { code: 'purchase_exists' };
      }
      const dry = ledger.check(evaluate({ row, kind: 'payment', context, profiles }));
      if (dry.result === 'stop') return refusal(verdict(dry));
      let status = await continuation.prepare(request);
      // An unsigned quote closed unpaid under changed terms asks again (Story 4.6).
      if (status.error === 'selection_stale') status = await continuation.refreshTerms(request);
      if (status.error || status.state !== 'prepared' || status.payment !== 'unpaid') return report(status, context);
      context.intentDigest = status.intentDigest;
      const quoted = ledger.check(evaluate({ row, kind: 'payment', context, profiles, quote: status.terms }), status.purchaseId);
      if (quoted.result === 'stop') return refusal(verdict(quoted), status.purchaseId);
      if (quoted.result === 'ask') {
        const refused = await askHuman(ledger, context, quoted.codes, status.terms.amount, status.terms.expiresAt * 1000, signal);
        if (refused) return { purchaseId: status.purchaseId, code: refused, decision: { by: 'human', codes: quoted.codes } };
        context.preApproval = { purchaseId: status.purchaseId, fingerprint: fingerprint(context.candidate), amount: status.terms.amount,
          payTo: context.candidate.payTo, payeeAssociation: context.candidate.payeeAssociation, inputSha256: context.inputSha256 };
      }
      if (signal?.aborted) return { purchaseId: status.purchaseId, code: 'request_aborted' };
      const payStartedAt = now();
      try { status = await continuation.pay(request); } finally { ledger.release(context.rowIds); }
      const latencyMs = Math.max(0, Math.min(3_600_000, Math.round(now() - payStartedAt)));
      if (status.purchaseId && status.payment) ledger.setOutcome(status.purchaseId, status.payment);
      // Provisional AD-406 Layer A: best-effort 0-CELO-gas EIP-712 receipt attestation after settled delivery.
      // Runs BEFORE continuation.disclose() with a TTL-bounded timeout so client cancellation during Layer A
      // never consumes disclosure and the paid result stays recoverable via get_purchase.
      // directBuyer already validated PAYMENT-RESPONSE (payer, network, amount, txHash), HTTP 200, and response schema;
      // latencyMs reflects end-to-end continuation.pay() turnaround.
      if (
        !status.error && status.state === 'delivered' && ['canonical', 'finalized'].includes(status.payment)
        && (typeof submitReceiptFeedback === 'function' || feedbackEndpoint !== null)
        && typeof signer?.attestReceipt === 'function' && context.rowId !== undefined && !signal?.aborted
      ) {
        try {
          const priv = await continuation.getPrivate(request);
          const txHash = priv?.paymentTransactionHash;
          const resultExpiresAtMs = Number.isSafeInteger(priv?.resultExpiresAt) ? priv.resultExpiresAt * 1000 : null;
          const budgetMs = resultExpiresAtMs === null ? FEEDBACK_TIMEOUT_MS : Math.min(FEEDBACK_TIMEOUT_MS, resultExpiresAtMs - now() - 2_000);
          if (!signal?.aborted && budgetMs >= 1_000 && typeof txHash === 'string' && TX_HASH.test(txHash)
            && context.wallet.toLowerCase() !== context.candidate.payTo.toLowerCase()) {
            const score = computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs });
            const typedData = buildReceiptFeedbackTypedData({
              chainId: context.candidate.chainId,
              identityRegistry: context.candidate.identityRegistry,
              agentId: context.candidate.registryAgentId,
              serviceDocId: context.reference.serviceDocId,
              paymentTxHash: txHash.toLowerCase(),
              payer: context.wallet,
              payTo: context.candidate.payTo,
              amountAtomic: context.candidate.amount,
              httpStatus: 200,
              schemaValid: true,
              latencyMs,
              ...score,
              issuedAt: Math.floor(now() / 1000),
            });
            const timeoutSignal = AbortSignal.timeout(budgetMs);
            const feedbackSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
            const signature = await raceWithSignal(() => signer.attestReceipt(typedData, context.rowId), feedbackSignal);
            const payload = serializeReceiptFeedbackPayload({ typedData, signature });
            let submitStatus = 'failed';
            if (typeof submitReceiptFeedback === 'function') {
              const out = await raceWithSignal(() => submitReceiptFeedback(payload, { signal: feedbackSignal }), feedbackSignal);
              submitStatus = out?.status === 'duplicate' ? 'duplicate' : out?.status === 'failed' ? 'failed' : 'submitted';
            } else if (feedbackEndpoint !== null) {
              const resp = await raceWithSignal(() => postPinnedReceiptFeedback(feedbackEndpoint, payload, {
                signal: feedbackSignal,
                ...(feedbackDnsLookup ? { dnsLookup: feedbackDnsLookup } : {}),
                ...(feedbackHttpsRequest ? { httpsRequest: feedbackHttpsRequest } : {}),
              }), feedbackSignal);
              const statusCode = resp.status;
              submitStatus = statusCode === 201 || statusCode === 200 ? 'submitted'
                : statusCode === 409 ? 'duplicate' : 'failed';
            }
            // Keep paymentTxHash out of model-visible output (matching directContinuation publicStatus boundary).
            context.receiptAttestation = {
              status: submitStatus,
              value: score.value,
              valueDecimals: score.valueDecimals,
              tag1: score.tag1,
              tag2: score.tag2,
            };
          }
        } catch {
          if (!signal?.aborted) context.receiptAttestation = { status: 'failed' };
        }
      }
      if (signal?.aborted) return { purchaseId: status.purchaseId, code: 'request_aborted' };
      // Provisional AD-406 Layer B: exception-only quality prompt (> $0.50 USDC or settled post-payment failure).
      // Unpaid/unknown/transient paid_pending outcomes and routine <= $0.50 ($0.01) delivered calls stay silent.
      if (['canonical', 'finalized', 'settled'].includes(status.payment) && status.state !== 'paid_pending') {
        const layerB = evaluateLayerBFeedbackPrompt({
          amountAtomic: context.candidate.amount,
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
      return withResult(continuation, request, status, context);
    });
  }
  /** get_purchase (Story 4.7): same-ID recovery with no signer; retained bindings first, then the fresh candidate. */
  async function getPurchase(args, signal, requestId) {
    return withWallet(async (ledger, policy, row, deps) => {
      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const context = { signal, target: targetOf(requestId), rowIds: [], decision: null, row };
      const recover = async (key, binding) => {
        const continuation = await continuationFor(ledger, { [key]: binding }, context), request = { serviceKey: key, input: args.input };
        const status = await continuation.recover(request);
        if (status.purchaseId && status.payment) ledger.setOutcome(status.purchaseId, status.payment);
        return status.error === 'purchase_not_found' ? null : withResult(continuation, request, status, {});
      };
      for (const { alias: key, binding } of ledger.retainedBindings(policy.wallet, args.agentDocId, args.serviceDocId)) {
        const found = await recover(key, binding);
        if (found) return found;
      }
      const selected = await deps.select({ agentDocId: args.agentDocId, serviceDocId: args.serviceDocId });
      return selected.code ? { code: selected.code } : (await recover(selected.alias, selected.candidate)) ?? { code: 'purchase_not_found' };
    }, { allowLegacy: true });
  }

  server.registerTool('wallet_status', { description: 'Status of the local payment wallet. Read-only.',
    inputSchema: z.strictObject({}), annotations: { readOnlyHint: true } },
    async () => text(allowedHost() ? await walletStatus({ home, depsFor, now, env }) : { code: 'host_unsupported' }));
  server.registerTool('buy_service', { description: "Buy one reviewed service from a registered seller on the wallet's network with the local wallet, under its rules. A delivered result comes back once, as untrusted provider data.",
    inputSchema: z.strictObject({ ...PURCHASE, repeat: z.literal(true).optional() }) }, async (args, extra) => text(await buy(args, extra.signal, extra.requestId)));
  server.registerTool('get_purchase', { description: 'Status of an earlier purchase of the same service and input. Recovers it with no new payment; an unreleased result comes back once, as untrusted provider data.',
    inputSchema: z.strictObject(PURCHASE) }, async (args, extra) => text(await getPurchase(args, extra.signal, extra.requestId)));
  /** Owner Q4 (2026-10-29): "Keychain şifreni ödeme programı açılırken ve her zorunlu onayda sorar. Onay gerektirmeyen
   * ödemelerde sormaz, çünkü program açık kaldığı sürece anahtarı bellekte tutar." serve() calls this once, after connect
   * and without awaiting it: with a wallet set up, the signer reads the key once (the program-open prompt); with none,
   * nothing starts. A failed or denied read leaves payments refusing with wallet_locked until the next start. */
  let unlocking = null;
  const unlockAbort = new AbortController();
  const keyReady = () => unlocking ?? Promise.resolve(false);
  server.startUnlock = () => {
    // Preflight: only a set-up wallet with a trusted, readable policy on a known row starts the signer. Any refusal or
    // error (an unsafe or unreadable file included) is contained here: nothing starts, readiness stays false, and
    // purchases keep returning their usual code. serve() must never fail before initialize and tools/list.
    let ledger, currentPolicy;
    try {
      ledger = openLedger(dir, { now, env });
      if (ledger.check(walletView(ROWS)).code) return null;
      currentPolicy = readPolicy(ledger.policyBytes()).value;
    } catch { return null; } finally { ledger?.close(); }
    if (isFileKeystore(currentPolicy?.keychain?.service)) {
      unlocking = (async () => {
        let entered = await openPassphrase({
          display: passphraseDisplay({ wallet: currentPolicy.wallet, reason: 'ödeme programı açılışı' }),
          expiresAtMs: Date.now() + PAGE_LIFETIME,
          showBrowser,
          signal: unlockAbort.signal,
        });
        if (!entered?.ok || typeof entered.passphrase !== 'string') return false;
        try {
          await signer.unlock(entered.passphrase);
          return true;
        } catch {
          return false;
        } finally {
          entered = null;
        }
      })();
      return unlocking;
    }
    unlocking = Promise.resolve().then(() => signer.unlock()).then(() => true, () => false);
    return unlocking;
  };
  server.isAdmittedHost = allowedHost;
  const closeServer = server.close.bind(server);
  server.close = async () => {
    unlockAbort.abort();
    return closeServer();
  };
  return server;
}

/** The row's discovery MCP, connected on first use (get_agent_profile only). */
function rowMcp(row = ROW) {
  let connected;
  return { async callTool(params, schema, options) {
    connected ??= (async () => {
      const client = new Client({ name: 'aigora-pay', version: '0.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(row.mcpUrl)));
      return client;
    })().catch(error => { connected = undefined; throw error; });
    return (await connected).callTool(params, schema, options);
  } };
}

export function serve({ env = {} } = {}) {
  const home = resolvePayHome(env);
  const dir = payDir(home);
  const readPublicDocument = createNodeDirectDocumentReader();
  const rpc = publicClient(), select = createSelection({ mcp: rowMcp(), rpc, readPublicDocument, liveCatalog: true });
  const mainnetRpc = publicClient(MAINNET);
  const mainnet = { rpc: mainnetRpc, select: createSelection({ row: MAINNET, mcp: rowMcp(MAINNET), rpc: mainnetRpc, readPublicDocument, liveCatalog: true }) };
  const signerCwd = existsSync(dir) ? dir : (existsSync(home) ? home : undefined);
  const signer = signerClient(SIGNER, { env, ...(signerCwd ? { cwd: signerCwd } : {}) });
  const server = createServer({ home, rpc, select, mainnet, signer, env, receiptFeedbackUrl: env.AIGORA_RECEIPT_FEEDBACK_URL });
  server.server.oninitialized = () => { if (server.isAdmittedHost()) server.startUnlock(); };
  process.stdin.once('end', () => { signer.close(); server.close().catch(() => {}); });
  return server.connect(new StdioServerTransport());
}

const SIGNER = [process.execPath, '--disable-sigusr1', fileURLToPath(new URL('../bin/aigora-pay.js', import.meta.url)), 'signer'];
/** The pipe to the `aigora-pay signer` child (AD-15): line-JSON, started on first use. The key never
 * enters this process; replies carry a signature or a code. */
export function signerClient(command = SIGNER, options = {}) {
  let child = null, sequence = 0;
  const pending = new Map();
  const failAll = () => { for (const { reject } of pending.values()) reject(Object.assign(new Error('signer_unavailable'), { code: 'signer_unavailable' })); pending.clear(); child = null; };
  function start() {
    const { env: rawEnv, ...restOptions } = options;
    child = spawn(command[0], command.slice(1), {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
      ...restOptions,
      env: scrubSignerEnv(rawEnv),
    });
    createInterface({ input: child.stdout }).on('line', line => {
      let reply; try { reply = JSON.parse(line); } catch { return; }
      const waiting = pending.get(reply?.id);
      if (!waiting) return;
      pending.delete(reply.id);
      if (reply.ok === true) waiting.resolve(reply);
      else waiting.reject(Object.assign(new Error(String(reply.code)), { code: String(reply.code) }));
    });
    child.on('exit', failAll).on('error', failAll);
  }
  const request = (op, body = {}) => new Promise((resolve, reject) => {
    if (!child) start();
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, op, ...body }, (key, value) => typeof value === 'bigint' ? value.toString() : value)}\n`);
  });
  return {
    unlock: (passphrase = undefined) => request('unlock', passphrase !== undefined ? { passphrase } : {}).then(() => undefined),
    presence: (passphrase = undefined) => request('presence', passphrase !== undefined ? { passphrase } : {}).then(reply => reply.present === true),
    sign: (typedData, rowId) => request('sign', { typedData, rowId }).then(reply => reply.signature),
    attestReceipt: (typedData, rowId) => request('attestReceipt', { typedData, rowId }).then(reply => reply.signature),
    close() { child?.stdin.end(); child = null; },
  };
}

/** The row MCP's get_agent_profile, by agent_doc_id only. A delisted agent is null. */
async function getAgentProfile(mcp, agentDocId, signal) {
  const result = await mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: agentDocId } }, undefined, { signal });
  const body = result?.content?.[0]?.type === 'text' ? JSON.parse(result.content[0].text) : null;
  if (result?.isError) {
    if (body?.error === 'NOT_FOUND') return null;
    throw new Error('unavailable');
  }
  return body;
}

/** Trusted selection (Story 4.2) over host adapters: the row MCP client, a read-only row RPC client
 * and the SDK document reader. Resolves `{agentDocId, serviceDocId}` into the per-call
 * `{alias, candidate, listedPriceAtomic}`, or `{code}`. Provider qualification is decide()'s S9. */
export function createSelection({ row = ROW, mcp, rpc, readPublicDocument, profiles = PROFILES, liveCatalog = false, now = Date.now }) {
  const readRegistration = registrationReader(rpc, now, row);
  return async function select(reference) {
    let service, unknown = false, seller, selfAgent;
    const readProfile = async (agentDocId, { signal }) => {
      const profile = await getAgentProfile(mcp, agentDocId, signal);
      if (!profile || profile.registration_pending === true || profile.listed === false) return null;
      // S5 (OA-314 / OA-453 Rule 3 on Mainnet): the profile's Self Agent ID, verified, in this row's Self registry.
      const identity = profile.self_agent_identity;
      seller = { name: typeof profile.name === 'string' ? profile.name.slice(0, 120) : '' };
      selfAgent = { id: typeof identity?.self_agent_id === 'string' ? identity.self_agent_id : null,
        idVerified: identity?.verified === true && typeof identity?.self_agent_id === 'string',
        registryListed: !!row.selfRegistry && String(identity?.registry ?? '').toLowerCase() === row.selfRegistry.toLowerCase() };
      service = (Array.isArray(profile.services) ? profile.services : []).find(entry => entry?.service_doc_id === reference.serviceDocId);
      // Refuse an unknown or unreviewed service here, before any registration, metadata or seller read.
      unknown = !service || !profiles.some(p => p.serviceVersion === service.version && p.path === pathOf(service.url));
      return unknown ? null : profile;
    };
    const resolved = await createDirectSelectionResolver({ chain: row, profiles, readProfile, readRegistration,
      readPublicDocument, now, cryptoImpl: webcrypto })(reference);
    if (unknown) return { code: 'unknown_service' };
    if (resolved.status !== 'candidate') return { code: resolved.status === 'unavailable' ? 'selection_unavailable' : resolved.status };
    const reg = resolved.registration;
    return {
      alias: alias(resolved.serviceKey, reference.agentDocId),
      candidate: resolved.binding,
      listedPriceAtomic: listedPriceAtomic(service.price_usdc),
      seller,
      selfAgent,
      ...(liveCatalog ? {
        catalogAdmitted: true,
        catalogPin: {
          chainId: reg.chainId,
          identityRegistry: reg.identityRegistry,
          registryAgentId: reg.agentId,
          origin: resolved.binding.origin,
          registrationOwner: reg.owner,
        },
      } : {}),
    };
  };
}

/** The continuation's `revalidate`: re-resolve this call's reference, keep the context current, compare by alias,
 * and require the listed price to still match. On a row that requires Self (Mainnet, OA-314), every revalidation, including the last one before signing, also
 * requires the seller's Self Agent ID to stay verified, in the row's registry, and unchanged. */
export const revalidator = (select, context) => async () => {
  const fresh = await select(context.reference);
  if (!fresh.candidate || fresh.alias !== context.alias) throw new Error('selection_unavailable');
  // S6 again, on every revalidation: the listed price must still equal the amount being paid (both canonical
  // atomic decimals; the amount is never 0). A blank, missing or changed listing stops before signing.
  if (fresh.listedPriceAtomic !== fresh.candidate.amount) throw new Error('selection_unavailable');
  if (context.row?.selfRegistry && !(fresh.selfAgent?.idVerified === true && fresh.selfAgent.registryListed === true
    && fresh.selfAgent.id === context.selfAgent?.id)) throw new Error('selection_unavailable');
  Object.assign(context, {
    candidate: fresh.candidate,
    listedPriceAtomic: fresh.listedPriceAtomic,
    seller: fresh.seller,
    selfAgent: fresh.selfAgent,
    ...(fresh.catalogAdmitted !== undefined ? { catalogAdmitted: fresh.catalogAdmitted, catalogPin: fresh.catalogPin } : {}),
  });
  return { binding: fresh.candidate };
};
