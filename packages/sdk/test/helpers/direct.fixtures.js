// Derived from the seller application's captured responses, vendored byte-for-byte
// from aigora-agents e1ed47d docs/contracts/extract-org-sepolia-examples.json.
// Only test identity/request IDs and expiry clocks are rebound below. These are
// synthetic app-contract examples, NOT live payment proof or deployable bindings.
import { isDirectPurchaseResolved } from '../../src/directState.js';
import { privateKeyToAccount } from 'viem/accounts';
import sellerExamples from './seller-extract-e1ed47d.json' with { type: 'json' };

export const sellerExample = id => sellerExamples.examples.find(example => example.id === id);
const originalChallenge = sellerExample('unsigned_402').response.body;
const originalDelivery = sellerExample('canonical_200').response;

export const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
export const binding = {
  agentId: 'eip155:11142220:test-registry:1', service: 'extract', version: '1',
  origin: new URL(originalChallenge.resource.url).origin, path: '/extract', chainId: 11142220,
  asset: '0x01C5C0122039549AD1493B8220cABEdD739BC44E',
  payTo: sellerExamples.policy.payTo,
  amount: '10000', maxTimeoutSeconds: 120, deliveryPolicy: 'canonical_receipt',
};
export const owner = { uid: 'alice', wallet: account.address, chainId: 11142220, epoch: 'session-1' };
export const result = originalDelivery.body;
export const encode = data => btoa(Array.from(new TextEncoder().encode(JSON.stringify(data)), byte => String.fromCharCode(byte)).join(''));
export function challenge(b = binding) {
  const required = { ...structuredClone(originalChallenge), accepts: [{
    scheme: 'exact', network: `eip155:${b.chainId}`, asset: b.asset, payTo: b.payTo,
    amount: b.amount, maxTimeoutSeconds: b.maxTimeoutSeconds,
    extra: /** @type {{name:string,version:string,[key:string]:unknown}} */ ({ name: 'USDC', version: '2' }),
  }] };
  required.resource.url = `${b.origin}${b.path}`;
  if (b.deliveryPolicy !== 'canonical_receipt') delete required.extensions['aigora-delivery'];
  return required;
}
export function paymentRequired(data = challenge()) {
  return Response.json(data, { status: 402, headers: { ...sellerExample('unsigned_402').response.headers, 'payment-required': encode(data) } });
}
/** @param {string} [id] @param {string} [confirmation] @param {unknown} [output] */
export function delivered(id = 'purchase-1', confirmation = 'canonical_receipt', output = result) {
  return Response.json(output, { headers: {
    ...originalDelivery.headers,
    'payment-response': encode({ ...originalDelivery.decodedPaymentResponse, payer: account.address }),
    'x-request-id': id, 'x-aigora-result-expires-at': String(Math.floor(Date.now() / 1000) + 86400),
    'x-aigora-payment-confirmation': confirmation,
  } });
}
export function sellerResponse(id, purchaseId = 'purchase-1') {
  const source = sellerExample(id).response;
  const headers = { ...source.headers };
  if (headers['x-request-id']) headers['x-request-id'] = purchaseId;
  if (headers['x-aigora-result-expires-at']) headers['x-aigora-result-expires-at'] = String(Math.floor(Date.now() / 1000) + 86400);
  if (source.decodedPaymentResponse) headers['payment-response'] = encode({ ...source.decodedPaymentResponse, payer: account.address });
  return new Response(source.bodyText, { status: source.status, headers });
}
export function memoryStorage() {
  const records = new Map();
  return {
    async listUnresolved(ownerKey) {
      return [...records.values()].filter(r => r.ownerKey === ownerKey && r.payload && !isDirectPurchaseResolved(r))
        .map(r => ({ id: r.id, serviceKey: r.serviceKey }));
    },
    async pruneResolved(ownerKey, before) {
      for (const [key, r] of records) {
        if (r.ownerKey === ownerKey && isDirectPurchaseResolved(r)
          && Number.isFinite(r.resolvedAt) && r.resolvedAt <= before) records.delete(key);
      }
    },
    async get(ownerKey, id) { return structuredClone(records.get(JSON.stringify([ownerKey, id])) ?? null); },
    async put(record) { records.set(JSON.stringify([record.ownerKey, record.id]), structuredClone(record)); },
    async remove(ownerKey, id) { records.delete(JSON.stringify([ownerKey, id])); },
  };
}
export function serialLocks() {
  const tails = new Map();
  return { request(name, _options, work) {
    const next = (tails.get(name) ?? Promise.resolve()).catch(() => {}).then(work);
    tails.set(name, next); return next;
  } };
}
