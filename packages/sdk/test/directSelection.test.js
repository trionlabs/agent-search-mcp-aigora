import { describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { directDigest, canonicalDirectData } from '../src/directConsumerData.js';
import { CELO_SEPOLIA_USDC } from '../src/x402.js';
import coreFixtures from './helpers/core-selected-operations-v1.json' with { type: 'json' };

const registry = `0x${'a'.repeat(40)}`, owner = `0x${'b'.repeat(40)}`, payTo = `0x${'c'.repeat(40)}`;
const agentDocId = `11142220_${registry}_1`, serviceDocId = 'service-opaque-01';
const endpoint = 'https://seller.example/extract', tokenURI = 'https://metadata.example/agent.json';
const inputSchema = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
const outputSchema = { type: 'object', properties: { markdown: { type: 'string' } }, required: ['markdown'] };
const now = 1_700_000_000_000;
const reference = { agentDocId, serviceDocId };
async function setup(extra = {}) {
  let module = {};
  if (await lstat(new URL('../src/directSelection.js', import.meta.url)).then(() => true, () => false)) module = await import('../src/directSelection.js');
  expect(module.createDirectSelectionResolver, 'Trusted selected-service resolution is not implemented').toBeTypeOf('function');
  const card = { method: 'POST', url: endpoint, operation_id: 'extract', service_version: '1', input_schema: structuredClone(inputSchema),
    output_schema: structuredClone(outputSchema), seller_declaration: { descriptor_version: 1, origin: 'https://seller.example',
      registration: { chain_id: 11142220, identity_registry: registry, agent_id: '1' },
      payment: { protocol: 'x402', version: 2, scheme: 'exact', network: 'eip155:11142220', asset: CELO_SEPOLIA_USDC,
        decimals: 6, amount_atomic: '10000', pay_to: payTo }, observed_at: now / 1000, price_provenance: null } };
  const metadata = { active: true, x402Support: true, services: [{ name: 'web', endpoint, version: '1' }] };
  const profile = { agent_doc_id: agentDocId, agentId: '1', chainId: 11142220, contract_addr: registry,
    owner, agent_wallet: payTo, metadata: { dirty: false }, services: [{ service_doc_id: serviceDocId, transport: 'rest', url: endpoint, version: '1' }] };
  const registration = { chainId: 11142220, identityRegistry: registry, agentId: '1', owner, agentWallet: payTo,
    tokenURI, blockNumber: '123', blockHash: `0x${'d'.repeat(64)}`, observedAt: now };
  const document = async value => { const text = JSON.stringify(value); return { text, fetchedAt: now, contentHash: await directDigest(text, webcrypto), integrity: 'https' }; };
  const readPublicDocument = vi.fn(async target => document(target.kind === 'metadata' ? metadata : card));
  const readRegistration = vi.fn(async () => registration), readProfile = vi.fn(async () => profile);
  const profiles = [{ serviceKey: 'extract', operationId: 'extract', serviceVersion: '1', path: '/extract',
    inputSchemaHash: await directDigest(canonicalDirectData(inputSchema), webcrypto),
    outputSchemaHash: await directDigest(canonicalDirectData(outputSchema), webcrypto),
    maxTimeoutSeconds: 120, deliveryPolicy: 'canonical_receipt', recoveryProfile: 'aigora-private-get-v1' }];
  const capabilities = { chain: { chainId: 11142220, identityRegistry: registry }, profiles,
    now: () => now, cryptoImpl: webcrypto, readProfile, readRegistration, readPublicDocument, ...extra };
  return { module, card, metadata, profile, registration, readProfile, readRegistration, readPublicDocument,
    capabilities, resolve: module.createDirectSelectionResolver(capabilities) };
}
describe('current registered selected operation, without a second catalogue', () => {
  it('derives only the selected current endpoint and returns a non-authorizing candidate', async () => {
    const x = await setup(); const selected = await x.resolve(reference);
    expect(selected).toMatchObject({ status: 'candidate', serviceKey: 'extract', payeeAssociation: 'registered_agent_wallet',
      binding: { agentId: agentDocId, service: 'extract', version: '1', origin: 'https://seller.example', amount: '10000', payTo } });
    expect(x.readProfile).toHaveBeenCalledTimes(1); expect(x.readRegistration).toHaveBeenCalledTimes(1);
    expect(x.readPublicDocument.mock.calls.map(([target]) => target.uri)).toEqual([tokenURI, endpoint]);
    expect(selected).not.toHaveProperty('approved'); expect(selected).not.toHaveProperty('signer');
  });
  it('does not fetch a model URL or wrong canonical registry reference', async () => {
    const x = await setup();
    expect(await x.resolve({ ...reference, url: endpoint })).toMatchObject({ status: 'invalid_reference' });
    expect(await x.resolve({ ...reference, agentDocId: `11142220_0x${'e'.repeat(40)}_1` })).toMatchObject({ status: 'invalid_reference' });
    expect(x.readProfile).not.toHaveBeenCalled(); expect(x.readPublicDocument).not.toHaveBeenCalled();
  });
  it('never substitutes cached metadata for a missing current registration capability', async () => {
    const x = await setup({ readRegistration: undefined });
    expect(await x.resolve(reference)).toMatchObject({ status: 'unavailable' });
    expect(x.readPublicDocument).not.toHaveBeenCalled();
  });
  it.each([
    ['type', false], ['transport', false], ['type', true], ['transport', true],
  ])('reads legacy %s/url metadata with empty canonical services=%s', async (field, emptyServices) => {
    const x = await setup();
    if (emptyServices) x.metadata.services = [];
    else Reflect.deleteProperty(x.metadata, 'services');
    Object.assign(x.metadata, { endpoints: [{ name: 'Legacy seller display title', [field]: ' X402 ',
      url: endpoint, endpoint: 'https://ignored.example/legacy', version: '1' }] });
    expect(await x.resolve(reference)).toMatchObject({ status: 'candidate', binding: { origin: 'https://seller.example' } });
  });
  it.each(['canonical-protocol-fallback', 'canonical-url-fallback', 'legacy-title-as-protocol', 'legacy-endpoint-fallback'])(
    'does not mix canonical and legacy metadata fields: %s', async shape => {
      const x = await setup();
      if (shape === 'canonical-protocol-fallback') Object.assign(x.metadata, { services: [{ type: 'rest', endpoint, version: '1' }] });
      if (shape === 'canonical-url-fallback') Object.assign(x.metadata, { services: [{ name: 'web', url: endpoint, version: '1' }] });
      if (shape.startsWith('legacy')) {
        Reflect.deleteProperty(x.metadata, 'services');
        Object.assign(x.metadata, { endpoints: shape === 'legacy-title-as-protocol'
          ? [{ name: 'web', type: 'mcp', url: endpoint, version: '1' }]
          : [{ type: 'rest', endpoint, version: '1' }] });
      }
      expect(await x.resolve(reference)).toMatchObject({ status: 'stale' });
    });
  it('keeps nonempty canonical services authoritative over legacy endpoints', async () => {
    const x = await setup();
    x.metadata.services[0].endpoint = 'https://other.example/extract';
    Object.assign(x.metadata, { endpoints: [{ type: 'rest', url: endpoint, version: '1' }] });
    expect(await x.resolve(reference)).toMatchObject({ status: 'stale' });
  });
  it.each(['owner', 'endpoint', 'version', 'dirty', 'inactive'])('rejects %s drift without adopting new terms', async drift => {
    const x = await setup();
    if (drift === 'owner') x.registration.owner = `0x${'e'.repeat(40)}`;
    if (drift === 'endpoint') x.metadata.services[0].endpoint = 'https://other.example/extract';
    if (drift === 'version') x.metadata.services[0].version = '2';
    if (drift === 'dirty') x.profile.metadata.dirty = true;
    if (drift === 'inactive') x.metadata.active = false;
    expect(await x.resolve(reference)).toMatchObject({ status: 'stale' });
  });
  it('keeps seller payee mismatch explicitly unverified for trusted human comparison', async () => {
    const x = await setup(); x.card.seller_declaration.payment.pay_to = `0x${'f'.repeat(40)}`;
    expect(await x.resolve(reference)).toMatchObject({ status: 'candidate', payeeAssociation: 'unverified' });
  });
  it.each(['descriptor-version', 'ref', 'schema-hash', 'price', 'relative-url', 'chain'])('refuses unsupported or inconsistent %s descriptors', async bad => {
    const x = await setup();
    if (bad === 'descriptor-version') x.card.seller_declaration.descriptor_version = 2;
    if (bad === 'ref') Object.assign(x.card.input_schema.properties.url, { $ref: 'https://bad.example/schema' });
    if (bad === 'schema-hash') x.card.output_schema.properties.markdown.type = 'number';
    if (bad === 'price') x.card.seller_declaration.payment.amount_atomic = 'NaN';
    if (bad === 'relative-url') x.card.url = '/extract';
    if (bad === 'chain') x.card.seller_declaration.payment.network = 'eip155:42220';
    expect((await x.resolve(reference)).status).toBe('unsupported');
  });
  it('does not call a gateway content hash CID authentication or accept obsolete proof', async () => {
    const x = await setup();
    x.readPublicDocument.mockImplementation(async () => ({ text: JSON.stringify(x.metadata), fetchedAt: now, contentHash: '0'.repeat(64), integrity: 'gateway-unverified' }));
    expect(await x.resolve(reference)).toMatchObject({ status: 'unsupported' });
    x.registration.observedAt = now - 31_000;
    expect(await x.resolve(reference)).toMatchObject({ status: 'unavailable' });
  });
  it('checks trusted schema hashes while allowing new price/payee terms without new adapter code', async () => {
    const x = await setup(); const old = await x.resolve(reference);
    x.card.seller_declaration.payment.amount_atomic = '20000';
    const fresh = await x.resolve(reference);
    expect(fresh).toMatchObject({ status: 'candidate', binding: { amount: '20000' } });
    expect(old.binding.amount).toBe('10000'); expect(fresh.contractHash).not.toBe(old.contractHash);
  });
  it('projects only public price provenance, without requiring or disclosing private configuration digests', async () => {
    const x = await setup();
    Object.assign(x.card.seller_declaration, { price_provenance: { source: 'journal-override', revision: '2', updated_at: now / 1000 } });
    const selected = await x.resolve(reference);
    expect(selected).toMatchObject({ status: 'candidate', sellerObservation: { observedAtSeconds: now / 1000,
      priceProvenance: { source: 'journal-override', revision: '2', updated_at: now / 1000 } } });
    Object.assign(x.card.seller_declaration.price_provenance, { configuration: 'a'.repeat(64), actor: 'private-actor' });
    expect((await x.resolve(reference)).sellerObservation).toEqual(selected.sellerObservation);
  });
  it('reads registry getters at one explicit recent checkpoint (3 blocks behind latest) and verifies it was not reorganized', async () => {
    const x = await setup();
    const hashes = new Map([[123n, `0x${'f'.repeat(64)}`], [120n, `0x${'d'.repeat(64)}`]]);
    const client = {
      getChainId: vi.fn(async () => 11142220),
      getBlock: vi.fn(async query => {
        const number = query?.blockNumber ?? 123n;
        return { number, hash: hashes.get(number) ?? `0x${'d'.repeat(64)}`, timestamp: BigInt(now / 1000) };
      }),
      readContract: vi.fn(async call => call.functionName === 'ownerOf' ? owner : call.functionName === 'tokenURI' ? tokenURI : payTo),
    };
    const read = x.module.createDirectRegistrationReader({ client, chain: x.capabilities.chain, now: () => now });
    expect(await read({ chainId: 11142220, identityRegistry: registry, agentId: '1' })).toMatchObject({ owner, agentWallet: payTo, tokenURI, blockNumber: '120' });
    expect(client.readContract).toHaveBeenCalledTimes(3);
    for (const [call] of client.readContract.mock.calls) expect(call).toMatchObject({ address: registry, blockNumber: 120n, args: [1n] });
  });
  it('supports low genesis block numbers (< 3) without underflow and rejects wrong returned block numbers', async () => {
    const x = await setup();
    const lowBlock = { number: 2n, hash: `0x${'d'.repeat(64)}`, timestamp: BigInt(now / 1000) };
    const lowClient = {
      getChainId: vi.fn(async () => 11142220),
      getBlock: vi.fn(async () => lowBlock),
      readContract: vi.fn(async call => call.functionName === 'ownerOf' ? owner : call.functionName === 'tokenURI' ? tokenURI : payTo),
    };
    const lowRead = x.module.createDirectRegistrationReader({ client: lowClient, chain: x.capabilities.chain, now: () => now });
    expect(await lowRead({ chainId: 11142220, identityRegistry: registry, agentId: '1' })).toMatchObject({ blockNumber: '2' });
    expect(lowClient.getBlock).toHaveBeenCalledTimes(2);

    const mismatchedClient = {
      getChainId: async () => 11142220,
      getBlock: async query => ({ number: query?.blockTag === 'latest' ? 123n : 122n, hash: `0x${'d'.repeat(64)}`, timestamp: BigInt(now / 1000) }),
      readContract: async call => call.functionName === 'ownerOf' ? owner : call.functionName === 'tokenURI' ? tokenURI : payTo,
    };
    const mismatchedRead = x.module.createDirectRegistrationReader({ client: mismatchedClient, chain: x.capabilities.chain, now: () => now });
    await expect(mismatchedRead({ chainId: 11142220, identityRegistry: registry, agentId: '1' })).rejects.toThrow('registration_unavailable');
  });
  it('refuses chain switches, stale checkpoints and changed checkpoint hashes', async () => {
    const x = await setup(); let changed = false; let blockCall = 0;
    const client = {
      getChainId: async () => 11142220,
      getBlock: async query => {
        blockCall += 1;
        const number = query?.blockNumber ?? 123n;
        const hash = blockCall >= 3 && changed ? `0x${'e'.repeat(64)}` : `0x${'d'.repeat(64)}`;
        return { number, hash, timestamp: BigInt(now / 1000) };
      },
      readContract: async call => call.functionName === 'ownerOf' ? owner : call.functionName === 'tokenURI' ? tokenURI : payTo,
    };
    const read = x.module.createDirectRegistrationReader({ client, chain: x.capabilities.chain, now: () => now });
    changed = true;
    await expect(read({ chainId: 11142220, identityRegistry: registry, agentId: '1' })).rejects.toThrow('registration_unavailable');
    client.getChainId = async () => 42220;
    await expect(read({ chainId: 11142220, identityRegistry: registry, agentId: '1' })).rejects.toThrow('registration_unavailable');
  });
  it.each(coreFixtures.fixtures)('admits the actual source-generated $operationId v$serviceVersion contract with trusted matching pins', async fixture => {
    const x = await setup(), card = fixture.card, declared = card.seller_declaration;
    const canonicalRegistry = declared.registration.identity_registry.toLowerCase();
    const agentDocId = `${declared.registration.chain_id}_${canonicalRegistry}_${declared.registration.agent_id}`;
    const profile = { ...x.profile, agent_doc_id: agentDocId, chainId: declared.registration.chain_id,
      contract_addr: canonicalRegistry, agentId: declared.registration.agent_id, agent_wallet: declared.payment.pay_to,
      services: [{ service_doc_id: serviceDocId, ...fixture.metadataEndpoint }] };
    const registration = { ...x.registration, chainId: declared.registration.chain_id, identityRegistry: canonicalRegistry,
      agentId: declared.registration.agent_id, agentWallet: declared.payment.pay_to };
    const readDocument = async target => {
      const value = target.kind === 'descriptor' ? card : { active: true, x402Support: true,
        services: [{ name: 'web', endpoint: card.url, version: fixture.serviceVersion }] };
      const text = JSON.stringify(value);
      return { text, fetchedAt: now, integrity: 'https', contentHash: await directDigest(text, webcrypto) };
    };
    const resolver = x.module.createDirectSelectionResolver({ ...x.capabilities,
      chain: { chainId: declared.registration.chain_id, identityRegistry: canonicalRegistry },
      readProfile: async () => profile, readRegistration: async () => registration, readPublicDocument: readDocument,
      profiles: [{ serviceKey: fixture.operationId, operationId: fixture.operationId, serviceVersion: fixture.serviceVersion, path: fixture.path,
        inputSchemaHash: await directDigest(canonicalDirectData(card.input_schema), webcrypto),
        outputSchemaHash: await directDigest(canonicalDirectData(card.output_schema), webcrypto),
        recoveryProfile: 'aigora-private-get-v1', deliveryPolicy: 'canonical_receipt', maxTimeoutSeconds: 120 }] });
    expect(await resolver({ agentDocId, serviceDocId })).toMatchObject({ status: 'candidate', binding: {
      service: fixture.operationId, version: fixture.serviceVersion, path: fixture.path, amount: declared.payment.amount_atomic } });
  });
  it('propagates caller AbortSignal into resolveDirectSelection and aborts in-flight readers cleanly', async () => {
    const controller = new AbortController();
    /** @type {AbortSignal | undefined} */
    let seenSignal;
    const x = await setup({
      readProfile: vi.fn(async (_id, { signal }) => {
        seenSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }),
    });
    const pending = x.resolve(reference, { signal: controller.signal });
    await vi.waitFor(() => expect(seenSignal).toBeDefined());
    expect(seenSignal?.aborted).toBe(false);
    controller.abort();
    expect(await pending).toEqual({ status: 'unavailable' });
    expect(seenSignal?.aborted).toBe(true);
    expect(x.readRegistration).not.toHaveBeenCalled();
  });
  it('supports dual outputSchemaHashes for open-sales transition while failing closed on tampered or malformed hashes', async () => {
    const tubeFixture = coreFixtures.fixtures.find(f => f.operationId === 'tube_summary' && f.serviceVersion === '2');
    expect(tubeFixture).toBeDefined();
    const oldSchema = structuredClone(tubeFixture.card.output_schema);
    const newSchema = structuredClone(tubeFixture.card.output_schema);
    newSchema.properties.limitations.const[2] = 'Audio and visuals were not inspected. Exact passages do not prove semantic support; quality and billing remain unaccepted.';
    const tamperedSchema = structuredClone(tubeFixture.card.output_schema);
    tamperedSchema.properties.limitations.const[2] = 'Audio and visuals were not inspected. Tampered limitation.';

    const oldHash = await directDigest(canonicalDirectData(oldSchema), webcrypto);
    const newHash = await directDigest(canonicalDirectData(newSchema), webcrypto);
    const inputHash = await directDigest(canonicalDirectData(tubeFixture.card.input_schema), webcrypto);
    expect(oldHash).toBe('0e26bd801acb9b704464c694aa52d9f0ef2148ce2d8c358b3531a78acc7bf4d3');
    expect(newHash).toBe('2fdc1917a6dc34b40e07c501d50edb839e182ceca511f082492b792fcaae01fe');

    const runWith = async (outputSchemaVariant, profileOverride = {}) => {
      const x = await setup();
      const card = { ...structuredClone(tubeFixture.card), output_schema: outputSchemaVariant };
      const declared = card.seller_declaration;
      const canonicalRegistry = declared.registration.identity_registry.toLowerCase();
      const targetAgentDocId = `${declared.registration.chain_id}_${canonicalRegistry}_${declared.registration.agent_id}`;
      const profile = { ...x.profile, agent_doc_id: targetAgentDocId, chainId: declared.registration.chain_id,
        contract_addr: canonicalRegistry, agentId: declared.registration.agent_id, agent_wallet: declared.payment.pay_to,
        services: [{ service_doc_id: serviceDocId, ...tubeFixture.metadataEndpoint }] };
      const registration = { ...x.registration, chainId: declared.registration.chain_id, identityRegistry: canonicalRegistry,
        agentId: declared.registration.agent_id, agentWallet: declared.payment.pay_to };
      const readDocument = async target => {
        const value = target.kind === 'descriptor' ? card : { active: true, x402Support: true,
          services: [{ name: 'web', endpoint: card.url, version: tubeFixture.serviceVersion }] };
        const text = JSON.stringify(value);
        return { text, fetchedAt: now, integrity: 'https', contentHash: await directDigest(text, webcrypto) };
      };
      const resolver = x.module.createDirectSelectionResolver({ ...x.capabilities,
        chain: { chainId: declared.registration.chain_id, identityRegistry: canonicalRegistry },
        readProfile: async () => profile, readRegistration: async () => registration, readPublicDocument: readDocument,
        profiles: [{ serviceKey: 'tube-summary-v2', operationId: 'tube_summary', serviceVersion: '2', path: '/tube/summary',
          inputSchemaHash: inputHash, outputSchemaHash: oldHash, outputSchemaHashes: [oldHash, newHash],
          recoveryProfile: 'aigora-private-get-v1', deliveryPolicy: 'canonical_receipt', maxTimeoutSeconds: 120,
          ...profileOverride }] });
      return resolver({ agentDocId: targetAgentDocId, serviceDocId });
    };

    const liveRes = await runWith(oldSchema);
    expect(liveRes).toMatchObject({ status: 'candidate', binding: { service: 'tube_summary', outputSchemaHash: oldHash } });
    const openSalesRes = await runWith(newSchema);
    expect(openSalesRes).toMatchObject({ status: 'candidate', binding: { service: 'tube_summary', outputSchemaHash: newHash } });
    expect(openSalesRes.contractHash).not.toBe(liveRes.contractHash);

    // Tampered schema and malformed profile hash lists must fail closed.
    expect(await runWith(tamperedSchema)).toEqual({ status: 'unsupported' });
    expect(await runWith(oldSchema, { outputSchemaHashes: [] })).toEqual({ status: 'unsupported' });
    expect(await runWith(oldSchema, { outputSchemaHashes: [newHash] })).toEqual({ status: 'unsupported' });
    expect(await runWith(oldSchema, { outputSchemaHashes: [oldHash, 'not-a-sha256'] })).toEqual({ status: 'unsupported' });
  });
});
