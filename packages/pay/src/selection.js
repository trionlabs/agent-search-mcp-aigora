// Row discovery MCP client (auto-reconnecting on session drop/404) & trusted selection/revalidation adapters.
import { webcrypto } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDirectSelectionResolver } from '@aigora/sdk/direct';
import { MAINNET, ROW, registrationReader } from './chain.js';
import { alias, listedPriceAtomic } from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };
import { sanitizeDisplayText } from './browser.js';

const pathOf = url => { try { return new URL(url).pathname; } catch { return null; } };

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
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return false;
  const code = Number(error?.code ?? error?.status ?? error?.statusCode);
  if (code === 404 || code === 410 || code === -32000) return true;
  const msg = String(error?.message ?? '');
  return /\b404\b|session|not connected|connection closed|transport closed|ECONNRESET|EPIPE/i.test(msg);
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
      let pending = connectClient();
      let client = await raceAbort(pending, options?.signal);
      try {
        return await client.callTool(params, schema, options);
      } catch (error) {
        if (closed || options?.signal?.aborted) throw error;
        if (!isReconnectableMcpError(error)) throw error;
        resetIfCurrent(pending, client);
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
 * @param {{ row?: import('./chain.js').NetworkRow, mcp: any, rpc: any, readPublicDocument: any, profiles?: any[], liveCatalog?: boolean, now?: () => number }} opts */
export function createSelection({ row = ROW, mcp, rpc, readPublicDocument, profiles = PROFILES, liveCatalog = false, now = Date.now }) {
  const readRegistration = registrationReader(rpc, now, row);
  /** @param {{ agentDocId: string, serviceDocId: string }} reference @param {{ signal?: AbortSignal }} [opts] */
  async function select(reference, opts = undefined) {
    /** @type {any} */
    let service;
    let unknown = false, seller, selfAgent;
    const readProfile = async (agentDocId, { signal }) => {
      const profile = await getAgentProfile(mcp, agentDocId, signal);
      if (!profile || profile.registration_pending === true || profile.listed === false) return null;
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
    const resolved = await createDirectSelectionResolver({ chain: row, profiles, readProfile, readRegistration,
      readPublicDocument, now, cryptoImpl: webcrypto })(reference, opts?.signal ? { signal: opts.signal } : undefined);
    if (unknown) return { code: 'unknown_service' };
    if (resolved.status !== 'candidate') return { code: resolved.status === 'unavailable' ? 'selection_unavailable' : resolved.status };
    const reg = resolved.registration;
    return {
      alias: alias(resolved.serviceKey, reference.agentDocId),
      candidate: resolved.binding,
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
  select.lookupService = async (reference, opts = undefined) => {
    const profile = await getAgentProfile(mcp, reference.agentDocId, opts?.signal);
    if (!profile || profile.registration_pending === true || profile.listed === false) return null;
    const service = (Array.isArray(profile.services) ? profile.services : [])
      .find(entry => entry?.service_doc_id === reference.serviceDocId);
    if (!service || typeof service.url !== 'string' || !service.url.trim()) return null;
    const identity = profile.self_agent_identity;
    return {
      profile,
      service,
      url: service.url.trim(),
      method: typeof service.method === 'string' && service.method.trim() ? service.method.trim().toUpperCase() : 'POST',
      sellerName: sanitizeDisplayText(profile.name, 120) || sanitizeDisplayText(reference.agentDocId, 120),
      serviceName: sanitizeDisplayText(service.name || service.id || reference.serviceDocId, 120),
      listedPriceAtomic: listedPriceAtomic(service.price_usdc),
      selfAgent: {
        id: typeof identity?.self_agent_id === 'string' ? identity.self_agent_id : null,
        idVerified: identity?.verified === true && typeof identity?.self_agent_id === 'string',
        registryListed: !!row.selfRegistry && String(identity?.registry ?? '').toLowerCase() === row.selfRegistry.toLowerCase(),
      },
    };
  };
  select.close = () => mcp?.close?.();
  return select;
}

/** Deepened per-call selection session owning the 15 s intra-call TTL cache and mandatory live pre-sign revalidation.
 * @param {{ select: Function, row: import('./chain.js').NetworkRow, reference: { agentDocId: string, serviceDocId: string }, initial: any, now?: () => number, ttlMs?: number }} opts */
export function createSelectionSession({ select, row, reference, initial, now = Date.now, ttlMs = 15_000 }) {
  const state = {
    reference,
    row,
    alias: initial.alias,
    candidate: initial.candidate,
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
  Object.assign(context, {
    candidate: fresh.candidate,
    listedPriceAtomic: fresh.listedPriceAtomic,
    seller: fresh.seller,
    selfAgent: fresh.selfAgent,
    ...(fresh.catalogAdmitted !== undefined ? { catalogAdmitted: fresh.catalogAdmitted, catalogPin: fresh.catalogPin } : {}),
  });
  return { binding: fresh.candidate };
};
