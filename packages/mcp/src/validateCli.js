// Read-only 7-check Celo USDC x402 endpoint validator CLI (`npx @aigora/mcp validate <url> ...`).
// Zero keys, zero signing, zero spend, zero npm runtime deps (bundles cleanly into dist/cli.js without viem/@x402).
import {
  DEFAULT_BROWSER_ORIGIN,
  isValidNonZeroAddress,
  normalizeBrowserOrigin,
  validateX402Endpoint,
} from '../../sdk/src/x402Validate.js';

export const VALIDATE_HELP = `@aigora/mcp validate — read-only 7-check Celo USDC x402 endpoint validator

Usage:
  npx @aigora/mcp validate <url> [options]

Options:
  --method POST|GET           HTTP method to probe (default: POST)
  --chain 42220|11142220      Require Celo Mainnet (42220) or Celo Sepolia (11142220)
  --pay-to <0xAddress>        Verify exact payTo recipient address (case-insensitive)
  --origin <origin>           Browser Origin to test for AD-151 CORS (default: ${DEFAULT_BROWSER_ORIGIN})
  --require-browser           Enforce x402 v2 + exact resource.url + strict browser CORS (FAIL instead of WARN)
  --json                      Print machine-readable JSON result
  -h, --help                  Show this help

Exit codes:
  0  All required checks passed (warnings allowed unless --require-browser is set)
  1  One or more required checks failed
  2  Invalid CLI arguments

Read-only: sends up to 2 unsigned probes plus 1 OPTIONS preflight; zero keys, zero signing, zero spend.
`;

const CONTROL_CHAR_RE = /[\0\r\n]/;

/**
 * Parse argv after `validate`. Pure.
 * @param {string[]} argv
 * @returns {{ ok: boolean, help?: boolean, error?: string, url?: string, method?: 'POST' | 'GET', chainId?: number, payTo?: string, origin?: string, requireBrowser?: boolean, json?: boolean }}
 */
export function parseValidateArgs(argv = []) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return {
      ok: false,
      error: 'Missing <url>. Usage: npx @aigora/mcp validate <url> [--method POST|GET] [--chain 42220|11142220] [--pay-to <0xAddr>] [--origin https://aigora.org] [--require-browser] [--json]',
    };
  }

  let url;
  /** @type {'POST' | 'GET'} */
  let method = 'POST';
  /** @type {number | undefined} */
  let chainId;
  /** @type {string | undefined} */
  let payTo;
  let origin = DEFAULT_BROWSER_ORIGIN;
  let requireBrowser = false;
  let json = false;
  let endOfFlags = false;

  const takeValue = (arg, flag, index) => {
    const eqPrefix = `${flag}=`;
    if (arg.startsWith(eqPrefix)) {
      return { value: arg.slice(eqPrefix.length), nextIndex: index };
    }
    const next = argv[index + 1];
    if (typeof next !== 'string' || next.length === 0 || next.startsWith('-')) {
      return { error: `Missing value for ${flag}` };
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg)) {
      return { ok: false, error: 'Invalid control character in arguments' };
    }
    if (!endOfFlags && (arg === '--help' || arg === '-h')) {
      return { ok: true, help: true };
    }
    if (!endOfFlags && arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith('-')) {
      if (arg === '--require-browser') {
        requireBrowser = true;
        continue;
      }
      if (arg === '--json') {
        json = true;
        continue;
      }
      if (arg === '--method' || arg.startsWith('--method=')) {
        const taken = takeValue(arg, '--method', i);
        if (taken.error) return { ok: false, error: taken.error };
        const norm = taken.value.trim().toUpperCase();
        if (norm !== 'POST' && norm !== 'GET') {
          return { ok: false, error: `Invalid --method "${taken.value}" (expected POST or GET)` };
        }
        method = norm;
        i = taken.nextIndex;
        continue;
      }
      if (arg === '--chain' || arg.startsWith('--chain=')) {
        const taken = takeValue(arg, '--chain', i);
        if (taken.error) return { ok: false, error: taken.error };
        const rawChain = taken.value.trim();
        if (!/^(42220|11142220)$/.test(rawChain)) {
          return { ok: false, error: `Invalid --chain "${taken.value}" (expected 42220 or 11142220)` };
        }
        chainId = Number(rawChain);
        i = taken.nextIndex;
        continue;
      }
      if (arg === '--pay-to' || arg.startsWith('--pay-to=')) {
        const taken = takeValue(arg, '--pay-to', i);
        if (taken.error) return { ok: false, error: taken.error };
        const candidate = taken.value.trim();
        if (!isValidNonZeroAddress(candidate)) {
          return { ok: false, error: `Invalid --pay-to "${taken.value}" (expected non-zero 0x EVM address)` };
        }
        payTo = candidate;
        i = taken.nextIndex;
        continue;
      }
      if (arg === '--origin' || arg.startsWith('--origin=')) {
        const taken = takeValue(arg, '--origin', i);
        if (taken.error) return { ok: false, error: taken.error };
        const normalized = normalizeBrowserOrigin(taken.value);
        if (!normalized) {
          return { ok: false, error: `Invalid --origin "${taken.value}" (expected explicit http(s) origin like ${DEFAULT_BROWSER_ORIGIN})` };
        }
        origin = normalized;
        i = taken.nextIndex;
        continue;
      }
      return { ok: false, error: `Unknown option "${arg}". Run "npx @aigora/mcp validate --help" for usage.` };
    }

    const trimmed = arg.trim();
    if (!trimmed) return { ok: false, error: 'URL cannot be empty' };
    if (url !== undefined) {
      return { ok: false, error: `Unexpected extra argument "${arg}" (expected a single <url>)` };
    }
    url = trimmed;
  }

  if (!url) {
    return {
      ok: false,
      error: 'Missing <url>. Usage: npx @aigora/mcp validate <url> [--method POST|GET] [--chain 42220|11142220] [--pay-to <0xAddr>] [--origin https://aigora.org] [--require-browser] [--json]',
    };
  }

  return {
    ok: true,
    help: false,
    url,
    method,
    ...(chainId !== undefined ? { chainId } : {}),
    ...(payTo !== undefined ? { payTo } : {}),
    origin,
    requireBrowser,
    json,
  };
}

const BADGE = Object.freeze({
  pass: 'PASS',
  warn: 'WARN',
  fail: 'FAIL',
  skip: 'SKIP',
});

/** Format a human-readable 7-check report. */
export function formatValidateReport(result) {
  const modeLabel = result.requireBrowser ? ', mode: browser-strict' : '';
  const lines = [
    `Validating x402 endpoint: ${result.url} (${result.method}, origin: ${result.origin}${modeLabel})`,
    '',
  ];
  result.checks.forEach((check, idx) => {
    const badge = BADGE[check.status] ?? String(check.status).toUpperCase();
    lines.push(`  [${badge}] ${idx + 1}. ${check.name} — ${check.detail}`);
    if (check.hint) {
      lines.push(`         Hint: ${check.hint}`);
    }
  });
  lines.push('');

  const failCount = result.checks.filter((c) => c.status === 'fail').length;
  const warnCount = result.checks.filter((c) => c.status === 'warn').length;
  if (!result.ok) {
    lines.push(`Result: FAIL (${failCount} check${failCount === 1 ? '' : 's'} failed)`);
  } else if (result.browserCompatible) {
    lines.push('Result: PASS (MCP Tier 2 & browser AD-151 ready)');
  } else if (warnCount > 0) {
    lines.push(`Result: PASS (${warnCount} warning${warnCount === 1 ? '' : 's'} — MCP Tier 2 ready; pass --require-browser to enforce browser CORS)`);
  } else {
    lines.push('Result: PASS (MCP Tier 2 ready; not browser AD-151 compatible — requires POST + x402 v2 + exact resource.url)');
  }

  const s = result.summary;
  if (s && s.protocolVersion !== null && s.network && s.amountUsdc && s.payTo) {
    const assetLabel = s.assetSymbol ?? 'USDC';
    lines.push(`  x402 v${s.protocolVersion} | ${s.network} | ${s.amountUsdc} ${assetLabel} (${s.amountAtomic} atomic) | payTo: ${s.payTo}`);
  }
  return lines.join('\n');
}

/**
 * Execute `aigora-mcp validate <url> [options]`. Pure read-only (skips AD-10/AD-15).
 * @param {string[]} [argv]
 * @param {{ out?: (line: string) => void, err?: (line: string) => void, validateEndpoint?: typeof validateX402Endpoint, request?: any, dnsLookup?: Function, timeoutMs?: number }} [io]
 * @returns {Promise<number>} 0 pass (incl. WARN), 1 fail, 2 invalid CLI args
 */
export async function runValidateCli(argv = [], io = {}) {
  const out = io.out ?? ((s) => process.stdout.write(s + '\n'));
  const err = io.err ?? ((s) => process.stderr.write(s + '\n'));

  const parsed = parseValidateArgs(argv);
  if (!parsed.ok) {
    err(parsed.error);
    return 2;
  }
  if (parsed.help) {
    out(VALIDATE_HELP);
    return 0;
  }

  const validate = io.validateEndpoint ?? validateX402Endpoint;
  const result = await validate({
    url: parsed.url,
    method: parsed.method,
    ...(parsed.chainId !== undefined ? { chainId: parsed.chainId } : {}),
    ...(parsed.payTo !== undefined ? { payTo: parsed.payTo } : {}),
    origin: parsed.origin,
    requireBrowser: parsed.requireBrowser,
    ...(io.request ? { request: io.request } : {}),
    ...(io.dnsLookup ? { dnsLookup: io.dnsLookup } : {}),
    ...(io.timeoutMs ? { timeoutMs: io.timeoutMs } : {}),
  });

  if (parsed.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(formatValidateReport(result));
  }
  return result.ok ? 0 : 1;
}
