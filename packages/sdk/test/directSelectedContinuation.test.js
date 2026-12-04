import { afterEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDirectSelectionResolver } from '../src/directSelection.js';
import { canonicalDirectData, directDigest } from '../src/directConsumerData.js';
import { createDirectContinuation, createNodeDirectStore } from '../src/directNode.js';
import core from './helpers/core-selected-operations-v1.json' with { type: 'json' };
import { account, challenge, delivered, paymentRequired, result } from './helpers/direct.fixtures.js';

const resources = [];
afterEach(async () => {
  for (const { store, root } of resources.splice(0)) {
    await store.close(); await rm(root, { recursive: true, force: true });
  }
});
async function setup() {
  const fixture = structuredClone(core.fixtures.find(row => row.operationId === 'extract'));
  const card = fixture.card, declaration = card.seller_declaration;
  const registry = declaration.registration.identity_registry.toLowerCase();
  const agentId = declaration.registration.agent_id, chainId = declaration.registration.chain_id;
  const agentDocId = `${chainId}_${registry}_${agentId}`, serviceDocId = 'selected-service-opaque';
  const operator = `0x${'2'.repeat(40)}`, agentWallet = `0x${'3'.repeat(40)}`;
  const tokenURI = 'https://metadata.example/agent.json';
  const resolver = createDirectSelectionResolver({ chain: { chainId, identityRegistry: registry },
    cryptoImpl: webcrypto, profiles: [{ serviceKey: 'extract', operationId: 'extract', serviceVersion: '1', path: '/extract',
      inputSchemaHash: await directDigest(canonicalDirectData(card.input_schema), webcrypto),
      outputSchemaHash: await directDigest(canonicalDirectData(card.output_schema), webcrypto),
      maxTimeoutSeconds: 120, deliveryPolicy: 'canonical_receipt', recoveryProfile: 'aigora-private-get-v1' }],
    readProfile: async () => ({ agent_doc_id: agentDocId, agentId, chainId, contract_addr: registry,
      owner: operator, agent_wallet: agentWallet, metadata: { dirty: false },
      services: [{ service_doc_id: serviceDocId, ...fixture.metadataEndpoint }] }),
    readRegistration: async () => ({ chainId, identityRegistry: registry, agentId, owner: operator, agentWallet,
      tokenURI, blockNumber: '123', blockHash: `0x${'d'.repeat(64)}`, observedAt: Date.now() }),
    readPublicDocument: async target => {
      const value = target.kind === 'descriptor' ? card : { active: true, x402Support: true,
        services: [{ name: 'web', endpoint: card.url, version: fixture.serviceVersion }] };
      const text = JSON.stringify(value);
      return { text, fetchedAt: Date.now(), integrity: 'https', contentHash: await directDigest(text, webcrypto) };
    } });
  const reference = { agentDocId, serviceDocId }, selected = await resolver(reference);
  expect(selected.status).toBe('candidate');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-selected-continuation-')); await chmod(root, 0o700);
  const store = await createNodeDirectStore({ directory: join(root, 'store') }); resources.push({ store, root });
  const signer = { address: account.address, signTypedData: vi.fn(account.signTypedData) };
  const confirm = vi.fn(async (_details) => true), createSigner = vi.fn(async () => signer);
  let purchaseId;
  const fetchImpl = vi.fn(async (_url, init) => {
    if (init.method === 'GET') return delivered(purchaseId);
    purchaseId = JSON.parse(init.body).request_id;
    if (init.headers['payment-signature']) throw new Error('synthetic response lost');
    return paymentRequired(challenge(selected.binding));
  });
  const client = createDirectContinuation({ bindings: { extract: selected.binding }, store, cryptoImpl: webcrypto,
    getOwner: () => ({ kind: 'wallet', wallet: account.address, chainId, epoch: 'host-1' }), fetchImpl,
    revalidate: () => resolver(reference), confirm, createSigner, checkFunding: async () => true,
    getResultTarget: () => 'current-task:model-A' });
  return { client, card, confirm, createSigner, signer, fetchImpl, selected };
}
const request = { serviceKey: 'extract', input: { url: result.url } };
it('composes a real Core card through selection, exact human terms, one signature and same-ID private recovery', async () => {
  const x = await setup(), prepared = await x.client.prepare(request);
  expect(prepared.error).toBeUndefined();
  expect(await x.client.pay(request)).toMatchObject({ purchaseId: prepared.purchaseId, payment: 'unknown' });
  expect(x.confirm).toHaveBeenCalledWith(expect.objectContaining({ kind: 'payment', payeeAssociation: 'unverified',
    terms: expect.objectContaining({ agentId: x.selected.binding.agentId, origin: x.selected.binding.origin }) }));
  expect(await x.client.recover(request)).toMatchObject({ purchaseId: prepared.purchaseId, state: 'delivered', payment: 'canonical' });
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1); expect(x.createSigner).toHaveBeenCalledTimes(1);
  expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(1);
  expect(x.fetchImpl.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(1);
});
it('keeps the original selected intent and refuses live descriptor drift before requesting a signer', async () => {
  const x = await setup(), first = await x.client.prepare(request);
  x.card.seller_declaration.payment.amount_atomic = '20000';
  expect(await x.client.pay(request)).toMatchObject({ error: 'selection_stale' });
  expect((await x.client.get(request)).purchaseId).toBe(first.purchaseId);
  expect(x.createSigner).not.toHaveBeenCalled(); expect(x.signer.signTypedData).not.toHaveBeenCalled();
});
