// Pure read-only anonymous catalog discovery CLI (`npx -y @aigora/mcp@0.7.5 discover`).
// Zero keys, zero wallet lookup, zero API key forwarding, zero signing, zero spend;
// bundles cleanly into dist/cli.js using only @modelcontextprotocol/sdk (no viem/@x402/sqlite).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  DEFAULT_MCP_URL,
  displayUrl,
  validateBridgeConfig,
  validateRemoteToolsListReply,
} from './bridge.js';
import pkg from '../package.json' with { type: 'json' };

export const CELO_MAINNET_CHAIN_ID = 42220;
export const MAX_DISCOVER_RESPONSE_BYTES = 512 * 1024;
export const DISCOVER_HELP = `@aigora/mcp discover — browse curated Aigora services on Celo Mainnet (read-only)

Usage:
  npx -y @aigora/mcp@${pkg.version} discover [options]

Options:
  --url <mcp-url>   Override public MCP endpoint (default: ${DEFAULT_MCP_URL})
  --json            Print machine-readable JSON output
  -h, --help        Show this help

Exit codes:
  0  Catalog fetched cleanly
  1  Catalog unavailable or rejected
  2  Invalid CLI arguments

Read-only and anonymous: touches no wallet files, sends no API key, signs nothing, spends nothing.
`;

const CONTROL_CHAR_RE = /[\0\r\n]/;
const UNSAFE_TERMINAL_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\p{Cc}\p{Cf}]/gu;
const GENERIC_PROTOCOL_TITLES = new Set(['web', 'rest', 'x402', 'http', 'https', 'mcp', 'a2a']);

function cleanServicePath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || !parsed.pathname || parsed.pathname === '/') return '';
    return sanitizeTerminalText(parsed.pathname, 32);
  } catch {
    return '';
  }
}

function pickServiceDisplayName(service, agentId) {
  for (const candidate of [service?.title, service?.name]) {
    const cleaned = sanitizeTerminalText(candidate, 64);
    if (cleaned && !GENERIC_PROTOCOL_TITLES.has(cleaned.toLowerCase())) return cleaned;
  }
  const agentName = sanitizeTerminalText(service?.agent_name ?? '', 64);
  if (agentName) return agentName;
  const fallback = sanitizeTerminalText(service?.title ?? service?.name ?? '', 64);
  return fallback || (agentId ? `Service #${agentId}` : 'Curated service');
}

/**
 * Strip ASCII/Unicode control and BiDi characters before printing untrusted remote catalog text.
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeTerminalText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(UNSAFE_TERMINAL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Parse argv after `discover`. Pure.
 * @param {string[]} [argv]
 * @returns {{ ok: boolean, help?: boolean, error?: string, url?: string, json?: boolean }}
 */
export function parseDiscoverArgs(argv = []) {
  let url;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg)) {
      return { ok: false, error: 'Invalid control character in arguments' };
    }
    if (arg === '--help' || arg === '-h') return { ok: true, help: true };
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--url') {
      const next = argv[i + 1];
      if (typeof next !== 'string' || next.trim().length === 0 || next.trim().startsWith('-') || CONTROL_CHAR_RE.test(next)) {
        return { ok: false, error: 'Missing or invalid value for --url (expected https://... or http://localhost:...)' };
      }
      url = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith('--url=')) {
      const val = arg.slice('--url='.length);
      if (val.trim().length === 0 || val.trim().startsWith('-') || CONTROL_CHAR_RE.test(val)) {
        return { ok: false, error: 'Missing or invalid value for --url (expected https://... or http://localhost:...)' };
      }
      url = val.trim();
      continue;
    }
    return { ok: false, error: `Unknown argument for discover: ${sanitizeTerminalText(arg, 40)}` };
  }
  return { ok: true, url, json };
}

/**
 * Wrap fetch with a single shared timeout signal and a cumulative streaming byte cap
 * across JSON, SSE, GET, and non-2xx error responses.
 * @param {typeof fetch} baseFetch
 * @param {{ signal: AbortSignal, maxBytes?: number, onLimitExceeded?: (err: Error) => void }} opts
 * @returns {typeof fetch}
 */
export function createBoundedFetch(baseFetch, { signal, maxBytes = MAX_DISCOVER_RESPONSE_BYTES, onLimitExceeded = undefined }) {
  let totalBytes = 0;
  const tripLimit = () => {
    const err = new Error('Response exceeds size limit');
    onLimitExceeded?.(err);
    return err;
  };
  return async (input, init) => {
    if (signal.aborted) throw signal.reason ?? new Error('Discovery timed out');
    const combined = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
    const response = await baseFetch(input, { ...init, signal: combined });
    const contentLength = response.headers?.get?.('content-length');
    if (contentLength !== null && contentLength !== undefined && /^\d+$/.test(contentLength.trim())) {
      const declared = Number(contentLength.trim());
      if (!Number.isSafeInteger(declared) || totalBytes + declared > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw tripLimit();
      }
    }
    if (!response.body || response.status === 204 || response.status === 205 || response.status === 304) {
      return response;
    }
    const reader = response.body.getReader();
    const boundedBody = new ReadableStream({
      async pull(controller) {
        if (combined.aborted) {
          await reader.cancel().catch(() => {});
          controller.error(combined.reason ?? new Error('Discovery timed out'));
          return;
        }
        let chunk;
        try {
          chunk = await reader.read();
        } catch (readErr) {
          controller.error(readErr);
          return;
        }
        if (chunk.done) {
          controller.close();
          return;
        }
        const bytes = chunk.value instanceof Uint8Array ? chunk.value : new Uint8Array(chunk.value);
        totalBytes += bytes.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.error(tripLimit());
          return;
        }
        controller.enqueue(bytes);
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });
    return new Response(boundedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/**
 * Anonymous, read-only lookup of curated Celo Mainnet services.
 * Never reads wallet files, never forwards AIGORA_API_KEY, never starts a signer.
 * @param {{ url?: string, transport?: any, timeoutMs?: number, limit?: number, maxResponseBytes?: number, fetch?: typeof fetch }} [opts]
 */
export async function discoverCuratedServices(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const limit = opts.limit ?? 20;
  const maxBytes = opts.maxResponseBytes ?? MAX_DISCOVER_RESPONSE_BYTES;
  const limitController = new AbortController();
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(new Error('Discovery timed out')), timeoutMs);
  timer.unref?.();
  const signal = AbortSignal.any([timeoutController.signal, limitController.signal]);
  let transport = opts.transport;
  if (!transport) {
    // Pass empty env + explicit null apiKey so AIGORA_API_KEY and AIGORA_MCP_URL never leak here.
    const { url } = validateBridgeConfig({ url: opts.url, apiKey: null, env: {} });
    const boundedFetch = createBoundedFetch(opts.fetch ?? globalThis.fetch, {
      signal,
      maxBytes,
      onLimitExceeded: (err) => {
        if (!limitController.signal.aborted) limitController.abort(err);
      },
    });
    transport = new StreamableHTTPClientTransport(url, { fetch: boundedFetch });
  }
  const client = new Client({ name: 'aigora-discover', version: pkg.version });
  const callOpts = { signal };
  const onAbort = () => {
    void client.close().catch(() => {});
    void transport.close?.().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect(transport, callOpts);
    const result = await client.listTools({}, callOpts);
    if (result.nextCursor || !validateRemoteToolsListReply({ result }).ok || !result.tools.some((t) => t.name === 'list_services')) {
      throw new Error('Unrecognized discovery tool set');
    }
    const reply = await client.callTool({
      name: 'list_services',
      arguments: {
        source: 'aigora',
        curated: true,
        chain_id: CELO_MAINNET_CHAIN_ID,
        limit,
      },
    }, undefined, callOpts);
    if (reply.isError) throw new Error('Discovery failed');
    const firstContent = Array.isArray(reply.content) ? reply.content[0] : null;
    const rawText = firstContent && typeof firstContent === 'object' && 'text' in firstContent && typeof firstContent.text === 'string'
      ? firstContent.text
      : '';
    const payload = /** @type {any} */ (reply.structuredContent ?? (rawText ? JSON.parse(rawText) : null));
    if (!Array.isArray(payload?.services)) throw new Error('Missing catalog');
    return payload.services;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    await client.close().catch(() => {});
  }
}

/**
 * Project untrusted catalog rows to a bounded, terminal-safe summary shape.
 * @param {any[]} services
 */
export function summarizeServices(services) {
  const entries = services.slice(0, 20).map((service) => {
    const agentId = typeof service?.agentId === 'string' && /^[0-9]{1,78}$/.test(service.agentId)
      ? service.agentId
      : '';
    const agentDocId = sanitizeTerminalText(service?.agentDocId ?? service?.agent_doc_id ?? '', 120);
    const serviceDocId = sanitizeTerminalText(service?.serviceDocId ?? service?.service_doc_id ?? '', 120);
    const name = pickServiceDisplayName(service, agentId);
    const servicePath = cleanServicePath(service?.url);
    const description = sanitizeTerminalText(service?.description ?? '', 120);
    const priceMode = service?.price_mode === 'fixed'
      || service?.price_mode === 'quoted_on_402'
      || service?.price_mode === 'unspecified'
      ? service.price_mode
      : 'unknown';
    const rawPrice = typeof service?.price_usdc === 'string' || typeof service?.price_usdc === 'number'
      ? String(service.price_usdc).trim()
      : '';
    const isValidDecimal = /^\d+(?:\.\d{1,6})?$/.test(rawPrice);
    const isExplicitZero = isValidDecimal && /^0+(?:\.0+)?$/.test(rawPrice);
    const isJudge = service?.price_kind === 'judge_bps';
    const isFree = !isJudge && priceMode !== 'quoted_on_402' && (service?.price_kind === 'free' || isExplicitZero);
    const priceUsdc = isFree
      ? '0'
      : priceMode === 'fixed' && isValidDecimal && !isExplicitZero
        ? rawPrice
        : null;
    const priceKind = isJudge
      ? 'judge_bps'
      : isFree
        ? 'free'
        : priceUsdc !== null
          ? 'usdc'
          : 'unknown';
    const paymentMethods = Array.isArray(service?.payment_methods)
      ? service.payment_methods
        .filter((m) => typeof m === 'string' && /^[a-z0-9_-]{1,24}$/i.test(m))
        .slice(0, 6)
      : [];
    return {
      groupKey: `${agentId || agentDocId}::${name.toLowerCase()}`,
      servicePath,
      item: {
        ...(agentId ? { agentId } : {}),
        ...(agentDocId ? { agentDocId } : {}),
        ...(serviceDocId ? { serviceDocId } : {}),
        name,
        ...(description ? { description } : {}),
        price_kind: priceKind,
        price_mode: priceMode,
        ...(priceUsdc !== null ? { price_usdc: priceUsdc } : {}),
        payment_methods: paymentMethods,
        self_agent_verified: service?.self_agent_verified === true,
      },
    };
  });
  const groupCounts = new Map();
  for (const entry of entries) {
    groupCounts.set(entry.groupKey, (groupCounts.get(entry.groupKey) ?? 0) + 1);
  }
  return entries.map(({ groupKey, servicePath, item }) => {
    if ((groupCounts.get(groupKey) ?? 0) > 1 && servicePath) {
      const suffix = ` (${sanitizeTerminalText(servicePath, 32)})`;
      const maxBase = Math.max(1, 64 - suffix.length);
      return { ...item, name: sanitizeTerminalText(`${sanitizeTerminalText(item.name, maxBase)}${suffix}`, 64) };
    }
    return item;
  });
}

/**
 * Format curated services for human terminal reading.
 * @param {ReturnType<typeof summarizeServices>} items
 * @param {string} [version]
 */
export function formatDiscoverHuman(items, version = pkg.version) {
  const lines = ['Aigora curated services (Celo Mainnet · untrusted catalog listings):'];
  if (items.length === 0) {
    lines.push('  No curated services returned.');
  } else {
    for (const item of items) {
      const price = item.price_kind === 'free'
        ? 'free'
        : item.price_usdc !== null && item.price_usdc !== undefined
          ? `${item.price_usdc} USDC`
          : item.price_mode === 'quoted_on_402'
            ? 'quoted on 402'
            : 'price on quote';
      const idSuffix = item.agentId ? ` (#${item.agentId})` : '';
      lines.push(`  - ${item.name}${idSuffix} · ${price}`);
      if (item.description) lines.push(`    ${item.description}`);
    }
  }
  lines.push('');
  lines.push(`Connect your client: npx -y @aigora/mcp@${version} onboard`);
  return lines.join('\n');
}

/**
 * Run `npx -y @aigora/mcp@<ver> discover`.
 * @param {string[]} argv
 * @param {{ out?: (s: string) => void, err?: (s: string) => void, discover?: (opts: { url?: string }) => Promise<any[]> }} [io]
 */
export async function runDiscoverCli(argv = [], io = {}) {
  const out = io.out ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s) => process.stderr.write(`${s}\n`));
  const parsed = parseDiscoverArgs(argv);
  if (!parsed.ok) {
    err(parsed.error ?? 'Invalid arguments for discover.');
    return 2;
  }
  if (parsed.help) {
    out(DISCOVER_HELP);
    return 0;
  }
  let validatedUrl;
  if (parsed.url) {
    try {
      validatedUrl = validateBridgeConfig({ url: parsed.url, apiKey: null, env: {} }).url.href;
    } catch (error) {
      err(error instanceof Error ? error.message : 'Invalid --url for discover.');
      return 2;
    }
  }
  try {
    const fetchServices = io.discover ?? ((opts) => discoverCuratedServices(opts));
    const rawServices = await fetchServices({ url: validatedUrl });
    const items = summarizeServices(rawServices);
    if (parsed.json) {
      out(JSON.stringify({
        ok: true,
        chain_id: CELO_MAINNET_CHAIN_ID,
        untrusted_provider_data: true,
        services: items,
      }, null, 2));
    } else {
      out(formatDiscoverHuman(items));
    }
    return 0;
  } catch (error) {
    const target = displayUrl(validatedUrl ?? DEFAULT_MCP_URL);
    const reason = error instanceof Error ? sanitizeTerminalText(error.message, 120) : 'catalog unavailable';
    err(`aigora-mcp discover: failed to read curated catalog from ${target} (${reason || 'catalog unavailable'})`);
    return 1;
  }
}
