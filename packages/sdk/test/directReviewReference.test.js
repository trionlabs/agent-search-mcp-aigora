import { afterEach, expect, it } from 'vitest';
import { webcrypto } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { chmod, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { binding as sellerBinding, account, challenge, paymentRequired, result } from './helpers/direct.fixtures.js';

const registry = `0x${'a'.repeat(40)}`;
const agentDocId = `11142220_${registry}_1`, serviceDocId = 'service-extract-01';
const binding = { ...sellerBinding, agentId: agentDocId, payeeAssociation: 'unverified' };
const input = { url: result.url };
const args = { agentDocId, serviceDocId, input };
const invocation = callId => ({ threadId: 'thread-1', turnId: 'turn-1', callId });
const ownerKey = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
const roots = [], stores = [];

async function setup(extra = {}) {
  const entry = new URL('../src/directReviewReference.js', import.meta.url);
  let module = {};
  if (await lstat(entry).then(() => true, () => false)) module = await import(entry.href);
  // A missing implementation must be an assertion RED, not a loader crash.
  expect(module.createRejectedPurchaseReference, 'The rejection-only host reference is not implemented').toBeTypeOf('function');
  const { createNodeDirectStore } = await import('../src/directNodeStore.js');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-review-reference-test-'));
  await chmod(root, 0o700); roots.push(root);
  const directory = join(root, 'store'), store = await createNodeDirectStore({ directory });
  stores.push(store);
  let owner = { kind: 'wallet', wallet: account.address, chainId: 11142220, epoch: 'A1' };
  const requests = [];
  const options = { bindings: { extract: binding }, references: { extract: { agentDocId, serviceDocId } },
    store, getOwner: () => owner, cryptoImpl: webcrypto,
    resolveSelection: async () => ({ status: 'candidate', serviceKey: 'extract', binding }),
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method, headers: { ...init.headers }, body: init.body });
      // This seam represents the remote seller only; persistence and buyer logic stay real.
      expect(init.method).toBe('POST');
      expect(init.headers['payment-signature']).toBeUndefined();
      expect(url).toBe(`${binding.origin}/extract`);
      return paymentRequired(challenge(binding));
    }, ...extra };
  return { directory, store, requests, options, createStore: createNodeDirectStore,
    create: module.createRejectedPurchaseReference, controller: module.createRejectedPurchaseReference(options),
    getOwner: () => owner, setOwner: value => { owner = value; } };
}

function rowCounts(directory) {
  const db = new DatabaseSync(join(directory, 'data.sqlite'), { readOnly: true });
  try { return { purchases: Number(db.prepare('SELECT count(*) AS n FROM records WHERE json IS NOT NULL').get().n),
    intents: Number(db.prepare('SELECT count(*) AS n FROM intents').get().n) }; }
  finally { db.close(); }
}
const rejects = (work, code) => expect(Promise.resolve().then(work)).rejects.toThrow(code);
function publicUnsigned(value, purchaseId) {
  expect(value).toMatchObject({ ...(purchaseId ? { purchaseId } : {}), payment: 'unpaid', hasAuthorization: false });
  for (const field of ['input', 'payload', 'signature', 'recoveryKey', 'result']) expect(value).not.toHaveProperty(field);
  expect(JSON.stringify(value)).not.toContain(input.url);
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// Would fail if a human rejection signed, paid, replaced the purchase, or survived only in memory.
it('prepares one unsigned purchase, rejects through the host, and reopens the same durable purchase', async () => {
  const x = await setup(), connection = x.controller.connect('authentic-host-connection');
  const pending = await connection.call(invocation('request-1'), 'request_service_review', args);
  publicUnsigned(pending);
  expect(pending).toMatchObject({ state: 'prepared', review: 'pending' });
  expect(pending.purchaseId).toBeTypeOf('string'); expect(pending.reviewRef).toBeTypeOf('string');
  const review = await x.controller.inspect(pending.reviewRef);
  expect(review.display).toMatchObject({ input, payeeAssociation: 'unverified', terms: {
    service: 'extract', version: '1', amount: binding.amount, chainId: 11142220,
    asset: binding.asset, payTo: binding.payTo,
  }, source: { connectionId: 'authentic-host-connection', ...invocation('request-1') } });
  const original = await x.store.storage.get(ownerKey, pending.purchaseId);
  await review.reject();
  await rejects(() => review.reject(), 'review_unavailable');
  publicUnsigned(await connection.call(invocation('get-1'), 'get_service_review', args), pending.purchaseId);
  const second = await connection.call(invocation('request-2'), 'request_service_review', args);
  publicUnsigned(second, pending.purchaseId);
  expect(second.reviewRef).not.toBe(pending.reviewRef);
  const current = await connection.call(invocation('get-2'), 'get_service_review', args);
  publicUnsigned(current, pending.purchaseId);
  expect(current).toMatchObject({ review: 'pending', reviewRef: second.reviewRef });
  expect(x.requests).toHaveLength(1);
  expect(await x.store.storage.get(ownerKey, pending.purchaseId)).toEqual(original);
  expect(original.payload).toBeUndefined(); expect(original.signature).toBeUndefined();
  expect(original.recoveryKey).toBeUndefined();
  await x.store.close();
  const reopened = await x.createStore({ directory: x.directory }); stores.push(reopened);
  const restarted = x.create({ ...x.options, store: reopened }).connect('reopened-host-connection');
  const status = await restarted.call(invocation('get-after-restart'), 'get_service_review', args);
  publicUnsigned(status, pending.purchaseId);
  // Reopening proves purchase retention, not a durable human-rejection audit label.
  expect(status.review).not.toBe('pending');
  expect(x.requests).toHaveLength(1);
  expect(rowCounts(x.directory)).toEqual({ purchases: 1, intents: 1 });
});

// Would fail if model arguments could inject a wallet capability, approval or replacement ID.
it('rejects capability and identity injection before any quote or durable allocation', async () => {
  const x = await setup(), connection = x.controller.connect('authentic-host-connection');
  for (const [field, value] of Object.entries({ signer: {}, approval: true, purchaseId: 'attacker-chosen' })) {
    await rejects(() => connection.call(invocation(`extra-${field}`), 'request_service_review', { ...args, [field]: value }), 'invalid_input');
  }
  for (const tool of ['pay_service', 'disclose_service_result']) {
    await rejects(() => connection.call(invocation(tool), tool, args), 'forbidden_action');
  }
  await rejects(() => connection.call({ ...invocation('bad-source'), threadId: '' }, 'request_service_review', args), 'connection_unavailable');
  expect(x.requests).toHaveLength(0);
  expect(rowCounts(x.directory)).toEqual({ purchases: 0, intents: 0 });
});

// Would fail if disconnect, duplicate invocation or A→B→A could reuse an earlier review closure.
it('separates connection provenance and invalidates reviews on disconnect or owner transitions', async () => {
  const x = await setup(), first = x.controller.connect('host-A');
  const pendingA = await first.call(invocation('request-A'), 'request_service_review', args);
  const reviewA = await x.controller.inspect(pendingA.reviewRef);
  await rejects(() => first.call(invocation('request-A'), 'request_service_review', args));
  expect(x.requests).toHaveLength(1);
  first.disconnect();
  await rejects(() => first.call(invocation('old-connection'), 'get_service_review', args), 'connection_unavailable');
  await rejects(() => reviewA.reject(), 'review_unavailable');
  const second = x.controller.connect('host-B');
  const pendingB = await second.call(invocation('request-B'), 'request_service_review', args);
  expect(pendingB.purchaseId).toBe(pendingA.purchaseId);
  expect(pendingB.reviewRef).not.toBe(pendingA.reviewRef);
  const reviewB = await x.controller.inspect(pendingB.reviewRef);
  expect(reviewB.display.source).toMatchObject({ connectionId: 'host-B', ...invocation('request-B') });
  const originalOwner = x.getOwner();
  x.setOwner({ ...originalOwner, wallet: `0x${'2'.repeat(40)}`, epoch: 'B1' });
  await rejects(() => second.call(invocation('owner-B'), 'get_service_review', args), 'owner_changed');
  x.setOwner({ ...originalOwner, epoch: 'A2' });
  await rejects(() => reviewB.reject(), 'review_unavailable');
  await rejects(() => x.controller.inspect(pendingB.reviewRef), 'review_unavailable');
  expect(rowCounts(x.directory)).toEqual({ purchases: 1, intents: 1 });
});

// Would fail if the ninth pending review could fetch or allocate before enforcing the fixed cap.
it('blocks the ninth pending review before allocating another purchase or fetching a quote', async () => {
  const x = await setup(), connection = x.controller.connect('authentic-host-connection');
  const purchases = new Set();
  for (let n = 0; n < 8; n++) {
    const pending = await connection.call(invocation(`request-${n}`), 'request_service_review',
      { agentDocId, serviceDocId, input: { url: `https://source.example.invalid/document-${n}` } });
    expect(pending.review).toBe('pending'); purchases.add(pending.purchaseId);
  }
  expect(purchases.size).toBe(8);
  expect(x.requests).toHaveLength(8);
  const before = rowCounts(x.directory);
  expect(before).toEqual({ purchases: 8, intents: 8 });
  await rejects(() => connection.call(invocation('ninth-review'), 'request_service_review',
    { agentDocId, serviceDocId, input: { url: 'https://source.example.invalid/ninth-document' } }), 'review_capacity');
  expect(x.requests).toHaveLength(8);
  expect(rowCounts(x.directory)).toEqual(before);
});

// Would fail if a disconnected request could allocate or quote after its resolver resumes.
it('disconnects an in-flight selection before any durable allocation or unsigned quote', async () => {
  /** @type {() => void} */
  let release = () => { throw new Error('Selection barrier not initialized'); };
  /** @type {() => void} */
  let enteredResolver = () => { throw new Error('Selection barrier not initialized'); };
  const waiting = new Promise(resolve => { release = () => resolve(undefined); });
  const entered = new Promise(resolve => { enteredResolver = () => resolve(undefined); });
  const x = await setup({ resolveSelection: async () => {
    enteredResolver();
    await waiting;
    return { status: 'candidate', serviceKey: 'extract', binding };
  } });
  const connection = x.controller.connect('disconnecting-host');
  const owner = { ...x.getOwner() };
  const pending = connection.call(invocation('disconnect-in-selection'), 'request_service_review', args);
  const rejected = expect(pending).rejects.toThrow();
  await entered;
  connection.disconnect();
  expect(x.getOwner()).toEqual(owner);
  release();
  await rejected;
  expect(x.requests).toHaveLength(0);
  expect(rowCounts(x.directory)).toEqual({ purchases: 0, intents: 0 });
});

// Would fail if eight stale A connections could consume B's entire host capacity.
it('reclaims stale A connections before admitting a fresh B connection', async () => {
  const x = await setup();
  for (let n = 0; n < 8; n++) x.controller.connect(`host-A-${n}`);
  x.setOwner({ ...x.getOwner(), wallet: `0x${'2'.repeat(40)}`, epoch: 'B1' });
  const connection = x.controller.connect('fresh-host-B');
  const pending = await connection.call(invocation('fresh-owner-B'), 'request_service_review', args);
  publicUnsigned(pending);
  expect(pending).toMatchObject({ state: 'prepared', review: 'pending' });
  expect(await x.store.storage.get(ownerKey, pending.purchaseId)).toBeNull();
  const keyB = JSON.stringify(['wallet', null, `0x${'2'.repeat(40)}`, 11142220]);
  expect(await x.store.storage.get(keyB, pending.purchaseId)).toMatchObject({ id: pending.purchaseId, payment: 'unpaid' });
  expect(x.requests).toHaveLength(1);
  expect(rowCounts(x.directory)).toEqual({ purchases: 1, intents: 1 });
});


async function nativeAdapter(reference) {
  const entry = new URL('../src/directCodexReference.js', import.meta.url);
  let module = {};
  if (await lstat(entry).then(() => true, () => false)) module = await import(entry.href);
  expect(module.createCodexReviewAdapter, 'The native data adapter is not implemented').toBeTypeOf('function');
  return module.createCodexReviewAdapter({ reference, connectionId: 'native-connection', threadId: 'native-thread' });
}
const nativeRequest = (id, callId, tool = 'request_service_review', changes = {}) => ({ id, method: 'item/tool/call',
  params: { threadId: 'native-thread', turnId: 'native-turn', callId, tool, arguments: args, ...changes } });
const nativeStatus = response => JSON.parse(response.result.contentItems[0].text);

// Would fail if a transport RPC identifier replaced the actual native invocation provenance.
it('routes a native tool request through the real controller and retains its exact RPC and human source', async () => {
  const x = await setup(), adapter = await nativeAdapter(x.controller);
  expect(adapter.dynamicTools.map(tool => tool.name).sort()).toEqual(['get_service_review', 'request_service_review']);
  adapter.startTurn('native-turn');
  const response = await adapter.handle(nativeRequest('rpc-17', 'actual-native-call'));
  expect(response).toMatchObject({ id: 'rpc-17', result: { success: true, contentItems: [{ type: 'inputText' }] } });
  const pending = nativeStatus(response); publicUnsigned(pending);
  // Completing the model turn cancels pending work, not the completed human-review capability.
  adapter.finishTurn('native-turn');
  const human = await x.controller.inspect(pending.reviewRef);
  expect(human.display.source).toEqual({ connectionId: 'native-connection', threadId: 'native-thread',
    turnId: 'native-turn', callId: 'actual-native-call' });
  await human.reject();
  adapter.startTurn('native-turn-get');
  const status = await adapter.handle(nativeRequest(18, 'native-get', 'get_service_review', { turnId: 'native-turn-get' }));
  expect(status.id).toBe(18); expect(status.result.success).toBe(true);
  publicUnsigned(nativeStatus(status), pending.purchaseId);
  expect(x.requests).toHaveLength(1);
  expect(rowCounts(x.directory)).toEqual({ purchases: 1, intents: 1 });
  adapter.close();
});

// Would fail if audit notifications, spoofed native IDs or replay could execute a second request.
it('refuses native provenance spoofing, authority injection, notifications and repeated or closed calls', async () => {
  const x = await setup(), adapter = await nativeAdapter(x.controller);
  adapter.startTurn('native-turn');
  for (const [field, value] of Object.entries({ threadId: 'another-thread', turnId: 'another-turn', namespace: 'spoofed' })) {
    const response = await adapter.handle(nativeRequest(`wrong-${field}`, `wrong-${field}`, 'request_service_review', { [field]: value }));
    expect(response.result.success).toBe(false);
    expect(nativeStatus(response)).toEqual({ error: 'connection_unavailable' });
  }
  const injection = await adapter.handle(nativeRequest('injection', 'injection', 'request_service_review', { arguments: { ...args, approval: true } }));
  expect(nativeStatus(injection)).toEqual({ error: 'invalid_input' });
  const forbidden = await adapter.handle(nativeRequest('pay', 'pay', 'pay_service'));
  expect(nativeStatus(forbidden)).toEqual({ error: 'forbidden_action' });
  expect(await adapter.handle({ method: 'item/completed', params: nativeRequest('notification', 'notification').params })).toBeNull();
  expect(x.requests).toHaveLength(0);
  expect(rowCounts(x.directory)).toEqual({ purchases: 0, intents: 0 });
  const request = nativeRequest('first-rpc', 'first-call');
  expect((await adapter.handle(request)).result.success).toBe(true);
  expect(nativeStatus(await adapter.handle(request))).toEqual({ error: 'invocation_conflict' });
  expect(nativeStatus(await adapter.handle(nativeRequest('new-rpc', 'first-call')))).toEqual({ error: 'invocation_conflict' });
  // A late completion from another turn must not retire this one; this turn's completion must.
  expect(adapter.finishTurn).toBeTypeOf('function');
  adapter.finishTurn('different-turn');
  expect((await adapter.handle(nativeRequest('still-active', 'still-active', 'get_service_review'))).result.success).toBe(true);
  adapter.finishTurn('native-turn');
  expect(nativeStatus(await adapter.handle(nativeRequest('completed-turn', 'completed-turn', 'get_service_review'))))
    .toEqual({ error: 'connection_unavailable' });
  adapter.close();
  expect(nativeStatus(await adapter.handle(nativeRequest('after-close', 'after-close')))).toEqual({ error: 'connection_unavailable' });
  expect(x.requests).toHaveLength(1);
  expect(rowCounts(x.directory)).toEqual({ purchases: 1, intents: 1 });
});

// Would fail if retired native turns could finish allocating or fetching after selection resumes.
it.each(['finish', 'replace'])('cancels pending native selection on turn %s before quote or durable allocation', async action => {
  /** @type {() => void} */
  let release = () => { throw new Error('Selection barrier not initialized'); };
  /** @type {() => void} */
  let enteredResolver = () => { throw new Error('Selection barrier not initialized'); };
  const waiting = new Promise(resolve => { release = () => resolve(undefined); });
  const entered = new Promise(resolve => { enteredResolver = () => resolve(undefined); });
  const x = await setup({ resolveSelection: async () => {
    enteredResolver();
    await waiting;
    return { status: 'candidate', serviceKey: 'extract', binding };
  } });
  const adapter = await nativeAdapter(x.controller);
  adapter.startTurn('native-turn');
  const pending = adapter.handle(nativeRequest(`retired-rpc-${action}`, `retired-call-${action}`));
  await entered;
  if (action === 'finish') adapter.finishTurn('native-turn');
  else adapter.startTurn('replacement-turn');
  release();
  expect((await pending).result.success).toBe(false);
  expect(x.requests).toHaveLength(0);
  expect(rowCounts(x.directory)).toEqual({ purchases: 0, intents: 0 });
  adapter.close();
});

// Would fail if the private human channel leaked review data, admitted cross-origin rejection or consumed twice.
it('serves a capability-fenced human review and consumes one concurrent rejection without changing the purchase', async () => {
  const entry = new URL('../src/directNodeReviewServer.js', import.meta.url);
  let module = {};
  if (await lstat(entry).then(() => true, () => false)) module = await import(entry.href);
  expect(module.openNodeRejectedPurchaseReview, 'The local human-review channel is not implemented').toBeTypeOf('function');
  const x = await setup(), connection = x.controller.connect('human-channel-host');
  const pending = await connection.call(invocation('human-channel-request'), 'request_service_review', args);
  const original = await x.store.storage.get(ownerKey, pending.purchaseId);
  /** @type {() => void} */
  let release = () => { throw new Error('Rejection barrier not initialized'); };
  /** @type {() => void} */
  let enteredReject = () => { throw new Error('Rejection barrier not initialized'); };
  const waiting = new Promise(resolve => { release = () => resolve(undefined); });
  const entered = new Promise(resolve => { enteredReject = () => resolve(undefined); });
  /** @type {() => void} */
  let releaseRead = () => {};
  /** @type {() => void} */
  let enteredRead = () => {};
  const readWaiting = new Promise(resolve => { releaseRead = () => resolve(undefined); });
  const readEntered = new Promise(resolve => { enteredRead = () => resolve(undefined); });
  let holdReject = false, holdRead = false;
  const reference = { async inspect(reviewRef) {
    if (holdRead) { holdRead = false; enteredRead(); await readWaiting; }
    const review = await x.controller.inspect(reviewRef);
    return { ...review, async reject() {
      const result = await review.reject();
      if (holdReject) { enteredReject(); await waiting; }
      return result;
    } };
  } };
  const http = new AbortController();
  const request = (url, options = {}) => fetch(url, { ...options,
    signal: AbortSignal.any([http.signal, AbortSignal.timeout(3000)]) });
  let browserUrl = '';
  /** @type {{close: () => unknown, outcome: Promise<unknown>} | undefined} */
  let server;
  /** @type {Promise<Response> | undefined} */
  let firstRequest;
  /** @type {Promise<Response> | undefined} */
  let pendingRead;
  try {
    server = await module.openNodeRejectedPurchaseReview({ reference, reviewRef: pending.reviewRef,
      showBrowser: url => { browserUrl = url; } });
    let outcomeSettled = false;
    const terminal = server.outcome.then(async value => { outcomeSettled = true; await server.close(); return value; });
    const url = new URL(browserUrl), capability = url.hash.slice(1);
    expect(url.protocol).toBe('http:'); expect(url.hostname).toBe('127.0.0.1');
    expect(capability).toMatch(/^[a-f0-9]{64}$/);
    url.hash = '';
    const origin = url.origin;
    const header = { 'x-aigora-review-capability': capability };
    const wrongCapability = `${capability[0] === '0' ? '1' : '0'}${capability.slice(1)}`;
    const shell = await request(`${origin}/`);
    expect(shell.status).toBe(200);
    const html = await shell.text();
    expect(html).not.toContain(input.url); expect(html).not.toContain(capability);
    /** @type {Record<string, string>[]} */
    const forbiddenReads = [{}, { 'x-aigora-review-capability': wrongCapability },
      { ...header, origin: 'https://foreign.example' }, { ...header, host: 'foreign.example', origin }];
    for (const headers of forbiddenReads) {
      // Native fetch can replace Host; node:http sends the hostile wire value unchanged.
      const response = headers.host ? await new Promise((resolve, reject) => {
        const req = httpRequest(`${origin}/review`, { headers,
          signal: AbortSignal.any([http.signal, AbortSignal.timeout(3000)]) }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
        });
        req.on('error', reject); req.end();
      }) : await request(`${origin}/review`, { headers });
      expect(response.status).toBe(403);
      const text = await response.text();
      expect(text).not.toContain(input.url); expect(text).not.toContain(capability);
    }
    const response = await request(`${origin}/review`, { headers: { ...header, origin } });
    expect(response.status).toBe(200);
    const review = await response.json();
    expect(review.actionId).toBeTypeOf('string');
    expect(review.display).toMatchObject({ input, payeeAssociation: 'unverified', terms: {
      amount: binding.amount, chainId: 11142220, asset: binding.asset, payTo: binding.payTo,
    }, source: { connectionId: 'human-channel-host', ...invocation('human-channel-request') } });
    const again = await request(`${origin}/review`, { headers: header });
    expect(again.status).toBe(200);
    expect((await again.json()).actionId).toBe(review.actionId);
    const rejectHeaders = { ...header, origin, 'content-type': 'application/json' };
    const body = JSON.stringify({ actionId: review.actionId });
    /** @type {Record<string, string>[]} */
    const forbiddenRejections = [{ ...header, 'content-type': 'application/json' },
      { ...rejectHeaders, origin: 'https://foreign.example' }, { origin, 'content-type': 'application/json' },
      { ...rejectHeaders, 'x-aigora-review-capability': wrongCapability }];
    for (const headers of forbiddenRejections) {
      expect((await request(`${origin}/reject`, { method: 'POST', headers, body })).status).toBe(403);
    }
    expect((await request(`${origin}/reject`, { method: 'POST', headers: rejectHeaders,
      body: JSON.stringify({ actionId: review.actionId, approval: true }) })).status).toBe(400);
    // A stale read must not settle the outcome owned by the concurrent rejection.
    holdRead = true;
    pendingRead = request(`${origin}/review`, { headers: header });
    await Promise.race([readEntered, pendingRead.then(() => { throw new Error('Read did not reach its barrier'); })]);
    holdReject = true;
    firstRequest = request(`${origin}/reject`, { method: 'POST', headers: rejectHeaders, body });
    await Promise.race([entered, firstRequest.then(() => { throw new Error('Rejection did not reach its barrier'); })]);
    expect((await request(`${origin}/reject`, { method: 'POST', headers: rejectHeaders, body })).status).toBe(410);
    releaseRead();
    const staleRead = await pendingRead;
    expect(staleRead.status).toBe(410); await staleRead.text();
    expect(outcomeSettled).toBe(false);
    release();
    const rejected = await firstRequest;
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toMatchObject({ review: 'rejected', purchaseId: pending.purchaseId });
    expect(await terminal).toMatchObject({ review: 'rejected', purchaseId: pending.purchaseId,
      payment: 'unpaid', hasAuthorization: false });
    const status = await connection.call(invocation('human-channel-get'), 'get_service_review', args);
    publicUnsigned(status, pending.purchaseId); expect(status.review).toBe('rejected');
    expect(await x.store.storage.get(ownerKey, pending.purchaseId)).toEqual(original);
    expect(original.payload).toBeUndefined(); expect(original.signature).toBeUndefined();
    expect(original.recoveryKey).toBeUndefined();
    expect(x.requests).toHaveLength(1);
    expect(rowCounts(x.directory)).toEqual({ purchases: 1, intents: 1 });
  } finally {
    release();
    releaseRead();
    http.abort();
    await server?.close();
    await firstRequest?.catch(() => {});
    await pendingRead?.catch(() => {});
  }
});
