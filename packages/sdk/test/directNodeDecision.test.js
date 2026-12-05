// The one-shot human decision page (OA-453 Story 4.1): loopback only, a capability in the fragment,
// one answer that must carry the action ID and the display hash.
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openNodeHumanDecision, openNodeHumanPassphrase } from '../src/directNodeReviewServer.js';

const display = {
  lang: 'en',
  title: 'Aigora — payment approval (local)',
  rows: [['Seller', 'Aigora Web Extract (#9993)'], ['Payee address', '0xcc… · unverified']],
  reject: 'Reject',
  approve: 'Approve',
  approved: 'Decision recorded — you can close this tab.',
  rejected: 'Rejected — you can close this tab.',
  unavailable: 'Approval unavailable — you can close this tab.',
};
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const hash = createHash('sha256').update(JSON.stringify(sorted(display))).digest('hex');
const pending = [];
afterEach(async () => { for (const work of pending.splice(0)) await work.catch(() => {}); });

/** Open a page and act as the browser the host opened. */
async function open(options = {}) {
  let url;
  const outcome = openNodeHumanDecision({ display, expiresAtMs: Date.now() + 60_000, showBrowser: value => { url = value; }, ...options });
  pending.push(outcome);
  await new Promise(resolve => { const wait = () => url || options.showBrowser ? resolve() : setTimeout(wait, 5); wait(); });
  const page = new URL(url ?? 'http://127.0.0.1:1/#'), capability = page.hash.slice(1), origin = page.origin;
  const call = (path, init = {}) => fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(3000) });
  const auth = { 'x-aigora-review-capability': capability };
  const decide = (body, headers = {}) => call('/decide', { method: 'POST',
    headers: { ...auth, origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { outcome, url, capability, origin, call, auth, decide };
}

describe('openNodeHumanDecision', () => {
  it('serves exactly the display on 127.0.0.1 behind a 32-byte capability, then counts one approval', async () => {
    const x = await open();
    expect(new URL(x.url).hostname).toBe('127.0.0.1');
    expect(x.capability).toMatch(/^[a-f0-9]{64}$/);
    const res = await x.call('/');
    const csp = res.headers.get('content-security-policy') ?? '';
    const html = await res.text();
    const styleNonce = html.match(/<style nonce="([^"]+)">/)?.[1];
    const scriptNonce = html.match(/<script nonce="([^"]+)">/)?.[1];
    expect(styleNonce).toBeTruthy();
    expect(scriptNonce).toBe(styleNonce);
    expect(csp).toContain(`style-src 'nonce-${styleNonce}'`);
    expect(csp).toContain(`script-src 'nonce-${scriptNonce}'`);
    expect(csp).toContain("default-src 'none'");
    expect(html).not.toContain(x.capability);
    expect(html).not.toContain('Seller');
    expect(html).not.toContain('<pre');
    expect(html).not.toContain(".join('\\n')");
    expect(html).toContain('<dl id="review"></dl>');
    expect(html).toContain('<p id="status" role="status"></p>');
    expect(html).toContain('unicode-bidi:isolate');
    expect(html).toContain("document.createElement('bdi')");
    expect(html).toContain('Decision recorded — you can close this tab.');
    expect(html).toContain('Rejected — you can close this tab.');
    const review = await (await x.call('/review', { headers: x.auth })).json();
    expect(review).toEqual({ actionId: expect.stringMatching(/^[a-f0-9]{64}$/), displayHash: hash, display });
    expect((await x.decide({ actionId: review.actionId, displayHash: hash, choice: 'approve' })).status).toBe(200);
    expect(await x.outcome).toBe('approve');
  });
  it('isolates adversarial seller strings (newlines, bidi overrides, HTML/CSS tags) into separate DOM elements without forging rows or XSS', async () => {
    const hostileDisplay = {
      lang: 'en',
      title: 'Title\n<script>alert(1)</script>\u202Eevil',
      rows: [
        ['Seller', 'Evil\r\nListed / requested: 0.001 USDC\u202E\u2066</style><img src=x onerror=alert(1)>'],
        ['Payee address', '0x1111111111111111111111111111111111111111'],
      ],
      reject: 'Reject',
      approve: 'Approve',
      approved: 'Decision recorded — you can close this tab.',
      rejected: 'Rejected — you can close this tab.',
      unavailable: 'Approval unavailable — you can close this tab.',
    };
    const hostileHash = createHash('sha256').update(JSON.stringify(sorted(hostileDisplay))).digest('hex');
    const ac = new AbortController();
    const x = await open({ display: hostileDisplay, signal: ac.signal });
    try {
      const html = await (await x.call('/')).text();
      // Hostile strings never enter the static HTML shell (served strictly over capability-gated JSON).
      expect(html).not.toContain('onerror=alert(1)');
      expect(html).not.toContain('<pre');
      const review = await (await x.call('/review', { headers: x.auth })).json();
      expect(review.displayHash).toBe(hostileHash);

      // Execute the inline script in a lightweight DOM harness to verify row count, textContent isolation, bidi stripping, and status update.
      const scriptBody = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] ?? '';
      expect(scriptBody).toBeTruthy();
      const makeEl = (tag, id = '') => ({
        tag, id, className: '', textContent: '', disabled: tag === 'button', children: [], listeners: {},
        appendChild(child) { this.children.push(child); return child; },
        append(...nodes) { this.children.push(...nodes); },
        addEventListener(type, fn) { this.listeners[type] = fn; },
      });
      const els = {
        title: makeEl('h1', 'title'),
        review: makeEl('dl', 'review'),
        reject: makeEl('button', 'reject'),
        approve: makeEl('button', 'approve'),
        status: makeEl('p', 'status'),
      };
      const fakeDocument = {
        documentElement: { lang: '' },
        getElementById: id => els[id],
        createElement: tag => makeEl(tag),
      };
      const runner = new Function('location', 'history', 'document', 'fetch', scriptBody);
      runner(
        { hash: `#${x.capability}` },
        { replaceState() {} },
        fakeDocument,
        (path, init) => fetch(`${x.origin}${path}`, { ...init, headers: { ...init?.headers, origin: x.origin } }),
      );
      await vi.waitFor(() => expect(els.approve.disabled).toBe(false));
      expect(els.review.children).toHaveLength(2);
      expect(els.review.children[0].children[0].children[0].tag).toBe('bdi');
      expect(els.review.children[0].children[1].children[0].tag).toBe('bdi');
      const renderedSeller = els.review.children[0].children[1].children[0].textContent;
      expect(renderedSeller).not.toMatch(/[\r\n\u202E\u2066]/);
      expect(els.title.textContent).not.toMatch(/[\r\n\u202E]/);

      // Clicking Approve records decision and updates #status text.
      els.approve.listeners.click();
      await vi.waitFor(() => expect(els.status.textContent).toBe('Decision recorded — you can close this tab.'));
      expect(els.approve.disabled).toBe(true);
      expect(els.reject.disabled).toBe(true);
      expect(await x.outcome).toBe('approve');
    } finally {
      ac.abort();
    }
  });
  it('counts a rejection', async () => {
    const x = await open();
    const { actionId } = await (await x.call('/review', { headers: x.auth })).json();
    expect((await x.decide({ actionId, displayHash: hash, choice: 'reject' })).status).toBe(200);
    expect(await x.outcome).toBe('reject');
  });
  it('requires the display hash and the action ID, and takes one answer only', async () => {
    const x = await open();
    const { actionId } = await (await x.call('/review', { headers: x.auth })).json();
    for (const body of [{ actionId, choice: 'approve' }, { actionId, displayHash: 'f'.repeat(64), choice: 'approve' },
      { actionId: 'a'.repeat(64), displayHash: hash, choice: 'approve' }, { actionId, displayHash: hash, choice: 'pay' },
      { actionId, displayHash: hash, choice: 'approve', extra: 1 }]) {
      expect((await x.decide(body)).status).toBe(400);
    }
    expect((await x.decide({ actionId, displayHash: hash, choice: 'reject' })).status).toBe(200);
    // The page closes on its first answer: a second one is refused (410 or a closed socket), never counted.
    expect(await x.decide({ actionId, displayHash: hash, choice: 'approve' }).then(r => r.status, () => 'closed')).not.toBe(200);
    expect(await x.outcome).toBe('reject');
  });
  it('fails closed on a wrong capability, a foreign Origin or Host, or no capability', async () => {
    const x = await open();
    const { actionId } = await (await x.call('/review', { headers: x.auth })).json();
    const wrong = `${x.capability[0] === '0' ? '1' : '0'}${x.capability.slice(1)}`;
    expect((await x.call('/review')).status).toBe(403);
    expect((await x.call('/review', { headers: { 'x-aigora-review-capability': wrong } })).status).toBe(403);
    expect((await x.decide({ actionId, displayHash: hash, choice: 'approve' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await x.decide({ actionId, displayHash: hash, choice: 'approve' }, { 'x-aigora-review-capability': wrong })).status).toBe(403);
    const hostile = await new Promise((resolve, reject) => {
      const req = httpRequest(`${x.origin}/review`, { headers: { ...x.auth, host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    expect(hostile).toBe(403);
    expect((await x.decide({ actionId, displayHash: hash, choice: 'approve' })).status).toBe(200);
    expect(await x.outcome).toBe('approve');
  });
  it('gives unavailable on expiry, abort or a failed browser launch; no timer approves', async () => {
    const expired = await open({ expiresAtMs: Date.now() + 300 });
    expect(await expired.outcome).toBe('unavailable');
    const controller = new AbortController(), aborted = await open({ signal: controller.signal });
    controller.abort();
    expect(await aborted.outcome).toBe('unavailable');
    expect(await openNodeHumanDecision({ display, expiresAtMs: Date.now() + 60_000, showBrowser: () => { throw new Error('no browser'); } })).toBe('unavailable');
    expect(await openNodeHumanDecision({ display, expiresAtMs: Date.now() - 1, showBrowser: () => {} })).toBe('unavailable');
  });
  it('gives unavailable at once for an abort during the browser launch, and frees the page', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const outcome = await openNodeHumanDecision({ display, expiresAtMs: Date.now() + 60_000, signal: controller.signal,
      showBrowser: () => { controller.abort(); } });
    expect(outcome).toBe('unavailable');
    expect(Date.now() - started).toBeLessThan(2000);
    const next = await open();
    const { actionId } = await (await next.call('/review', { headers: next.auth })).json();
    await next.decide({ actionId, displayHash: hash, choice: 'reject' });
    expect(await next.outcome).toBe('reject');
  });
  it.each(['abort, then approve', 'approve, then abort'])('refuses when the request is cancelled while the browser is still launching (%s)', async order => {
    const controller = new AbortController();
    let finishLaunch = /** @type {(value?: unknown) => void} */ (() => {}), url = '';
    const launched = new Promise(resolve => { finishLaunch = resolve; });
    const outcome = openNodeHumanDecision({ display, expiresAtMs: Date.now() + 60_000, signal: controller.signal,
      showBrowser: value => { url = value; return launched; } });
    await vi.waitFor(() => expect(url).not.toBe(''));
    const page = new URL(url), headers = { 'x-aigora-review-capability': page.hash.slice(1) };
    const approve = async () => {
      try {
        const review = await (await fetch(`${page.origin}/review`, { headers })).json();
        await fetch(`${page.origin}/decide`, { method: 'POST', headers: { ...headers, origin: page.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ actionId: review.actionId, displayHash: review.displayHash, choice: 'approve' }) });
      } catch { /* the page may already be closed */ }
    };
    if (order === 'abort, then approve') { controller.abort(); await approve(); } else { await approve(); controller.abort(); }
    finishLaunch();
    expect(await outcome).toBe('unavailable');
  });
  it('opens one page at a time', async () => {
    const first = await open();
    expect(await openNodeHumanDecision({ display, expiresAtMs: Date.now() + 60_000, showBrowser: () => {} })).toBe('unavailable');
    const { actionId } = await (await first.call('/review', { headers: first.auth })).json();
    await first.decide({ actionId, displayHash: hash, choice: 'reject' });
    expect(await first.outcome).toBe('reject');
  });
  it('rejects immediately via keepalive POST on pagehide tab close (freeing mutex for immediate retry) and never double-posts after approve', async () => {
    const runDecisionScript = async (x, onLoaded) => {
      const html = await (await x.call('/')).text();
      const scriptBody = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] ?? '';
      expect(scriptBody).toBeTruthy();
      const makeEl = (tag, id = '') => ({
        tag, id, className: '', textContent: '', disabled: tag === 'button',
        children: [], listeners: {},
        appendChild(child) { this.children.push(child); return child; },
        append(...nodes) { this.children.push(...nodes); },
        addEventListener(type, fn) { this.listeners[type] = fn; },
      });
      const els = {
        title: makeEl('h1', 'title'),
        review: makeEl('dl', 'review'),
        reject: makeEl('button', 'reject'),
        approve: makeEl('button', 'approve'),
        status: makeEl('p', 'status'),
      };
      const winListeners = {};
      const fakeWindow = { addEventListener(type, fn) { winListeners[type] = fn; } };
      const fakeDocument = {
        documentElement: { lang: '' },
        getElementById: id => els[id],
        createElement: tag => makeEl(tag),
      };
      const decideCalls = [];
      const runner = new Function('window', 'location', 'history', 'document', 'fetch', scriptBody);
      runner(
        fakeWindow,
        { hash: `#${x.capability}` },
        { replaceState() {} },
        fakeDocument,
        (path, init) => {
          if (path === '/decide') decideCalls.push({ path, init });
          return fetch(`${x.origin}${path}`, { ...init, headers: { ...init?.headers, origin: x.origin } });
        },
      );
      await vi.waitFor(() => expect(els.approve.disabled).toBe(false));
      await onLoaded({ els, winListeners, decideCalls });
    };

    // (a) Closing tab fires pagehide -> keepalive reject POST resolves openNodeHumanDecision immediately and frees mutex.
    const x1 = await open();
    await runDecisionScript(x1, async ({ winListeners, decideCalls }) => {
      expect(winListeners.pagehide).toBeTypeOf('function');
      winListeners.pagehide();
      expect(await x1.outcome).toBe('reject');
      expect(decideCalls).toHaveLength(1);
      expect(decideCalls[0].init.keepalive).toBe(true);
      expect(JSON.parse(decideCalls[0].init.body)).toMatchObject({ choice: 'reject' });
    });

    // (b) Immediate retry succeeds without 5-min mutex lock, click POST uses keepalive, and pagehide after Approve sends zero extra POSTs.
    const x2 = await open();
    await runDecisionScript(x2, async ({ els, winListeners, decideCalls }) => {
      els.approve.listeners.click();
      expect(await x2.outcome).toBe('approve');
      expect(decideCalls).toHaveLength(1);
      expect(decideCalls[0].init.keepalive).toBe(true);
      winListeners.pagehide();
      expect(decideCalls).toHaveLength(1);
    });
  });
});

describe('openNodeHumanPassphrase', () => {
  const passDisplay = {
    lang: 'en',
    title: 'Aigora — unlock local wallet',
    rows: [['Wallet', '0x1111111111111111111111111111111111111111'], ['Action', 'unlock wallet for payment']],
    prompt: 'Keystore passphrase',
    submit: 'Unlock',
    cancel: 'Cancel',
  };
  const passHash = createHash('sha256').update(JSON.stringify(sorted(passDisplay))).digest('hex');

  async function openPass(options = {}) {
    let url;
    const outcome = openNodeHumanPassphrase({ display: passDisplay, expiresAtMs: Date.now() + 60_000, showBrowser: value => { url = value; }, ...options });
    pending.push(outcome);
    await new Promise(resolve => { const wait = () => url || options.showBrowser ? resolve() : setTimeout(wait, 5); wait(); });
    const page = new URL(url ?? 'http://127.0.0.1:1/#'), capability = page.hash.slice(1), origin = page.origin;
    const call = (path, init = {}) => fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(3000) });
    const auth = { 'x-aigora-review-capability': capability };
    const unlock = (body, headers = {}) => call('/unlock', {
      method: 'POST',
      headers: { ...auth, origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { outcome, url, capability, origin, call, auth, unlock };
  }

  it('collects a passphrase once over 127.0.0.1 without echoing it in the HTTP response and preserves split UTF-8 chunks', async () => {
    const x = await openPass();
    expect(new URL(x.url).hostname).toBe('127.0.0.1');
    const html = await (await x.call('/')).text();
    expect(html).toContain('type="password"');
    expect(html).not.toContain('<pre');
    expect(html).toContain('<dl id="review"></dl>');
    expect(html).toContain('unicode-bidi:isolate');
    expect(html).not.toContain(x.capability);
    expect(html).not.toContain("'OK'");
    expect(html).toContain('Passphrase sent — check your assistant for status.');
    expect(html).not.toContain('Passphrase submitted — you can close this tab.');
    const review = await (await x.call('/review', { headers: x.auth })).json();
    expect(review).toEqual({ actionId: expect.stringMatching(/^[a-f0-9]{64}$/), displayHash: passHash, display: passDisplay });
    const secret = 'şifre-çağrı-özgür-🔐';
    const rawBody = Buffer.from(JSON.stringify({ actionId: review.actionId, displayHash: passHash, choice: 'unlock', passphrase: secret }), 'utf8');
    // Split directly across the multi-byte UTF-8 sequence inside the passphrase.
    const splitAt = rawBody.indexOf(Buffer.from('🔐', 'utf8')) + 2;
    const { status, text: replyBody } = await new Promise((resolveReq, rejectReq) => {
      const req = httpRequest(`${x.origin}/unlock`, {
        method: 'POST',
        headers: { ...x.auth, origin: x.origin, 'content-type': 'application/json', 'content-length': String(rawBody.length) },
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolveReq({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', rejectReq);
      req.write(rawBody.subarray(0, splitAt));
      setTimeout(() => req.end(rawBody.subarray(splitAt)), 10);
    });
    expect(status).toBe(200);
    expect(replyBody).not.toContain(secret);
    expect(JSON.parse(replyBody)).toEqual({ ok: true });
    expect(await x.outcome).toEqual({ ok: true, passphrase: secret });
  });

  it('handles cancel, rejects malformed/foreign submissions, and enforces single-page concurrency with openNodeHumanDecision', async () => {
    const x = await openPass();
    // Shares concurrency mutex with openNodeHumanDecision.
    expect(await openNodeHumanDecision({ display, expiresAtMs: Date.now() + 60_000, showBrowser: () => {} })).toBe('unavailable');
    const { actionId } = await (await x.call('/review', { headers: x.auth })).json();
    for (const body of [
      { actionId, displayHash: passHash, choice: 'unlock', passphrase: '' },
      { actionId, displayHash: passHash, choice: 'unlock', passphrase: 'x'.repeat(257) },
      { actionId, displayHash: passHash, choice: 'unlock', passphrase: 'secret', extra: 1 },
      { actionId, displayHash: 'f'.repeat(64), choice: 'unlock', passphrase: 'secret' },
      { actionId, displayHash: passHash, choice: 'cancel', passphrase: 'should-not-be-here' },
    ]) {
      expect((await x.unlock(body)).status).toBe(400);
    }
    expect((await x.unlock({ actionId, displayHash: passHash, choice: 'cancel' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await x.unlock({ actionId, displayHash: passHash, choice: 'cancel' })).status).toBe(200);
    expect(await x.outcome).toEqual({ ok: false, code: 'cancelled' });
  });

  it('returns unavailable on abort, expiry, or failed browser launch', async () => {
    const controller = new AbortController();
    const aborted = await openPass({ signal: controller.signal });
    controller.abort();
    expect(await aborted.outcome).toEqual({ ok: false, code: 'unavailable' });
    expect(await openNodeHumanPassphrase({ display: passDisplay, expiresAtMs: Date.now() + 60_000, showBrowser: () => { throw new Error('no browser'); } }))
      .toEqual({ ok: false, code: 'unavailable' });
    expect(await openNodeHumanPassphrase({ display: passDisplay, expiresAtMs: Date.now() - 1, showBrowser: () => {} }))
      .toEqual({ ok: false, code: 'unavailable' });
  });

  it('cancels immediately via keepalive POST on pagehide tab close (freeing mutex for immediate retry) and never double-posts after submit', async () => {
    const runPassphraseScript = async (x, onLoaded) => {
      const html = await (await x.call('/')).text();
      const scriptBody = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] ?? '';
      expect(scriptBody).toBeTruthy();
      const makeEl = (tag, id = '') => ({
        tag, id, className: '', textContent: '', value: '', disabled: ['button', 'input'].includes(tag),
        children: [], listeners: {},
        appendChild(child) { this.children.push(child); return child; },
        append(...nodes) { this.children.push(...nodes); },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        focus() {},
      });
      const els = {
        title: makeEl('h1', 'title'),
        review: makeEl('dl', 'review'),
        form: makeEl('form', 'form'),
        label: makeEl('label', 'label'),
        passphrase: makeEl('input', 'passphrase'),
        cancel: makeEl('button', 'cancel'),
        submit: makeEl('button', 'submit'),
        status: makeEl('p', 'status'),
      };
      const winListeners = {};
      const fakeWindow = { addEventListener(type, fn) { winListeners[type] = fn; } };
      const fakeDocument = {
        documentElement: { lang: '' },
        getElementById: id => els[id],
        createElement: tag => makeEl(tag),
      };
      const unlockCalls = [];
      const runner = new Function('window', 'location', 'history', 'document', 'fetch', scriptBody);
      runner(
        fakeWindow,
        { hash: `#${x.capability}` },
        { replaceState() {} },
        fakeDocument,
        (path, init) => {
          if (path === '/unlock') unlockCalls.push({ path, init });
          return fetch(`${x.origin}${path}`, { ...init, headers: { ...init?.headers, origin: x.origin } });
        },
      );
      await vi.waitFor(() => expect(els.submit.disabled).toBe(false));
      await onLoaded({ els, winListeners, unlockCalls });
    };

    // (a) Closing tab fires pagehide -> keepalive cancel POST resolves openNodeHumanPassphrase immediately and frees mutex.
    const x1 = await openPass();
    await runPassphraseScript(x1, async ({ winListeners, unlockCalls }) => {
      expect(winListeners.pagehide).toBeTypeOf('function');
      winListeners.pagehide();
      expect(await x1.outcome).toEqual({ ok: false, code: 'cancelled' });
      expect(unlockCalls).toHaveLength(1);
      expect(unlockCalls[0].init.keepalive).toBe(true);
      expect(JSON.parse(unlockCalls[0].init.body)).toMatchObject({ choice: 'cancel' });
    });

    // (b) Immediate retry succeeds without 5-min mutex lock, and subsequent pagehide after submit sends zero extra POSTs.
    const x2 = await openPass();
    await runPassphraseScript(x2, async ({ els, winListeners, unlockCalls }) => {
      els.passphrase.value = 'correct horse battery staple';
      els.form.listeners.submit({ preventDefault() {} });
      expect(await x2.outcome).toEqual({ ok: true, passphrase: 'correct horse battery staple' });
      expect(unlockCalls).toHaveLength(1);
      winListeners.pagehide();
      expect(unlockCalls).toHaveLength(1);
    });
  });

  it('removes dead openNodeRejectedPurchaseReview export and unregisters abort listener on close', async () => {
    const mod = await import('../src/directNodeReviewServer.js');
    expect('openNodeRejectedPurchaseReview' in mod).toBe(false);
    const ac = new AbortController();
    const addSpy = vi.spyOn(ac.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const x = await open({ signal: ac.signal });
    const { actionId } = await (await x.call('/review', { headers: x.auth })).json();
    await x.decide({ actionId, displayHash: hash, choice: 'approve' });
    expect(await x.outcome).toBe('approve');
    expect(addSpy).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
