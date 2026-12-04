// The one-shot human decision page (OA-453 Story 4.1): loopback only, a capability in the fragment,
// one answer that must carry the action ID and the display hash.
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openNodeHumanDecision, openNodeHumanPassphrase } from '../src/directNodeReviewServer.js';

const display = { lang: 'tr', title: 'Aigora — ödeme onayı (yerel)', rows: [['Satıcı', 'Aigora Web Extract (#9993)'],
  ['Ödeme adresi', '0xcc… · doğrulanmamış']], reject: 'Reddet', approve: 'Onayla' };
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
    const html = await (await x.call('/')).text();
    expect(html).not.toContain(x.capability);
    expect(html).not.toContain('Satıcı');
    const review = await (await x.call('/review', { headers: x.auth })).json();
    expect(review).toEqual({ actionId: expect.stringMatching(/^[a-f0-9]{64}$/), displayHash: hash, display });
    expect((await x.decide({ actionId: review.actionId, displayHash: hash, choice: 'approve' })).status).toBe(200);
    expect(await x.outcome).toBe('approve');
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
});

describe('openNodeHumanPassphrase', () => {
  const passDisplay = {
    lang: 'tr',
    title: 'Aigora — cüzdan kilidi aç (yerel)',
    rows: [['Cüzdan', '0x1111111111111111111111111111111111111111'], ['İşlem', 'ödeme programı açılışı']],
    prompt: 'Keystore parolası',
    submit: 'Kilidi aç',
    cancel: 'İptal',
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
    expect(html).not.toContain(x.capability);
    expect(html).not.toContain("'OK'");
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
});
