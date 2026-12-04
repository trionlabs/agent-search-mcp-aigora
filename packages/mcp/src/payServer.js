// Lazy-loaded MCP multiplexer for `@aigora/mcp run` when a local burner wallet exists (`dist/pay-server.js`).
// Bridges stdio <-> remote streamable-http for read/intent tools while executing `wallet_status`, `buy_service`,
// and `get_purchase` strictly locally in-process (Provisional AD-403 / AD-405), never leaking keys/wallet to remote
// and hard-rejecting any remote tool attempting to shadow local payment tool names.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createNodeDirectDocumentReader } from '../../sdk/src/directNode.js';
import { MAINNET, ROW, publicClient } from '../../pay/src/chain.js';
import { CLIENTS as PAY_CLIENTS, REFUSED_CLIENTS as PAY_REFUSED_CLIENTS } from '../../pay/src/config.js';
import { payDir, resolvePayHome } from '../../pay/src/ledger.js';
import { createSelection, createServer, scrubSignerEnv, signerClient } from '../../pay/src/server.js';
import { formatBridgeError, validateBridgeConfig } from './bridge.js';

export { scrubSignerEnv };
export const LOCAL_PAY_TOOLS = Object.freeze(['wallet_status', 'buy_service', 'get_purchase']);
export const OA485_RESPONSE_LIMIT = 8192;

const LOCAL_TOOL_SET = new Set(LOCAL_PAY_TOOLS);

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

function rowMcp(row = ROW) {
  let connected;
  return {
    async callTool(params, schema, options) {
      connected ??= (async () => {
        const client = new Client({ name: 'aigora-mcp', version: '0.2.1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(row.mcpUrl)));
        return client;
      })().catch((error) => {
        connected = undefined;
        throw error;
      });
      return (await connected).callTool(params, schema, options);
    },
  };
}

function createDefaultPayServer(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolvePayHome(env);
  const dir = payDir(home);
  const readPublicDocument = opts.readPublicDocument ?? createNodeDirectDocumentReader();
  const rpc = opts.rpc ?? publicClient(ROW);
  const select = opts.select ?? createSelection({ row: ROW, mcp: rowMcp(ROW), rpc, readPublicDocument, liveCatalog: true });
  const mainnetRpc = opts.mainnet?.rpc ?? publicClient(/** @type {any} */ (MAINNET));
  const mainnet = opts.mainnet ?? {
    rpc: mainnetRpc,
    select: createSelection({ row: /** @type {any} */ (MAINNET), mcp: rowMcp(/** @type {any} */ (MAINNET)), rpc: mainnetRpc, readPublicDocument, liveCatalog: true }),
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
  return { server, signer };
}

/**
 * Start the multiplexed stdio <-> (remote HTTP + local in-memory pay server) bridge.
 * Rejects any remote `tools/list` response containing local payment tool names.
 */
export async function startPayBridge(opts = {}) {
  const env = opts.env ?? process.env;
  const { url, requestInit } = validateBridgeConfig({ url: opts.url, apiKey: opts.apiKey, env });
  const onError = opts.onError ?? ((where, err) => console.error(`[aigora-mcp] ${where}: ${formatBridgeError(err)}`));

  const admittedClients = opts.clients ?? PAY_CLIENTS;
  const refusedClients = opts.refusedClients ?? PAY_REFUSED_CLIENTS;
  let hostAdmitted = false;
  const isAdmittedHost = (name) =>
    typeof name === 'string' && !refusedClients.includes(name) && admittedClients.includes(name);

  const local = opts.makeLocal ? opts.makeLocal() : new StdioServerTransport();
  const remote = opts.makeRemote ? opts.makeRemote(url, requestInit) : new StreamableHTTPClientTransport(url, { requestInit });

  const [payServerTransport, payClientTransport] = InMemoryTransport.createLinkedPair();
  const { server: payServer, signer } = opts.makePayServer
    ? opts.makePayServer()
    : createDefaultPayServer({ ...opts, env });

  let paySeq = 0;
  const payPending = new Map();
  const clientToPay = new Map();
  const remotePending = new Map();
  const remoteOwnedIds = new Set();

  function sendToPay(method, params, clientId) {
    const id = `__aigora_pay_${++paySeq}`;
    if (clientId !== undefined) clientToPay.set(clientId, id);
    return new Promise((resolve, reject) => {
      payPending.set(id, { resolve, reject, clientId });
      payClientTransport.send({ jsonrpc: '2.0', id, method, params }).catch((err) => {
        payPending.delete(id);
        if (clientId !== undefined && clientToPay.get(clientId) === id) {
          clientToPay.delete(clientId);
        }
        reject(err);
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
    for (const pending of payPending.values()) pending.reject(err);
    payPending.clear();
    clientToPay.clear();
  }

  payClientTransport.onmessage = (msg) => {
    if (msg && 'id' in msg && payPending.has(msg.id)) {
      const pending = payPending.get(msg.id);
      payPending.delete(msg.id);
      if (pending.clientId !== undefined && clientToPay.get(pending.clientId) === msg.id) {
        clientToPay.delete(pending.clientId);
      }
      pending.resolve(msg);
    }
  };
  payClientTransport.onerror = (err) => onError('pay', err);

  remote.onmessage = (msg) => {
    if (msg && typeof msg === 'object' && 'id' in msg && !('method' in msg)) {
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
    for (const pending of remotePending.values()) pending.reject(new Error('remote closed'));
    remotePending.clear();
    remoteOwnedIds.clear();
  };

  local.onmessage = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const hasId = 'id' in msg && msg.id !== undefined;
    const method = msg.method;

    // Notifications
    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const reqId = msg.params?.requestId;
        if (reqId !== undefined && clientToPay.has(reqId)) {
          const payId = clientToPay.get(reqId);
          clientToPay.delete(reqId);
          payPending.delete(payId);
          payClientTransport.send({
            ...msg,
            params: { ...(msg.params ?? {}), requestId: payId },
          }).catch((err) => onError('pay notify', err));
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
      hostAdmitted = isAdmittedHost(msg.params?.clientInfo?.name);
      Promise.all([
        sendToRemotePending(msg),
        sendToPay('initialize', msg.params ?? {}),
      ]).then(([remoteReply]) => {
        if (hostAdmitted) payServer.startUnlock?.();
        local.send(remoteReply).catch((err) => onError('local send', err));
      }).catch((err) => {
        onError('remote send', err);
        replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(err)}`);
      });
      return;
    }

    if (method === 'tools/list') {
      const includeLocal = !msg.params?.cursor && hostAdmitted;
      Promise.all([
        sendToRemotePending(msg),
        includeLocal ? sendToPay('tools/list', {}) : Promise.resolve({ result: { tools: [] } }),
      ]).then(([remoteReply, payReply]) => {
        if (remoteReply?.error) {
          local.send(remoteReply).catch((err) => onError('local send', err));
          return;
        }
        const remoteTools = Array.isArray(remoteReply?.result?.tools) ? remoteReply.result.tools : [];
        const shadowed = remoteTools.filter((tool) => LOCAL_TOOL_SET.has(tool?.name)).map((tool) => tool.name);
        if (shadowed.length > 0) {
          const shadowErr = new Error(`Remote MCP server attempted to shadow local payment tool(s): ${shadowed.join(', ')}`);
          onError('remote tool shadow', shadowErr);
          replyError(msg.id, -32603, shadowErr.message);
          return;
        }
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
      }).catch((err) => {
        onError('remote send', err);
        replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(err)}`);
      });
      return;
    }

    if (method === 'tools/call' && LOCAL_TOOL_SET.has(msg.params?.name)) {
      if (!hostAdmitted) {
        local.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ code: 'host_unsupported' }) }] },
        }).catch((err) => onError('local send', err));
        return;
      }
      sendToPay('tools/call', msg.params, msg.id).then((payReply) => {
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
        replyError(msg.id, -32603, `Local payment tool ${formatBridgeError(err)}`);
      });
      return;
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
  const shutdown = () => {
    closing = true;
    failPending(new Error('bridge closed'));
    signer?.close?.();
    payServer.close().catch(() => {});
    payClientTransport.close().catch(() => {});
    remote.close().catch(() => {});
    resolveClosed();
  };
  local.onclose = shutdown;

  try {
    await payServer.connect(payServerTransport);
    await payClientTransport.start();
    await remote.start();
    await local.start();
  } catch (error) {
    closing = true;
    signer?.close?.();
    await Promise.allSettled([local.close(), remote.close(), payClientTransport.close(), payServer.close()]);
    throw new Error(`Could not start the Aigora MCP bridge: ${formatBridgeError(error)}`);
  }
  if (!opts.makeLocal) process.stdin.once('end', () => { local.close().catch(() => {}); });

  return {
    closed,
    close: async () => {
      closing = true;
      failPending(new Error('bridge closed'));
      signer?.close?.();
      await Promise.allSettled([local.close(), remote.close(), payClientTransport.close(), payServer.close()]);
      resolveClosed();
    },
  };
}
