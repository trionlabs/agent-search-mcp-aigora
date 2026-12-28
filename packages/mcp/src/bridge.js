// Unified stdio ⇄ streamable-http bridge behind `npx @aigora/mcp run`. Without `localTools`,
// read/intent tools pass through with zero payment overhead while reserving local payment tool names
// fail-closed against remote shadowing or remote forwarding. With `localTools` (`createPayHost` via
// lazy-loaded `payServer.js`), local payment tools execute directly in-process with zero
// `InMemoryTransport` hop, target-bound ID collision protection, 65536 B response clamping, and
// admitted-host remote-outage degradation.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Canonical custom-domain production MCP endpoint (Cloudflare Streamable HTTP alias over the
// isolated production Cloud Run service). Any future default URL change requires a minor+ release;
// users can always override via `--url` / AIGORA_MCP_URL.
export const DEFAULT_MCP_URL = 'https://mcp.aigora.org/mcp';
export const DEFAULT_RECEIPT_FEEDBACK_URL = 'https://europe-west3-aigora-dev.cloudfunctions.net/prdReceiptFeedback';

/** Local payment tool names reserved across both walletless and wallet-enabled bridge modes. */
export const LOCAL_PAY_TOOLS = Object.freeze(['wallet_status', 'quote_service', 'buy_service', 'get_purchase']);
export const OA485_RESPONSE_LIMIT = 65536;

const LOCAL_PAY_TOOL_SET = new Set(LOCAL_PAY_TOOLS);
const TARGET_BOUND_TOOLS = new Set(['buy_service', 'get_purchase']);
const VALID_CLIENT_REQUEST_ID = /^[\w.-]{1,64}$/;
const INTERNAL_PAY_PREFIX = '__aigora_pay_';
const REMOTE_CANCELLED = Symbol('remote_cancelled');
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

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
 * Return true when an error from remote transport/parsing represents a malformed remote payload
 * (invalid JSON, schema/Zod validation error, or structurally ambiguous JSON-RPC message) rather
 * than a transport outage, so multiplexed handlers fail closed instead of degrading to local-only mode.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isMalformedRemoteError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {any} */ (err);
  return e.malformedRemote === true
    || err instanceof SyntaxError
    || e.name === 'SyntaxError'
    || e.name === 'ZodError'
    || (Array.isArray(e.issues) && e.issues.length > 0);
}

/**
 * Return a fixed safe JSON-RPC error message for malformed remote errors so raw parser/Zod
 * text (which may quote upstream body snippets) is never relayed to the MCP client.
 * @param {any} err
 * @returns {string}
 */
function malformedRemoteMessage(err) {
  return err?.malformedRemote === true && typeof err.message === 'string' && err.message.length > 0
    ? err.message
    : 'Malformed remote JSON-RPC response';
}

/**
 * Redact upstream and transport errors to a fixed safe category, optional sanitized hostname, and optional validated HTTP status.
 * Upstream errors may quote the URL, its query, or a reflected header, so raw error text is never relayed.
 * @param {unknown} err
 * @param {string} [host]
 * @returns {string}
 */
export function formatBridgeError(err, host = undefined) {
  const e = /** @type {any} */ (err);
  const safeHost = typeof host === 'string' && /^[A-Za-z0-9.:[\]-]{1,253}$/.test(host) ? host : null;
  const status = e?.code ?? e?.status;
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    return safeHost ? `cannot reach ${safeHost} (HTTP ${status})` : `request failed (HTTP ${status})`;
  }
  const causeCode = String(e?.cause?.code ?? e?.code ?? '');
  let category = 'request failed';
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError' || causeCode === 'ETIMEDOUT' || causeCode === 'UND_ERR_CONNECT_TIMEOUT' || causeCode === 'UND_ERR_HEADERS_TIMEOUT') {
    category = 'request timed out';
  } else if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN' || causeCode === 'ENETUNREACH' || causeCode === 'EHOSTUNREACH') {
    category = 'offline or DNS lookup failed';
  } else if (causeCode === 'ECONNREFUSED') {
    category = 'connection refused';
  } else if (causeCode === 'ECONNRESET' || causeCode === 'EPIPE' || causeCode === 'UND_ERR_SOCKET') {
    category = 'connection reset';
  } else if (causeCode.startsWith('ERR_TLS_') || causeCode.startsWith('CERT_') || causeCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || causeCode === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    category = 'TLS error';
  }
  if (!safeHost) return category;
  return category === 'request failed' ? `cannot reach ${safeHost}` : `cannot reach ${safeHost}: ${category}`;
}

/**
 * @typedef {{
 *   listTools: () => any[],
 *   onClientInitialized?: (clientInfo: any) => void,
 *   isAdmittedHost: (clientName?: string) => boolean,
 *   callTool: (name: string, args: any, opts?: { requestId?: any, clientName?: string, signal?: AbortSignal }) => Promise<any>,
 *   cancelRequest?: (requestId: any, reason?: string) => void,
 *   abortInFlightRequests?: (reason?: string) => void,
 *   close?: () => Promise<void> | void,
 *   supportedClients?: readonly string[],
 * }} LocalToolsAdapter
 */

/**
 * Format the default stderr log line for `startBridge`'s `onError(where, err)` callback so only remote
 * transport errors blame `host`, malformed remote replies stay redacted without claiming the host is
 * unreachable, bridge-constructed local/shadow refusals keep their safe diagnostic message, and local
 * stdio/pay failures stay redacted without a remote host.
 * @param {string} where
 * @param {unknown} err
 * @param {string} [host]
 * @returns {string}
 */
function formatBridgeLogMessage(where, err, host = undefined) {
  if (where === 'remote send' || where === 'http') {
    return formatBridgeError(err, host);
  }
  if (where === 'remote response') {
    return malformedRemoteMessage(err);
  }
  if (where === 'reserved local tool' || where === 'remote tool shadow' || where === 'remote tools/list') {
    return err instanceof Error && typeof err.message === 'string' && err.message.length > 0
      ? err.message
      : 'request failed';
  }
  return formatBridgeError(err);
}

/**
 * Wire the two transports into a bidirectional pipe and start both ends.
 * When `localTools` is supplied, multiplexes local payment tools in-process without `InMemoryTransport`.
 * @param {{ url?: string, apiKey?: string|null, env?: NodeJS.ProcessEnv,
 *           makeLocal?: () => any, makeRemote?: (url: URL, init: any) => any,
 *           onError?: (where: string, err: unknown) => void,
 *           onWarn?: (message: string) => void,
 *           onClose?: () => Promise<void> | void,
 *           localTools?: LocalToolsAdapter | null,
 *           localOnly?: boolean,
 *           localServerInfo?: { name: string, version: string },
 *           reservedToolHint?: string }} [opts]
 * @returns {Promise<{ close: () => Promise<void>, closed: Promise<void> }>}
 */
export async function startBridge(opts = {}) {
  const env = opts.env ?? process.env;
  const { url, requestInit } = validateBridgeConfig({ url: opts.url, apiKey: opts.apiKey, env });
  const onError = opts.onError ?? ((where, err) => console.error(`[aigora-mcp] ${where}: ${formatBridgeLogMessage(where, err, url.hostname)}`));
  const onWarn = opts.onWarn ?? ((message) => console.error(message));
  const localTools = opts.localTools ?? null;
  const localServerInfo = opts.localServerInfo ?? { name: 'aigora-pay', version: '0.0.0' };

  const local = opts.makeLocal ? opts.makeLocal() : new StdioServerTransport();
  if (opts.localOnly && !localTools) throw new Error('Local payment tools are required');
  const remote = opts.localOnly ? null
    : opts.makeRemote ? opts.makeRemote(url, requestInit) : new StreamableHTTPClientTransport(url, { requestInit });

  const remoteOwnedIds = new Set();
  const pendingToolsListIds = new Set();
  const pendingInitializeIds = new Set();
  const remotePending = new Map();

  let hostAdmitted = false;
  /** @type {string | undefined} */
  let activeClientName;
  let degradedRemoteWarned = false;
  let localSeq = 0;
  const clientToLocal = new Map();
  const inFlightLocalByPayId = new Map();
  const activeTargetIds = new Set();
  // Closing aborts the HTTP transport's open SSE stream, and the SDK reports that abort through onerror: not a failure.
  let closing = false;

  const warnDegradedRemote = () => {
    if (degradedRemoteWarned) return;
    degradedRemoteWarned = true;
    onWarn('[aigora-mcp] remote MCP unavailable — running with local payment tools only; restart the MCP client to restore remote tools');
  };

  /** @param {any} msg */
  function sendLocal(msg) {
    if (closing) return;
    local.send(msg).catch((sendErr) => {
      if (!closing) onError('local send', sendErr);
    });
  }

  /** @param {unknown} id @param {number} code @param {string} message */
  function replyError(id, code, message) {
    sendLocal({ jsonrpc: '2.0', id, error: { code, message } });
  }

  /** @param {any} msg */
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

  function clearLocalCall(entry) {
    if (entry.cleared) return;
    entry.cleared = true;
    if (inFlightLocalByPayId.get(entry.payId) === entry) {
      inFlightLocalByPayId.delete(entry.payId);
    }
    if (clientToLocal.get(entry.clientId) === entry) {
      clientToLocal.delete(entry.clientId);
    }
    if (entry.targetKey !== null) {
      activeTargetIds.delete(entry.targetKey);
    }
  }

  function abortAllLocalCalls(reason) {
    for (const entry of [...inFlightLocalByPayId.values()]) {
      entry.cancelled = true;
      entry.controller.abort(reason);
    }
    localTools?.abortInFlightRequests?.(reason);
    inFlightLocalByPayId.clear();
    clientToLocal.clear();
    activeTargetIds.clear();
  }

  function clearRemoteState(rejectErr = null) {
    if (rejectErr) {
      for (const pending of remotePending.values()) pending.reject(rejectErr);
    }
    remotePending.clear();
    remoteOwnedIds.clear();
    pendingToolsListIds.clear();
    pendingInitializeIds.clear();
  }

  local.onmessage = (msg) => {
    if (closing || !msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    // Notifications
    if (!hasId) {
      if (method === 'tools/call' && matchReservedPayToolName(msg.params?.name)) {
        return;
      }
      if (method === 'notifications/cancelled') {
        const reqId = msg.params?.requestId;
        if (localTools && reqId !== undefined && reqId !== null && clientToLocal.has(reqId)) {
          const entry = clientToLocal.get(reqId);
          if (entry && !entry.cancelled) {
            entry.cancelled = true;
            // Non-target-bound tools (wallet_status, quote_service) use a monotonic internal payId, so
            // clientId can be reused immediately; target-bound tools (buy_service, get_purchase) stay
            // tracked until callTool settles so ID reuse (including 1 vs "1") cannot collide.
            if (entry.targetKey === null && clientToLocal.get(reqId) === entry) {
              clientToLocal.delete(reqId);
            }
            entry.controller.abort(msg.params?.reason);
            localTools.cancelRequest?.(entry.payId, msg.params?.reason);
          }
          return;
        }
        if (reqId !== undefined && reqId !== null) {
          remoteOwnedIds.delete(reqId);
          pendingToolsListIds.delete(reqId);
          pendingInitializeIds.delete(reqId);
          const pending = remotePending.get(reqId);
          if (pending) {
            remotePending.delete(reqId);
            pending.resolve(REMOTE_CANCELLED);
          }
        }
      }
      remote?.send(msg).catch((err) => {
        if (!closing) onError('remote send', err);
      });
      return;
    }

    // Multiplexed local-tools request handling (initialize, tools/list, tools/call).
    if (localTools) {
      if (method === 'initialize') {
        const rawClientName = msg.params?.clientInfo?.name;
        const candidateAdmitted = localTools.isAdmittedHost(rawClientName);
        if (!candidateAdmitted) {
          const safeClientName = typeof rawClientName === 'string'
            ? rawClientName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
            : '';
          const supported = Array.isArray(localTools.supportedClients) && localTools.supportedClients.length > 0
            ? localTools.supportedClients.join(', ')
            : 'claude-code, codex-mcp-client, openclaw, opencode, antigravity-client';
          onWarn(
            `[aigora-mcp] client "${safeClientName || 'unknown'}" is not an admitted paying host (supported: ${supported}); local payment tools disabled`,
          );
        }
        const initializeLocal = () => {
          hostAdmitted = candidateAdmitted;
          activeClientName = typeof rawClientName === 'string' ? rawClientName : undefined;
          const requested = msg.params?.protocolVersion;
          sendLocal({ jsonrpc: '2.0', id: msg.id, result: {
            protocolVersion: typeof requested === 'string' && requested.length > 0 ? requested : '2025-03-26',
            capabilities: { tools: {} }, serverInfo: localServerInfo,
          } });
          localTools.onClientInitialized?.(msg.params?.clientInfo);
        };
        if (!remote) return initializeLocal();
        sendToRemotePending(msg).then((remoteReply) => {
          if (closing || remoteReply === REMOTE_CANCELLED) return;
          if (remoteReply?.error === undefined) {
            hostAdmitted = candidateAdmitted;
            activeClientName = typeof rawClientName === 'string' ? rawClientName : undefined;
            const version = remoteReply?.result?.protocolVersion;
            if (typeof version === 'string' && version.length > 0) {
              remote.setProtocolVersion?.(version);
            }
            sendLocal(remoteReply);
            localTools.onClientInitialized?.(msg.params?.clientInfo);
            return;
          }
          hostAdmitted = false;
          activeClientName = undefined;
          sendLocal(remoteReply);
        }).catch((err) => {
          if (closing) return;
          if (isMalformedRemoteError(err)) {
            hostAdmitted = false;
            activeClientName = undefined;
            if (!err?.malformedRemote) onError('remote response', err);
            replyError(msg.id, -32603, malformedRemoteMessage(err));
            return;
          }
          onError('remote send', err);
          if (candidateAdmitted) {
            warnDegradedRemote();
            return initializeLocal();
          }
          hostAdmitted = false;
          activeClientName = undefined;
          replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(err, url.hostname)}`);
        });
        return;
      }

      if (method === 'tools/list') {
        const includeLocal = !msg.params?.cursor && hostAdmitted;
        if (!remote) {
          sendLocal({ jsonrpc: '2.0', id: msg.id, result: { tools: includeLocal ? localTools.listTools() : [] } });
          return;
        }
        sendToRemotePending(msg).then((remoteReply) => {
          if (closing || remoteReply === REMOTE_CANCELLED) return;
          const check = validateRemoteToolsListReply(remoteReply);
          if (!check.ok) {
            const checkErr = new Error(check.message ?? 'Malformed remote tools/list response');
            onError(check.kind ?? 'remote tools/list', checkErr);
            replyError(msg.id, -32603, checkErr.message);
            return;
          }
          if (check.passThroughError) {
            sendLocal(remoteReply);
            return;
          }
          const remoteTools = check.tools ?? [];
          if (!includeLocal) {
            sendLocal({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                ...remoteReply.result,
                tools: remoteTools,
              },
            });
            return;
          }
          let listedLocal;
          try {
            listedLocal = localTools.listTools();
          } catch (err) {
            onError('pay', err);
            replyError(msg.id, -32603, 'Local payment server error');
            return;
          }
          sendLocal({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              ...remoteReply.result,
              tools: [...remoteTools, ...(Array.isArray(listedLocal) ? listedLocal : [])],
            },
          });
        }).catch((err) => {
          if (closing) return;
          if (isMalformedRemoteError(err)) {
            if (!err?.malformedRemote) onError('remote response', err);
            replyError(msg.id, -32603, malformedRemoteMessage(err));
            return;
          }
          onError('remote send', err);
          if (includeLocal) {
            let listedLocal;
            try {
              listedLocal = localTools.listTools();
            } catch (listErr) {
              onError('pay', listErr);
              replyError(msg.id, -32603, 'Local payment server error');
              return;
            }
            warnDegradedRemote();
            sendLocal({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools: Array.isArray(listedLocal) ? listedLocal : [] },
            });
            return;
          }
          replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(err, url.hostname)}`);
        });
        return;
      }

      if (method === 'tools/call') {
        const exactLocal = LOCAL_PAY_TOOL_SET.has(msg.params?.name);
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
            sendLocal({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    code: 'host_unsupported',
                    message: 'Local payment tools are disabled for this MCP host client (cursor and claude-desktop are read/intent-only).',
                    nextStep: 'Use a supported paying client (claude-code, codex, opencode, openclaw, antigravity) for local payments.',
                    retryable: false,
                  }),
                }],
                isError: true,
              },
            });
            return;
          }
          const targetBound = TARGET_BOUND_TOOLS.has(msg.params?.name);
          if (targetBound && !isValidClientRequestId(msg.id)) {
            sendLocal({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    code: 'target_unavailable',
                    message: 'Local payment request ID is missing or invalid for binding the payment result target.',
                    nextStep: 'Retry from a supported paying MCP client (claude-code, codex, opencode, openclaw, antigravity; cursor and claude-desktop are read/intent-only) that sends a valid JSON-RPC request ID.',
                    retryable: false,
                  }),
                }],
                isError: true,
              },
            });
            return;
          }
          const payId = targetBound ? msg.id : `${INTERNAL_PAY_PREFIX}${++localSeq}`;
          // targetOf(requestId) in packages/pay coerces String(requestId), so 1 and "1" share one disclosure target.
          const targetKey = targetBound ? String(payId) : null;
          if (inFlightLocalByPayId.has(payId)
            || clientToLocal.has(msg.id)
            || (targetKey !== null && activeTargetIds.has(targetKey))) {
            replyError(msg.id, -32600, 'Duplicate in-flight local payment request ID');
            return;
          }
          const entry = {
            clientId: msg.id,
            payId,
            targetKey,
            controller: new AbortController(),
            cancelled: false,
            cleared: false,
          };
          inFlightLocalByPayId.set(payId, entry);
          clientToLocal.set(msg.id, entry);
          if (targetKey !== null) activeTargetIds.add(targetKey);

          Promise.resolve()
            .then(() => localTools.callTool(msg.params.name, msg.params?.arguments ?? {}, {
              requestId: payId,
              clientName: activeClientName,
              signal: entry.controller.signal,
            }))
            .then((result) => {
              if (entry.cancelled || closing) return;
              let finalResult = result;
              if (finalResult && Buffer.byteLength(JSON.stringify(finalResult), 'utf8') > OA485_RESPONSE_LIMIT) {
                const purchaseId = extractPurchaseId(finalResult);
                finalResult = {
                  content: [{
                    type: 'text',
                    text: JSON.stringify(purchaseId ? { code: 'result_too_large', purchaseId } : { code: 'result_too_large' }),
                  }],
                };
              }
              sendLocal({ jsonrpc: '2.0', id: msg.id, result: finalResult });
            })
            .catch((err) => {
              if (entry.cancelled || closing) return;
              onError('pay call', err);
              const code = Number.isInteger(err?.rpcCode) ? err.rpcCode : -32603;
              const message = typeof err?.publicMessage === 'string'
                ? err.publicMessage
                : (err?.code === 'invalid_params' || err?.code === 'tool_not_found') && typeof err?.message === 'string'
                  ? err.message
                  : `Local payment tool ${formatBridgeError(err)}`;
              replyError(msg.id, code, message);
            })
            .finally(() => {
              clearLocalCall(entry);
            });
          return;
        }
      }
    } else if (method === 'tools/call') {
      const reserved = matchReservedPayToolName(msg.params?.name);
      if (reserved) {
        const hint = typeof opts.reservedToolHint === 'string' && opts.reservedToolHint.length > 0
          ? opts.reservedToolHint
          : "run 'wallet init' in your own terminal, then restart the MCP client";
        const reservedErr = new Error(
          `Local payment tool "${reserved}" is reserved and unavailable without a local burner wallet (${hint})`,
        );
        onError('reserved local tool', reservedErr);
        replyError(msg.id, -32601, reservedErr.message);
        return;
      }
    }

    const isRequest = method !== undefined;
    if (!remote) {
      if (method === 'ping') sendLocal({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (isRequest) replyError(msg.id, -32601, 'This entry supports only Aigora payment tools. Use your Aigora connection for search.');
      return;
    }
    if (isRequest) {
      remoteOwnedIds.add(msg.id);
      if (!localTools) {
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
    }

    remote.send(msg).catch((err) => {
      if (closing) return;
      onError(isMalformedRemoteError(err) ? 'remote response' : 'remote send', err);
      // A failed request (revoked key, quota, outage) still gets an answer, so the client never waits forever.
      if (isRequest) {
        remoteOwnedIds.delete(msg.id);
        pendingToolsListIds.delete(msg.id);
        pendingInitializeIds.delete(msg.id);
        if (isMalformedRemoteError(err)) {
          replyError(msg.id, -32603, malformedRemoteMessage(err));
        } else {
          replyError(msg.id, -32603, `Aigora MCP ${formatBridgeError(err, url.hostname)}`);
        }
      }
    });
  };

  if (remote) remote.onmessage = (msg) => {
    if (closing || !msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const hasMethodProp = Object.prototype.hasOwnProperty.call(msg, 'method') && msg.method !== undefined;
    const isValidMethod = typeof msg.method === 'string' && msg.method.length > 0;
    const hasResponseField = (Object.prototype.hasOwnProperty.call(msg, 'result') && msg.result !== undefined)
      || (Object.prototype.hasOwnProperty.call(msg, 'error') && msg.error !== undefined);

    if ((hasMethodProp && !isValidMethod) || (isValidMethod && hasResponseField)) {
      if (hasId && remoteOwnedIds.delete(msg.id)) {
        pendingToolsListIds.delete(msg.id);
        pendingInitializeIds.delete(msg.id);
        const malformedErr = Object.assign(new Error('Malformed remote JSON-RPC response'), { malformedRemote: true });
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
        pendingToolsListIds.delete(msg.id);
        pendingInitializeIds.delete(msg.id);
        return;
      }
      if (remotePending.has(msg.id)) {
        const pending = remotePending.get(msg.id);
        remotePending.delete(msg.id);
        pending.resolve(msg);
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

    sendLocal(msg);
  };

  local.onerror = (err) => { if (!closing) onError('stdio', err); };
  if (remote) remote.onerror = (err) => { if (!closing) onError('http', err); };
  if (remote) remote.onclose = () => {
    const pendingIds = new Set(remotePending.keys());
    const orphaned = !closing
      ? [...remoteOwnedIds].filter((id) => !pendingIds.has(id))
      : [];
    clearRemoteState(!closing ? new Error('remote closed') : null);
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
    abortAllLocalCalls('bridge closed');
    clearRemoteState(new Error('bridge closed'));
    shutdownPromise = (async () => {
      await Promise.allSettled([
        ...(fromLocalOnclose ? [] : [Promise.resolve().then(() => local.close())]),
        Promise.resolve().then(() => remote?.close()),
        ...(localTools?.close ? [Promise.resolve().then(() => localTools.close())] : []),
        ...(typeof opts.onClose === 'function' ? [Promise.resolve().then(() => opts.onClose())] : []),
      ]);
      resolveClosed();
    })();
    return shutdownPromise;
  };
  local.onclose = () => { void shutdown(true); };

  try {
    await remote?.start();
    await local.start();
  } catch (error) {
    closing = true;
    unregisterProcessHandlers();
    abortAllLocalCalls('bridge closed');
    clearRemoteState();
    await Promise.allSettled([
      Promise.resolve().then(() => local.close()),
      Promise.resolve().then(() => remote?.close()),
      ...(localTools?.close ? [Promise.resolve().then(() => localTools.close())] : []),
      ...(typeof opts.onClose === 'function' ? [Promise.resolve().then(() => opts.onClose())] : []),
    ]);
    throw new Error(`Could not start the Aigora MCP bridge: ${formatBridgeError(error, remote ? url.hostname : undefined)}`);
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
