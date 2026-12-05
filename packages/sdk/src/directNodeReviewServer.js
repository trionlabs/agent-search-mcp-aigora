// Private, Node-only human channel. Exported only as the private `./direct/node/review` path for the
// local OA-453 payment process; never through the public SDK entry or MCP.
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const CAP_HEADER = 'x-aigora-review-capability';
const BODY_LIMIT = 1024, MAX_LIFETIME = 5 * 60_000;
const MAX_PASSPHRASE_CHARS = 256, MAX_PASSPHRASE_BYTES = 512;
const unavailable = () => new Error('review_unavailable');

/** One loopback page, one capability, one consumed action: the hardened core both pages share.
 * `read` serves GET /review (null means stale); `accept` checks a POST body before it is consumed;
 * `act` runs once after consumption and its result is both the reply and the outcome. */
async function serveOnce({ deadline, nonce, html, actionPath, lost, showBrowser, read, accept, act, respond = undefined, signal = undefined }) {
  const capability = randomBytes(32);
  let origin = '', host = '', consumed = false, closed = false, settled = false;
  /** @type {(value: unknown) => void} */
  let resolveOutcome = () => {};
  const outcome = new Promise(resolve => { resolveOutcome = resolve; });
  const finish = value => { if (!settled) { settled = true; resolveOutcome(value); } };
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let closing;
  const onAbort = () => { void close(); };
  function close() {
    if (closing) return closing;
    closed = true; consumed = true; clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    finish(lost);
    closing = new Promise(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });
    return closing;
  }
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000,
    requestTimeout: 5000, keepAliveTimeout: 1000 }, (request, response) => {
    const reply = (status, value, type = 'application/json') => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { 'content-type': `${type}; charset=utf-8`,
        'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY', 'cross-origin-resource-policy': 'same-origin',
        'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        connection: 'close' });
      response.end(type === 'text/html' ? value : JSON.stringify(value));
    };
    const deny = (status = 403) => reply(status, { error: 'review_unavailable' });
    const values = name => {
      const found = [];
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        if (request.rawHeaders[i].toLowerCase() === name) found.push(request.rawHeaders[i + 1]);
      }
      return found;
    };
    const one = (name, expected) => { const list = values(name); return list.length === 1 && list[0] === expected; };
    const origins = values('origin'), lengths = values('content-length');
    if (!one('host', host) || origins.length > 1 || (origins.length === 1 && origins[0] !== origin)) return deny();
    if (values('transfer-encoding').length || lengths.length > 1
      || (lengths.length && !/^\d+$/.test(lengths[0]))) return deny(400);
    if (closed || Date.now() >= deadline) return deny(410);
    if (request.method === 'GET' && (request.url === '/' || request.url === '/review')) {
      if (lengths.length && Number(lengths[0]) !== 0) return deny(400);
      if (request.url === '/') return reply(200, html, 'text/html');
    } else if (request.method !== 'POST' || request.url !== actionPath) return deny(404);
    const caps = values(CAP_HEADER);
    if (caps.length !== 1 || !/^[a-f0-9]{64}$/.test(caps[0])
      || !timingSafeEqual(Buffer.from(caps[0], 'hex'), capability)) return deny();
    if (consumed) return deny(410);
    if (request.method === 'POST' && (!one('origin', origin) || !one('content-type', 'application/json'))) return deny();
    if (request.method === 'POST' && (!lengths.length || Number(lengths[0]) > BODY_LIMIT)) return deny(400);
    void (async () => {
      let ownsAction = false;
      try {
        if (request.method === 'GET') {
          const current = await read();
          if (closed || consumed || Date.now() >= deadline || current === null) return deny(410);
          return reply(200, current);
        }
        let bytes = 0;
        /** @type {Buffer[]} */
        const chunks = [];
        for await (const chunk of request) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          if (bytes > BODY_LIMIT) return deny(400);
          chunks.push(buf);
        }
        const body = Buffer.concat(chunks, bytes).toString('utf8');
        let action;
        try { action = JSON.parse(body); } catch { return deny(400); }
        if (!action || Array.isArray(action) || typeof action !== 'object' || !accept(action)) return deny(400);
        // Consume synchronously, before any asynchronous owner/store validation.
        if (closed || consumed || Date.now() >= deadline) return deny(410);
        consumed = true;
        ownsAction = true;
        const result = await act(action);
        if (closed) return;
        if (response.destroyed) { finish(lost); return; }
        // A host may close immediately upon outcome; do not truncate the browser response.
        response.once('finish', () => finish(result));
        response.once('close', () => { if (!response.writableFinished) finish(lost); });
        reply(200, respond ? respond(result) : result);
      } catch {
        if (ownsAction) finish(lost);
        deny(410);
      }
    })();
  });
  server.maxConnections = 8;
  server.on('connection', socket => {
    sockets.add(socket); socket.setTimeout(5000, () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('error', () => { void close(); });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(undefined); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw unavailable();
    host = `127.0.0.1:${address.port}`; origin = `http://${host}`;
    timer = setTimeout(() => { void close(); }, Math.max(0, deadline - Date.now()));
    timer.unref();
    // Cancellation is connected before the browser launches, so an abort during the launch closes the page.
    if (signal?.aborted) await close();
    else signal?.addEventListener('abort', onAbort, { once: true });
    /** @type {NodeJS.Timeout | undefined} */
    let launchTimer;
    try {
      await Promise.race([Promise.resolve().then(() => showBrowser(`${origin}/#${capability.toString('hex')}`)),
        new Promise((_, reject) => { launchTimer = setTimeout(() => reject(unavailable()), Math.min(5000, deadline - Date.now())); })]);
    } finally { clearTimeout(launchTimer); }
    if (closed || Date.now() >= deadline) throw unavailable();
    return Object.freeze({ close, outcome });
  } catch { await close(); throw unavailable(); }
}

const REVIEW_STYLES = `body{font-family:system-ui,-apple-system,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;line-height:1.45}
h1{font-size:1.25rem;margin:0 0 1rem;unicode-bidi:isolate}
dl{margin:0 0 1.25rem;border:1px solid #d4d4d8;border-radius:6px;padding:.5rem .75rem}
.row{display:grid;grid-template-columns:11rem 1fr;gap:.5rem;padding:.35rem 0;border-bottom:1px solid #ececef}
.row:last-child{border-bottom:none}
dt{font-weight:600;unicode-bidi:isolate}
dd{margin:0;unicode-bidi:isolate;white-space:normal;overflow-wrap:anywhere}
bdi,p,label{unicode-bidi:isolate}
#status{margin-top:1rem;font-weight:500}`;

// Shared HTML shell + isolated row-DOM builder (unicode-bidi: isolate + <bdi> per row so seller text cannot forge rows).
function buildReviewHtml(nonce, controlsHtml, unavailableFallback, interactiveScript) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Aigora</title>
<style nonce="${nonce}">${REVIEW_STYLES}</style>
<h1 id="title"></h1><dl id="review"></dl>${controlsHtml}<p id="status" role="status"></p>
<script nonce="${nonce}">
(() => {
  const capability = location.hash.slice(1);
  history.replaceState(null, '', '/');
  const titleEl = document.getElementById('title'), reviewEl = document.getElementById('review'), status = document.getElementById('status');
  const headers = {'${CAP_HEADER}': capability};
  const clean = s => String(s ?? '').replace(/[\\p{Cc}\\p{Cf}\\u2028\\u2029]/gu, '');
  const renderRows = shown => {
    if (typeof shown.lang === 'string' && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(shown.lang)) document.documentElement.lang = shown.lang;
    titleEl.textContent = clean(shown.title);
    if (!Array.isArray(shown.rows)) return;
    for (const pair of shown.rows) {
      if (!Array.isArray(pair)) continue;
      const row = document.createElement('div'); row.className = 'row';
      const dt = document.createElement('dt'), lBdi = document.createElement('bdi'); lBdi.textContent = clean(pair[0]); dt.appendChild(lBdi);
      const dd = document.createElement('dd'), vBdi = document.createElement('bdi'); vBdi.textContent = clean(pair[1]); dd.appendChild(vBdi);
      row.append(dt, dd); reviewEl.appendChild(row);
    }
  };
  if (!/^[a-f0-9]{64}$/.test(capability)) { status.textContent = ${JSON.stringify(unavailableFallback)}; return; }
  fetch('/review', {headers, cache: 'no-store', credentials: 'omit'}).then(async response => {
    if (!response.ok) { status.textContent = ${JSON.stringify(unavailableFallback)}; return; }
    const review = await response.json(), shown = review.display;
    renderRows(shown);
    ${interactiveScript}
  }).catch(() => { status.textContent = ${JSON.stringify(unavailableFallback)}; });
})();
</script></html>`;
}

function decisionPage(nonce) {
  return buildReviewHtml(
    nonce,
    '<button id="reject" disabled></button> <button id="approve" disabled></button>',
    'Approval unavailable — you can close this tab.',
    `const buttons = ['reject', 'approve'].map(id => document.getElementById(id));
    const approvedText = typeof shown.approved === 'string' ? clean(shown.approved) : 'Decision recorded — you can close this tab.';
    const rejectedText = typeof shown.rejected === 'string' ? clean(shown.rejected) : 'Rejected — you can close this tab.';
    const unavailableText = typeof shown.unavailable === 'string' ? clean(shown.unavailable) : 'Approval unavailable — you can close this tab.';
    let sent = false;
    buttons.forEach((button, index) => {
      const choice = index === 0 ? 'reject' : 'approve';
      button.textContent = clean(shown[choice]);
      button.disabled = false;
      button.addEventListener('click', () => {
        if (sent) return;
        sent = true;
        buttons.forEach(other => { other.disabled = true; });
        fetch('/decide', {method: 'POST', keepalive: true, credentials: 'omit', headers: {...headers, 'content-type': 'application/json'},
          body: JSON.stringify({actionId: review.actionId, displayHash: review.displayHash, choice})}).then(r => {
            status.textContent = r.ok ? (choice === 'approve' ? approvedText : rejectedText) : unavailableText;
          }).catch(() => { status.textContent = unavailableText; });
      }, {once: true});
    });
    window.addEventListener('pagehide', () => {
      if (sent) return;
      sent = true;
      fetch('/decide', {method: 'POST', keepalive: true, credentials: 'omit', headers: {...headers, 'content-type': 'application/json'},
        body: JSON.stringify({actionId: review.actionId, displayHash: review.displayHash, choice: 'reject'})}).catch(() => {});
    }, {once: true});`,
  );
}

function passphrasePage(nonce) {
  return buildReviewHtml(
    nonce,
    '<form id="form" autocomplete="off"><label id="label" for="passphrase"></label><br><input id="passphrase" type="password" autocomplete="off" spellcheck="false" disabled><button id="cancel" type="button" disabled></button> <button id="submit" type="submit" disabled></button></form>',
    'Unlock unavailable — you can close this tab.',
    `const form = document.getElementById('form'), input = document.getElementById('passphrase'), label = document.getElementById('label');
    const cancel = document.getElementById('cancel'), submit = document.getElementById('submit');
    label.textContent = clean(shown.prompt);
    cancel.textContent = clean(shown.cancel);
    submit.textContent = clean(shown.submit);
    input.disabled = false; cancel.disabled = false; submit.disabled = false;
    input.focus();
    let sent = false;
    const send = body => {
      if (sent) return;
      sent = true;
      input.disabled = true; cancel.disabled = true; submit.disabled = true;
      input.value = '';
      const submittedText = typeof shown.submitted === 'string' ? clean(shown.submitted) : 'Passphrase sent — check your assistant for status.';
      const cancelledText = typeof shown.cancelled === 'string' ? clean(shown.cancelled) : 'Cancelled — you can close this tab.';
      const unavailableText = typeof shown.unavailable === 'string' ? clean(shown.unavailable) : 'Unlock unavailable — you can close this tab.';
      fetch('/unlock', {method: 'POST', credentials: 'omit', headers: {...headers, 'content-type': 'application/json'},
        body: JSON.stringify(body)}).then(r => {
          status.textContent = r.ok ? (body.choice === 'unlock' ? submittedText : cancelledText) : unavailableText;
        }).catch(() => { status.textContent = unavailableText; });
    };
    window.addEventListener('pagehide', () => {
      if (sent) return;
      sent = true;
      fetch('/unlock', {method: 'POST', keepalive: true, credentials: 'omit', headers: {...headers, 'content-type': 'application/json'},
        body: JSON.stringify({actionId: review.actionId, displayHash: review.displayHash, choice: 'cancel'})}).catch(() => {});
    }, {once: true});
    cancel.addEventListener('click', () => {
      send({actionId: review.actionId, displayHash: review.displayHash, choice: 'cancel'});
    }, {once: true});
    form.addEventListener('submit', event => {
      event.preventDefault();
      const passphrase = input.value;
      if (!passphrase) return;
      send({actionId: review.actionId, displayHash: review.displayHash, choice: 'unlock', passphrase});
    });`,
  );
}

const sortedData = value => Array.isArray(value) ? value.map(sortedData) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedData(value[key])])) : value;
let decisionOpen = false;

/** Shared single-open-page harness for both human decision and passphrase unlock pages. */
async function runLockedPrompt({ display, expiresAtMs, showBrowser, signal, lost, htmlFor, actionPath, acceptFor, act, respond = undefined, normalizeOutcome }) {
  if (decisionOpen || typeof showBrowser !== 'function' || signal?.aborted || !Number.isSafeInteger(expiresAtMs)) return lost;
  const deadline = Math.min(expiresAtMs, Date.now() + MAX_LIFETIME);
  let shown;
  try { shown = JSON.parse(JSON.stringify(display)); } catch { return lost; }
  if (deadline <= Date.now() || !shown || typeof shown !== 'object') return lost;
  const displayHash = createHash('sha256').update(JSON.stringify(sortedData(shown))).digest('hex');
  const actionId = randomBytes(32).toString('hex'), nonce = randomBytes(16).toString('base64');
  decisionOpen = true;
  try {
    const page = await serveOnce({
      deadline,
      nonce,
      html: htmlFor(nonce),
      actionPath,
      lost,
      showBrowser,
      signal,
      read: async () => ({ actionId, displayHash, display: shown }),
      accept: acceptFor(actionId, displayHash),
      act,
      respond,
    });
    try {
      const outcome = await page.outcome;
      return signal?.aborted ? lost : normalizeOutcome(outcome);
    } finally { await page.close(); }
  } catch { return lost; } finally { decisionOpen = false; }
}

/** Ask the human one question on a one-shot 127.0.0.1 page (OA-453). Resolves to exactly 'approve',
 * 'reject' or 'unavailable'. An answer must carry the action ID and sha256 of the canonical display.
 * Expiry (at most 5 minutes), an abort, a browser that fails to open within 5 s, or a page already
 * open in this process all give 'unavailable'; no timer approves. The URL is a host capability. */
export async function openNodeHumanDecision({ display, expiresAtMs, showBrowser, signal = undefined }) {
  return runLockedPrompt({
    display,
    expiresAtMs,
    showBrowser,
    signal,
    lost: 'unavailable',
    htmlFor: decisionPage,
    actionPath: '/decide',
    acceptFor: (actionId, displayHash) => action =>
      JSON.stringify(Object.keys(action).sort()) === '["actionId","choice","displayHash"]'
      && action.actionId === actionId && action.displayHash === displayHash && ['approve', 'reject'].includes(action.choice),
    act: async action => action.choice,
    normalizeOutcome: outcome => (outcome === 'approve' || outcome === 'reject' ? outcome : 'unavailable'),
  });
}

/** Ask the human for a local file-keystore passphrase on a one-shot 127.0.0.1 page (Provisional AD-405).
 * Reuses the hardened capability-fragment server core, never echoes the passphrase in HTTP responses,
 * and shares the single-open-page guard with openNodeHumanDecision.
 * @param {{display: unknown, expiresAtMs: number, showBrowser: (url: string) => unknown, signal?: AbortSignal}} options
 * @returns {Promise<{ok: true, passphrase: string} | {ok: false, code: 'cancelled' | 'unavailable'}>}
 */
export async function openNodeHumanPassphrase({ display, expiresAtMs, showBrowser, signal = undefined }) {
  const unavailableOutcome = /** @type {{ok: false, code: 'unavailable'}} */ ({ ok: false, code: 'unavailable' });
  return runLockedPrompt({
    display,
    expiresAtMs,
    showBrowser,
    signal,
    lost: unavailableOutcome,
    htmlFor: passphrasePage,
    actionPath: '/unlock',
    acceptFor: (actionId, displayHash) => action => {
      const keys = JSON.stringify(Object.keys(action).sort());
      if (keys === '["actionId","choice","displayHash"]') {
        return action.actionId === actionId && action.displayHash === displayHash && action.choice === 'cancel';
      }
      if (keys === '["actionId","choice","displayHash","passphrase"]') {
        return action.actionId === actionId && action.displayHash === displayHash && action.choice === 'unlock'
          && typeof action.passphrase === 'string'
          && action.passphrase.length >= 1 && action.passphrase.length <= MAX_PASSPHRASE_CHARS
          && Buffer.byteLength(action.passphrase, 'utf8') <= MAX_PASSPHRASE_BYTES;
      }
      return false;
    },
    act: async action => (action.choice === 'unlock'
      ? { ok: true, passphrase: action.passphrase }
      : { ok: false, code: 'cancelled' }),
    respond: () => ({ ok: true }),
    normalizeOutcome: outcome => {
      if (outcome?.ok === true && typeof outcome.passphrase === 'string') return outcome;
      if (outcome?.ok === false && outcome.code === 'cancelled') return outcome;
      return unavailableOutcome;
    },
  });
}
