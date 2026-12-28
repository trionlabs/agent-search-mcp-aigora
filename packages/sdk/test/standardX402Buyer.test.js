import { describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { CELO_MAINNET_USDC, CELO_SEPOLIA_USDC } from '../src/x402.js';
import { payStandardX402, probeStandardX402, selectStandardX402QuoteAsset, verifiedUptoUnused } from '../src/directNode.js';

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
  it('only accepts variable settlement by opt-in and treats a partial receipt as unverified', async () => {
    const entry = {
      scheme:'upto', network:'eip155:42220', asset:CELO_MAINNET_USDC, payTo,
      amount:'25000', maxTimeoutSeconds:90,
      extra:{ facilitatorAddress:'0x0d74d5cefd2e7f24e623330ebe3d8d4cb45ffb48', assetTransferMethod:'permit2' },
    };
    const probe = (accepts, allowUpto = false) => probeStandardX402({
      url:targetUrl, allowUpto, fetchImpl:async () => v2ChallengeResponse({ accepts }),
    });
    await expect(probe([entry])).rejects.toMatchObject({code:'unsupported_network'});
    await expect(probe([entry,entry],true)).rejects.toMatchObject({code:'ambiguous_payment_requirement'});
    await expect(probe([{...entry,extra:{...entry.extra,facilitatorAddress:payTo}}],true))
      .rejects.toMatchObject({code:'upto_unsupported'});
    const quote = await probe([entry],true);
    const fetchImpl = vi.fn(async () => Response.json({}, {headers:{'payment-response':b64Json({
      success:true, network:entry.network, transaction:txHash, payer:account.address, amount:'12000', payTo,
    })}}));
    const signer = {address:account.address, signTypedData:vi.fn(account.signTypedData)};
    await expect(payStandardX402({quote,signer,fetchImpl})).rejects.toMatchObject({code:'upto_unsupported'});
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await payStandardX402({quote,signer,fetchImpl,allowUpto:true}))
      .toMatchObject({payment:'seller_reported',paymentTransactionHash:txHash});
  });

  it('preserves a single valid exact option alongside upto while still rejecting same-scheme ambiguity', async () => {
    const exactEntry = {
      scheme: 'exact', network: 'eip155:42220', asset: CELO_MAINNET_USDC, payTo,
      amount: '10000', maxTimeoutSeconds: 90,
      extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
    };
    const uptoEntry = {
      scheme: 'upto', network: 'eip155:42220', asset: CELO_MAINNET_USDC, payTo,
      amount: '50000', maxTimeoutSeconds: 90,
      extra: { facilitatorAddress: '0x0d74d5cefd2e7f24e623330ebe3d8d4cb45ffb48', assetTransferMethod: 'permit2' },
    };
    const probe = (accepts) => probeStandardX402({
      url: targetUrl, allowUpto: true, fetchImpl: async () => v2ChallengeResponse({ accepts }),
    });
    const chosen = await probe([uptoEntry, exactEntry]);
    expect(chosen.requirement.scheme).toBe('exact');
    expect(chosen.amount).toBe('10000');
    await expect(probe([exactEntry, { ...exactEntry, amount: '12000' }, uptoEntry]))
      .rejects.toMatchObject({ code: 'ambiguous_payment_requirement' });
    await expect(probe([uptoEntry, { ...uptoEntry, amount: '60000' }]))
      .rejects.toMatchObject({ code: 'ambiguous_payment_requirement' });
  });

  it('verifiedUptoUnused proves zero charge only on finalized Celo block past deadline with unset Permit2 nonce bit', async () => {
    const pending = { wallet: account.address, nonce: String((7n << 8n) + 5n), deadline: '1000' };
    const calls = [];
    const makeRpc = ({ chainId = 42220, number = 500n, timestamp = 1001n, bitmap = 0n } = {}) => ({
      getChainId: async () => chainId,
      getBlock: async () => ({ number, timestamp }),
      readContract: async (req) => { calls.push(req); return bitmap; },
    });
    expect(await verifiedUptoUnused(makeRpc(), pending)).toBe(true);
    expect(calls[0]).toMatchObject({ functionName: 'nonceBitmap', args: [account.address, 7n], blockNumber: 500n });
    // Exact deadline second is still spendable on Permit2 (block.timestamp <= deadline).
    expect(await verifiedUptoUnused(makeRpc({ timestamp: 1000n }), pending)).toBe(false);
    // Consumed bit proves nonce was used.
    expect(await verifiedUptoUnused(makeRpc({ bitmap: 1n << 5n }), pending)).toBe(false);
    // Unrelated bit in the same word still proves our nonce bit is unset.
    expect(await verifiedUptoUnused(makeRpc({ bitmap: 1n << 4n }), pending)).toBe(true);
    // Wrong chain fails closed.
    expect(await verifiedUptoUnused(makeRpc({ chainId: 1 }), pending)).toBe(false);
  });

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

    // 5. Async 202 polling preserves an unverified upto settlement_pending txHash first seen on a poll response
    // (both on final 200 delivery and on a subsequent poll transport failure), keeping payment='unknown'.
    const uptoQuote = await probeStandardX402({
      url: targetUrl,
      allowUpto: true,
      fetchImpl: async () => v2ChallengeResponse({
        accepts: [{
          scheme: 'upto',
          network: 'eip155:42220',
          asset: CELO_MAINNET_USDC,
          payTo,
          amount: '50000',
          maxTimeoutSeconds: 60,
          extra: { facilitatorAddress: '0x0d74d5cefd2e7f24e623330ebe3d8d4cb45ffb48' },
        }],
      }),
    });
    const pendingUptoHdr = b64Json({
      success: false,
      errorReason: 'settlement_pending',
      transaction: txHash,
      network: 'eip155:42220',
      payer: account.address,
    });
    let uptoStep = 0;
    const polledPending = await payStandardX402({
      quote: uptoQuote,
      allowUpto: true,
      signer: account,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        uptoStep += 1;
        if (uptoStep === 1) return new Response('', { status: 202, headers: { location: '/v1/jobs/u1', 'retry-after': '1' } });
        return Response.json({ done: true }, { status: 200, headers: { 'payment-response': pendingUptoHdr } });
      },
    });
    expect(polledPending.ok).toBe(true);
    expect(polledPending.payment).toBe('unknown');
    expect(polledPending.paymentTransactionHash).toBe(txHash);

    let uptoErrStep = 0;
    const polledPendingErr = await payStandardX402({
      quote: uptoQuote,
      allowUpto: true,
      signer: account,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        uptoErrStep += 1;
        if (uptoErrStep === 1) return new Response('', { status: 202, headers: { location: '/v1/jobs/u2', 'retry-after': '1' } });
        if (uptoErrStep === 2) return new Response('', { status: 202, headers: { location: '/v1/jobs/u2/done', 'retry-after': '1', 'payment-response': pendingUptoHdr } });
        throw new Error('network_drop');
      },
    }).catch(e => e);
    expect(polledPendingErr).toMatchObject({
      code: 'challenge_transport_failed',
      payment: 'unknown',
      paymentTransactionHash: txHash,
    });

    // 5b. When a later HTTP 202 poll reports a replacement pending txHash (e.g. gas bump / rebroadcast),
    // update paymentTransactionHash to the newest unverified hint while keeping payment='unknown'.
    const replacedTxHash = `0x${'cd'.repeat(32)}`;
    const replacedPendingHdr = b64Json({
      success: false,
      errorReason: 'settlement_pending',
      transaction: replacedTxHash,
      network: 'eip155:42220',
      payer: account.address,
    });
    let replaceStep = 0;
    const polledReplaced = await payStandardX402({
      quote: uptoQuote,
      allowUpto: true,
      signer: account,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        replaceStep += 1;
        if (replaceStep === 1) return new Response('', { status: 202, headers: { location: '/v1/jobs/u3', 'retry-after': '1', 'payment-response': pendingUptoHdr } });
        return Response.json({ done: true }, { status: 200, headers: { 'payment-response': replacedPendingHdr } });
      },
    });
    expect(polledReplaced.ok).toBe(true);
    expect(polledReplaced.payment).toBe('unknown');
    expect(polledReplaced.paymentTransactionHash).toBe(replacedTxHash);

    // 5c. Even after an earlier upto seller-reported success (settled=true, payment='seller_reported'),
    // a later HTTP 202 poll reporting a replacement txHash still updates paymentTransactionHash
    // (and a final 200 without a transaction hash preserves the latest observed hash).
    const firstReportedHdr = b64Json({
      success: true,
      transaction: txHash,
      network: 'eip155:42220',
      payer: account.address,
      amount: '12000',
    });
    const secondReportedHdr = b64Json({
      success: true,
      transaction: replacedTxHash,
      network: 'eip155:42220',
      payer: account.address,
      amount: '12000',
    });
    const noHashReportedHdr = b64Json({
      success: true,
      network: 'eip155:42220',
      payer: account.address,
      amount: '12000',
    });
    let uptoRepStep = 0;
    const polledSuccessReplaced = await payStandardX402({
      quote: uptoQuote,
      allowUpto: true,
      signer: account,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        uptoRepStep += 1;
        if (uptoRepStep === 1) return new Response('', { status: 202, headers: { location: '/v1/jobs/u4/s1', 'retry-after': '1', 'payment-response': firstReportedHdr } });
        if (uptoRepStep === 2) return new Response('', { status: 202, headers: { location: '/v1/jobs/u4/s2', 'retry-after': '1', 'payment-response': secondReportedHdr } });
        return Response.json({ done: true }, { status: 200, headers: { 'payment-response': noHashReportedHdr } });
      },
    });
    expect(polledSuccessReplaced.ok).toBe(true);
    expect(polledSuccessReplaced.payment).toBe('seller_reported');
    expect(polledSuccessReplaced.paymentTransactionHash).toBe(replacedTxHash);

    // 6. Successful upto receipt omitting optional `payer` (permitted by @x402/core) preserves
    // txHash as an unverified hint (payment='unknown') while payTo mismatches still drop it.
    const omittedPayerHdr = b64Json({
      success: true,
      transaction: txHash,
      network: 'eip155:42220',
      amount: '12000',
    });
    const uptoNoPayer = await payStandardX402({
      quote: uptoQuote,
      allowUpto: true,
      signer: account,
      fetchImpl: async () => Response.json({ done: true }, { status: 200, headers: { 'payment-response': omittedPayerHdr } }),
    });
    expect(uptoNoPayer.ok).toBe(true);
    expect(uptoNoPayer.payment).toBe('unknown');
    expect(uptoNoPayer.paymentTransactionHash).toBe(txHash);

    const wrongPayToNoPayerHdr = b64Json({
      success: true,
      transaction: txHash,
      network: 'eip155:42220',
      payTo: '0x0000000000000000000000000000000000000001',
    });
    const uptoWrongPayTo = await payStandardX402({
      quote: uptoQuote,
      allowUpto: true,
      signer: account,
      fetchImpl: async () => Response.json({ done: true }, { status: 200, headers: { 'payment-response': wrongPayToNoPayerHdr } }),
    });
    expect(uptoWrongPayTo.payment).toBe('unknown');
    expect(uptoWrongPayTo.paymentTransactionHash).toBeNull();
  });

  it('probes and pays Celo Mainnet USDC/USDT/USAT offers with exact EIP-712 Tether domains and balance auto-fallback', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const USAT = '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771';
    const USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
    const payee = '0x2222222222222222222222222222222222222222';
    const targetUrl = 'https://seller.example.com/v1/multi';
    const challenge = {
      x402Version: 2,
      resource: { url: targetUrl, description: 'Multi-asset', mimeType: 'application/json' },
      accepts: [
        {
          scheme: 'exact', network: 'eip155:42220', asset: USDC, payTo: payee,
          amount: '10000', maxTimeoutSeconds: 90,
          extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
        },
        {
          scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo: payee,
          amount: '10000', maxTimeoutSeconds: 90,
          extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' },
        },
        {
          scheme: 'exact', network: 'eip155:42220', asset: USAT, payTo: payee,
          amount: '10000', maxTimeoutSeconds: 90,
          extra: { name: 'Tether America USD', version: '1', assetTransferMethod: 'eip3009' },
        },
      ],
    };
    const fetchChallenge = async () => new Response('', {
      status: 402,
      headers: { 'payment-required': b64Json(challenge) },
    });

    // Auto-selects USDT when USDC is empty and USDT covers the price.
    const autoQuote = await probeStandardX402({
      url: targetUrl,
      chainId: 42220,
      balancesByAsset: { USDC: '0', USDT: '50000', USAT: '50000' },
      fetchImpl: fetchChallenge,
    });
    expect(autoQuote.assetSymbol).toBe('USDT');
    expect(autoQuote.asset).toBe(USDT);
    expect(autoQuote.acceptedAssets.map(a => a.symbol)).toEqual(['USDC', 'USDT', 'USAT']);

    // Explicit USAT selection signs with Tether America USD v1 EIP-712 domain.
    const usatQuote = await probeStandardX402({
      url: targetUrl,
      chainId: 42220,
      preferredAsset: 'USAT',
      fetchImpl: fetchChallenge,
    });
    expect(usatQuote.assetSymbol).toBe('USAT');
    const seenDomains = [];
    const customSigner = {
      address: account.address,
      signTypedData: async (typedData) => {
        seenDomains.push(typedData.domain);
        return account.signTypedData(typedData);
      },
    };
    const paid = await payStandardX402({
      quote: usatQuote,
      signer: customSigner,
      fetchImpl: async () => Response.json({ ok: true }, {
        status: 200,
        headers: {
          'payment-response': b64Json({
            success: true,
            transaction: `0x${'f'.repeat(64)}`,
            network: 'eip155:42220',
            payer: account.address,
            amount: '10000',
          }),
        },
      }),
    });
    expect(paid.ok).toBe(true);
    expect(seenDomains).toEqual([expect.objectContaining({
      name: 'Tether America USD',
      version: '1',
      chainId: 42220,
      verifyingContract: USAT,
    })]);

    // Wrong EIP-712 domain (USDT contract claiming name='USDC') is rejected.
    const badDomainChallenge = {
      x402Version: 2,
      resource: { url: targetUrl },
      accepts: [{
        scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo: payee,
        amount: '10000', maxTimeoutSeconds: 90,
        extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
      }],
    };
    await expect(probeStandardX402({
      url: targetUrl,
      chainId: 42220,
      fetchImpl: async () => new Response('', { status: 402, headers: { 'payment-required': b64Json(badDomainChallenge) } }),
    })).rejects.toMatchObject({ code: 'unsupported_network' });
  });

  it('exposes only SDK-validated secondary offers and rejects invalid secondary offers (timeout, network, transferMethod, payTo, v1 resource)', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
    const payee = '0x2222222222222222222222222222222222222222';
    const targetUrl = 'https://seller.example.com/v1/validated-offers';
    const validUsdcV2 = {
      scheme: 'exact', network: 'eip155:42220', asset: USDC, payTo: payee,
      amount: '10000', maxTimeoutSeconds: 90,
      extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
    };
    const invalidSecondaryOffers = [
      { label: 'maxTimeoutSeconds > 600', badUsdt: { scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo: payee, amount: '10000', maxTimeoutSeconds: 900, extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' } } },
      { label: 'wrong network', badUsdt: { scheme: 'exact', network: 'eip155:8453', asset: USDT, payTo: payee, amount: '10000', maxTimeoutSeconds: 90, extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' } } },
      { label: 'wrong assetTransferMethod', badUsdt: { scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo: payee, amount: '10000', maxTimeoutSeconds: 90, extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'permit2' } } },
      { label: 'zero payTo', badUsdt: { scheme: 'exact', network: 'eip155:42220', asset: USDT, payTo: `0x${'0'.repeat(40)}`, amount: '10000', maxTimeoutSeconds: 90, extra: { name: 'Tether USD', version: '1', assetTransferMethod: 'eip3009' } } },
    ];
    for (const { label, badUsdt } of invalidSecondaryOffers) {
      const challenge = { x402Version: 2, resource: { url: targetUrl }, accepts: [validUsdcV2, badUsdt] };
      const quote = await probeStandardX402({
        url: targetUrl,
        chainId: 42220,
        fetchImpl: async () => new Response('', { status: 402, headers: { 'payment-required': b64Json(challenge) } }),
      });
      expect(quote.validatedOffers.map(o => o.assetSymbol), label).toEqual(['USDC']);
      expect(quote.acceptedAssets.map(a => a.symbol), label).toEqual(['USDC']);
      expect(selectStandardX402QuoteAsset(quote, 'USDT'), label).toBeNull();
    }

    // x402 v1 secondary offer with cross-origin resource is excluded from validatedOffers, while valid v1 secondary offer succeeds.
    const v1Body = {
      x402Version: 1,
      accepts: [
        { scheme: 'exact', network: 'celo', asset: USDC, payTo: payee, maxAmountRequired: '10000', maxTimeoutSeconds: 60, resource: targetUrl, extra: { name: 'USDC', version: '2' } },
        { scheme: 'exact', network: 'celo', asset: USDT, payTo: payee, maxAmountRequired: '10000', maxTimeoutSeconds: 60, resource: 'https://evil.example.com/drain', extra: { name: 'Tether USD', version: '1' } },
      ],
    };
    const v1Quote = await probeStandardX402({
      url: targetUrl,
      chainId: 42220,
      fetchImpl: async () => Response.json(v1Body, { status: 402 }),
    });
    expect(v1Quote.validatedOffers.map(o => o.assetSymbol)).toEqual(['USDC']);
    expect(selectStandardX402QuoteAsset(v1Quote, 'USDT')).toBeNull();

    // When a valid v1 secondary offer exists, selectStandardX402QuoteAsset switches cleanly and preserves all validated fields.
    const validV1Body = {
      x402Version: 1,
      accepts: [
        { scheme: 'exact', network: 'celo', asset: USDC, payTo: payee, maxAmountRequired: '10000', maxTimeoutSeconds: 60, resource: targetUrl, description: 'USDC offer', extra: { name: 'USDC', version: '2' } },
        { scheme: 'exact', network: 'celo', asset: USDT, payTo: payee, maxAmountRequired: '12000', maxTimeoutSeconds: 45, resource: `${targetUrl}?mode=usdt`, description: 'USDT offer', extra: { name: 'Tether USD', version: '1' } },
      ],
    };
    const validV1Quote = await probeStandardX402({
      url: targetUrl,
      chainId: 42220,
      fetchImpl: async () => Response.json(validV1Body, { status: 402 }),
    });
    const switched = selectStandardX402QuoteAsset(validV1Quote, 'USDT');
    expect(switched).toMatchObject({
      asset: USDT,
      assetSymbol: 'USDT',
      amount: '12000',
      maxTimeoutSeconds: 45,
      resourceUrl: `${targetUrl}?mode=usdt`,
      description: 'USDT offer',
    });
  });
});
