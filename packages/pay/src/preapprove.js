// Provisional AD-419: Opt-in first-party curated service pre-approval for human-TTY onboard.
// Strictly limited to pinned first-party profiles.json entries on Celo Mainnet (42220), verified
// live via createSelection (on-chain readRegistration + metadata + seller descriptor + Self #197)
// before binding exact 17-field fingerprints per live-verified allowlisted stablecoin.
// Never pre-approves arbitrary catalog sellers, Tier 2 standard x402, or drifted terms.
import { getAddress } from 'viem';
import { MAINNET, rowAsset, rowAssets } from './chain.js';
import { alias, fingerprint, money, readPolicy, recheck, usdc } from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };

export const FIRST_PARTY_ORIGIN = 'https://agents.aigora.org';
export const FIRST_PARTY_SELF_AGENT_ID = '197';
export const FIRST_PARTY_PAY_TO = '0x9478b729d8fe37575fe79fde6259e0179a839d15';
export const FIRST_PARTY_CHAIN_ID = MAINNET.chainId;
export const FIRST_PARTY_IDENTITY_REGISTRY = MAINNET.identityRegistry.toLowerCase();

const LOWER_ADDRESS = /^0x[0-9a-f]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const AGENT_ID_RE = /^[0-9]{1,78}$/;
const POSITIVE_ATOMIC_RE = /^[1-9]\d{0,11}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function allowedProfileOutputHashes(profile) {
  if (typeof profile?.outputSchemaHash !== 'string' || !SHA256_HEX_RE.test(profile.outputSchemaHash)) return null;
  if (profile.outputSchemaHashes === undefined) return Object.freeze([profile.outputSchemaHash]);
  if (!Array.isArray(profile.outputSchemaHashes) || profile.outputSchemaHashes.length === 0
    || profile.outputSchemaHashes.length > 4
    || !profile.outputSchemaHashes.every(h => typeof h === 'string' && SHA256_HEX_RE.test(h))
    || !profile.outputSchemaHashes.includes(profile.outputSchemaHash)) return null;
  return Object.freeze([...new Set(profile.outputSchemaHashes)]);
}

const SERVICE_LABELS = Object.freeze({
  'extract-v2': 'Aigora Web Extract',
  'x-search-v1': 'Aigora X Search',
  'x-user-posts-v1': 'Aigora X User Posts',
  'tube-summary-v2': 'Aigora YouTube Summary',
  'site-brief-v2': 'Aigora Site Brief',
  'celo-explain-v1': 'Aigora Celo Explain',
});

function normalizeHttpsOriginPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.search || parsed.hash) return null;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * List pinned first-party Celo Mainnet curated service profiles eligible for opt-in onboard pre-approval.
 * Strictly filters to `origin === 'https://agents.aigora.org'`, `selfAgentId === '197'`,
 * `payTo === 0x9478...9d15`, `chainId === 42220`, and Mainnet ERC-8004 identity registry.
 * @param {readonly any[]} [profiles]
 */
export function listFirstPartyProfiles(profiles = PROFILES) {
  if (!Array.isArray(profiles)) return Object.freeze([]);
  const out = [];
  for (const profile of profiles) {
    if (!profile || typeof profile !== 'object' || !Array.isArray(profile.providers)) continue;
    if (typeof profile.serviceKey !== 'string' || typeof profile.operationId !== 'string'
      || typeof profile.serviceVersion !== 'string' || typeof profile.path !== 'string') continue;
    const provider = profile.providers.find(q =>
      q && typeof q === 'object'
      && q.chainId === FIRST_PARTY_CHAIN_ID
      && String(q.identityRegistry ?? '').toLowerCase() === FIRST_PARTY_IDENTITY_REGISTRY
      && q.origin === FIRST_PARTY_ORIGIN
      && String(q.payTo ?? '').toLowerCase() === FIRST_PARTY_PAY_TO
      && q.selfAgentId === FIRST_PARTY_SELF_AGENT_ID
      && typeof q.registryAgentId === 'string' && AGENT_ID_RE.test(q.registryAgentId)
      && typeof q.amountAtomic === 'string' && POSITIVE_ATOMIC_RE.test(q.amountAtomic));
    if (!provider) continue;
    const outputSchemaHashes = allowedProfileOutputHashes(profile);
    if (!outputSchemaHashes) continue;
    const payTo = String(provider.payTo).toLowerCase();
    const identityRegistry = String(provider.identityRegistry).toLowerCase();
    const agentDocId = `${FIRST_PARTY_CHAIN_ID}_${identityRegistry}_${provider.registryAgentId}`;
    out.push(Object.freeze({
      serviceKey: profile.serviceKey,
      label: SERVICE_LABELS[profile.serviceKey] ?? profile.serviceKey,
      operationId: profile.operationId,
      serviceVersion: profile.serviceVersion,
      path: profile.path,
      inputSchemaHash: profile.inputSchemaHash,
      outputSchemaHash: profile.outputSchemaHash,
      outputSchemaHashes,
      maxTimeoutSeconds: profile.maxTimeoutSeconds,
      deliveryPolicy: profile.deliveryPolicy,
      recoveryProfile: profile.recoveryProfile,
      chainId: FIRST_PARTY_CHAIN_ID,
      identityRegistry,
      registryAgentId: provider.registryAgentId,
      agentDocId,
      origin: provider.origin,
      payTo,
      checksumPayTo: getAddress(payTo),
      amountAtomic: provider.amountAtomic,
      priceUsd: usdc(provider.amountAtomic),
      selfAgentId: provider.selfAgentId,
      acceptedAssets: Object.freeze(['USDC', 'USDT', 'USAT']),
    }));
  }
  return Object.freeze(out);
}

function skipAll(items, reason) {
  return {
    approved: [],
    skipped: items.map(item => ({ serviceKey: item.serviceKey, label: item.label, reason })),
  };
}

function findCatalogServiceDocId(catalogServices, item) {
  if (!Array.isArray(catalogServices)) return null;
  const expectedUrl = `${item.origin}${item.path}`;
  for (const entry of catalogServices) {
    if (!entry || typeof entry !== 'object') continue;
    const entryAgentDocId = entry.agentDocId ?? entry.agent_doc_id;
    const entryAgentId = entry.agentId ?? entry.agent_id;
    const agentMatches = entryAgentDocId
      ? String(entryAgentDocId) === item.agentDocId
      : String(entryAgentId ?? '') === item.registryAgentId;
    if (!agentMatches) continue;
    if (normalizeHttpsOriginPath(entry.url) !== expectedUrl) continue;
    const serviceDocId = entry.serviceDocId ?? entry.service_doc_id;
    if (typeof serviceDocId === 'string' && serviceDocId.trim()) return serviceDocId.trim();
  }
  return null;
}

async function fetchProfileServices(mcp, agentDocId, profileCache, signal) {
  if (profileCache.has(agentDocId)) return profileCache.get(agentDocId);
  try {
    const res = await mcp.callTool(
      { name: 'get_agent_profile', arguments: { agent_doc_id: agentDocId } },
      undefined,
      signal ? { signal } : undefined,
    );
    const body = res?.content?.[0]?.type === 'text' ? JSON.parse(res.content[0].text) : null;
    if (res?.isError || !body || body.registration_pending === true || body.listed === false || !Array.isArray(body.services)) {
      profileCache.set(agentDocId, null);
      return null;
    }
    profileCache.set(agentDocId, body.services);
    return body.services;
  } catch {
    profileCache.set(agentDocId, null);
    return null;
  }
}

async function resolveServiceDocId(item, { serviceDocIds, catalogServices, mcp, profileCache, signal }) {
  if (serviceDocIds && typeof serviceDocIds[item.serviceKey] === 'string' && serviceDocIds[item.serviceKey].trim()) {
    return serviceDocIds[item.serviceKey].trim();
  }
  const fromCatalog = findCatalogServiceDocId(catalogServices, item);
  if (fromCatalog) return fromCatalog;
  if (mcp && typeof mcp.callTool === 'function') {
    const services = await fetchProfileServices(mcp, item.agentDocId, profileCache, signal);
    if (!Array.isArray(services)) return null;
    const expectedUrl = `${item.origin}${item.path}`;
    const match = services.find(s =>
      s && typeof s === 'object'
      && normalizeHttpsOriginPath(s.url) === expectedUrl
      && String(s.version ?? '') === item.serviceVersion
      && typeof s.service_doc_id === 'string' && s.service_doc_id.trim());
    return match ? match.service_doc_id.trim() : null;
  }
  // When no catalog/MCP lookup source is supplied (direct injected `select` stub in tests), pass serviceKey.
  if (!catalogServices && !serviceDocIds) return item.serviceKey;
  return null;
}

function verifyCandidateAgainstPin(selected, item, perCallCap) {
  const expectedAlias = alias(item.serviceKey, item.agentDocId);
  if (selected.alias !== expectedAlias) return 'alias_mismatch';
  const c = selected.candidate;
  if (!c || typeof c !== 'object') return 'selection_unavailable';
  if (c.chainId !== FIRST_PARTY_CHAIN_ID
    || String(c.identityRegistry ?? '').toLowerCase() !== item.identityRegistry
    || String(c.registryAgentId ?? '') !== item.registryAgentId
    || c.agentId !== item.agentDocId) {
    return 'identity_mismatch';
  }
  if (c.service !== item.operationId || c.version !== item.serviceVersion || c.path !== item.path) {
    return 'service_mismatch';
  }
  if (c.origin !== FIRST_PARTY_ORIGIN) return 'origin_mismatch';
  if (String(c.payTo ?? '').toLowerCase() !== FIRST_PARTY_PAY_TO) return 'payee_mismatch';
  if (c.payeeAssociation !== 'registered_agent_wallet') return 'payee_unverified';
  if (!(selected.selfAgent?.idVerified === true
    && selected.selfAgent?.registryListed === true
    && selected.selfAgent?.id === FIRST_PARTY_SELF_AGENT_ID)) {
    return 'self_agent_mismatch';
  }
  if (typeof c.amount !== 'string' || !POSITIVE_ATOMIC_RE.test(c.amount)) return 'amount_invalid';
  if (c.amount !== item.amountAtomic || selected.listedPriceAtomic !== item.amountAtomic) return 'price_drifted';
  if (BigInt(c.amount) > perCallCap) return 'over_per_call_cap';
  const allowedOutputHashes = Array.isArray(item.outputSchemaHashes) && item.outputSchemaHashes.length > 0
    ? item.outputSchemaHashes
    : [item.outputSchemaHash];
  if (c.inputSchemaHash !== item.inputSchemaHash || !allowedOutputHashes.includes(c.outputSchemaHash)) return 'schema_drifted';
  if (c.deliveryPolicy !== item.deliveryPolicy || c.recoveryProfile !== item.recoveryProfile) return 'policy_drifted';
  if (!Number.isSafeInteger(c.maxTimeoutSeconds) || c.maxTimeoutSeconds < 1 || c.maxTimeoutSeconds > item.maxTimeoutSeconds) {
    return 'timeout_drifted';
  }
  return null;
}

function collectVerifiedAssets(selected, item, row) {
  const c = selected.candidate;
  const primaryInfo = rowAsset(row, c.asset);
  if (!primaryInfo) return null;

  /** @type {Array<{ asset: string, symbol: string }>} */
  const resolved = [];
  const seenKeys = new Set();
  const add = (assetAddr, symbol) => {
    const key = `${symbol}:${assetAddr}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    resolved.push({ asset: assetAddr, symbol });
  };

  if (Array.isArray(selected.acceptedAssets) && selected.acceptedAssets.length > 0) {
    let primaryListed = false;
    for (const entry of selected.acceptedAssets) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.amount !== undefined && String(entry.amount) !== item.amountAtomic) continue;
      const info = rowAsset(row, entry.asset);
      if (!info) continue;
      if (info.address.toLowerCase() === primaryInfo.address.toLowerCase()) {
        primaryListed = true;
        add(c.asset, info.symbol);
        if (info.address !== c.asset) add(info.address, info.symbol);
      } else {
        add(info.address, info.symbol);
      }
    }
    if (!primaryListed) {
      add(c.asset, primaryInfo.symbol);
      if (primaryInfo.address !== c.asset) add(primaryInfo.address, primaryInfo.symbol);
    }
  } else {
    add(c.asset, primaryInfo.symbol);
    if (primaryInfo.address !== c.asset) add(primaryInfo.address, primaryInfo.symbol);
  }
  return resolved;
}

/**
 * Live-verify and record ledger approvals strictly for pinned first-party Celo Mainnet profiles.
 * Approves every live-verified, allowlisted asset offered in `selected.acceptedAssets` (checked via
 * `rowAsset(row, a.asset)`, defaulting to `[selected.candidate.asset]`) using exact 17-field fingerprints.
 * @param {{
 *   ledger: any,
 *   policy: any,
 *   select: (ref: { agentDocId: string, serviceDocId: string }, opts?: { signal?: AbortSignal }) => Promise<any>,
 *   row?: import('./chain.js').NetworkRow,
 *   now?: () => number,
 *   signal?: AbortSignal,
 *   profiles?: readonly any[],
 *   mcp?: any,
 *   catalogServices?: readonly any[],
 *   serviceDocIds?: Record<string, string>,
 *   expectedPolicySha256?: string,
 * }} opts
 */
export async function preapproveFirstPartyServices({
  ledger,
  policy,
  select,
  row = MAINNET,
  now = Date.now,
  signal = undefined,
  profiles = PROFILES,
  mcp = undefined,
  catalogServices = undefined,
  serviceDocIds = undefined,
  expectedPolicySha256 = undefined,
}) {
  const items = listFirstPartyProfiles(profiles);
  if (items.length === 0) return { approved: [], skipped: [] };

  if (!row || row.chainId !== FIRST_PARTY_CHAIN_ID || row.name !== MAINNET.name) {
    return skipAll(items, 'network_unsupported');
  }
  if (!policy || typeof policy !== 'object'
    || policy.chainId !== FIRST_PARTY_CHAIN_ID || policy.network !== MAINNET.name
    || typeof policy.wallet !== 'string' || !LOWER_ADDRESS.test(policy.wallet) || policy.wallet === ZERO_ADDRESS) {
    return skipAll(items, 'policy_invalid');
  }
  let perCallCap;
  try { perCallCap = money(policy.caps?.perCallAtomic); }
  catch { return skipAll(items, 'policy_invalid'); }

  const at = typeof now === 'function' ? now() : Date.now();
  if (!Number.isSafeInteger(policy.validFromMs) || !Number.isSafeInteger(policy.validUntilMs)
    || at < policy.validFromMs || at >= policy.validUntilMs) {
    return skipAll(items, 'policy_expired');
  }
  if (!ledger || typeof ledger.approveBatch !== 'function' || typeof ledger.check !== 'function') {
    return skipAll(items, 'ledger_unavailable');
  }
  if (typeof ledger.currentWallet === 'function' && ledger.currentWallet() !== policy.wallet) {
    return skipAll(items, 'policy_untrusted');
  }
  const initialCheck = ledger.check(recheck({ [row.name]: row }));
  if (initialCheck?.result === 'stop') {
    return skipAll(items, initialCheck.code ?? 'policy_untrusted');
  }
  if (initialCheck?.wallet !== policy.wallet || !initialCheck?.policySha256) {
    return skipAll(items, 'policy_untrusted');
  }
  const initialPolicySha256 = expectedPolicySha256 ?? initialCheck.policySha256;
  if (expectedPolicySha256 && initialCheck.policySha256 !== expectedPolicySha256) {
    return skipAll(items, 'policy_changed');
  }
  if (typeof ledger.policyBytes === 'function') {
    const parsedLive = readPolicy(ledger.policyBytes());
    const livePolicy = parsedLive.value;
    if (!livePolicy || (expectedPolicySha256 && parsedLive.sha256 !== expectedPolicySha256)
      || livePolicy.wallet !== policy.wallet
      || livePolicy.validFromMs !== policy.validFromMs
      || livePolicy.validUntilMs !== policy.validUntilMs
      || livePolicy.caps?.perCallAtomic !== policy.caps?.perCallAtomic
      || livePolicy.caps?.dailyAtomic !== policy.caps?.dailyAtomic
      || livePolicy.caps?.totalAtomic !== policy.caps?.totalAtomic
      || livePolicy.burst?.count !== policy.burst?.count
      || livePolicy.burst?.windowSeconds !== policy.burst?.windowSeconds) {
      return skipAll(items, 'policy_changed');
    }
  }
  if (typeof select !== 'function') {
    return skipAll(items, 'selection_unavailable');
  }

  /** @type {Array<{ item: any, selected: any, prints: Array<{ fingerprint: string, symbol: string, asset: string }>, approvedSymbols: string[] }>} */
  const staged = [];
  const skipped = [];
  const profileCache = new Map();

  for (const item of items) {
    if (signal?.aborted) {
      skipped.push({ serviceKey: item.serviceKey, label: item.label, reason: 'request_aborted' });
      continue;
    }
    if (BigInt(item.amountAtomic) > perCallCap) {
      skipped.push({ serviceKey: item.serviceKey, label: item.label, reason: 'over_per_call_cap' });
      continue;
    }
    const serviceDocId = await resolveServiceDocId(item, { serviceDocIds, catalogServices, mcp, profileCache, signal });
    if (!serviceDocId) {
      skipped.push({ serviceKey: item.serviceKey, label: item.label, reason: 'service_not_found' });
      continue;
    }
    let selected;
    try {
      selected = await select({ agentDocId: item.agentDocId, serviceDocId }, signal ? { signal } : undefined);
    } catch {
      skipped.push({
        serviceKey: item.serviceKey,
        label: item.label,
        reason: signal?.aborted ? 'request_aborted' : 'selection_unavailable',
      });
      continue;
    }
    if (!selected || selected.code || !selected.candidate) {
      skipped.push({
        serviceKey: item.serviceKey,
        label: item.label,
        reason: typeof selected?.code === 'string' ? selected.code : 'selection_unavailable',
      });
      continue;
    }
    const driftReason = verifyCandidateAgainstPin(selected, item, perCallCap);
    if (driftReason) {
      skipped.push({ serviceKey: item.serviceKey, label: item.label, reason: driftReason });
      continue;
    }
    const verifiedAssets = collectVerifiedAssets(selected, item, row);
    if (!verifiedAssets || verifiedAssets.length === 0) {
      skipped.push({ serviceKey: item.serviceKey, label: item.label, reason: 'unsupported_asset' });
      continue;
    }
    /** @type {Array<{ fingerprint: string, symbol: string, asset: string }>} */
    const prints = [];
    const seenPrints = new Set();
    let invalidCandidate = false;
    for (const entry of verifiedAssets) {
      let print;
      try {
        print = fingerprint({ ...selected.candidate, asset: entry.asset });
      } catch {
        invalidCandidate = true;
        break;
      }
      if (!seenPrints.has(print)) {
        seenPrints.add(print);
        prints.push({ fingerprint: print, symbol: entry.symbol, asset: entry.asset.toLowerCase() });
      }
    }
    if (invalidCandidate || prints.length === 0) {
      skipped.push({ serviceKey: item.serviceKey, label: item.label, reason: 'policy_invalid' });
      continue;
    }
    const approvedSymbols = [...new Set(prints.map(p => p.symbol))];
    staged.push({ item, selected, prints, approvedSymbols });
  }

  if (staged.length === 0) {
    return { approved: [], skipped };
  }

  /** @type {Array<{ seller: string, alias: string, fingerprint: string, asset: string }>} */
  const batchEntries = [];
  for (const entry of staged) {
    for (const p of entry.prints) {
      batchEntries.push({
        seller: entry.selected.candidate.agentId,
        alias: entry.selected.alias,
        fingerprint: p.fingerprint,
        asset: p.asset,
      });
    }
  }

  try {
    ledger.approveBatch(
      {
        wallet: policy.wallet,
        entries: batchEntries,
        expectedPolicySha256: initialPolicySha256,
      },
      recheck({ [row.name]: row }),
    );
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'ledger_unavailable';
    return skipAll(items, code);
  }

  const approved = staged.map(({ item, selected, prints, approvedSymbols }) => ({
    serviceKey: item.serviceKey,
    label: item.label,
    agentDocId: item.agentDocId,
    alias: selected.alias,
    amountAtomic: selected.candidate.amount,
    assets: approvedSymbols,
    fingerprints: prints.map(p => p.fingerprint),
  }));

  return { approved, skipped };
}

/**
 * Check whether every pinned first-party curated service already has active approvals covering
 * every canonical allowlisted asset address on `row` (e.g. USDC, USD₮, USA₮ on Celo Mainnet)
 * for the current policy window. Uses canonical lowercase asset addresses rather than row counts
 * so mixed-case primary fingerprints or partial 2-token coverage never falsely pass as 3-token coverage.
 * @param {{ ledger: any, policy: any, profiles?: readonly any[], row?: import('./chain.js').NetworkRow }} opts
 * @returns {boolean}
 */
export function areFirstPartyProfilesApproved({ ledger, policy, profiles = PROFILES, row = MAINNET }) {
  const items = listFirstPartyProfiles(profiles);
  if (items.length === 0 || !ledger || !policy || typeof policy.wallet !== 'string' || !Number.isSafeInteger(policy.validFromMs)) {
    return false;
  }
  const requiredAddresses = rowAssets(row).map(a => a.address.toLowerCase());
  if (requiredAddresses.length === 0) return false;
  if (typeof ledger.approvalEntries !== 'function') return false;
  const rows = ledger.approvalEntries(policy.wallet, { sinceMs: policy.validFromMs });
  /** @type {Map<string, Set<string>>} */
  const assetsByAlias = new Map();
  for (const r of rows) {
    if (typeof r.asset !== 'string' || !r.asset.trim()) continue;
    const key = `${r.seller}\n${r.service_key}`;
    let set = assetsByAlias.get(key);
    if (!set) {
      set = new Set();
      assetsByAlias.set(key, set);
    }
    set.add(r.asset.trim().toLowerCase());
  }
  return items.every(item => {
    const key = `${item.agentDocId}\n${alias(item.serviceKey, item.agentDocId)}`;
    const set = assetsByAlias.get(key);
    return Boolean(set && requiredAddresses.every(addr => set.has(addr)));
  });
}
