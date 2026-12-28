// Lazy-loaded MCP payment composition root for `@aigora/mcp run` when a local burner wallet exists
// (`dist/pay-server.js`, Provisional AD-403..410). Wires `createPayHost`, `rowMcp`, `createSelection`,
// and the isolated `pay-signer` subprocess directly into `startBridge({ localTools })` in-process,
// never leaking keys/wallet to remote and hard-rejecting any remote tool attempting to shadow local
// payment tool names.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { discoverCuratedServices } from './discoverCli.js';
import { createNodeDirectDocumentReader } from '../../sdk/src/directNode.js';
import { MAINNET, ROW, publicClient } from '../../pay/src/chain.js';
import { CLIENTS as PAY_CLIENTS, REFUSED_CLIENTS as PAY_REFUSED_CLIENTS } from '../../pay/src/config.js';
import { payDir, resolvePayHome } from '../../pay/src/ledger.js';
import { createPayHost } from '../../pay/src/payHost.js';
import {
  apiKeyForRow as payApiKeyForRow,
  createSelection,
  rowMcp as payRowMcp,
  validApiKey,
} from '../../pay/src/selection.js';
import { scrubSignerEnv, signerClient } from '../../pay/src/signerClient.js';
import {
  LOCAL_PAY_TOOLS,
  DEFAULT_MCP_URL,
  DEFAULT_RECEIPT_FEEDBACK_URL,
  OA485_RESPONSE_LIMIT,
  startBridge,
  validateBridgeConfig,
  validateRemoteToolsListReply,
} from './bridge.js';
import pkg from '../package.json' with { type: 'json' };

export { LOCAL_PAY_TOOLS, OA485_RESPONSE_LIMIT, scrubSignerEnv };
export const PACKAGE_VERSION = pkg.version;

/** Anonymous, read-only smoke test of the public server. Never start a signer or use the client's keys. */
export async function discoverServices(transport) {
  return discoverCuratedServices({ ...(transport ? { transport } : {}), limit: 10 });
}

function defaultSignerCommand() {
  const sibling = fileURLToPath(new URL('./pay-signer.js', import.meta.url));
  if (existsSync(sibling)) return [process.execPath, '--disable-sigusr1', sibling];
  return [process.execPath, '--disable-sigusr1', fileURLToPath(new URL('../dist/pay-signer.js', import.meta.url))];
}

/**
 * Return `apiKey` only when `bridgeUrl` shares the exact origin of `row.mcpUrl`
 * (never send a Mainnet key to RC or vice versa).
 * @param {{ name?: string, mcpUrl?: string } | null | undefined} row
 * @param {unknown} apiKey
 * @param {URL | string | null | undefined} bridgeUrl
 * @returns {string | null}
 */
export function apiKeyForRow(row, apiKey, bridgeUrl) {
  if (!bridgeUrl) return null;
  const targetUrl = bridgeUrl instanceof URL
    ? bridgeUrl.href
    : typeof bridgeUrl === 'string'
      ? bridgeUrl.trim()
      : '';
  if (!targetUrl) return null;
  return payApiKeyForRow(/** @type {any} */ (row), /** @type {any} */ (apiKey), targetUrl);
}

/**
 * Row discovery MCP client (`get_agent_profile` only). Reuses `packages/pay`'s auto-reconnecting `rowMcp`
 * with `@aigora/mcp` client metadata and Bearer header scoped strictly to `row.mcpUrl`.
 * @param {any} [row]
 * @param {string | null} [apiKey]
 * @param {(url: URL, options?: { requestInit?: { headers: { authorization: string } } }) => any} [createTransport]
 */
export function rowMcp(row = ROW, apiKey = null, createTransport = undefined) {
  return payRowMcp(row, apiKey, createTransport, { clientName: 'aigora-mcp', clientVersion: PACKAGE_VERSION });
}

/** Resolve effective receipt feedback endpoint (Provisional AD-425: defaults OFF unless explicitly opted in via `default`/`1`/`true` or a custom https:// URL).
 * @param {{ receiptFeedbackUrl?: string }} [opts]
 * @param {Record<string, string | undefined>} [env] */
export function resolveReceiptFeedbackUrl(opts = {}, env = {}) {
  const raw = opts.receiptFeedbackUrl !== undefined
    ? opts.receiptFeedbackUrl
    : env.AIGORA_RECEIPT_FEEDBACK_URL;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0' || trimmed.toLowerCase() === 'false' || trimmed.toLowerCase() === 'off') return null;
  if (trimmed === '1' || trimmed.toLowerCase() === 'true' || trimmed.toLowerCase() === 'default') {
    return DEFAULT_RECEIPT_FEEDBACK_URL;
  }
  return trimmed;
}

/** @param {Record<string, any>} [opts] */
function createDefaultPayHost(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolvePayHome(env);
  const dir = payDir(home);
  const apiKey = opts.apiKey === undefined ? validApiKey(env.AIGORA_API_KEY) : validApiKey(opts.apiKey);
  const bridgeUrl = opts.bridgeUrl ?? null;
  /** @type {Array<{ close: () => Promise<void> }>} */
  const rowMcps = [];
  const makeRowMcp = (row) => {
    const client = rowMcp(
      row,
      apiKeyForRow(row, apiKey, bridgeUrl),
      opts.createRowMcpTransport,
    );
    rowMcps.push(client);
    return client;
  };
  const readPublicDocument = opts.readPublicDocument ?? createNodeDirectDocumentReader();
  const rpc = opts.rpc ?? publicClient(ROW);
  const select = opts.select ?? createSelection({ row: ROW, mcp: makeRowMcp(ROW), rpc, readPublicDocument, liveCatalog: true });
  const mainnetRpc = opts.mainnet?.rpc ?? publicClient(/** @type {any} */ (MAINNET));
  const mainnet = opts.mainnet ?? {
    rpc: mainnetRpc,
    select: createSelection({ row: /** @type {any} */ (MAINNET), mcp: makeRowMcp(/** @type {any} */ (MAINNET)), rpc: mainnetRpc, readPublicDocument, liveCatalog: true }),
  };
  const signerCwd = existsSync(dir) ? dir : (existsSync(home) ? home : undefined);
  const signer = opts.signer ?? signerClient(opts.signerCommand ?? defaultSignerCommand(), {
    env: scrubSignerEnv(env),
    ...(signerCwd ? { cwd: signerCwd } : {}),
  });
  const host = createPayHost({
    home,
    rpc,
    select,
    mainnet,
    signer,
    env,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.dnsLookup ? { dnsLookup: opts.dnsLookup } : {}),
    ...(opts.sleepImpl ? { sleepImpl: opts.sleepImpl } : {}),
    ...(opts.profiles ? { profiles: opts.profiles } : {}),
    ...(opts.clients ? { clients: opts.clients } : {}),
    ...(opts.refusedClients ? { refusedClients: opts.refusedClients } : {}),
    ...(opts.openDecision ? { openDecision: opts.openDecision } : {}),
    ...(opts.openPassphrase ? { openPassphrase: opts.openPassphrase } : {}),
    ...(opts.showBrowser ? { showBrowser: opts.showBrowser } : {}),
    ...(() => {
      const feedbackUrl = resolveReceiptFeedbackUrl(opts, env);
      return feedbackUrl ? { receiptFeedbackUrl: feedbackUrl } : {};
    })(),
    ...(opts.submitReceiptFeedback ? { submitReceiptFeedback: opts.submitReceiptFeedback } : {}),
    ...(opts.feedbackDnsLookup ? { feedbackDnsLookup: opts.feedbackDnsLookup } : {}),
    ...(opts.feedbackHttpsRequest ? { feedbackHttpsRequest: opts.feedbackHttpsRequest } : {}),
  });
  return { host, signer, rowMcps };
}

/**
 * Start the multiplexed stdio <-> (remote HTTP + direct in-process `createPayHost`) bridge.
 * Rejects any remote `tools/list` response containing local payment tool names.
 * @param {Record<string, any>} [opts]
 */
export async function startPayBridge(opts = {}) {
  const env = opts.env ?? process.env;
  const urlOption = opts.localOnly ? DEFAULT_MCP_URL : opts.url;
  // The standalone payment entry has no discovery credential of its own. An inherited
  // key may belong to a different deployment. An empty string explicitly disables fallback.
  const keyOption = opts.localOnly ? '' : opts.apiKey;
  const { url, apiKey } = validateBridgeConfig({ url: urlOption, apiKey: keyOption, env });
  const supportedClients = opts.clients ?? PAY_CLIENTS;
  const refusedClients = opts.refusedClients ?? PAY_REFUSED_CLIENTS;

  const payBundle = (opts.makePayHost ?? createDefaultPayHost)({ ...opts, env, apiKey, bridgeUrl: url });
  const { host, signer } = payBundle;
  /** @type {Array<{ close: () => Promise<void> }>} */
  const rowMcps = Array.isArray(payBundle.rowMcps) ? payBundle.rowMcps : [];

  const localTools = {
    listTools: () => host.listTools(),
    onClientInitialized: (clientInfo) => host.onClientInitialized?.(clientInfo),
    isAdmittedHost: (clientName) => (
      typeof host.isAdmittedHost === 'function'
        ? host.isAdmittedHost(clientName)
        : typeof clientName === 'string' && !refusedClients.includes(clientName) && supportedClients.includes(clientName)
    ),
    callTool: (name, args, callOpts) => host.callTool(name, args, callOpts),
    cancelRequest: (requestId, reason) => host.cancelRequest?.(requestId, reason),
    abortInFlightRequests: (reason) => host.abortInFlightRequests?.(reason),
    close: () => host.close?.(),
    supportedClients,
  };

  return startBridge({
    url: urlOption,
    localOnly: opts.localOnly,
    apiKey: keyOption,
    env,
    makeLocal: opts.makeLocal,
    makeRemote: opts.makeRemote,
    onError: opts.onError,
    onWarn: opts.onWarn,
    localTools,
    localServerInfo: { name: 'aigora-pay', version: PACKAGE_VERSION },
    onClose: async () => {
      signer?.close?.();
      await Promise.allSettled(rowMcps.map((client) => client.close()));
    },
  });
}
