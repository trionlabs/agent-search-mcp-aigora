import { describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { CELO_MAINNET_USDC, CELO_SEPOLIA_USDC } from '../src/x402.js';
import { payStandardX402, probeStandardX402 } from '../src/directNode.js';

const account = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const payTo = '0x3333333333333333333333333333333333333333';
const txHash = `0x${'ab'.repeat(32)}`;
const targetUrl = 'https://api.vendor.example/v1/search';

const b64Json = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

function v2ChallengeResponse(overrides = {}) {
  const challenge = {
    x402Version: 2,
    resource: { url: targetUrl, description: 'Vendor search', mimeType: 'application/json' },
    accepts: [{
      scheme: 'exact',
      network: 'eip155:42220',
      asset: CELO_MAINNET_USDC,
      payTo,
      amount: '25000',
      maxTimeoutSeconds: 90,
      extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
    }],
    ...overrides,
  };
  return Response.json({}, { status: 402, headers: { 'payment-required': b64Json(challenge) } });
}

function v1ChallengeResponse(overrides = {}) {
  const challenge = {
    x402Version: 1,
    accepts: [{
      scheme: 'exact',
      network: 'celo',
      asset: CELO_MAINNET_USDC,
      payTo,
      maxAmountRequired: '15000',
      maxTimeoutSeconds: 60,
      resource: targetUrl,
      description: 'Legacy v1 search',
      mimeType: 'application/json',
      extra: { name: 'USDC', version: '2' },
    }],
    ...overrides,
  };
  return Response.json(challenge, { status: 402 });
}

describe('standardX402Buyer (Provisional AD-410 Tier 2)', () => {
  it('probes and pays an x402 v2 Celo Mainnet endpoint and verifies PAYMENT-RESPONSE settlement', async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      if (!init.headers['payment-signature']) return v2ChallengeResponse();
      const decodedSig = JSON.parse(Buffer.from(init.headers['payment-signature'], 'base64').toString('utf8'));
      expect(decodedSig.x402Version).toBe(2);
      expect(decodedSig.payload.authorization.to.toLowerCase()).toBe(payTo);
      expect(decodedSig.payload.authorization.value).toBe('25000');
      const receipt = b64Json({
        success: true,
        transaction: txHash,
        network: 'eip155:42220',
        payer: account.address,
        amount: '25000',
        payTo,
      });
      return Response.json({ answer: 'ok' }, { status: 200, headers: { 'payment-response': receipt } });
    });

    const quote = await probeStandardX402({ url: targetUrl, body: { q: 'celo' }, chainId: 42220, fetchImpl });
    expect(quote).toMatchObject({
      protocolVersion: 2,
      network: 'eip155:42220',
      chainId: 42220,
      asset: CELO_MAINNET_USDC,
      payTo,
      amount: '25000',
      maxTimeoutSeconds: 90,
      resourceUrl: targetUrl,
      description: 'Vendor search',
    });

    const paid = await payStandardX402({ quote, body: { q: 'celo' }, signer: account, fetchImpl });
    expect(paid).toMatchObject({
      ok: true,
      httpStatus: 200,
      state: 'delivered',
      payment: 'settled',
      paymentTransactionHash: txHash,
      protocolVersion: 2,
      polls: 0,
    });
    expect(JSON.parse(paid.bodyText)).toEqual({ answer: 'ok' });
    expect(calls).toHaveLength(2);
  });

  it('probes and pays an x402 v1 Celo endpoint (celo / celo-sepolia, X-PAYMENT, X-PAYMENT-RESPONSE)', async () => {
    const fetchImpl = vi.fn(async (_url, init) => {
      if (!init.headers['x-payment']) {
        return v1ChallengeResponse({
          accepts: [{
            scheme: 'exact',
            network: 'celo-sepolia',
            asset: CELO_SEPOLIA_USDC,
            payTo,
            maxAmountRequired: '10000',
            maxTimeoutSeconds: 60,
            resource: targetUrl,
            description: 'Sepolia v1',
            mimeType: 'text/plain',
            extra: { name: 'USDC', version: '2' },
          }],
        });
      }
      const decoded = JSON.parse(Buffer.from(init.headers['x-payment'], 'base64').toString('utf8'));
      expect(decoded).toMatchObject({ x402Version: 1, scheme: 'exact', network: 'celo-sepolia' });
      expect(decoded.payload.authorization.value).toBe('10000');
      const receipt = b64Json({
        success: true,
        transaction: txHash,
        network: 'celo-sepolia',
        payer: account.address,
        amount: '10000',
      });
      return new Response('plain-v1-body', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'x-payment-response': receipt },
      });
    });

    const quote = await probeStandardX402({ url: targetUrl, method: 'GET', chainId: 11142220, fetchImpl });
    expect(quote).toMatchObject({
      protocolVersion: 1,
      network: 'eip155:11142220',
      v1Network: 'celo-sepolia',
      chainId: 11142220,
      asset: CELO_SEPOLIA_USDC,
      amount: '10000',
    });

    const paid = await payStandardX402({ quote, method: 'GET', signer: account, fetchImpl });
    expect(paid).toMatchObject({
      ok: true,
      httpStatus: 200,
      state: 'delivered',
      payment: 'settled',
      paymentTransactionHash: txHash,
      protocolVersion: 1,
      mimeType: 'text/plain',
      bodyText: 'plain-v1-body',
    });
  });

  it('rejects SSRF targets (http, localhost, private IPs, metadata, non-443 ports, private DNS, and 3xx redirects)', async () => {
    const fetchImpl = vi.fn(async () => v2ChallengeResponse());
    for (const bad of [
      'http://api.vendor.example/v1',
      'https://localhost/v1',
      'https://127.0.0.1/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://metadata.google.internal/v1',
      'https://printer.local/v1',
      'https://api.vendor.example:8443/v1',
      'https://user:pass@api.vendor.example/v1',
    ]) {
      await expect(probeStandardX402({ url: bad, fetchImpl }), bad).rejects.toMatchObject({ code: 'unsafe_target' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    // Private DNS resolution is blocked before fetchImpl is called.
    await expect(probeStandardX402({
      url: targetUrl,
      dnsLookup: async () => [{ address: '10.0.0.5', family: 4 }],
      fetchImpl,
    })).rejects.toMatchObject({ code: 'unsafe_target' });
    expect(fetchImpl).not.toHaveBeenCalled();

    // 3xx redirect fails closed.
    await expect(probeStandardX402({
      url: targetUrl,
      fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://other.example/x' } }),
    })).rejects.toMatchObject({ code: 'unsafe_redirect' });
  });

  it('rejects non-Celo networks, ambiguous requirements, zero amounts, payment_not_required, and self-purchase', async () => {
    await expect(probeStandardX402({
      url: targetUrl,
      fetchImpl: async () => Response.json({ free: true }, { status: 200 }),
    })).rejects.toMatchObject({ code: 'payment_not_required' });

    await expect(probeStandardX402({
      url: targetUrl,
      fetchImpl: async () => v2ChallengeResponse({
        accepts: [{
          scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          payTo, amount: '10000', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
        }],
      }),
    })).rejects.toMatchObject({ code: 'unsupported_network' });

    await expect(probeStandardX402({
      url: targetUrl,
      fetchImpl: async () => v2ChallengeResponse({
        accepts: [
          { scheme: 'exact', network: 'eip155:42220', asset: CELO_MAINNET_USDC, payTo, amount: '10000', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' } },
          { scheme: 'exact', network: 'eip155:42220', asset: CELO_MAINNET_USDC, payTo, amount: '20000', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' } },
        ],
      }),
    })).rejects.toMatchObject({ code: 'ambiguous_payment_requirement' });

    await expect(probeStandardX402({
      url: targetUrl,
      fetchImpl: async () => v2ChallengeResponse({
        accepts: [{ scheme: 'exact', network: 'eip155:42220', asset: CELO_MAINNET_USDC, payTo, amount: '0', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' } }],
      }),
    })).rejects.toMatchObject({ code: 'unsupported_network' });

    const selfQuote = await probeStandardX402({
      url: targetUrl,
      fetchImpl: async () => v2ChallengeResponse({
        accepts: [{ scheme: 'exact', network: 'eip155:42220', asset: CELO_MAINNET_USDC, payTo: account.address, amount: '10000', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' } }],
      }),
    });
    await expect(payStandardX402({ quote: selfQuote, signer: account, fetchImpl: vi.fn() }))
      .rejects.toMatchObject({ code: 'self_purchase' });
  });

  it('polls HTTP 202 Accepted same-origin HTTPS Location with bounded Retry-After and rejects cross-origin Location', async () => {
    const sleepCalls = [];
    const sleepImpl = vi.fn(async (ms) => { sleepCalls.push(ms); });
    const quote = await probeStandardX402({ url: targetUrl, fetchImpl: async () => v2ChallengeResponse() });

    let step = 0;
    const fetchImpl = vi.fn(async (url, init) => {
      step += 1;
      if (step === 1) {
        expect(init.method).toBe('POST');
        return new Response('', {
          status: 202,
          headers: {
            location: '/v1/jobs/job-42',
            'retry-after': '99',
            'payment-response': b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: account.address, amount: '25000' }),
          },
        });
      }
      expect(url).toBe('https://api.vendor.example/v1/jobs/job-42');
      expect(init.method).toBe('GET');
      if (step === 2) {
        return new Response('', { status: 202, headers: { location: '/v1/jobs/job-42', 'retry-after': '1' } });
      }
      return Response.json({ done: true }, { status: 200 });
    });

    const paid = await payStandardX402({ quote, signer: account, fetchImpl, sleepImpl });
    expect(paid).toMatchObject({
      ok: true,
      httpStatus: 200,
      state: 'delivered',
      payment: 'settled',
      paymentTransactionHash: txHash,
      polls: 2,
    });
    expect(sleepCalls).toEqual([15_000, 1_000]);

    // Cross-origin Location fails closed.
    await expect(payStandardX402({
      quote,
      signer: account,
      sleepImpl,
      fetchImpl: async () => new Response('', { status: 202, headers: { location: 'https://evil.example/steal' } }),
    })).rejects.toMatchObject({ code: 'unsafe_redirect' });

    // Exceeding maxPolls returns paid_pending cleanly without looping infinitely.
    let pollCount = 0;
    const pending = await payStandardX402({
      quote,
      signer: account,
      maxPolls: 2,
      sleepImpl,
      fetchImpl: async () => {
        pollCount += 1;
        return new Response('still working', { status: 202, headers: { location: '/v1/jobs/slow', 'retry-after': '1' } });
      },
    });
    expect(pending).toMatchObject({ ok: false, httpStatus: 202, state: 'paid_pending', polls: 2 });
    expect(pollCount).toBe(3);
  });

  it('truncates oversized paid bodies cleanly and does not mark receipt settled when payTo mismatches', async () => {
    const quote = await probeStandardX402({ url: targetUrl, fetchImpl: async () => v2ChallengeResponse() });
    const big = 'A'.repeat(300 * 1024);
    const badReceipt = b64Json({
      success: true,
      transaction: txHash,
      network: 'eip155:42220',
      payer: account.address,
      amount: '25000',
      payTo: '0x9999999999999999999999999999999999999999',
    });
    const paid = await payStandardX402({
      quote,
      signer: account,
      fetchImpl: async () => new Response(big, { status: 200, headers: { 'payment-response': badReceipt } }),
    });
    expect(paid.ok).toBe(true);
    expect(paid.truncatedBody).toBe(true);
    expect(Buffer.byteLength(paid.bodyText, 'utf8')).toBe(256 * 1024);
    expect(paid.payment).toBe('unknown');
    expect(paid.paymentTransactionHash).toBeNull();
  });

  it('Stage 3 Round 2: sends paid request to probed requestUrl (preserving query params for v1 & v2), requires explicit extra.name/version on v2, resolves relative HTTP 202 Locations iteratively, and preserves settlement receipt on poll error', async () => {
    // 1. Item 11: v2 rejects missing extra.name or extra.version at probe time (v1 still defaults).
    await expect(probeStandardX402({
      url: targetUrl,
      fetchImpl: async () => v2ChallengeResponse({
        accepts: [{
          scheme: 'exact', network: 'eip155:42220', asset: CELO_MAINNET_USDC,
          payTo, amount: '10000', maxTimeoutSeconds: 60, extra: { assetTransferMethod: 'eip3009' },
        }],
      }),
    })).rejects.toMatchObject({ code: 'unsupported_network' });

    // 2. Item 5 (v2): query string on probed URL is preserved in requestUrl and sent on paid request even when challenge.resource.url is canonical.
    const queriedUrl = `${targetUrl}?q=celo&limit=5`;
    const seenV2Urls = [];
    const fetchV2 = vi.fn(async (url, init) => {
      seenV2Urls.push(url);
      if (!init.headers['payment-signature']) return v2ChallengeResponse(); // resource.url has NO query string
      return Response.json({ ok: true }, { status: 200 });
    });
    const q2 = await probeStandardX402({ url: queriedUrl, method: 'GET', fetchImpl: fetchV2 });
    expect(q2.requestUrl).toBe(queriedUrl);
    expect(q2.resourceUrl).toBe(targetUrl);
    await payStandardX402({ quote: q2, method: 'GET', signer: account, fetchImpl: fetchV2 });
    expect(seenV2Urls).toEqual([queriedUrl, queriedUrl]);

    // 3. Item 5 (v1): query string preserved for v1 as well.
    const seenV1Urls = [];
    const fetchV1 = vi.fn(async (url, init) => {
      seenV1Urls.push(url);
      if (!init.headers['x-payment']) return v1ChallengeResponse(); // entry.resource has NO query string
      return Response.json({ ok: true }, { status: 200 });
    });
    const q1 = await probeStandardX402({ url: queriedUrl, method: 'GET', fetchImpl: fetchV1 });
    expect(q1.requestUrl).toBe(queriedUrl);
    expect(q1.resourceUrl).toBe(targetUrl);
    await payStandardX402({ quote: q1, method: 'GET', signer: account, fetchImpl: fetchV1 });
    expect(seenV1Urls).toEqual([queriedUrl, queriedUrl]);

    // 4. Item 10: HTTP 202 relative Location resolves against currentUrl (step-by-step), and poll errors preserve settlement receipt!
    const pollUrls = [];
    let pollStep = 0;
    const receiptHdr = b64Json({ success: true, transaction: txHash, network: 'eip155:42220', payer: account.address, amount: '25000' });
    const paidRelative = await payStandardX402({
      quote: await probeStandardX402({ url: targetUrl, fetchImpl: async () => v2ChallengeResponse() }),
      signer: account,
      sleepImpl: async () => {},
      fetchImpl: async (url) => {
        pollUrls.push(url);
        pollStep += 1;
        if (pollStep === 1) return new Response('', { status: 202, headers: { location: '/v1/jobs/j1/status', 'retry-after': '1', 'payment-response': receiptHdr } });
        if (pollStep === 2) return new Response('', { status: 202, headers: { location: 'result', 'retry-after': '1' } }); // relative to /v1/jobs/j1/status -> /v1/jobs/j1/result
        return Response.json({ done: true }, { status: 200 });
      },
    });
    expect(paidRelative.ok).toBe(true);
    expect(pollUrls).toEqual([
      targetUrl,
      'https://api.vendor.example/v1/jobs/j1/status',
      'https://api.vendor.example/v1/jobs/j1/result',
    ]);

    // Poll error after 202 with settled PAYMENT-RESPONSE preserves payment & paymentTransactionHash on thrown error.
    let errStep = 0;
    const pollErr = await payStandardX402({
      quote: await probeStandardX402({ url: targetUrl, fetchImpl: async () => v2ChallengeResponse() }),
      signer: account,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        errStep += 1;
        if (errStep === 1) return new Response('', { status: 202, headers: { location: '/v1/jobs/drop', 'retry-after': '1', 'payment-response': receiptHdr } });
        throw new Error('network_drop');
      },
    }).catch(e => e);
    expect(pollErr).toMatchObject({ code: 'challenge_transport_failed', payment: 'settled', paymentTransactionHash: txHash });
  });
});
