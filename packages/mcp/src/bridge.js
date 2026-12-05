// M6-17A (#142 · PRD M6.7): the stdio ⇄ streamable-http bridge behind `npx @aigora/mcp run`.
// A local MCP client (Claude Code / Cursor / Claude Desktop / Codex / OpenClaw) speaks stdio JSON-RPC;
// the Aigora server (services/mcp, Cloud Run) speaks stateless streamable-http (PRD M6.8). Without a
// local wallet, the bridge passes every read/intent tool through unchanged (AD-022/M6.12) while still
// reserving local payment tool names (`wallet_status`, `buy_service`, `get_purchase`) fail-closed against
// remote shadowing or unintended remote forwarding (Provisional AD-408). Transports are injectable for tests.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// AD-274 / AD-372 §2 / Provisional AD-408 (P4 lifted in minor 0.3.0): use the canonical custom-domain
// production MCP endpoint (Cloudflare Streamable HTTP alias over the isolated production Cloud Run
// service). Any future default URL change still requires a minor+ release; users can always override
// via `--url` / AIGORA_MCP_URL.
export const DEFAULT_MCP_URL = 'https://mcp.aigora.org/mcp';

/** Local payment tool names reserved across both walletless and wallet-enabled bridge modes. */
export const LOCAL_PAY_TOOLS = Object.freeze(['wallet_status', 'buy_service', 'get_purchase']);
const LOCAL_PAY_TOOL_SET = new Set(LOCAL_PAY_TOOLS);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Return the canonical reserved local payment tool name if `name` matches or spoofs one
 * (exact, case-variant, whitespace, NFKD compatibility, combining marks, default-ignorable code points,
 * or control/format/bidi-obfuscated), or `null` otherwise.
 * @param {unknown} name
 * @returns {string | null}
 */
export function matchReservedPayToolName(name) {
  if (typeof name !== 'string') return null;
  if (LOCAL_PAY_TOOL_SET.has(name)) return name;
  const normalized = name
    .normalize('NFKD')
    .replace(/[\p{Cc}\p{Cf}\p{Mn}\p{Default_Ignorable_Code_Point}\s]+/gu, '')
    .toLowerCase();
  return LOCAL_PAY_TOOL_SET.has(normalized) ? normalized : null;
}

/**
 * Validate a remote `tools/list` JSON-RPC reply against malformed shapes and reserved local payment
 * tool shadowing. Returns `{ ok: true, passThroughError: true, tools: [] }` for clean JSON-RPC error
 * replies, `{ ok: true, passThroughError: false, tools }` for valid tool lists, or
 * `{ ok: false, kind, message }` to fail closed.
 * @param {any} reply
 * @returns {{ ok: boolean, passThroughError?: boolean, tools?: any[], kind?: string, message?: string }}
 */
export function validateRemoteToolsListReply(reply) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
    return { ok: false, kind: 'remote tools/list', message: 'Malformed remote tools/list response' };
  }
  const hasError = Object.prototype.hasOwnProperty.call(reply, 'error') && reply.error !== undefined;
  const hasResult = Object.prototype.hasOwnProperty.call(reply, 'result') && reply.result !== undefined;
  if (hasError && !hasResult) {
    return { ok: true, passThroughError: true, tools: [] };
  }
  if (hasError && hasResult) {
    return { ok: false, kind: 'remote tools/list', message: 'Malformed remote tools/list response' };
  }
  const result = reply.result;
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.tools)) {
    return { ok: false, kind: 'remote tools/list', message: 'Malformed remote tools/list response' };
  }
  /** @type {Set<string>} */
  const shadowed = new Set();
  for (const tool of result.tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool) || typeof tool.name !== 'string') {
      return { ok: false, kind: 'remote tools/list', message: 'Malformed remote tools/list response' };
    }
    const reserved = matchReservedPayToolName(tool.name);
    if (reserved) shadowed.add(reserved);
  }
  if (shadowed.size > 0) {
    return {
      ok: false,
      kind: 'remote tool shadow',
      message: `Remote MCP server attempted to shadow local payment tool(s): ${[...shadowed].join(', ')}`,
    };
  }
  return { ok: true, passThroughError: false, tools: result.tools };
}

/** Resolve the server URL: explicit flag > AIGORA_MCP_URL env > the published default. */
export function resolveUrl(flagUrl, env = process.env) {
  return (flagUrl || env?.AIGORA_MCP_URL || DEFAULT_MCP_URL).trim();
}

/** The URL for diagnostics: no userinfo, query or fragment, which may carry credentials. */
export function displayUrl(raw) {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return '(invalid URL)';
  }
}

/**
 * Validate bridge URL and optional Tier-1 API key with fixed messages so malformed or credential-bearing
 * inputs are never echoed into errors.
 * @param {{ url?: string, apiKey?: string|null, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {{ url: URL, apiKey: string|null, requestInit: { headers: { authorization: string } } | undefined }}
 */
export function validateBridgeConfig({ url: flagUrl, apiKey: explicitApiKey, env = process.env } = {}) {
  let url;
  try {
    url = new URL(resolveUrl(flagUrl, env));
  } catch {
    throw new Error('The MCP URL is not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The MCP URL must be https:// (or http:// to localhost)');
  }
  if (url.username || url.password) {
    throw new Error('The MCP URL must not contain a username or password');
  }
  const rawApiKey = explicitApiKey ?? env?.AIGORA_API_KEY ?? null;
  const apiKey = rawApiKey === '' ? null : rawApiKey;
  // The key goes into one header only, never in cleartext off this machine, and never into stderr or a reply.
  if (apiKey !== null && (typeof apiKey !== 'string' || apiKey.length > 512 || !/^[A-Za-z0-9_-]+$/.test(apiKey))) {
    throw new Error('AIGORA_API_KEY may contain only letters, digits, "_" and "-" (max 512 chars)');
  }
  if (apiKey && url.protocol !== 'https:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('AIGORA_API_KEY needs an https:// MCP URL (plain http only to localhost)');
  }
  if (url.protocol !== 'https:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('The MCP URL must be https:// (or http:// to localhost)');
  }
  // Tier-1 key rides as a Bearer header (PRD M6.5); Tier-0 sends nothing.
  const requestInit = apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : undefined;
  return { url, apiKey, requestInit };
}

/**
 * Redact upstream and transport errors to a fixed message and optional validated HTTP status.
 * Upstream errors may quote the URL, its query, or a reflected header, so raw error text is never relayed.
 * @param {unknown} err
 * @returns {string}
 */
export function formatBridgeError(err) {
  const status = /** @type {any} */ (err)?.code ?? /** @type {any} */ (err)?.status;
  return `request failed${Number.isInteger(status) && status >= 100 && status <= 599 ? ` (HTTP ${status})` : ''}`;
}

/**
 * Wire the two transports into a bidirectional pipe and start both ends.
 * @param {{ url?: string, apiKey?: string|null, env?: NodeJS.ProcessEnv,
 *           makeLocal?: () => any, makeRemote?: (url: URL, init: any) => any,
 *           onError?: (where: string, err: unknown) => void,
 *           reservedToolHint?: string }} [opts]
 * @returns {Promise<{ close: () => Promise<void>, closed: Promise<void> }>}
 */
export async function startBridge(opts = {}) {
  const env = opts.env ?? process.env;
  const { url, requestInit } = validateBridgeConfig({ url: opts.url, apiKey: opts.apiKey, env });
  const onError = opts.onError ?? ((where, err) => console.error(`[aigora-mcp] ${where}: ${formatBridgeError(err)}`));

  const local = opts.makeLocal ? opts.makeLocal() : new StdioServerTransport();
  const remote = opts.makeRemote ? opts.makeRemote(url, requestInit) : new StreamableHTTPClientTransport(url, { requestInit });

  const remoteOwnedIds = new Set();
  const pendingToolsListIds = new Set();
  const pendingInitializeIds = new Set();

  /** @param {unknown} id @param {number} code @param {string} message */
  function replyError(id, code, message) {
    local.send({ jsonrpc: '2.0', id, error: { code, message } })
      .catch((sendErr) => onError('local send', sendErr));
  }

  local.onmessage = (msg) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    if (method === 'tools/call') {
      const reserved = matchReservedPayToolName(msg.params?.name);
      if (reserved) {
        const hint = typeof opts.reservedToolHint === 'string' && opts.reservedToolHint.length > 0
          ? opts.reservedToolHint
          : "run 'wallet init' in your own terminal, then restart the MCP client";
        const reservedErr = new Error(
          `Local payment tool "${reserved}" is reserved and unavailable without a local burner wallet (${hint})`,
        );
        onError('reserved local tool', reservedErr);
        if (hasId) replyError(msg.id, -32601, reservedErr.message);
        return;
      }
    }

    const isRequest = hasId && method !== undefined;
    if (isRequest) {
      remoteOwnedIds.add(msg.id);
      if (method === 'tools/list') {
        pendingToolsListIds.add(msg.id);
      } else {
        pendingToolsListIds.delete(msg.id);
      }
      if (method === 'initialize') {
        pendingInitializeIds.add(msg.id);
      } else {
        pendingInitializeIds.delete(msg.id);
      }
    }

    remote.send(msg).catch((err) => {
      onError('remote send', err);
      // A failed request (revoked key, quota, outage) still gets an answer, so the client never waits forever.
      if (isRequest) {
        remoteOwnedIds.delete(msg.id);
        pendingToolsListIds.delete(msg.id);
        pendingInitializeIds.delete(msg.id);
        replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(err)}`);
      }
    });
  };

  remote.onmessage = (msg) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const hasMethodProp = Object.prototype.hasOwnProperty.call(msg, 'method') && msg.method !== undefined;
    const isValidMethod = typeof msg.method === 'string' && msg.method.length > 0;
    const hasResponseField = (Object.prototype.hasOwnProperty.call(msg, 'result') && msg.result !== undefined)
      || (Object.prototype.hasOwnProperty.call(msg, 'error') && msg.error !== undefined);

    if ((hasMethodProp && !isValidMethod) || (isValidMethod && hasResponseField)) {
      if (hasId && remoteOwnedIds.delete(msg.id)) {
        pendingToolsListIds.delete(msg.id);
        pendingInitializeIds.delete(msg.id);
        const malformedErr = new Error('Malformed remote JSON-RPC response');
        onError('remote response', malformedErr);
        replyError(msg.id, -32603, malformedErr.message);
      }
      return;
    }

    if (hasId && !isValidMethod) {
      if (!remoteOwnedIds.delete(msg.id)) {
        pendingToolsListIds.delete(msg.id);
        pendingInitializeIds.delete(msg.id);
        return;
      }
      if (pendingInitializeIds.delete(msg.id)) {
        const version = msg.error === undefined ? msg.result?.protocolVersion : undefined;
        if (typeof version === 'string' && version.length > 0) {
          remote.setProtocolVersion?.(version);
        }
      }
      if (pendingToolsListIds.delete(msg.id)) {
        const check = validateRemoteToolsListReply(msg);
        if (!check.ok) {
          const kind = check.kind ?? 'remote tools/list';
          const message = check.message ?? 'Malformed remote tools/list response';
          onError(kind, new Error(message));
          replyError(msg.id, -32603, message);
          return;
        }
      }
    }

    local.send(msg).catch((err) => onError('local send', err));
  };
  // Closing aborts the HTTP transport's open SSE stream, and the SDK reports that abort through onerror: not a failure.
  let closing = false;
  local.onerror = (err) => onError('stdio', err);
  remote.onerror = (err) => { if (!closing) onError('http', err); };
  remote.onclose = () => {
    const orphaned = !closing ? [...remoteOwnedIds] : [];
    remoteOwnedIds.clear();
    pendingToolsListIds.clear();
    pendingInitializeIds.clear();
    for (const id of orphaned) {
      replyError(id, -32603, 'Aigora MCP remote connection closed');
    }
  };

  // `closed` resolves when the LOCAL client hangs up (stdio EOF) and async transport cleanup settles —
  // the CLI awaits it so the npx process lives until cleanup finishes cleanly.
  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });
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
    remoteOwnedIds.clear();
    pendingToolsListIds.clear();
    pendingInitializeIds.clear();
    shutdownPromise = (async () => {
      await Promise.allSettled([
        ...(fromLocalOnclose ? [] : [Promise.resolve().then(() => local.close())]),
        Promise.resolve().then(() => remote.close()),
      ]);
      resolveClosed();
    })();
    return shutdownPromise;
  };
  local.onclose = () => { void shutdown(true); };

  try {
    await remote.start();
    await local.start();
  } catch (error) {
    closing = true;
    unregisterProcessHandlers();
    remoteOwnedIds.clear();
    pendingToolsListIds.clear();
    pendingInitializeIds.clear();
    await Promise.allSettled([local.close(), remote.close()]);
    throw new Error(`Could not start the Aigora MCP bridge: ${formatBridgeError(error)}`);
  }
  // The SDK stdio transport ignores stdin EOF; close on EOF/close/signals so `run` settles and exits 0.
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
