// Thin stdio MCP server adapter over `createPayHost` (spine AD-2, AD-11, AD-16 + Provisional AD-410).
// Never imports cli.js, signer.js or keychain.js, never holds key material, never reads ambient env/CLI globals,
// and nothing but the MCP transport writes to stdout.
import { existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CancelledNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { createNodeDirectDocumentReader } from '@aigora/sdk/direct/node';
import { MAINNET, ROW, publicClient } from './chain.js';
import { payDir, resolvePayHome } from './ledger.js';
import { createPayHost } from './payHost.js';
import { apiKeyForRow, createSelection, rowMcp } from './selection.js';
import { SIGNER, scrubSignerEnv, signerClient } from './signerClient.js';

/** Create a standalone MCP server backed by `createPayHost` (lazy retryable unlock across all keystores — zero startup prompts).
 * @param {Parameters<typeof createPayHost>[0]} [deps] */
export function createServer(deps = {}) {
  const host = createPayHost(deps);
  const server = /** @type {McpServer & { host: ReturnType<typeof createPayHost>, isAdmittedHost: () => boolean, waitForFeedback: () => Promise<Array<{ status: string }>>, onRequestSettled: (listener: (requestId: unknown) => void) => () => void, abortInFlightRequests: (reason?: string) => void }} */ (
    new McpServer({ name: 'aigora-pay', version: '0.0.0' })
  );

  // Work around @modelcontextprotocol/sdk Protocol._oncancel treating numeric JSON-RPC id 0 as falsy (`if (!requestId)`),
  // and delegate cancellation cleanly to `host.cancelRequest`.
  server.server.setNotificationHandler(CancelledNotificationSchema, notification => {
    const reqId = notification.params?.requestId;
    if (reqId === undefined || reqId === null) return;
    host.cancelRequest(reqId, notification.params?.reason);
    const sdkControllers = /** @type {any} */ (server.server)._requestHandlerAbortControllers;
    if (sdkControllers instanceof Map) sdkControllers.get(reqId)?.abort(notification.params?.reason);
  });

  const clientNameOf = () => server.server.getClientVersion()?.name;
  for (const spec of host.toolSpecs) {
    server.registerTool(spec.name, {
      description: spec.description,
      inputSchema: spec.schema,
      annotations: spec.annotations,
    }, (args, extra) => host.callTool(spec.name, args, {
      requestId: extra?.requestId,
      clientName: clientNameOf(),
      signal: extra?.signal,
    }));
  }

  server.host = host;
  server.isAdmittedHost = () => host.isAdmittedHost(clientNameOf());
  server.waitForFeedback = () => host.waitForFeedback();
  server.onRequestSettled = listener => host.onRequestSettled(listener);
  server.abortInFlightRequests = reason => host.abortInFlightRequests(reason);

  const closeServer = server.close.bind(server);
  server.close = async () => {
    await host.close();
    return closeServer();
  };
  return server;
}

/** @param {{ env?: Record<string, string | undefined> }} [opts] */
export function serve({ env = {} } = {}) {
  const home = resolvePayHome(env);
  const dir = payDir(home);
  const readPublicDocument = createNodeDirectDocumentReader();
  const rpc = publicClient();
  const select = createSelection({ mcp: rowMcp(ROW, apiKeyForRow(ROW, env.AIGORA_API_KEY, env.AIGORA_MCP_URL)), rpc, readPublicDocument, liveCatalog: true });
  const mainnetRpc = publicClient(MAINNET);
  const mainnet = {
    rpc: mainnetRpc,
    select: createSelection({ row: MAINNET, mcp: rowMcp(MAINNET, apiKeyForRow(MAINNET, env.AIGORA_API_KEY, env.AIGORA_MCP_URL)), rpc: mainnetRpc, readPublicDocument, liveCatalog: true }),
  };
  const signerCwd = existsSync(dir) ? dir : (existsSync(home) ? home : undefined);
  const signer = signerClient(SIGNER, { env: scrubSignerEnv(env), ...(signerCwd ? { cwd: signerCwd } : {}) });
  const server = createServer({ home, rpc, select, mainnet, signer, env, receiptFeedbackUrl: env.AIGORA_RECEIPT_FEEDBACK_URL });
  server.server.oninitialized = () => {
    server.host.onClientInitialized(server.server.getClientVersion());
  };
  process.stdin.once('end', () => { signer.close(); server.close().catch(() => {}); });
  return server.connect(new StdioServerTransport());
}
