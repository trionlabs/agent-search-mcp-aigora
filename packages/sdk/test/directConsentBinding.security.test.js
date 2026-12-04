import { it, expect, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDirectContinuation } from '../src/directContinuation.js';
import { createNodeDirectStore } from '../src/directNodeStore.js';
import { binding as fixtureBinding, account, challenge, paymentRequired, delivered, result } from './helpers/direct.fixtures.js';

// Persisted local state is not an authentication boundary against a same-user
// shell. It must nevertheless fail closed when its display terms disagree with
// the separately retained intent and payment requirement.
it.each(['amount', 'payTo', 'asset', 'chainId', 'version', 'origin', 'agentId', 'service',
  'deliveryPolicy', 'maxTimeoutSeconds', 'input', 'serviceKey'])
('refuses corrupt retained %s before human approval or signing', async field => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-consent-binding-security-'));
  await chmod(root, 0o700);
  const store = await createNodeDirectStore({ directory: join(root, 'store') });
  try {
    const binding = { ...fixtureBinding, agentId: `11142220_0x${'a'.repeat(40)}_1` };
    const owner = { kind: 'wallet', wallet: account.address, chainId: 11142220, epoch: 'A1' };
    const confirm = vi.fn(async () => true);
    const signer = { address: account.address, signTypedData: vi.fn(account.signTypedData) };
    const createSigner = vi.fn(async () => signer);
    const fetchImpl = vi.fn(async (_url, init) => init.headers['payment-signature']
      ? delivered(JSON.parse(init.body).request_id) : paymentRequired(challenge(binding)));
    const client = createDirectContinuation({ bindings: { extract: binding }, store,
      getOwner: () => owner, cryptoImpl: webcrypto, fetchImpl, confirm,
      createSigner, checkFunding: async () => true,
      revalidate: async () => ({ binding }) });
    const request = { serviceKey: 'extract', input: { url: result.url } };
    const prepared = await client.prepare(request);
    const ownerKey = JSON.stringify(['wallet', null, account.address.toLowerCase(), binding.chainId]);
    const retained = await store.storage.get(ownerKey, prepared.purchaseId);
    if (field === 'maxTimeoutSeconds') retained.requirement.maxTimeoutSeconds = 600;
    else if (field === 'input') retained.body = JSON.stringify({ url: 'https://other.example/', request_id: prepared.purchaseId });
    else if (field === 'serviceKey') retained.serviceKey = 'other';
    else retained.binding[field] = ({ amount: '1', payTo: `0x${'c'.repeat(40)}`,
      asset: `0x${'c'.repeat(40)}`, chainId: 42220, version: '2', origin: 'https://other.example',
      agentId: 'other-agent', service: 'site_brief', deliveryPolicy: 'finalized' })[field];
    await store.storage.put(retained);

    const output = await client.pay(request);
    expect(output).toMatchObject({ error: 'reconciliation_required' });
    expect(confirm).not.toHaveBeenCalled();
    expect(createSigner).not.toHaveBeenCalled();
    expect(signer.signTypedData).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(0);
    expect(await store.storage.get(ownerKey, prepared.purchaseId)).toEqual(retained);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
