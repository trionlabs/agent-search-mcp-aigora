// Local approval & passphrase review page formatting + cross-OS loopback browser launcher.
// No key material, no stdout, no ambient env/CLI reads.
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { usdc } from './policy.js';

export const PAGE_LIFETIME = 5 * 60_000;
export const MIN_PAGE_TIME = 20_000;

const atomicOf = sixDecimals => BigInt(sixDecimals.replace('.', ''));
const UNSAFE_DISPLAY_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** Strip control characters, line/paragraph separators, and Unicode bidi/format controls before slicing. */
export function sanitizeDisplayText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_DISPLAY_CHARS, '').trim().slice(0, maxLen);
}

const REASONS = {
  payee_unverified: 'unverified payee address',
  over_per_call_cap: 'exceeds per-call cap',
  buy_again: 'repeat purchase of same request',
  terms_refresh: 'terms or identity changed',
  standard_x402: 'standard x402 endpoint (mandatory per-call approval)',
};

/** The page's "Why asked" row in English (Provisional AD-408 P1, amending Q3). A3 reads as a first payment unless
 * this seller and alias were approved before, then as a terms or identity change. Unknown codes show as themselves. */
export const reasonText = (codes, knownSeller) => codes.map(code => code === 'new_seller_or_terms'
  ? (knownSeller ? 'terms or identity changed' : 'first payment to this seller')
  : (REASONS[code] ?? code)).join(', ');

/** Local payment approval page display (Provisional AD-408 P1): English labels/buttons/status, standard `.` decimals. */
export function pageDisplay({ context, view, input, requestedAtomic, reasons }) {
  const row = context.row, self = context.selfAgent?.idVerified === true && context.selfAgent?.registryListed === true;
  const c = context.candidate, remaining = (cap, spent) => {
    const left = atomicOf(cap) - atomicOf(spent);
    return usdc(String(left > 0n ? left : 0n));
  };
  const sellerName = sanitizeDisplayText(context.seller?.name, 120) || sanitizeDisplayText(c.agentId, 160);
  const agentIdStr = sanitizeDisplayText(String(c.registryAgentId), 80);
  const serviceStr = sanitizeDisplayText(c.service, 120);
  const rawSummary = sanitizeDisplayText(JSON.stringify(input), 200);
  const summary = rawSummary.length > 80 ? `${rawSummary.slice(0, 79)}…` : rawSummary;
  const listed = context.listedPriceAtomic;
  return {
    lang: 'en',
    title: 'Aigora — payment approval (local)',
    reject: 'Reject',
    approve: 'Approve',
    approved: 'Decision recorded — you can close this tab.',
    rejected: 'Rejected — you can close this tab.',
    unavailable: 'Approval unavailable — you can close this tab.',
    rows: [
      ['Seller', `${sellerName} (#${agentIdStr})`],
      ['Service', serviceStr],
      ['Listed / requested', `${listed ? usdc(listed) : '—'} / ${usdc(requestedAtomic)} USDC`],
      ['Network', `${sanitizeDisplayText(row.label, 80)} (${row.chainId}) · Self: ${self ? 'verified' : 'unverified'}`],
      ['Input', `${summary} · SHA-256: ${context.inputSha256}`],
      ['Payee address', `${sanitizeDisplayText(c.payTo, 80)} · ${c.payeeAssociation === 'registered_agent_wallet' ? 'matches registered address' : 'unverified'}`],
      ['Last 24h', `${view.spentLast24h} / ${view.caps.daily} USDC`],
      ['Period', `${view.spentSinceStart} / ${view.caps.total} USDC`],
      ['Remaining', `24h ${remaining(view.caps.daily, view.spentLast24h)} USDC · period ${remaining(view.caps.total, view.spentSinceStart)} USDC`],
      ['Why asked', sanitizeDisplayText(reasons, 240)],
    ],
  };
}

/** Local Tier 2 Standard x402 payment approval page display (Provisional AD-410):
 * ALWAYS displays the mandatory no-recovery warning banner and never records durable approvals. */
export function tier2PageDisplay({ row, view, quote, method, body, inputSha256, sellerName = undefined, serviceName = undefined, reasons }) {
  const remaining = (cap, spent) => {
    const left = atomicOf(cap) - atomicOf(spent);
    return usdc(String(left > 0n ? left : 0n));
  };
  const endpointUrl = quote.requestUrl ?? quote.resourceUrl;
  let parsedUrl;
  try { parsedUrl = new URL(endpointUrl); } catch { parsedUrl = null; }
  const originLabel = parsedUrl?.origin ?? endpointUrl;
  const pathLabel = parsedUrl ? `${method} ${parsedUrl.pathname}${parsedUrl.search}` : String(method);
  const rawSummary = sanitizeDisplayText(body === undefined ? '(empty)' : JSON.stringify(body), 200);
  const summary = rawSummary.length > 80 ? `${rawSummary.slice(0, 79)}…` : rawSummary;
  return {
    lang: 'en',
    title: 'Aigora — payment approval (local)',
    reject: 'Reject',
    approve: 'Approve',
    approved: 'Decision recorded — you can close this tab.',
    rejected: 'Rejected — you can close this tab.',
    unavailable: 'Approval unavailable — you can close this tab.',
    rows: [
      ['Tier', 'Standard x402 (mandatory human approval — no seller recovery guarantee)'],
      ['Endpoint', sanitizeDisplayText(endpointUrl, 200)],
      ...(quote.resourceUrl && quote.resourceUrl !== endpointUrl
        ? [['Challenge resource', sanitizeDisplayText(quote.resourceUrl, 200)]]
        : []),
      ['Seller', sanitizeDisplayText(sellerName || originLabel, 120)],
      ['Service', sanitizeDisplayText(serviceName || pathLabel, 120)],
      ['Requested', `${usdc(quote.amount)} USDC (x402 v${quote.protocolVersion})`],
      ['Network', `${sanitizeDisplayText(row.label, 80)} (${row.chainId})`],
      ['Input', `${summary} · SHA-256: ${inputSha256}`],
      ['Payee address', sanitizeDisplayText(quote.payTo, 80)],
      ['Last 24h', `${view.spentLast24h} / ${view.caps.daily} USDC`],
      ['Period', `${view.spentSinceStart} / ${view.caps.total} USDC`],
      ['Remaining', `24h ${remaining(view.caps.daily, view.spentLast24h)} USDC · period ${remaining(view.caps.total, view.spentSinceStart)} USDC`],
      ['Why asked', sanitizeDisplayText(reasons, 240)],
    ],
  };
}

/** Local passphrase unlock page display (Provisional AD-408 P1 / 0.3.2 honest sent wording). */
export function passphraseDisplay({ wallet, reason }) {
  return {
    lang: 'en',
    title: 'Aigora — unlock local wallet',
    rows: [['Wallet', sanitizeDisplayText(wallet, 80)], ['Action', sanitizeDisplayText(reason, 160)]],
    prompt: 'Keystore passphrase',
    submit: 'Unlock',
    cancel: 'Cancel',
    submitted: 'Passphrase sent — check your assistant for status.',
    cancelled: 'Cancelled — you can close this tab.',
    unavailable: 'Unlock unavailable — you can close this tab.',
  };
}

const REVIEW_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/#[a-f0-9]{64}$/;
export const LINUX_XDG_OPEN_PATHS = Object.freeze(['/usr/bin/xdg-open', '/bin/xdg-open']);
const LINUX_BROWSER_PROBE_MS = 250;

function defaultHasExecutable(bin) {
  if (typeof bin !== 'string' || !isAbsolute(bin) || /[\0\r\n]/.test(bin)) return false;
  try {
    if (!statSync(bin).isFile()) return false;
    accessSync(bin, fsConstants.X_OK);
    return true;
  } catch { return false; }
}

function resolveLinuxXdgOpen(hasExecutable = defaultHasExecutable, candidates = LINUX_XDG_OPEN_PATHS) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && isAbsolute(candidate) && !/[\0\r\n]/.test(candidate) && hasExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Cross-OS loopback review page launcher; validates loopback URL shape before spawning without a shell. */
export function openBrowserFor(platform = process.platform, env = {}, runExec = promisify(execFile), spawnProc = spawn, linuxOpts = undefined) {
  const hasExecutable = typeof linuxOpts === 'function' ? linuxOpts : (linuxOpts?.hasExecutable ?? defaultHasExecutable);
  const linuxXdgOpenPaths = typeof linuxOpts === 'object' && Array.isArray(linuxOpts?.linuxXdgOpenPaths)
    ? linuxOpts.linuxXdgOpenPaths : LINUX_XDG_OPEN_PATHS;
  const linuxProbeMs = typeof linuxOpts === 'number' && Number.isFinite(linuxOpts) && linuxOpts >= 0
    ? linuxOpts
    : (typeof linuxOpts === 'object' && Number.isFinite(linuxOpts?.probeMs) && linuxOpts.probeMs >= 0
      ? linuxOpts.probeMs : LINUX_BROWSER_PROBE_MS);
  return async url => {
    if (typeof url !== 'string' || !REVIEW_URL.test(url)) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
    if (platform === 'darwin') return runExec('/usr/bin/open', [url], { timeout: 5000 });
    if (platform === 'linux') {
      if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
      const xdgOpen = resolveLinuxXdgOpen(hasExecutable, linuxXdgOpenPaths);
      if (!xdgOpen) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
      let child;
      try { child = spawnProc(xdgOpen, [url], { detached: true, stdio: 'ignore' }); }
      catch { throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' }); }
      return new Promise((resolveLaunch, rejectLaunch) => {
        let settled = false;
        let timer;
        const cleanup = () => {
          child?.off?.('error', onError);
          child?.off?.('exit', onExit);
          if (typeof child?.on === 'function') child.on('error', () => {});
        };
        const failLaunch = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          rejectLaunch(Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' }));
        };
        const succeedLaunch = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          child?.unref?.();
          resolveLaunch(undefined);
        };
        const onError = () => failLaunch();
        const onExit = (code, signal) => {
          if (code === 0 && !signal) succeedLaunch();
          else failLaunch();
        };
        if (typeof child?.on === 'function' && typeof child?.emit === 'function') {
          timer = setTimeout(succeedLaunch, linuxProbeMs);
          timer.unref?.();
          child.on('error', onError);
          child.on('exit', onExit);
        } else {
          succeedLaunch();
        }
      });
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
