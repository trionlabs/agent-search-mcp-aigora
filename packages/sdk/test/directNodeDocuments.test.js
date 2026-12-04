import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import https from 'node:https';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { lstat } from 'node:fs/promises';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { gzipSync } from 'node:zlib';

const implementationURL = new URL('../src/directNodeDocuments.js', import.meta.url);
const rawCID = 'bafkreifjjcie6lypi6ny7amxnfftagclbuxndqonfipmb64f2km2devei4';
const dagCID = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m';
const publicAnswers = [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
// This boundary is always called with {all:true}; preserve that actual overload.
const answerAll = (answers) => /** @type {typeof dns.lookup} */ (async () => answers);
let requests;
let responseOptions;

async function factory(options = {}) {
  const exists = await lstat(implementationURL).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error; });
  const module = exists ? await import(implementationURL.href) : { createNodeDirectDocumentReader: undefined };
  expect(module.createNodeDirectDocumentReader, 'Guarded Node selected-document reader is not implemented').toBeTypeOf('function');
  return module.createNodeDirectDocumentReader(options);
}

beforeEach(() => {
  requests = [];
  responseOptions = { status: 200, contentType: 'application/json', body: Buffer.from('{}') };
  vi.spyOn(dns, 'lookup').mockImplementation(answerAll(publicAnswers));
  // The outbound Node boundary is replaced; no test opens DNS/TLS sockets. The
  // reader's actual URL/DNS/pinning/timer/stream/hash logic remains untouched.
  vi.spyOn(https, 'request').mockImplementation((url, options, callback) => {
    const selectedResponse = { ...responseOptions, ...responseOptions.sequence?.shift() };
    const response = new IncomingMessage(new Socket()); // Unconnected, no DNS/TLS.
    response.statusCode = selectedResponse.status;
    response.headers = { 'content-type': selectedResponse.contentType, ...selectedResponse.headers };
    const emitter = new EventEmitter();
    let fixtureTimer;
    const request = Object.assign(emitter, {
      destroyed: false,
      end() {
        const respond = () => {
          if (this.destroyed) return;
          callback(response);
          if (!selectedResponse.hang) {
            for (const chunk of selectedResponse.chunks ?? [selectedResponse.body]) response.push(chunk);
            response.complete = true;
            response.push(null);
          }
        };
        if (selectedResponse.delay) fixtureTimer = setTimeout(respond, selectedResponse.delay);
        else queueMicrotask(respond);
        return this;
      },
      destroy(error) {
        clearTimeout(fixtureTimer);
        this.destroyed = true;
        response.destroy(error);
        if (error) queueMicrotask(() => emitter.emit('error', error));
        return this;
      },
    });
    requests.push({ url: String(url), options, request, response });
    return /** @type {ReturnType<typeof https.request>} */ (request);
  });
});
afterEach(() => {
  for (const request of requests) { request.response.destroy(); request.options.agent?.destroy(); }
  vi.restoreAllMocks(); vi.useRealTimers();
});

describe('Node guarded selected-document reader', () => {
  it('reads inline registered JSON without DNS or HTTP and hashes its exact UTF-8', async () => {
    const read = await factory();
    expect(await read({ uri: 'data:application/json,%7B%7D', kind: 'metadata' })).toEqual({
      text: '{}', fetchedAt: expect.any(Number), integrity: 'inline',
      contentHash: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
    });
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it('supports current base64 and bounded gzip data metadata without widening its media type', async () => {
    const read = await factory();
    expect((await read({ uri: 'data:application/json;base64,e30=', kind: 'metadata' })).text).toBe('{}');
    const compressed = gzipSync(Buffer.from('{}')).toString('base64');
    expect((await read({ uri: `data:application/json;enc=gzip;base64,${compressed}`, kind: 'metadata' })).text).toBe('{}');
    await expect(read({ uri: 'data:text/html,e30=', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_invalid_data' });
    const bomb = gzipSync(Buffer.alloc(32769, 'a')).toString('base64');
    await expect(read({ uri: `data:application/json;enc=gzip;base64,${bomb}`, kind: 'metadata' })).rejects.toMatchObject({ code: 'document_too_large' });
    expect(requests).toHaveLength(0);
  });

  it('caps metadata by UTF-8 bytes rather than character count', async () => {
    const read = await factory();
    const body = Buffer.from('€'.repeat(11000)).toString('base64');
    await expect(read({ uri: `data:application/json;base64,${body}`, kind: 'metadata' })).rejects.toMatchObject({ code: 'document_too_large' });
  });

  it('rejects unsafe URL forms before any DNS or connection', async () => {
    const read = await factory();
    for (const uri of ['http://public.example/a', 'https://user:secret@public.example/a', 'https://public.example:8443/a', 'https://127.0.0.1/a', 'https://2130706433/a', 'https://169.254.169.254/a', 'https://[::ffff:7f00:1]/a', 'https://[64:ff9b::a9fe:a9fe]/a', 'https://[2001:db8::1]/a', 'https://metadata.google.internal/a', 'https://host.local/a']) {
      await expect(read({ uri, kind: 'metadata' })).rejects.toMatchObject({ code: 'document_unsafe_target' });
    }
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it('refuses oversized network request targets before DNS or headers are sent', async () => {
    const read = await factory();
    await expect(read({ uri: `https://public.example/${'a'.repeat(8192)}`, kind: 'metadata' })).rejects.toMatchObject({ code: 'document_too_large' });
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it('rejects the entire DNS target if any answer is private, reserved or malformed', async () => {
    const read = await factory();
    for (const answers of [[], [{ address: '8.8.8.8', family: 4 }, { address: '169.254.169.254', family: 4 }], [{ address: '2606:4700:4700::1111', family: 6 }, { address: 'fd00::1', family: 6 }], [{ address: '8.8.8.8', family: 6 }]]) {
      vi.mocked(dns.lookup).mockImplementationOnce(answerAll(answers));
      await expect(read({ uri: 'https://public.example/agent.json', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_unsafe_target' });
    }
    expect(requests).toHaveLength(0);
  });

  it('pins one vetted answer set at connection time and keeps TLS/default headers read-only', async () => {
    const read = await factory();
    const value = await read({ uri: 'https://public.example/agent.json', kind: 'metadata' });
    expect(value.integrity).toBe('https');
    expect(value.text).toBe('{}');
    expect(requests).toHaveLength(1);
    const { options } = requests[0];
    expect(options.method).toBe('GET');
    expect(options.rejectUnauthorized).toBe(true);
    for (const header of Object.keys(options.headers)) expect(['authorization', 'cookie', 'payment-signature', 'x-payment'].includes(header.toLowerCase())).toBe(false);
    const pinned = options.lookup ?? options.agent.options.lookup;
    expect(typeof pinned).toBe('function');
    const answers = await new Promise((resolve) => pinned('public.example', { all: true }, (error, addresses) => resolve({ error, addresses })));
    expect(answers).toEqual({ error: null, addresses: publicAnswers });
    const refused = await new Promise((resolve) => pinned('metadata.google.internal', { all: true }, (error) => resolve(error)));
    expect(refused).toMatchObject({ code: 'EHOSTUNREACH' });
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it('requires the descriptor origin binding before transport', async () => {
    const read = await factory();
    await expect(read({ uri: 'https://seller.example/openapi.json', kind: 'descriptor' })).rejects.toMatchObject({ code: 'document_origin_mismatch' });
    await expect(read({ uri: 'https://other.example/openapi.json', kind: 'descriptor', expectedOrigin: 'https://seller.example' })).rejects.toMatchObject({ code: 'document_origin_mismatch' });
    expect(requests).toHaveLength(0);
    expect((await read({ uri: 'https://seller.example/openapi.json', kind: 'descriptor', expectedOrigin: 'https://seller.example' })).integrity).toBe('https');
  });

  it('never follows redirects or performs a payment for a 402 document response', async () => {
    const read = await factory();
    for (const status of [301, 302, 307, 402, 401, 500]) {
      responseOptions.status = status;
      responseOptions.headers = { location: 'https://169.254.169.254/secret' };
      const before = requests.length;
      await expect(read({ uri: 'https://public.example/agent.json', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_unavailable' });
      expect(requests).toHaveLength(before + 1);
      expect(requests.at(-1).response.destroyed).toBe(true);
    }
  });

  it('enforces actual streamed bytes even when Content-Length lies', async () => {
    const read = await factory();
    responseOptions.headers = { 'content-length': '2' };
    responseOptions.chunks = [Buffer.alloc(16000, 'a'), Buffer.alloc(17000, 'b')];
    await expect(read({ uri: 'https://public.example/agent.json', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_too_large' });
    expect(requests[0].response.destroyed).toBe(true);
    responseOptions.chunks = [Buffer.alloc(256 * 1024 + 1, 'a')];
    await expect(read({ uri: 'https://seller.example/openapi.json', kind: 'descriptor', expectedOrigin: 'https://seller.example' })).rejects.toMatchObject({ code: 'document_too_large' });
  });

  it('rejects unsupported encodings, non-JSON media and invalid UTF-8', async () => {
    const read = await factory();
    responseOptions.contentType = 'text/html';
    await expect(read({ uri: 'https://public.example/a', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_invalid_data' });
    responseOptions.contentType = 'application/json';
    responseOptions.headers = { 'content-encoding': 'gzip' };
    await expect(read({ uri: 'https://public.example/a', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_invalid_data' });
    responseOptions.headers = {};
    responseOptions.body = Buffer.from([0xc3, 0x28]);
    await expect(read({ uri: 'https://public.example/a', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_invalid_data' });
  });

  it('verifies known raw and canonical single-block UnixFS CIDs before returning text', async () => {
    const read = await factory({ gateways: ['https://gateway.example/ipfs/'] });
    responseOptions.contentType = 'application/vnd.ipld.raw';
    responseOptions.body = Buffer.from('hello world\n');
    expect((await read({ uri: `ipfs://${rawCID}`, kind: 'metadata' })).integrity).toBe('cid-verified');
    expect(requests[0].url).toBe(`https://gateway.example/ipfs/${rawCID}?format=raw`);
    responseOptions.body = Buffer.from('0a260802122048656c6c6f2066726f6d2049504653204761746577617920436865636b65720a1820', 'hex');
    expect((await read({ uri: `ipfs://${dagCID}`, kind: 'metadata' })).text).toBe('Hello from IPFS Gateway Checker\n');
  });

  it('refuses CID mismatch, unsupported paths and unknown DAG shapes without unverified fallback', async () => {
    const read = await factory({ gateways: ['https://gateway.example/ipfs/'] });
    responseOptions.contentType = 'application/vnd.ipld.raw';
    responseOptions.body = Buffer.from('tampered');
    await expect(read({ uri: `ipfs://${rawCID}`, kind: 'metadata' })).rejects.toMatchObject({ code: 'document_integrity_mismatch' });
    expect(requests).toHaveLength(1);
    await expect(read({ uri: `ipfs://${rawCID}/agent.json`, kind: 'metadata' })).rejects.toMatchObject({ code: 'document_unsupported_ipfs' });
    expect(requests).toHaveLength(1);
    responseOptions.body = Buffer.from([10, 2, 8, 1]); // Hash-valid UnixFS Directory.
    await expect(read({ uri: 'ipfs://bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_unsupported_ipfs' });
    expect(requests).toHaveLength(2);
    expect(requests.every(({ url }) => url.endsWith('?format=raw'))).toBe(true);
  });

  it('uses one eight-second deadline through DNS and ignores a late answer', async () => {
    const read = await factory();
    vi.useFakeTimers();
    /** @type {(addresses:import('node:dns').LookupAddress[])=>void} */
    let answer = (_addresses) => { throw new Error('DNS fixture did not start'); };
    vi.mocked(dns.lookup).mockImplementation(/** @type {typeof dns.lookup} */ (() => new Promise((resolve) => { answer = resolve; })));
    const pending = expect(read({ uri: 'https://public.example/a', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_timeout' });
    await vi.advanceTimersByTimeAsync(8001);
    await pending;
    answer(publicAnswers);
    await Promise.resolve();
    expect(requests).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the absolute deadline active during a hanging response body', async () => {
    const read = await factory();
    vi.useFakeTimers();
    responseOptions.hang = true;
    const pending = expect(read({ uri: 'https://public.example/a', kind: 'metadata' })).rejects.toMatchObject({ code: 'document_timeout' });
    await vi.advanceTimersByTimeAsync(8001);
    await pending;
    expect(requests).toHaveLength(1);
    expect(requests[0].response.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares the original eight-second deadline across sequential gateway fallback', async () => {
    const read = await factory();
    vi.useFakeTimers();
    responseOptions.contentType = 'application/vnd.ipld.raw';
    responseOptions.sequence = [{ status: 503, delay: 5000 }, { hang: true }];
    const pending = expect(read({ uri: `ipfs://${rawCID}`, kind: 'metadata' })).rejects.toMatchObject({ code: 'document_timeout' });
    await vi.advanceTimersByTimeAsync(8001);
    await pending;
    expect(requests).toHaveLength(2);
    expect(requests.every(({ response }) => response.destroyed)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honors the caller cancellation signal without opening a connection', async () => {
    const read = await factory();
    const controller = new AbortController();
    controller.abort();
    await expect(read({ uri: 'https://public.example/a', kind: 'metadata' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'document_timeout' });
    expect(requests).toHaveLength(0);
  });
});
