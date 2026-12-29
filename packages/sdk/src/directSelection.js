// Client-side admission. Public MCP tools remain cache-only and never spend.
import { parseAbi } from 'viem';
import { findCeloX402Asset } from './x402.js';
import { assertReviewedDirectOperation } from './directOperations.js';
import { canonicalDirectData, directData, directDigest } from './directConsumerData.js';

const reject = status => { throw Object.assign(new Error(status), { selectionStatus: status }); };
const address = value => typeof value === 'string' && /^0x[\da-f]{40}$/i.test(value) && !/^0x0{40}$/i.test(value);
const decimal = value => typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function approvedOutputSchemaHashes(approved) {
  if (!hash(approved?.outputSchemaHash)) return null;
  if (approved.outputSchemaHashes === undefined) return [approved.outputSchemaHash];
  if (!Array.isArray(approved.outputSchemaHashes) || approved.outputSchemaHashes.length === 0
    || approved.outputSchemaHashes.length > 4
    || !approved.outputSchemaHashes.every(hash)
    || !approved.outputSchemaHashes.includes(approved.outputSchemaHash)) return null;
  return approved.outputSchemaHashes;
}
const blockHash = value => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value) && !/^0x0{64}$/.test(value);
const equalAddress = (a, b) => address(a) && address(b) && a.toLowerCase() === b.toLowerCase();
function scope(raw) {
  if (![42220, 11142220].includes(raw?.chainId) || !address(raw?.identityRegistry)) reject('invalid_reference');
  return { chainId: raw.chainId, identityRegistry: raw.identityRegistry.toLowerCase() };
}
function identity(reference, chain) {
  if (typeof reference !== 'string' || reference.length > 160) reject('invalid_reference');
  const match = /^(42220|11142220)_(0x[\da-f]{40})_(0|[1-9]\d{0,77})$/.exec(reference);
  if (!match || Number(match[1]) !== chain.chainId || match[2] !== chain.identityRegistry || !decimal(match[3])) reject('invalid_reference');
  return { ...chain, agentId: match[3] };
}
function https(value) {
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim() || /[\x00-\x20\x7f]/.test(value)) reject('unsupported');
  let url; try { url = new URL(value); } catch { reject('unsupported'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port || url.href !== value) reject('unsupported');
  return url;
}
function parseBounded(text, bytes, maxDepth) {
  if (typeof text !== 'string' || text.length > bytes || new TextEncoder().encode(text).byteLength > bytes) reject('unsupported');
  let depth = 0, quoted = false, escaped = false;
  for (const char of text) {
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') { if (++depth > maxDepth) reject('unsupported'); }
    else if (char === '}' || char === ']') depth--;
  }
  try { return directData(JSON.parse(text), bytes, maxDepth); } catch { reject('unsupported'); }
}
function schema(raw) {
  let value; try { value = directData(raw, 128 * 1024, 24); } catch { reject('unsupported'); }
  const visit = item => {
    if (!item || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      if (['$ref', '$dynamicRef', '$recursiveRef'].includes(key)) reject('unsupported');
      visit(child);
    }
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('unsupported');
  visit(value); return value;
}
function sellerObservation(declaration) {
  const observedAtSeconds = declaration.observed_at ?? null;
  if (observedAtSeconds !== null && (!Number.isSafeInteger(observedAtSeconds) || observedAtSeconds < 0)) reject('unsupported');
  const value = declaration.price_provenance;
  if (value == null) return { observedAtSeconds, priceProvenance: null };
  if (!['deployment-baseline', 'journal-override'].includes(value.source)
    || !decimal(value.revision) || value.updated_at !== null && (!Number.isSafeInteger(value.updated_at) || value.updated_at < 0)) reject('unsupported');
  return { observedAtSeconds, priceProvenance: { source: value.source,
    revision: value.revision, updated_at: value.updated_at } };
}
async function bounded(work, timeout, outer) {
  const controller = new AbortController(); let timer;
  const abort = () => controller.abort();
  outer?.addEventListener('abort', abort, { once: true });
  try {
    if (outer?.aborted) reject('unavailable');
    return await Promise.race([Promise.resolve().then(() => work(controller.signal)),
      new Promise((_, no) => { timer = setTimeout(() => { controller.abort(); no(new Error('unavailable')); }, timeout); }),
      new Promise((_, no) => controller.signal.addEventListener('abort', () => no(new Error('unavailable')), { once: true }))]);
  } finally { clearTimeout(timer); outer?.removeEventListener('abort', abort); controller.abort(); }
}

/** Resolve only opaque catalogue references. Capabilities and reviewed schema/profile pins are
 * trusted host composition, inaccessible to model arguments. Returned candidate is NOT approval.
 * Times supplied by host readers are Unix milliseconds; seller observed_at remains Unix seconds.
 */
export function createDirectSelectionResolver({ chain: rawChain, profiles = [], readProfile, readRegistration,
  readPublicDocument, now = Date.now, cryptoImpl }) {
  const chain = scope(rawChain), approvedProfiles = directData(profiles, 32768);
  return async function resolveDirectSelection(raw, options = /** @type {{signal?: AbortSignal}} */ ({})) {
    const outerSignal = options?.signal;
    try {
      const reference = directData(raw, 1024);
      if (!reference || canonicalDirectData(Object.keys(reference).sort()) !== '["agentDocId","serviceDocId"]'
        || typeof reference.serviceDocId !== 'string' || !reference.serviceDocId || reference.serviceDocId.length > 256) reject('invalid_reference');
      const canonical = identity(reference.agentDocId, chain);
      if (![readProfile, readRegistration, readPublicDocument].every(fn => typeof fn === 'function')) reject('unavailable');
      return await bounded(async totalSignal => {
        let profile;
        try { profile = directData(await bounded(signal => readProfile(reference.agentDocId, { signal }), 5000, totalSignal), 256 * 1024, 24); }
        catch { reject('unavailable'); }
        if (!profile) reject('not_found');
        if (profile.agent_doc_id !== reference.agentDocId || profile.chainId !== chain.chainId
          || !equalAddress(profile.contract_addr, chain.identityRegistry) || profile.agentId !== canonical.agentId) reject('invalid_reference');
        if (profile.metadata?.dirty === true) reject('stale');
        if (!Array.isArray(profile.services) || profile.services.length > 256) reject('invalid_reference');
        const matches = profile.services.filter(service => service.service_doc_id === reference.serviceDocId);
        if (!matches.length) reject('not_found');
        if (matches.length !== 1) reject('invalid_reference');
        const selected = matches[0];
        if (!['rest', 'x402'].includes(selected.transport) || typeof selected.version !== 'string' || !selected.version) reject('unsupported');
        const endpoint = https(selected.url);
        let registration;
        try { registration = directData(await bounded(signal => readRegistration(canonical, { signal }), 5000, totalSignal), 8192); }
        catch { reject('unavailable'); }
        if (!registration || registration.chainId !== chain.chainId || !equalAddress(registration.identityRegistry, chain.identityRegistry)
          || registration.agentId !== canonical.agentId || !address(registration.owner)
          || registration.agentWallet !== null && !address(registration.agentWallet) || !decimal(registration.blockNumber)
          || !blockHash(registration.blockHash) || !Number.isFinite(registration.observedAt)
          || now() - registration.observedAt < 0 || now() - registration.observedAt > 30_000
          || typeof registration.tokenURI !== 'string' || !registration.tokenURI || registration.tokenURI.length > 65536) reject('unavailable');
        if (!equalAddress(registration.owner, profile.owner) || profile.agent_wallet != null
          && !equalAddress(registration.agentWallet, profile.agent_wallet)) reject('stale');
        const read = async (target, maximum, maximumDepth) => {
          let document;
          try { document = directData(await bounded(signal => readPublicDocument(target, { signal }), 8000, totalSignal), maximum + 8192, maximumDepth + 3); }
          catch { reject('unavailable'); }
          if (!['https', 'inline', 'cid-verified'].includes(document?.integrity)) reject('unsupported');
          if (target.kind === 'descriptor' && document.integrity !== 'https') reject('unsupported');
          if (!Number.isFinite(document.fetchedAt) || now() - document.fetchedAt < 0 || now() - document.fetchedAt > 30_000
            || !hash(document.contentHash) || document.contentHash !== await directDigest(document.text, cryptoImpl)) reject('unavailable');
          return { value: parseBounded(document.text, maximum, maximumDepth), evidence: {
            uri: target.uri, fetchedAt: document.fetchedAt, contentHash: document.contentHash, integrity: document.integrity } };
        };
        const metadata = await read({ uri: registration.tokenURI, kind: 'metadata' }, 32768, 4);
        if (metadata.value?.active !== true || metadata.value.x402Support !== true) reject('stale');
        // Match the Indexer's AD-077 dual read: legacy name is a display title.
        const canonicalServices = Array.isArray(metadata.value.services) && metadata.value.services.length > 0;
        const entries = canonicalServices ? metadata.value.services : metadata.value.endpoints;
        if (!Array.isArray(entries) || entries.length > 16) reject('unsupported');
        const endpoints = entries.filter(entry => ['web', 'rest', 'x402'].includes(String((canonicalServices ? entry.name : entry.type ?? entry.transport) ?? '').trim().toLowerCase())
          && (canonicalServices ? entry.endpoint : entry.url) === selected.url && entry.version === selected.version);
        if (endpoints.length !== 1) reject('stale');
        const document = await read({ uri: selected.url, kind: 'descriptor', expectedOrigin: endpoint.origin }, 256 * 1024, 24);
        const card = document.value, declaration = card?.seller_declaration, payment = declaration?.payment;
        if (card?.method !== 'POST' || card.url !== selected.url || card.service_version !== selected.version
          || declaration?.descriptor_version !== 1 || declaration.origin !== endpoint.origin) reject('unsupported');
        if (declaration.registration?.chain_id !== chain.chainId || !equalAddress(declaration.registration?.identity_registry, chain.identityRegistry)
          || declaration.registration?.agent_id !== canonical.agentId) reject('unsupported');
        const primaryAsset = findCeloX402Asset(chain.chainId, payment?.asset);
        if (payment?.protocol !== 'x402' || payment.version !== 2 || payment.scheme !== 'exact'
          || payment.network !== `eip155:${chain.chainId}` || payment.decimals !== 6
          || !primaryAsset
          || typeof payment.amount_atomic !== 'string' || !/^[1-9]\d{0,11}$/.test(payment.amount_atomic) || !address(payment.pay_to)) reject('unsupported');
        /** @type {Array<{ symbol: string, asset: string }> | undefined} */
        let acceptedAssets;
        if (payment.accepted_assets !== undefined) {
          if (!Array.isArray(payment.accepted_assets) || payment.accepted_assets.length === 0 || payment.accepted_assets.length > 8) {
            reject('unsupported');
          }
          const seen = new Set();
          const list = [];
          for (const rawAsset of payment.accepted_assets) {
            const info = findCeloX402Asset(chain.chainId, rawAsset);
            if (!info) continue;
            const key = info.address.toLowerCase();
            if (seen.has(key)) reject('unsupported');
            seen.add(key);
            list.push({ symbol: info.symbol, asset: info.address });
          }
          if (!seen.has(primaryAsset.address.toLowerCase())) reject('unsupported');
          acceptedAssets = list;
        }
        const inputSchema = schema(card.input_schema), outputSchema = schema(card.output_schema);
        const inputSchemaHash = await directDigest(canonicalDirectData(inputSchema), cryptoImpl);
        const outputSchemaHash = await directDigest(canonicalDirectData(outputSchema), cryptoImpl);
        const supported = approvedProfiles.filter(p => p.operationId === card.operation_id && p.serviceVersion === card.service_version && p.path === endpoint.pathname);
        if (supported.length !== 1) reject('unsupported');
        const approved = supported[0];
        try { assertReviewedDirectOperation({ service: approved.operationId, version: approved.serviceVersion, path: approved.path }); }
        catch { reject('unsupported'); }
        const allowedOutputHashes = approvedOutputSchemaHashes(approved);
        if (endpoint.search || !hash(approved.inputSchemaHash) || !allowedOutputHashes
          || inputSchemaHash !== approved.inputSchemaHash || !allowedOutputHashes.includes(outputSchemaHash)
          || approved.recoveryProfile !== 'aigora-private-get-v1' || !['canonical_receipt', 'finalized'].includes(approved.deliveryPolicy)
          || !Number.isSafeInteger(approved.maxTimeoutSeconds) || approved.maxTimeoutSeconds < 1 || approved.maxTimeoutSeconds > 600
          || typeof approved.serviceKey !== 'string' || !/^[\w.:-]{1,128}$/.test(approved.serviceKey)) reject('unsupported');
        const payeeAssociation = equalAddress(payment.pay_to, registration.agentWallet) ? 'registered_agent_wallet' : 'unverified';
        const binding = { agentId: reference.agentDocId, identityRegistry: chain.identityRegistry, registryAgentId: canonical.agentId,
          registrationOwner: registration.owner.toLowerCase(), registeredMetadataURI: registration.tokenURI,
          service: card.operation_id, version: card.service_version, path: approved.path, origin: endpoint.origin,
          chainId: chain.chainId, asset: payment.asset, amount: payment.amount_atomic, payTo: payment.pay_to,
          maxTimeoutSeconds: approved.maxTimeoutSeconds, deliveryPolicy: approved.deliveryPolicy,
          recoveryProfile: approved.recoveryProfile, inputSchemaHash, outputSchemaHash, payeeAssociation };
        // Price provenance is an opaque seller declaration, not a proof or a future-price lease.
        const observation = sellerObservation(declaration);
        if (now() - registration.observedAt > 30_000) reject('unavailable');
        const contractHash = await directDigest(canonicalDirectData({ binding, inputSchema, outputSchema, sellerObservation: observation }), cryptoImpl);
        const registrationEvidence = Object.fromEntries(['chainId', 'identityRegistry', 'agentId', 'owner', 'agentWallet',
          'tokenURI', 'blockNumber', 'blockHash', 'observedAt'].map(key => [key, registration[key]]));
        return { status: 'candidate', serviceKey: approved.serviceKey, reference, binding, contractHash, inputSchema, outputSchema,
          payeeAssociation, sellerObservation: observation, registration: registrationEvidence, documents: [metadata.evidence, document.evidence],
          ...(acceptedAssets ? { acceptedAssets } : {}) };
      }, 30_000, outerSignal);
    } catch (error) { return { status: error?.selectionStatus ?? 'unavailable' }; }
  };
}

const registrationABI = parseAbi([
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
]);
const REGISTRATION_HEAD_LAG_BLOCKS = 3n;

/** Reuses a host-configured read-only client. No default RPC, provider/key or wallet is created.
 * The host transport must enforce response limits/timeouts and retry/spend policy. All getters
 * use one recent explicit block (pinned 3 blocks behind `latest` to survive load-balanced RPC lag),
 * rechecked for a changed hash before returning provenance.
 */
export function createDirectRegistrationReader({ client, chain: rawChain, now = Date.now }) {
  const chain = scope(rawChain);
  return async (rawIdentity, options = /** @type {{signal?: AbortSignal}} */ ({})) => {
    const { signal } = options;
    try {
      const selected = directData(rawIdentity, 1024);
      if (selected.chainId !== chain.chainId || !equalAddress(selected.identityRegistry, chain.identityRegistry)
        || !decimal(selected.agentId)) throw new Error();
      return await bounded(async innerSignal => {
        if (await client.getChainId() !== chain.chainId) throw new Error();
        const latest = await client.getBlock({ blockTag: 'latest' });
        if (typeof latest.number !== 'bigint' || latest.number < 0n) throw new Error();
        const targetNumber = latest.number >= REGISTRATION_HEAD_LAG_BLOCKS
          ? latest.number - REGISTRATION_HEAD_LAG_BLOCKS
          : latest.number;
        const block = targetNumber === latest.number
          ? latest
          : await client.getBlock({ blockNumber: targetNumber });
        if (typeof block.number !== 'bigint' || block.number !== targetNumber || !blockHash(block.hash)
          || typeof block.timestamp !== 'bigint' || Number(block.timestamp) * 1000 > now() + 30_000
          || now() - Number(block.timestamp) * 1000 > 120_000) throw new Error();
        const read = functionName => client.readContract({ address: chain.identityRegistry, abi: registrationABI,
          functionName, args: [BigInt(selected.agentId)], blockNumber: block.number });
        const [owner, tokenURI, wallet] = await Promise.all([read('ownerOf'), read('tokenURI'), read('getAgentWallet')]);
        const final = await client.getBlock({ blockNumber: block.number });
        if (innerSignal.aborted || final.number !== block.number || final.hash !== block.hash || !address(owner)
          || typeof tokenURI !== 'string' || !tokenURI || tokenURI.length > 65536 || !/^0x[\da-f]{40}$/i.test(wallet)) throw new Error();
        return { ...chain, agentId: selected.agentId, owner, agentWallet: /^0x0{40}$/i.test(wallet) ? null : wallet,
          tokenURI, blockNumber: String(block.number), blockHash: block.hash, observedAt: now() };
      }, 5000, signal);
    } catch { throw new Error('registration_unavailable'); }
  };
}
