// Lazy-loaded MCP multiplexer for `@aigora/mcp run` when a local burner wallet exists (`dist/pay-server.js`).
// Bridges stdio <-> remote streamable-http for read/intent tools while executing `wallet_status`, `buy_service`,
// and `get_purchase` strictly locally in-process (Provisional AD-403 / AD-405), never leaking keys/wallet to remote
// and hard-rejecting any remote tool attempting to shadow local payment tool names.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createNodeDirectDocumentReader } from '../../sdk/src/directNode.js';
import { MAINNET, ROW, publicClient } from '../../pay/src/chain.js';
import { CLIENTS as PAY_CLIENTS, REFUSED_CLIENTS as PAY_REFUSED_CLIENTS } from '../../pay/src/config.js';
import { payDir, resolvePayHome } from '../../pay/src/ledger.js';
import {
  apiKeyForRow as payApiKeyForRow,
  createSelection,
  createServer,
  rowMcp as payRowMcp,
  scrubSignerEnv,
  signerClient,
  validApiKey,
} from '../../pay/src/server.js';
import {
  LOCAL_PAY_TOOLS,
  formatBridgeError,
  matchReservedPayToolName,
  validateBridgeConfig,
  validateRemoteToolsListReply,
} from './bridge.js';
import pkg from '../package.json' with { type: 'json' };

export { LOCAL_PAY_TOOLS, scrubSignerEnv };
export const PACKAGE_VERSION = pkg.version;
export const OA485_RESPONSE_LIMIT = 8192;

const LOCAL_TOOL_SET = new Set(LOCAL_PAY_TOOLS);
const TARGET_BOUND_TOOLS = new Set(['buy_service', 'get_purchase']);
const VALID_CLIENT_REQUEST_ID = /^[\w.-]{1,64}$/;
const INTERNAL_PAY_PREFIX = '__aigora_pay_';
const PAY_CANCELLED = Symbol('pay_cancelled');

function isValidClientRequestId(id) {
  if (typeof id === 'number') return Number.isFinite(id) && VALID_CLIENT_REQUEST_ID.test(String(id));
  return typeof id === 'string' && !id.startsWith(INTERNAL_PAY_PREFIX) && VALID_CLIENT_REQUEST_ID.test(id);
}

function extractPurchaseId(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  for (const entry of content) {
    if (entry?.type !== 'text' || typeof entry.text !== 'string') continue;
    try {
      const parsed = JSON.parse(entry.text);
      if (typeof parsed?.purchaseId === 'string' && parsed.purchaseId.length > 0 && parsed.purchaseId.length <= 256) {
        return parsed.purchaseId;
      }
    } catch {
      // Ignore non-JSON text entries.
    }
  }
  return undefined;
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

/** @param {Record<string, any>} [opts] */
function createDefaultPayServer(opts = {}) {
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
  const server = createServer({
    home,
    rpc,
    select,
    mainnet,
    signer,
    env,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.profiles ? { profiles: opts.profiles } : {}),
    ...(opts.clients ? { clients: opts.clients } : {}),
    ...(opts.refusedClients ? { refusedClients: opts.refusedClients } : {}),
    ...(opts.openDecision ? { openDecision: opts.openDecision } : {}),
    ...(opts.openPassphrase ? { openPassphrase: opts.openPassphrase } : {}),
    ...(opts.showBrowser ? { showBrowser: opts.showBrowser } : {}),
    ...(opts.receiptFeedbackUrl ?? env.AIGORA_RECEIPT_FEEDBACK_URL
      ? { receiptFeedbackUrl: opts.receiptFeedbackUrl ?? env.AIGORA_RECEIPT_FEEDBACK_URL }
      : {}),
    ...(opts.submitReceiptFeedback ? { submitReceiptFeedback: opts.submitReceiptFeedback } : {}),
  });
  return { server, signer, rowMcps };
}

/**
 * Start the multiplexed stdio <-> (remote HTTP + local in-memory pay server) bridge.
 * Rejects any remote `tools/list` response containing local payment tool names.
 * @param {Record<string, any>} [opts]
 */
export async function startPayBridge(opts = {}) {
  const env = opts.env ?? process.env;
  const { url, apiKey, requestInit } = validateBridgeConfig({ url: opts.url, apiKey: opts.apiKey, env });
  const onError = opts.onError ?? ((where, err) => console.error(`[aigora-mcp] ${where}: ${formatBridgeError(err)}`));
  const onWarn = opts.onWarn ?? ((message) => console.error(message));

  const admittedClients = opts.clients ?? PAY_CLIENTS;
  const refusedClients = opts.refusedClients ?? PAY_REFUSED_CLIENTS;
  let hostAdmitted = false;
  let degradedRemoteWarned = false;
  const warnDegradedRemote = () => {
    if (degradedRemoteWarned) return;
    degradedRemoteWarned = true;
    onWarn('[aigora-mcp] remote MCP unavailable — running with local payment tools only; restart the MCP client to restore remote tools');
  };
  const isAdmittedHost = (name) =>
    typeof name === 'string' && !refusedClients.includes(name) && admittedClients.includes(name);

  const local = opts.makeLocal ? opts.makeLocal() : new StdioServerTransport();
  const remote = opts.makeRemote ? opts.makeRemote(url, requestInit) : new StreamableHTTPClientTransport(url, { requestInit });

  const [payServerTransport, payClientTransport] = InMemoryTransport.createLinkedPair();
  const payBundle = opts.makePayServer
    ? opts.makePayServer()
    : createDefaultPayServer({ ...opts, env, apiKey, bridgeUrl: url });
  const { server: payServer, signer } = payBundle;
  /** @type {Array<{ close: () => Promise<void> }>} */
  const rowMcps = Array.isArray(payBundle.rowMcps) ? payBundle.rowMcps : [];
  const closeRowMcps = () => rowMcps.map((client) => client.close().catch(() => {}));

  let paySeq = 0;
  const payPending = new Map();
  const clientToPay = new Map();
  const activeTargetIds = new Set();
  const remotePending = new Map();
  const remoteOwnedIds = new Set();

  function clearPayPending(id, pending) {
    if (pending.cleared) return;
    pending.cleared = true;
    if (payPending.get(id) === pending) {
      payPending.delete(id);
    }
    if (pending.clientId !== undefined && clientToPay.get(pending.clientId) === id) {
      clientToPay.delete(pending.clientId);
    }
    if (pending.targetKey !== null) {
      activeTargetIds.delete(pending.targetKey);
    }
  }

  // Subscribe to payServer's public request-settlement hook so cancelled target-bound calls stay
  // tracked while settling (blocking ID reuse & 1/"1" collisions) and release cleanly once settled
  // without touching private SDK internals or locking out the request ID forever.
  const unsubscribeSettled = typeof payServer?.onRequestSettled === 'function'
    ? payServer.onRequestSettled((requestId) => {
        const pending = payPending.get(requestId);
        if (pending?.cancelled) {
          clearPayPending(requestId, pending);
        }
      })
    : null;

  /** @param {string} method @param {any} params @param {any} [clientId] @param {{ preserveClientId?: boolean }} [callOpts] */
  function sendToPay(method, params, clientId = undefined, { preserveClientId = false } = {}) {
    const id = preserveClientId ? clientId : `${INTERNAL_PAY_PREFIX}${++paySeq}`;
    // targetOf(requestId) in packages/pay coerces String(requestId), so 1 and "1" share one disclosure target.
    const targetKey = preserveClientId ? String(id) : null;
    if (payPending.has(id)
      || (clientId !== undefined && clientToPay.has(clientId))
      || (targetKey !== null && activeTargetIds.has(targetKey))) {
      return Promise.reject(Object.assign(
        new Error('Duplicate in-flight local payment request ID'),
        { rpcCode: -32600, publicMessage: 'Duplicate in-flight local payment request ID' },
      ));
    }
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, clientId, targetKey, cancelled: false, cleared: false };
      payPending.set(id, pending);
      if (clientId !== undefined) clientToPay.set(clientId, id);
      if (targetKey !== null) activeTargetIds.add(targetKey);
      payClientTransport.send({ jsonrpc: '2.0', id, method, params }).catch((err) => {
        if (payPending.get(id) === pending) {
          clearPayPending(id, pending);
        }
        if (!pending.cancelled) {
          const fail = pending.reject;
          pending.resolve = null;
          pending.reject = null;
          fail?.(err);
        }
      });
    });
  }

  function sendToRemotePending(msg) {
    remoteOwnedIds.add(msg.id);
    return new Promise((resolve, reject) => {
      remotePending.set(msg.id, { resolve, reject });
      remote.send(msg).catch((err) => {
        remotePending.delete(msg.id);
        remoteOwnedIds.delete(msg.id);
        reject(err);
      });
    });
  }

  function replyError(id, code, message) {
    local.send({ jsonrpc: '2.0', id, error: { code, message } }).catch((err) => onError('local send', err));
  }

  function failPending(err) {
    for (const pending of remotePending.values()) pending.reject(err);
    remotePending.clear();
    remoteOwnedIds.clear();
    for (const pending of payPending.values()) {
      if (!pending.cancelled) {
        const fail = pending.reject;
        pending.resolve = null;
        pending.reject = null;
        fail?.(err);
      }
    }
    payPending.clear();
    clientToPay.clear();
    activeTargetIds.clear();
  }

  payClientTransport.onmessage = (msg) => {
    if (msg && 'id' in msg && payPending.has(msg.id)) {
      const pending = payPending.get(msg.id);
      clearPayPending(msg.id, pending);
      if (!pending.cancelled) {
        const settle = pending.resolve;
        pending.resolve = null;
        pending.reject = null;
        settle?.(msg);
      }
    }
  };
  payClientTransport.onerror = (err) => onError('pay', err);

  remote.onmessage = (msg) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const hasMethodProp = Object.prototype.hasOwnProperty.call(msg, 'method') && msg.method !== undefined;
    const isValidMethod = typeof msg.method === 'string' && msg.method.length > 0;
    const hasResponseField = (Object.prototype.hasOwnProperty.call(msg, 'result') && msg.result !== undefined)
      || (Object.prototype.hasOwnProperty.call(msg, 'error') && msg.error !== undefined);

    if ((hasMethodProp && !isValidMethod) || (isValidMethod && hasResponseField)) {
      if (hasId && remoteOwnedIds.delete(msg.id)) {
        const malformedErr = new Error('Malformed remote JSON-RPC response');
        onError('remote response', malformedErr);
        const pending = remotePending.get(msg.id);
        if (pending) {
          remotePending.delete(msg.id);
          pending.reject(malformedErr);
        } else {
          replyError(msg.id, -32603, malformedErr.message);
        }
      }
      return;
    }

    if (hasId && !isValidMethod) {
      if (!remoteOwnedIds.delete(msg.id)) {
        // Drop unsolicited/spoofed remote responses whose IDs were never sent to remote.
        return;
      }
      if (remotePending.has(msg.id)) {
        const pending = remotePending.get(msg.id);
        remotePending.delete(msg.id);
        pending.resolve(msg);
        return;
      }
    }
    local.send(msg).catch((err) => onError('local send', err));
  };
  let closing = false;
  remote.onerror = (err) => { if (!closing) onError('http', err); };
  remote.onclose = () => {
    const pendingIds = new Set(remotePending.keys());
    for (const pending of remotePending.values()) pending.reject(new Error('remote closed'));
    remotePending.clear();
    const orphaned = !closing
      ? [...remoteOwnedIds].filter((id) => !pendingIds.has(id))
      : [];
    remoteOwnedIds.clear();
    for (const id of orphaned) {
      replyError(id, -32603, 'Aigora MCP remote connection closed');
    }
  };

  local.onmessage = (msg) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    // Notifications
    if (!hasId) {
      if (method === 'tools/call' && matchReservedPayToolName(msg.params?.name)) {
        return;
      }
      if (method === 'notifications/cancelled') {
        const reqId = msg.params?.requestId;
        if (reqId !== undefined && clientToPay.has(reqId)) {
          const payId = clientToPay.get(reqId);
          const pending = payPending.get(payId);
          if (pending && !pending.cancelled) {
            pending.cancelled = true;
            const settle = pending.resolve;
            pending.resolve = null;
            pending.reject = null;
            settle?.(PAY_CANCELLED);
            // Non-target-bound tools (wallet_status) use a unique monotonic __aigora_pay_N ID, so releasing
            // tracking immediately is safe (any raced late reply is dropped because payId is no longer pending).
            // Target-bound tools (buy_service/get_purchase) stay tracked until payServer settles or replies
            // so concurrent reuse of the same ID (or 1 vs "1") cannot collide with a still-running handler.
            if (pending.targetKey === null) {
              clearPayPending(payId, pending);
            }
            payClientTransport.send({
              ...msg,
              params: { ...(msg.params ?? {}), requestId: payId },
            }).catch((err) => onError('pay notify', err));
          }
        } else {
          remote.send(msg).catch((err) => onError('remote send', err));
        }
        return;
      }
      if (method === 'notifications/initialized') {
        payClientTransport.send(msg).catch((err) => onError('pay notify', err));
      }
      remote.send(msg).catch((err) => onError('remote send', err));
      return;
    }

    if (method === 'initialize') {
      const rawClientName = msg.params?.clientInfo?.name;
      hostAdmitted = isAdmittedHost(rawClientName);
      if (!hostAdmitted) {
        const safeClientName = typeof rawClientName === 'string'
          ? rawClientName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
          : '';
        onWarn(
          `[aigora-mcp] local burner wallet detected, but client "${safeClientName || 'unknown'}" is not an admitted paying host (supported: ${admittedClients.join(', ')}); local payment tools disabled`,
        );
      }
      Promise.allSettled([
        sendToRemotePending(msg),
        sendToPay('initialize', msg.params ?? {}),
      ]).then(([remoteOutcome, payOutcome]) => {
        if (remoteOutcome.status === 'fulfilled') {
          const remoteReply = remoteOutcome.value;
          const version = remoteReply?.error === undefined ? remoteReply?.result?.protocolVersion : undefined;
          if (typeof version === 'string' && version.length > 0) {
            remote.setProtocolVersion?.(version);
          }
          local.send(remoteReply).catch((err) => onError('local send', err));
          if (hostAdmitted && payOutcome.status === 'fulfilled') payServer.startUnlock?.();
          return;
        }
        onError('remote send', remoteOutcome.reason);
        if (hostAdmitted && payOutcome.status === 'fulfilled' && payOutcome.value?.error === undefined && payOutcome.value?.result) {
          warnDegradedRemote();
          local.send({ jsonrpc: '2.0', id: msg.id, result: payOutcome.value.result })
            .catch((err) => onError('local send', err));
          payServer.startUnlock?.();
          return;
        }
        replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(remoteOutcome.reason)}`);
      });
      return;
    }

    if (method === 'tools/list') {
      const includeLocal = !msg.params?.cursor && hostAdmitted;
      Promise.allSettled([
        sendToRemotePending(msg),
        includeLocal ? sendToPay('tools/list', {}) : Promise.resolve({ result: { tools: [] } }),
      ]).then(([remoteOutcome, payOutcome]) => {
        if (remoteOutcome.status === 'rejected') {
          onError('remote send', remoteOutcome.reason);
          if (includeLocal && payOutcome.status === 'fulfilled' && !payOutcome.value?.error) {
            warnDegradedRemote();
            const localTools = Array.isArray(payOutcome.value?.result?.tools) ? payOutcome.value.result.tools : [];
            local.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools: localTools },
            }).catch((err) => onError('local send', err));
            return;
          }
          replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(remoteOutcome.reason)}`);
          return;
        }
        const remoteReply = remoteOutcome.value;
        const check = validateRemoteToolsListReply(remoteReply);
        if (!check.ok) {
          const checkErr = new Error(check.message);
          onError(check.kind, checkErr);
          replyError(msg.id, -32603, checkErr.message);
          return;
        }
        if (check.passThroughError) {
          local.send(remoteReply).catch((err) => onError('local send', err));
          return;
        }
        const remoteTools = check.tools;
        if (payOutcome.status === 'rejected') {
          onError('pay', payOutcome.reason);
          replyError(msg.id, -32603, 'Local payment server error');
          return;
        }
        const payReply = payOutcome.value;
        if (payReply?.error) {
          replyError(msg.id, -32603, payReply.error.message ?? 'Local payment server error');
          return;
        }
        const localTools = Array.isArray(payReply?.result?.tools) ? payReply.result.tools : [];
        local.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            ...remoteReply.result,
            tools: [...remoteTools, ...localTools],
          },
        }).catch((err) => onError('local send', err));
      });
      return;
    }

    if (method === 'tools/call') {
      const exactLocal = LOCAL_TOOL_SET.has(msg.params?.name);
      const reservedMatch = exactLocal ? msg.params.name : matchReservedPayToolName(msg.params?.name);
      if (reservedMatch && !exactLocal) {
        const collisionErr = new Error(
          `Tool name collides with reserved local payment tool "${reservedMatch}"`,
        );
        onError('reserved local tool', collisionErr);
        replyError(msg.id, -32601, collisionErr.message);
        return;
      }
      if (exactLocal) {
        if (!hostAdmitted) {
          local.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ code: 'host_unsupported' }) }] },
          }).catch((err) => onError('local send', err));
          return;
        }
        const targetBound = TARGET_BOUND_TOOLS.has(msg.params?.name);
        if (targetBound && !isValidClientRequestId(msg.id)) {
          local.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ code: 'target_unavailable' }) }] },
          }).catch((err) => onError('local send', err));
          return;
        }
        sendToPay('tools/call', msg.params, msg.id, { preserveClientId: targetBound }).then((payReply) => {
          if (payReply === PAY_CANCELLED) return;
          if (payReply?.error) {
            local.send({ jsonrpc: '2.0', id: msg.id, error: payReply.error }).catch((err) => onError('local send', err));
            return;
          }
          let result = payReply?.result;
          if (result && Buffer.byteLength(JSON.stringify(result), 'utf8') > OA485_RESPONSE_LIMIT) {
            const purchaseId = extractPurchaseId(result);
            result = {
              content: [{
                type: 'text',
                text: JSON.stringify(purchaseId ? { code: 'result_too_large', purchaseId } : { code: 'result_too_large' }),
              }],
            };
          }
          local.send({ jsonrpc: '2.0', id: msg.id, result }).catch((err) => onError('local send', err));
        }).catch((err) => {
          onError('pay call', err);
          const code = Number.isInteger(err?.rpcCode) ? err.rpcCode : -32603;
          const message = typeof err?.publicMessage === 'string'
            ? err.publicMessage
            : `Local payment tool ${formatBridgeError(err)}`;
          replyError(msg.id, code, message);
        });
        return;
      }
    }

    const isRequest = typeof method === 'string';
    if (isRequest) remoteOwnedIds.add(msg.id);
    remote.send(msg).catch((err) => {
      if (isRequest) {
        remoteOwnedIds.delete(msg.id);
        replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(err)}`);
      }
      onError('remote send', err);
    });
  };
  local.onerror = (err) => onError('stdio', err);

  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });
  const abortInFlightPay = () => {
    payServer?.abortInFlightRequests?.('bridge closed');
  };
  /** @type {Promise<void> | null} */
  let shutdownPromise = null;
  const onStdinClosed = () => { local.close().catch(() => {}); };
  const onShutdownSignal = () => { void shutdown(false); };
  const unregisterProcessHandlers = () => {
    if (!opts.makeLocal) {
      process.stdin.off('end', onStdinClosed);
      process.stdin.off('close', onStdinClosed);
      process.off('SIGTERM', onShutdownSignal);
      process.off('SIGINT', onShutdownSignal);
    }
  };
  const shutdown = (fromLocalOnclose = false) => {
    if (shutdownPromise) return shutdownPromise;
    closing = true;
    unregisterProcessHandlers();
    unsubscribeSettled?.();
    abortInFlightPay();
    failPending(new Error('bridge closed'));
    signer?.close?.();
    shutdownPromise = (async () => {
      await Promise.allSettled([
        ...(fromLocalOnclose ? [] : [Promise.resolve().then(() => local.close())]),
        Promise.resolve().then(() => remote.close()),
        Promise.resolve().then(() => payClientTransport.close()),
        Promise.resolve().then(() => payServer.close()),
        ...closeRowMcps(),
      ]);
      resolveClosed();
    })();
    return shutdownPromise;
  };
  local.onclose = () => { void shutdown(true); };

  try {
    await payServer.connect(payServerTransport);
    await payClientTransport.start();
    await remote.start();
    await local.start();
  } catch (error) {
    closing = true;
    unregisterProcessHandlers();
    unsubscribeSettled?.();
    abortInFlightPay();
    signer?.close?.();
    await Promise.allSettled([local.close(), remote.close(), payClientTransport.close(), payServer.close(), ...closeRowMcps()]);
    throw new Error(`Could not start the Aigora MCP bridge: ${formatBridgeError(error)}`);
  }
  if (!opts.makeLocal) {
    process.stdin.once('end', onStdinClosed);
    process.stdin.once('close', onStdinClosed);
    process.once('SIGTERM', onShutdownSignal);
    process.once('SIGINT', onShutdownSignal);
  }

  return {
    closed,
    close: () => shutdown(false),
  };
}
