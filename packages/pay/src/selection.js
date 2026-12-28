// Row discovery MCP client (auto-reconnecting on session drop/404) & trusted selection/revalidation adapters.
import { createHash, webcrypto } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDirectSelectionResolver } from '@aigora/sdk/direct';
import { MAINNET, ROW, registrationReader } from './chain.js';
import { alias, listedPriceAtomic } from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };
import { sanitizeDisplayText } from './browser.js';

const pathOf = url => { try { return new URL(url).pathname; } catch { return null; } };
const isNonZeroAddress = value => typeof value === 'string' && /^0x[\da-f]{40}$/i.test(value) && !/^0x0{40}$/i.test(value);
const equalAddress = (a, b) => isNonZeroAddress(a) && isNonZeroAddress(b) && a.toLowerCase() === b.toLowerCase();
const isUint256Decimal = value => typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value) && BigInt(value) < 2n ** 256n;
const isSha256Hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isBlockHash = value => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value) && !/^0x0{64}$/i.test(value);
const ALLOWED_TIER2_TRANSPORTS = new Set(['web', 'rest', 'x402', 'http', 'https', '']);
const GENERIC_PROTOCOL_TITLES = new Set(['web', 'rest', 'x402', 'http', 'https', 'mcp', 'a2a']);
const SELF_REGISTRY_ABI = [
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ name: '', type: 'address' }] },
  { type: 'function', name: 'hasHumanProof', stateMutability: 'view', inputs: [{ name: 'agentId', type: 'uint256' }], outputs: [{ name: '', type: 'bool' }] },
  { type: 'function', name: 'isProofFresh', stateMutability: 'view', inputs: [{ name: 'agentId', type: 'uint256' }], outputs: [{ name: '', type: 'bool' }] },
  { type: 'function', name: 'getProofProvider', stateMutability: 'view', inputs: [{ name: 'agentId', type: 'uint256' }], outputs: [{ name: '', type: 'address' }] },
  { type: 'function', name: 'selfProofProvider', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
];
async function defaultVerifySelfAgentOnChain({ rpc, row, selfAgentId, expectedOwner, signal }) {
  if (!isNonZeroAddress(row?.selfRegistry) || !isNonZeroAddress(expectedOwner) || !isUint256Decimal(String(selfAgentId ?? '')) || typeof rpc?.readContract !== 'function') {
    return false;
  }
  try {
    const id = BigInt(String(selfAgentId));
    const call = (functionName, args = []) => rpc.readContract({
      address: row.selfRegistry,
      abi: SELF_REGISTRY_ABI,
      functionName,
      args,
      ...(signal ? { signal } : {}),
    });
    const [owner, hasProof, fresh, proofProvider, selfProvider] = await Promise.all([
      call('ownerOf', [id]),
      call('hasHumanProof', [id]),
      call('isProofFresh', [id]),
      call('getProofProvider', [id]),
      call('selfProofProvider'),
    ]);
    return hasProof === true
      && fresh === true
      && equalAddress(owner, expectedOwner)
      && equalAddress(proofProvider, selfProvider);
  } catch {
    return false;
  }
}
const RECONNECTABLE_SOCKET_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function baseServiceName(service, agentName, fallbackId) {
  for (const candidate of [service?.title, service?.name]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed && !GENERIC_PROTOCOL_TITLES.has(trimmed.toLowerCase())) {
      return sanitizeDisplayText(trimmed, 120);
    }
  }
  if (agentName) return sanitizeDisplayText(agentName, 120);
  return sanitizeDisplayText(service?.title || service?.name || service?.id || fallbackId, 120);
}

function meaningfulServiceName(service, profile, serviceUrl, fallbackId) {
  const agentName = typeof profile?.name === 'string' ? profile.name.trim() : '';
  const base = baseServiceName(service, agentName, fallbackId);
  const siblings = Array.isArray(profile?.services) ? profile.services : [];
  if (siblings.length > 1) {
    const baseLower = base.toLowerCase();
    const hasCollision = siblings.filter(sibling => baseServiceName(sibling, agentName, sibling?.service_doc_id || '').toLowerCase() === baseLower).length > 1;
    const pathname = pathOf(serviceUrl);
    if (hasCollision && pathname && pathname !== '/' && pathname.length <= 48) {
      const suffix = ` (${sanitizeDisplayText(pathname, 48)})`;
      const maxBase = Math.max(1, 120 - suffix.length);
      return sanitizeDisplayText(`${sanitizeDisplayText(base, maxBase)}${suffix}`, 120);
    }
  }
  return base;
}

function parseCatalogIdentity(agentDocId, row) {
  if (typeof agentDocId !== 'string' || agentDocId.length > 160 || !row || !isNonZeroAddress(row.identityRegistry)) return null;
  const match = /^(42220|11142220)_(0x[\da-f]{40})_(0|[1-9]\d{0,77})$/.exec(agentDocId);
  if (!match || Number(match[1]) !== row.chainId || match[2] !== row.identityRegistry.toLowerCase() || !isUint256Decimal(match[3])) {
    return null;
  }
  return { chainId: row.chainId, identityRegistry: row.identityRegistry.toLowerCase(), agentId: match[3] };
}

function isStrictHttpsUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || value !== value.trim() || /[\x00-\x20\x7f]/.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash && (!parsed.port || parsed.port === '443');
  } catch {
    return false;
  }
}

function parseBoundedMetadataJson(text, maxBytes = 32 * 1024, maxDepth = 12) {
  if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text, 'utf8') > maxBytes) return null;
  let depth = 0, quoted = false, escaped = false;
  for (const ch of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === '{' || ch === '[') {
      if (++depth > maxDepth) return null;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
    }
  }
  try {
    const parsed = JSON.parse(text, (key, val) => (key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : val));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function validApiKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 512 && /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : null;
}

/** Scope an AIGORA_API_KEY strictly to the matching deployment origin:
 * when AIGORA_MCP_URL is unset, only MAINNET receives it; when set, only the origin-matching row receives it. */
export function apiKeyForRow(row, rawApiKey, rawMcpUrl = undefined) {
  const key = validApiKey(rawApiKey);
  if (!key || !row?.mcpUrl) return null;
  if (typeof rawMcpUrl === 'string' && rawMcpUrl.trim()) {
    let targetOrigin;
    try { targetOrigin = new URL(rawMcpUrl.trim()).origin; } catch { return null; }
    return new URL(row.mcpUrl).origin === targetOrigin ? key : null;
  }
  return row.name === MAINNET.name ? key : null;
}

function isReconnectableMcpError(error) {
  if (!error) return false;
  const seen = new Set();
  let cur = error;
  let reconnectable = false;
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object' && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (cur.name === 'AbortError' || cur.code === 'ABORT_ERR') return false;
    const numCode = Number(cur.code ?? cur.status ?? cur.statusCode);
    if (numCode === 404 || numCode === 410 || numCode === -32000) {
      reconnectable = true;
    } else if (typeof cur.code === 'string' && RECONNECTABLE_SOCKET_CODES.has(cur.code)) {
      reconnectable = true;
    } else if (/\b404\b|session|not connected|connection closed|transport closed|ECONNRESET|EPIPE|UND_ERR_SOCKET|other side closed|socket hang up/i.test(String(cur.message ?? ''))) {
      reconnectable = true;
    }
    cur = cur.cause;
  }
  return reconnectable;
}

/** The row's discovery MCP, connected on first use (`get_agent_profile` only).
 * When a valid `AIGORA_API_KEY` is provided, sends it as a Bearer header ONLY to `row.mcpUrl`.
 * Automatically resets its cached connection on `client.onclose`, transport close/error, or HTTP 404 session loss
 * and retries once on a fresh session so long-lived MCP bridges recover transparently.
 * @param {import('./chain.js').NetworkRow} [row]
 * @param {string | null} [apiKey]
 * @param {(url: URL, options?: any) => any} [createTransport]
 * @param {{ clientName?: string, clientVersion?: string }} [clientInfo] */
export function rowMcp(
  row = ROW,
  apiKey = null,
  createTransport = (url, options) => new StreamableHTTPClientTransport(url, options),
  clientInfo = undefined,
) {
  /** @type {Promise<Client> | undefined} */
  let connected;
  let closed = false;
  /** @type {Promise<void> | null} */
  let closePromise = null;
  const key = validApiKey(apiKey);
  const requestInit = key ? { headers: { authorization: `Bearer ${key}` } } : undefined;
  const name = typeof clientInfo?.clientName === 'string' && clientInfo.clientName ? clientInfo.clientName : 'aigora-pay';
  const version = typeof clientInfo?.clientVersion === 'string' && clientInfo.clientVersion ? clientInfo.clientVersion : '0.0.0';

  const resetIfCurrent = (pending, client = null) => {
    if (connected === pending) connected = undefined;
    if (client) void client.close?.().catch(() => {});
  };

  function connectClient() {
    if (connected) return connected;
    /** @type {Promise<Client>} */
    let pending;
    pending = (async () => {
      const client = new Client({ name, version });
      const transport = createTransport(new URL(row.mcpUrl), requestInit ? { requestInit } : undefined);
      client.onclose = () => resetIfCurrent(pending);
      if (transport && typeof transport === 'object') {
        const prevOnClose = transport.onclose;
        transport.onclose = (...args) => {
          resetIfCurrent(pending);
          return prevOnClose?.(...args);
        };
      }
      await client.connect(transport);
      if (closed) {
        await client.close?.().catch(() => {});
        throw new Error('mcp_closed');
      }
      return client;
    })().catch(error => {
      if (connected === pending) connected = undefined;
      throw error;
    });
    connected = pending;
    return pending;
  }

  const raceAbort = (promise, signal) => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(Object.assign(new Error('request_aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error('request_aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  };

  return {
    async callTool(params, schema, options) {
      if (closed) throw new Error('mcp_closed');
      let pending = null;
      let client = null;
      try {
        pending = connectClient();
        client = await raceAbort(pending, options?.signal);
        return await client.callTool(params, schema, options);
      } catch (error) {
        if (closed || options?.signal?.aborted) throw error;
        if (!isReconnectableMcpError(error)) throw error;
        if (pending) resetIfCurrent(pending, client);
        pending = connectClient();
        client = await raceAbort(pending, options?.signal);
        return client.callTool(params, schema, options);
      }
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      const pending = connected;
      connected = undefined;
      closePromise = (async () => {
        if (!pending) return;
        try {
          const client = await pending;
          await client?.close?.();
        } catch { /* ignore failed connect / close errors during shutdown */ }
      })();
      return closePromise;
    },
  };
}

/** The row MCP's get_agent_profile, by agent_doc_id only. A delisted agent is null. */
async function getAgentProfile(mcp, agentDocId, signal) {
  const result = await mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: agentDocId } }, undefined, { signal });
  const body = result?.content?.[0]?.type === 'text' ? JSON.parse(result.content[0].text) : null;
  if (result?.isError) {
    if (body?.error === 'NOT_FOUND') return null;
    throw new Error('unavailable');
  }
  return body;
}

/** Trusted selection (Story 4.2) over host adapters: the row MCP client, a read-only row RPC client
 * and the SDK document reader. Resolves `{agentDocId, serviceDocId}` into the per-call
 * `{alias, candidate, listedPriceAtomic}`, or `{code}`. Provider qualification is decide()'s S9.
 * @param {{ row?: import('./chain.js').NetworkRow, mcp: any, rpc: any, readPublicDocument: any, profiles?: any[], liveCatalog?: boolean, now?: () => number, verifySelfAgentOnChain?: Function }} opts */
export function createSelection({ row = ROW, mcp, rpc, readPublicDocument, profiles = PROFILES, liveCatalog = false, now = Date.now, verifySelfAgentOnChain = undefined }) {
  const readRegistration = registrationReader(rpc, now, row);
  const verifySelf = typeof verifySelfAgentOnChain === 'function' ? verifySelfAgentOnChain : defaultVerifySelfAgentOnChain;
  /** @param {{ agentDocId: string, serviceDocId: string }} reference @param {{ signal?: AbortSignal }} [opts] */
  async function select(reference, opts = undefined) {
    /** @type {any} */
    let service;
    let unknown = false, seller, selfAgent;
    /** @type {any} */
    let observedProfile = null;
    /** @type {any} */
    let observedReg = null;
    /** @type {any} */
    let observedMetadata = null;
    const readProfile = async (agentDocId, { signal }) => {
      const profile = await getAgentProfile(mcp, agentDocId, signal);
      if (!profile || profile.registration_pending === true || profile.listed === false) return null;
      observedProfile = profile;
      // S5 (OA-314 / OA-453 Rule 3 on Mainnet): the profile's Self Agent ID, verified, in this row's Self registry.
      const identity = profile.self_agent_identity;
      seller = { name: sanitizeDisplayText(profile.name, 120) };
      selfAgent = { id: typeof identity?.self_agent_id === 'string' ? identity.self_agent_id : null,
        idVerified: identity?.verified === true && typeof identity?.self_agent_id === 'string',
        registryListed: !!row.selfRegistry && String(identity?.registry ?? '').toLowerCase() === row.selfRegistry.toLowerCase() };
      service = (Array.isArray(profile.services) ? profile.services : []).find(entry => entry?.service_doc_id === reference.serviceDocId);
      // Refuse an unknown or unreviewed service here, before any registration, metadata or seller read.
      unknown = !service || !profiles.some(p => p.serviceVersion === service.version && p.path === pathOf(service.url));
      return unknown ? null : profile;
    };
    const observeRegistration = async (canonical, regOpts) => {
      const reg = await readRegistration(canonical, regOpts);
      observedReg = reg;
      return reg;
    };
    const observePublicDocument = async (target, docOpts) => {
      const doc = await readPublicDocument(target, docOpts);
      if (target?.kind === 'metadata' && typeof doc?.text === 'string') {
        observedMetadata = parseBoundedMetadataJson(doc.text);
      }
      return doc;
    };
    const resolved = await createDirectSelectionResolver({ chain: row, profiles, readProfile,
      readRegistration: observeRegistration, readPublicDocument: observePublicDocument, now, cryptoImpl: webcrypto })(
      reference,
      opts?.signal ? { signal: opts.signal } : undefined,
    );
    if (unknown) return { code: 'unknown_service' };
    if (resolved.status !== 'candidate') {
      if (resolved.status === 'stale' && observedProfile && observedReg && observedMetadata
        && observedProfile.metadata?.dirty !== true
        && equalAddress(observedReg.owner, observedProfile.owner)
        && (observedProfile.agent_wallet == null || equalAddress(observedReg.agentWallet, observedProfile.agent_wallet))
        && observedMetadata.active !== false) {
        // Distinguish missing Tier 1 qualification (omitted active / x402Support, or Tier 2 HTTP transport / omitted version)
        // from stale registration evidence (dirty metadata, owner/wallet drift, active: false, or URL missing from tokenURI).
        const serviceUrl = typeof service?.url === 'string' ? service.url.trim() : '';
        const hasCanonical = Array.isArray(observedMetadata.services) && observedMetadata.services.length > 0;
        const rawEntries = hasCanonical ? observedMetadata.services : observedMetadata.endpoints;
        const matchingEntries = serviceUrl && Array.isArray(rawEntries)
          ? rawEntries.slice(0, 64).filter(entry => {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
              const rawEndpoint = hasCanonical ? entry.endpoint : entry.url;
              return typeof rawEndpoint === 'string' && rawEndpoint.trim() === serviceUrl;
            })
          : [];
        if (matchingEntries.length > 0) {
          const tier1MetadataFlagsMissing = observedMetadata.active !== true || observedMetadata.x402Support !== true;
          const hasDisallowedTransport = !matchingEntries.some(entry => {
            const proto = String((hasCanonical ? entry.name : (entry.type ?? entry.transport)) ?? '').trim().toLowerCase();
            return ALLOWED_TIER2_TRANSPORTS.has(proto);
          });
          const hasTier2OnlyEntry = matchingEntries.some(entry => {
            const proto = String((hasCanonical ? entry.name : (entry.type ?? entry.transport)) ?? '').trim().toLowerCase();
            if (!ALLOWED_TIER2_TRANSPORTS.has(proto)) return false;
            return ['http', 'https', ''].includes(proto) || typeof entry.version !== 'string' || !entry.version.trim();
          });
          if (tier1MetadataFlagsMissing || hasDisallowedTransport || hasTier2OnlyEntry) {
            return { code: 'unsupported' };
          }
        }
      }
      return { code: resolved.status === 'unavailable' ? 'selection_unavailable' : resolved.status };
    }
    const reg = resolved.registration;
    return {
      alias: alias(resolved.serviceKey, reference.agentDocId),
      candidate: resolved.binding,
      ...(resolved.acceptedAssets ? { acceptedAssets: resolved.acceptedAssets } : {}),
      inputSchema: resolved.inputSchema,
      listedPriceAtomic: listedPriceAtomic(service?.price_usdc),
      seller,
      selfAgent,
      ...(liveCatalog ? {
        catalogAdmitted: true,
        catalogPin: {
          chainId: reg.chainId,
          identityRegistry: reg.identityRegistry,
          registryAgentId: reg.agentId,
          origin: resolved.binding.origin,
          registrationOwner: reg.owner,
        },
      } : {}),
    };
  }
  /**
   * Verified catalog lookup for Tier 2 standard x402 fallback (Provisional AD-410 @aigora/mcp@0.4.1):
   * validates `agentDocId` against `row.chainId`/`row.identityRegistry`, rejects `metadata.dirty === true`,
   * reads single-block on-chain `ownerOf`/`tokenURI`/`getAgentWallet` via Forno `rpc`, verifies cached
   * `owner`/`agent_wallet` and on-chain `tokenURI` metadata (`active !== false` + `service.url` presence),
   * requires non-zero `reg.agentWallet` strictly (never falling back to `reg.owner`), and verifies Self Agent ID
   * live on-chain against `row.selfRegistry`.
   */
  select.lookupService = async (reference, opts = undefined) => {
    if (!reference || typeof reference.serviceDocId !== 'string' || !reference.serviceDocId || reference.serviceDocId.length > 256) {
      return { code: 'invalid_reference' };
    }
    const canonical = parseCatalogIdentity(reference.agentDocId, row);
    if (!canonical) return { code: 'invalid_reference' };

    let profile;
    try {
      profile = await getAgentProfile(mcp, reference.agentDocId, opts?.signal);
    } catch {
      return { code: opts?.signal?.aborted ? 'request_aborted' : 'selection_unavailable' };
    }
    if (!profile || profile.registration_pending === true || profile.listed === false) return { code: 'not_found' };
    if (profile.agent_doc_id !== reference.agentDocId || profile.chainId !== row.chainId
      || !equalAddress(profile.contract_addr, row.identityRegistry) || String(profile.agentId) !== canonical.agentId) {
      return { code: 'invalid_reference' };
    }
    if (profile.metadata?.dirty === true) return { code: 'stale' };
    if (!Array.isArray(profile.services) || profile.services.length > 256) return { code: 'invalid_reference' };

    const serviceMatches = profile.services.filter(entry => entry?.service_doc_id === reference.serviceDocId);
    if (!serviceMatches.length) return { code: 'not_found' };
    if (serviceMatches.length !== 1) return { code: 'invalid_reference' };
    const service = serviceMatches[0];
    if (typeof service.url !== 'string' || !service.url.trim()) return { code: 'unsupported' };
    const serviceUrl = service.url.trim();
    if (!isStrictHttpsUrl(serviceUrl)) return { code: 'unsupported' };

    if (typeof readPublicDocument !== 'function') return { code: 'selection_unavailable' };

    let reg;
    try {
      reg = await readRegistration(canonical, opts?.signal ? { signal: opts.signal } : undefined);
    } catch {
      return { code: opts?.signal?.aborted ? 'request_aborted' : 'selection_unavailable' };
    }
    if (!reg || reg.chainId !== row.chainId || !equalAddress(reg.identityRegistry, row.identityRegistry)
      || reg.agentId !== canonical.agentId || !isNonZeroAddress(reg.owner)
      || (reg.agentWallet !== null && !isNonZeroAddress(reg.agentWallet))
      || !isUint256Decimal(reg.blockNumber) || !isBlockHash(reg.blockHash)
      || !Number.isFinite(reg.observedAt) || now() - reg.observedAt < 0 || now() - reg.observedAt > 30_000
      || typeof reg.tokenURI !== 'string' || !reg.tokenURI || reg.tokenURI.length > 65536) {
      return { code: 'selection_unavailable' };
    }
    if (!equalAddress(reg.owner, profile.owner)
      || (profile.agent_wallet != null && !equalAddress(reg.agentWallet, profile.agent_wallet))) {
      return { code: 'stale' };
    }

    let doc;
    try {
      doc = await readPublicDocument({ uri: reg.tokenURI, kind: 'metadata' }, opts?.signal ? { signal: opts.signal } : undefined);
    } catch {
      return { code: opts?.signal?.aborted ? 'request_aborted' : 'selection_unavailable' };
    }
    if (!doc || !['https', 'inline', 'cid-verified'].includes(doc.integrity)) return { code: 'unsupported' };
    if (!Number.isFinite(doc.fetchedAt) || now() - doc.fetchedAt < 0 || now() - doc.fetchedAt > 30_000
      || typeof doc.text !== 'string' || !isSha256Hex(doc.contentHash)
      || doc.contentHash !== createHash('sha256').update(doc.text, 'utf8').digest('hex')) {
      return { code: 'selection_unavailable' };
    }
    const metadata = parseBoundedMetadataJson(doc.text);
    if (!metadata) return { code: 'unsupported' };
    if (metadata.active === false) return { code: 'stale' };

    // AD-077 dual read: canonical services[].endpoint vs legacy endpoints[].url; relax blank version & HTTP transport names for external ERC-8004 agents.
    const canonicalServices = Array.isArray(metadata.services) && metadata.services.length > 0;
    const rawEntries = canonicalServices ? metadata.services : metadata.endpoints;
    if (!Array.isArray(rawEntries)) return { code: 'unsupported' };
    const entries = rawEntries.slice(0, 64);
    let matchedUrl = false;
    let matchedAllowedTransport = false;
    /** @type {any} */
    let matchedEntry = null;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rawEndpoint = canonicalServices ? entry.endpoint : entry.url;
      const endpointUrl = typeof rawEndpoint === 'string' ? rawEndpoint.trim() : '';
      if (endpointUrl !== serviceUrl) continue;
      matchedUrl = true;
      const proto = String((canonicalServices ? entry.name : (entry.type ?? entry.transport)) ?? '').trim().toLowerCase();
      if (ALLOWED_TIER2_TRANSPORTS.has(proto)) {
        matchedAllowedTransport = true;
        matchedEntry = entry;
        break;
      }
    }
    if (matchedUrl && !matchedAllowedTransport) return { code: 'unsupported' };
    if (!matchedAllowedTransport) return { code: 'stale' };
    if (now() - reg.observedAt > 30_000) return { code: 'selection_unavailable' };

    const hasAgentWallet = isNonZeroAddress(reg.agentWallet);
    const expectedPayee = hasAgentWallet ? reg.agentWallet.toLowerCase() : undefined;
    const payeeAssociation = hasAgentWallet ? 'registered_agent_wallet' : 'payee_not_set';
    const registration = {
      agentId: canonical.agentId,
      owner: reg.owner.toLowerCase(),
      agentWallet: hasAgentWallet ? reg.agentWallet.toLowerCase() : null,
      tokenURI: reg.tokenURI,
      blockNumber: reg.blockNumber,
      blockHash: reg.blockHash,
      observedAt: reg.observedAt,
    };
    const identity = profile.self_agent_identity;
    const selfId = identity?.self_agent_id != null && isUint256Decimal(String(identity.self_agent_id))
      ? String(identity.self_agent_id)
      : null;
    const registryListed = !!row.selfRegistry && String(identity?.registry ?? '').toLowerCase() === row.selfRegistry.toLowerCase();
    const idVerified = selfId && registryListed
      ? (await verifySelf({ rpc, row, selfAgentId: selfId, expectedOwner: reg.owner, signal: opts?.signal }).catch(() => false)) === true
      : false;
    const hasServiceMethod = service.method !== undefined && service.method !== null
      && (typeof service.method !== 'string' || service.method.trim().length > 0);
    return {
      profile,
      service,
      url: serviceUrl,
      method: hasServiceMethod ? service.method : matchedEntry?.method,
      sellerName: sanitizeDisplayText(profile.name, 120) || sanitizeDisplayText(reference.agentDocId, 120),
      serviceName: meaningfulServiceName(service, profile, serviceUrl, reference.serviceDocId),
      listedPriceAtomic: listedPriceAtomic(service.price_usdc),
      selfAgent: {
        id: selfId,
        idVerified,
        registryListed,
      },
      registration,
      expectedPayee,
      payeeAssociation,
    };
  };
  select.close = () => mcp?.close?.();
  return select;
}

/** Deepened per-call selection session owning the 15 s intra-call TTL cache and mandatory live pre-sign revalidation.
 * @param {{ select: Function, row: import('./chain.js').NetworkRow, reference: { agentDocId: string, serviceDocId: string }, initial: any, preferredAsset?: string, now?: () => number, ttlMs?: number }} opts */
export function createSelectionSession({ select, row, reference, initial, preferredAsset = undefined, now = Date.now, ttlMs = 15_000 }) {
  const state = {
    reference,
    row,
    alias: initial.alias,
    candidate: initial.candidate,
    ...(initial.acceptedAssets ? { acceptedAssets: initial.acceptedAssets } : {}),
    ...(preferredAsset ? { preferredAsset } : {}),
    listedPriceAtomic: initial.listedPriceAtomic,
    seller: initial.seller,
    selfAgent: initial.selfAgent,
    ...(initial.catalogAdmitted !== undefined ? { catalogAdmitted: initial.catalogAdmitted, catalogPin: initial.catalogPin } : {}),
  };
  let freshAt = now();
  let preSignPhase = false;
  return {
    state,
    beginPreSign() {
      preSignPhase = true;
      freshAt = -Infinity;
    },
    invalidate() {
      freshAt = -Infinity;
    },
    async revalidate(opts = undefined) {
      const at = now();
      if (!preSignPhase && freshAt <= at && (at - freshAt) < ttlMs) {
        const listedOk = state.listedPriceAtomic === state.candidate.amount;
        const selfOk = !row?.selfRegistry
          || (state.selfAgent?.idVerified === true && state.selfAgent.registryListed === true);
        if (listedOk && selfOk) return { binding: state.candidate };
      }
      const fresh = await revalidator(select, state)(opts);
      freshAt = now();
      return fresh;
    },
  };
}

/** The continuation's `revalidate`: re-resolve this call's reference, keep the context current, compare by alias,
 * and require the listed price to still match. On a row that requires Self (Mainnet, OA-314), every revalidation, including the last one before signing, also
 * requires the seller's Self Agent ID to stay verified, in the row's registry, and unchanged. */
export const revalidator = (select, context) => async (opts = undefined) => {
  const fresh = await select(context.reference, opts?.signal ? { signal: opts.signal } : undefined);
  if (!fresh.candidate || fresh.alias !== context.alias) throw new Error('selection_unavailable');
  // S6 again, on every revalidation: the listed price must still equal the amount being paid (both canonical
  // atomic decimals; the amount is never 0). A blank, missing or changed listing stops before signing.
  if (fresh.listedPriceAtomic !== fresh.candidate.amount) throw new Error('selection_unavailable');
  if (context.row?.selfRegistry && !(fresh.selfAgent?.idVerified === true && fresh.selfAgent.registryListed === true
    && fresh.selfAgent.id === context.selfAgent?.id)) throw new Error('selection_unavailable');
  let candidate = fresh.candidate;
  if (context.preferredAsset) {
    const wanted = String(context.preferredAsset).toLowerCase();
    const offered = Array.isArray(fresh.acceptedAssets)
      ? fresh.acceptedAssets.some(a => String(a.asset).toLowerCase() === wanted)
      : String(fresh.candidate.asset ?? '').toLowerCase() === wanted;
    if (!offered) throw new Error('selection_unavailable');
    candidate = { ...fresh.candidate, asset: context.preferredAsset };
  }
  Object.assign(context, {
    candidate,
    ...(fresh.acceptedAssets ? { acceptedAssets: fresh.acceptedAssets } : {}),
    listedPriceAtomic: fresh.listedPriceAtomic,
    seller: fresh.seller,
    selfAgent: fresh.selfAgent,
    ...(fresh.catalogAdmitted !== undefined ? { catalogAdmitted: fresh.catalogAdmitted, catalogPin: fresh.catalogPin } : {}),
  });
  return { binding: candidate };
};
