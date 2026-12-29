// M6-17A (#142) + Provisional AD-403 / AD-405 (#1308): the `aigora-mcp` CLI.
// `run` starts the stdio<->http bridge (zero-overhead pass-through when no local wallet exists;
// lazy-loads `dist/pay-server.js` when a local burner wallet exists), `init` merges client config,
// and `wallet` lazy-loads `dist/wallet-cli.js`.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { CLIENTS, initSnippet } from './initSnippet.js';
import { hasLocalWallet, installAllClientConfigs, installClientConfig } from './initConfig.js';
import { displayUrl, resolveUrl, startBridge } from './bridge.js';
import { inspectRuntime } from './runtimeGuard.js';
import { runDiscoverCli } from './discoverCli.js';
import { runValidateCli } from './validateCli.js';
import pkg from '../package.json' with { type: 'json' };

export { hasLocalWallet };
export const PACKAGE_VERSION = pkg.version;

const RUNTIME_UNSAFE_MSG = 'aigora-mcp: runtime_unsafe (unset NODE_OPTIONS — or set "env": { "NODE_OPTIONS": "" } in your MCP client config — and disable debugger auto-attach)';
const RUNTIME_UNSAFE_FALLBACK_HINT = 'runtime_unsafe: unset NODE_OPTIONS (or set "env": { "NODE_OPTIONS": "" } in your MCP client config) and disable debugger auto-attach, then restart the MCP client';

const HELP = `@aigora/mcp — Aigora MCP client bridge & local Celo x402 burner wallet

Usage:
  npx -y @aigora/mcp@${PACKAGE_VERSION} onboard [--headless] [--client claude-code|codex|openclaw|opencode|antigravity] [--allow-assistant] [--keystore auto|file-auto|file|darwin|secret-tool|dpapi]
  npx -y @aigora/mcp@${PACKAGE_VERSION} discover      browse curated Celo Mainnet services (read-only, anonymous, no wallet)
  npx -y @aigora/mcp@${PACKAGE_VERSION} serve-pay     local payment tools only (stdio, for clients with hosted discovery)
  npx @aigora/mcp run [--url <mcp-url>]      stdio ⇄ streamable-http bridge (env: AIGORA_MCP_URL, AIGORA_API_KEY, AIGORA_RECEIPT_FEEDBACK_URL)
  npx @aigora/mcp init --client=<name>       safely merge client config (${CLIENTS.join(' | ')} | all)
  npx @aigora/mcp wallet <subcommand>        manage local <= 5 USDC burner wallet (init|status|log|freeze|unfreeze|caps|allow|retire|sweep)
  npx @aigora/mcp validate <url> [options]   validate a Celo stablecoin (USDC/USDT/USAT) x402 endpoint (7 checks, read-only)
  npx @aigora/mcp --version                  print package version
  npx @aigora/mcp help

Defaults (wallet mode):
  New 0.7.x wallets start in approvalMode "auto" (Tier 1 curated services pay autonomously within $0.10/call, $1/24h, $5/7d; Tier 2 requires confirmQuote or wallet allow; Tier 3 off unless enabled). Run wallet caps --approval-mode browser to prefer local 127.0.0.1 prompts. Off-chain receipt feedback is OFF by default (set AIGORA_RECEIPT_FEEDBACK_URL=default to opt in).
`;

const isBundledCli = () => import.meta.url.endsWith('/dist/cli.js');
const loadWalletCli = () => import(new URL(isBundledCli() ? './wallet-cli.js' : './walletCli.js', import.meta.url).href);
const loadPayServer = () => import(new URL(isBundledCli() ? './pay-server.js' : './payServer.js', import.meta.url).href);
const KEY_WALLET_SUBCOMMANDS = new Set(['init', 'create', 'unfreeze', 'caps', 'allow', 'retire', 'sweep']);

/** @param {string} [nodeVersion] */
function parseNodeMajor(nodeVersion = process.versions.node) {
  return Number.parseInt(String(nodeVersion).replace(/^v/i, '').split('.')[0], 10);
}

/**
 * Enforce AD-15 runtime isolation and respawn once with `--disable-sigusr1` when needed.
 * Returns `{ status: 'ok' }`, `{ status: 'unsafe' }`, or `{ status: 'respawned', code }`.
 */
async function checkSafeRuntime(env, err, io) {
  const execArgv = /** @type {string[]} */ (io.execArgv ?? process.execArgv);
  const nodeOptions = env.NODE_OPTIONS ?? '';
  const runtime = 'inspectorUrl' in io
    ? inspectRuntime(execArgv, nodeOptions, /** @type {string | undefined} */ (io.inspectorUrl))
    : inspectRuntime(execArgv, nodeOptions);
  if (runtime.unsafe) {
    err(RUNTIME_UNSAFE_MSG);
    return { status: 'unsafe' };
  }
  if (runtime.missingDisableSigusr1) {
    const spawnProc = io.spawn ?? spawn;
    const respawnArgs = ['--disable-sigusr1', ...(io.processArgv ?? process.argv.slice(1))];
    const child = spawnProc(process.execPath, respawnArgs, {
      env,
      stdio: io.respawnStdio ?? 'inherit',
    });
    const onSigterm = () => { child.kill?.('SIGTERM'); };
    const onSigint = () => { child.kill?.('SIGINT'); };
    process.once('SIGTERM', onSigterm);
    process.once('SIGINT', onSigint);
    try {
      const [code, signal] = await once(child, 'exit');
      return { status: 'respawned', code: typeof code === 'number' ? code : (signal ? 1 : 0) };
    } finally {
      process.off('SIGTERM', onSigterm);
      process.off('SIGINT', onSigint);
    }
  }
  return { status: 'ok' };
}

/** Parse argv (post-node, post-script) into a command descriptor. Pure. */
export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return { cmd: 'help' };
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') return { cmd: 'version' };
  if (cmd === 'serve-pay') {
    if (rest.includes('--help') || rest.includes('-h')) return { cmd: 'help' };
    return rest.length ? { cmd: 'invalid', error: `${cmd} takes no arguments.` } : { cmd };
  }
  if (cmd === 'onboard') {
    if (rest.includes('--help') || rest.includes('-h')) return { cmd: 'help' };
    let headless = false;
    let allowAssistant = false;
    let keystore;
    let client;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--headless') headless = true;
      else if (arg === '--allow-assistant') allowAssistant = true;
      else if (arg === '--keystore' || arg.startsWith('--keystore=')) {
        const val = arg === '--keystore' ? rest[++i] : arg.slice('--keystore='.length);
        if (!val || !['auto', 'file', 'file-auto', 'darwin', 'secret-tool', 'dpapi'].includes(val)) {
          return { cmd: 'invalid', error: `Invalid --keystore value "${val ?? ''}".` };
        }
        keystore = val;
      } else if (arg === '--client' || arg.startsWith('--client=')) {
        const val = arg === '--client' ? rest[++i] : arg.slice('--client='.length);
        if (!val || val.startsWith('-')) {
          return { cmd: 'invalid', error: `Missing value for --client.` };
        }
        client = (val === 'agy' || val === 'antigravity-client') ? 'antigravity' : val;
      } else {
        return { cmd: 'invalid', error: `Unknown onboard option "${arg}".` };
      }
    }
    return {
  cmd,
  ...(headless ? { headless: true } : {}),
  ...(allowAssistant ? { allowAssistant: true } : {}),
  ...(keystore ? { keystore } : {}),
  ...(client ? { client } : {}),
};
  }
  if (cmd === 'run') {
    if (rest.includes('--help') || rest.includes('-h')) return { cmd: 'help' };
    let url;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--') break;
      if (arg === '--url') {
        const next = rest[i + 1];
        if (typeof next !== 'string' || next.trim().length === 0 || next.trim().startsWith('-') || /[\0\r\n]/.test(next)) {
          return { cmd: 'invalid', error: 'Missing or invalid value for --url (expected https://... or http://localhost:...)' };
        }
        url = next.trim();
        i += 1;
      } else if (arg.startsWith('--url=')) {
        const val = arg.slice('--url='.length);
        if (val.trim().length === 0 || val.trim().startsWith('-') || /[\0\r\n]/.test(val)) {
          return { cmd: 'invalid', error: 'Missing or invalid value for --url (expected https://... or http://localhost:...)' };
        }
        url = val.trim();
      }
    }
    return { cmd: 'run', url };
  }
  if (cmd === 'init') {
    if (rest.includes('--help') || rest.includes('-h')) return { cmd: 'help' };
    const eq = rest.find((a) => a.startsWith('--client='));
    const i = rest.indexOf('--client');
    const client = eq ? eq.slice('--client='.length) : i >= 0 ? rest[i + 1] : undefined;
    return { cmd: 'init', client };
  }
  if (cmd === 'wallet') {
    return { cmd: 'wallet', subcommand: rest[0], argv: rest };
  }
  if (cmd === 'discover') {
    return { cmd: 'discover', argv: rest };
  }
  if (cmd === 'validate') {
    return { cmd: 'validate', argv: rest };
  }
  return { cmd: 'unknown', given: cmd };
}

/**
 * Execute a parsed command. IO is injected (out/err/bridge/payBridge/walletCli) so tests assert behavior without a process.
 * Returns the intended exit code; `run` resolves only when the bridge closes.
 */
export async function execute(parsed, io = {}) {
  const out = io.out ?? ((s) => process.stdout.write(s + '\n'));
  const err = io.err ?? ((s) => process.stderr.write(s + '\n'));
  const bridge = io.bridge ?? startBridge;
  const install = io.install ?? installClientConfig;

  switch (parsed.cmd) {
    case 'help':
      out(HELP);
      return 0;
    case 'version':
      out(`@aigora/mcp ${PACKAGE_VERSION}`);
      return 0;
    case 'invalid':
      err(parsed.error);
      return 2;
    case 'init': {
      const printInstallResult = (clientName, result) => {
        out(`Aigora MCP installed for ${clientName}: ${result.path}`);
        if (result.preserved?.package || result.preserved?.url) {
          const kept = [
            ...(result.preserved.package ? [`version pin ${result.preserved.package}`] : []),
            ...(result.preserved.url ? [`custom --url ${displayUrl(result.preserved.url)}`] : []),
          ];
          out(`Preserved existing ${kept.join(' and ')}.`);
        }
        if (result.autoPinned) {
          out(`Pinned ${result.autoPinned} because a local burner wallet was detected.`);
        }
      };

      const warnIfOldNode = () => {
        const nodeVersion = io.nodeVersion ?? process.versions.node;
        const nodeMajor = parseNodeMajor(nodeVersion);
        if (!Number.isFinite(nodeMajor) || nodeMajor < 24) {
          err(`aigora-mcp: warning: Node.js 24+ is required by @aigora/mcp (current: v${String(nodeVersion).replace(/^v/i, '')}); read-only bridge works, but onboard and local burner wallet payments require Node.js 24 LTS (https://nodejs.org/).`);
        }
      };

      const requestedClient = (parsed.client ?? '').trim();
      if (requestedClient === 'all') {
        warnIfOldNode();
        const summary = await installAllClientConfigs({
          env: io.env ?? process.env,
          platform: io.platform,
          ...(io.install ? { install: io.install } : {}),
          ...(typeof io.onlyDetected === 'boolean' ? { onlyDetected: io.onlyDetected } : {}),
        });
        let anyInstalled = false;
        for (const entry of summary.results) {
          if (entry.skipped) {
            out(`Skipped ${entry.client} (not installed)`);
          } else if (entry.ok) {
            anyInstalled = true;
            printInstallResult(entry.client, entry);
          } else {
            err(`Could not install Aigora MCP for ${entry.client}: ${entry.error}`);
          }
        }
        if (anyInstalled) {
          out('Quick test: ask your client to list Aigora MCP tools, then call find_agent with a short query.');
        } else if (summary.ok) {
          out(`No supported MCP clients were detected. Pass --client explicitly, e.g. npx @aigora/mcp@latest init --client=cursor (supported: ${CLIENTS.join(', ')}).`);
        }
        return summary.ok ? 0 : 2;
      }

      const snip = initSnippet(parsed.client);
      if (!snip.ok) {
        err(`Unknown --client. Supported: ${snip.clients.join(', ')}, all`);
        return 2;
      }
      warnIfOldNode();
      try {
        const result = await install(snip.client, { env: io.env ?? process.env, platform: io.platform });
        if (!result.ok) {
          err(`Could not install Aigora MCP: ${result.error}`);
          return 2;
        }
        printInstallResult(snip.client, result);
        out('Quick test: ask your client to list Aigora MCP tools, then call find_agent with a short query.');
      } catch (error) {
        err(error instanceof Error ? error.message : String(error));
        return 2;
      }
      return 0;
    }
    case 'onboard':
    case 'serve-pay': {
      const env = io.env ?? process.env;
      const nodeVersion = io.nodeVersion ?? process.versions.node;
      const nodeMajor = parseNodeMajor(nodeVersion);
      if (!Number.isFinite(nodeMajor) || nodeMajor < 24) {
        err(`Use Node.js 24+ (Node 24 LTS or newer) for Aigora setup and payments (current: v${String(nodeVersion).replace(/^v/i, '')}).`);
        return 1;
      }
      const guard = await checkSafeRuntime(env, err, io);
      if (guard.status === 'unsafe') return 1;
      if (guard.status === 'respawned') return guard.code;
      try {
        if (parsed.cmd === 'serve-pay') {
          const { startPayBridge } = await loadPayServer();
          const server = await startPayBridge({ env, localOnly: true });
          await server.closed;
          return 0;
        }
        const { runOnboard } = await loadWalletCli();
        return await runOnboard({
          env,
          out,
          err,
          headless: parsed.headless === true,
          allowAssistant: parsed.allowAssistant === true,
          ...(parsed.keystore ? { keystore: parsed.keystore } : {}),
          ...(parsed.client ? { client: parsed.client } : {}),
          catalog: async () => (await loadPayServer()).discoverServices(),
        });
      } catch {
        err(parsed.cmd === 'onboard'
          ? 'Setup stopped. Check your client settings and run the same command to continue. No purchase was requested.'
          : 'Unable to start local payment tools. Check your wallet status.');
        return 1;
      }
    }
    case 'wallet': {
      const env = io.env ?? process.env;
      const nodeVersion = io.nodeVersion ?? process.versions.node;
      if (parseNodeMajor(nodeVersion) < 24) {
        err(`aigora-mcp: Node.js 24+ is required for local burner wallet commands (current: v${String(nodeVersion).replace(/^v/i, '')}). Upgrade to Node 24 LTS (https://nodejs.org/).`);
        return 1;
      }
      const subcommand = parsed.subcommand ?? parsed.argv?.[0];
      const skipGuard = Boolean(io.walletCli) || io.skipRuntimeGuard === true;
      if (!skipGuard && KEY_WALLET_SUBCOMMANDS.has(subcommand)) {
        const guard = await checkSafeRuntime(env, err, io);
        if (guard.status === 'unsafe') return 1;
        if (guard.status === 'respawned') return guard.code;
      }
      const runWallet = io.walletCli ?? (await loadWalletCli()).runWalletCli;
      return runWallet(parsed.argv ?? [], {
        out,
        err,
        env: io.env,
        dir: io.dir,
        io: io.io,
        keyStore: io.keyStore,
        rpc: io.rpc,
        now: io.now,
        ...(io.sweepImpl ? { sweepImpl: io.sweepImpl } : {}),
      });
    }
    case 'discover': {
      // Pure read-only & anonymous: zero wallet checks, zero API key forwarding, zero AD-15 respawn.
      const runDiscover = io.discoverCli ?? runDiscoverCli;
      return runDiscover(parsed.argv ?? [], {
        out,
        err,
        ...(io.discover ? { discover: io.discover } : {}),
      });
    }
    case 'validate': {
      // Pure read-only: zero keys, zero signing, zero spend; deliberately skips AD-10/AD-15 respawn.
      const runValidate = io.validateCli ?? runValidateCli;
      return runValidate(parsed.argv ?? [], {
        out,
        err,
        ...(io.validateEndpoint ? { validateEndpoint: io.validateEndpoint } : {}),
        ...(io.request ? { request: io.request } : {}),
        ...(io.dnsLookup ? { dnsLookup: io.dnsLookup } : {}),
        ...(io.timeoutMs ? { timeoutMs: io.timeoutMs } : {}),
      });
    }
    case 'run': {
      const env = io.env ?? process.env;
      const usePay = typeof io.hasLocalWallet === 'function' ? io.hasLocalWallet(env) : hasLocalWallet(env);
      const targetUrl = displayUrl(resolveUrl(parsed.url, env));
      let fallbackHint;
      if (usePay) {
        const nodeVersion = io.nodeVersion ?? process.versions.node;
        if (parseNodeMajor(nodeVersion) < 24) {
          err(`aigora-mcp: Node.js 24+ is required for local burner wallet mode (current: v${String(nodeVersion).replace(/^v/i, '')}). Upgrade to Node 24 LTS (https://nodejs.org/).`);
          return 1;
        }
        let runtimeUnsafeFallback = false;
        if (!io.payBridge) {
          const guard = await checkSafeRuntime(env, err, io);
          if (guard.status === 'respawned') return guard.code;
          if (guard.status === 'unsafe') {
            runtimeUnsafeFallback = true;
            fallbackHint = RUNTIME_UNSAFE_FALLBACK_HINT;
            err('[aigora-mcp] falling back to read-only walletless bridge (local payment tools disabled because runtime_unsafe)');
          }
        }
        if (!runtimeUnsafeFallback) {
          // stdout belongs to the MCP protocol from here on — operator notes go to stderr.
          err(`[aigora-mcp] bridging stdio ⇄ ${targetUrl} (with local burner wallet)`);
          try {
            const startPay = io.payBridge ?? (await loadPayServer()).startPayBridge;
            const b = await startPay({ url: parsed.url, env: io.env });
            await b.closed;
            return 0;
          } catch (error) {
            err(error instanceof Error ? error.message : String(error));
            return 1;
          }
        }
      }
      // stdout belongs to the MCP protocol from here on — operator notes go to stderr.
      err(`[aigora-mcp] bridging stdio ⇄ ${targetUrl}`);
      try {
        const b = await bridge({
          url: parsed.url,
          env: io.env,
          ...(fallbackHint ? { reservedToolHint: fallbackHint } : {}),
        });
        await b.closed; // live until the editor-side client hangs up (stdio EOF)
        return 0;
      } catch (error) {
        err(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    default:
      err(`Unknown command "${parsed.given}".`);
      err(HELP);
      return 2;
  }
}
