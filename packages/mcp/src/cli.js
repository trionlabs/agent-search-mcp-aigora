// M6-17A (#142) + Provisional AD-403 / AD-405 (#1308): the `aigora-mcp` CLI.
// `run` starts the stdio<->http bridge (zero-overhead pass-through when no local wallet exists;
// lazy-loads `dist/pay-server.js` when a local burner wallet exists), `init` merges client config,
// and `wallet` lazy-loads `dist/wallet-cli.js`.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLIENTS, initSnippet } from './initSnippet.js';
import { installClientConfig } from './initConfig.js';
import { displayUrl, resolveUrl, startBridge } from './bridge.js';
import { inspectRuntime } from './runtimeGuard.js';

const HELP = `@aigora/mcp — Aigora MCP client bridge & local burner wallet (PRD M6.7)

Usage:
  npx @aigora/mcp run [--url <mcp-url>]      stdio ⇄ streamable-http bridge (env: AIGORA_MCP_URL, AIGORA_API_KEY)
  npx @aigora/mcp init --client=<name>       safely merge client config (${CLIENTS.join(' | ')})
  npx @aigora/mcp wallet <subcommand>        manage local <= 5 USDC burner wallet (init|status|log|freeze|unfreeze|caps)
  npx @aigora/mcp help
`;

const isBundledCli = () => import.meta.url.endsWith('/dist/cli.js');
const loadWalletCli = () => import(new URL(isBundledCli() ? './wallet-cli.js' : './walletCli.js', import.meta.url).href);
const loadPayServer = () => import(new URL(isBundledCli() ? './pay-server.js' : './payServer.js', import.meta.url).href);
const KEY_WALLET_SUBCOMMANDS = new Set(['init', 'create', 'unfreeze', 'caps']);

/** Enforce AD-15 runtime isolation and respawn once with `--disable-sigusr1` when needed. */
async function ensureSafeRuntime(env, err, io) {
  const execArgv = /** @type {string[]} */ (io.execArgv ?? process.execArgv);
  const nodeOptions = env.NODE_OPTIONS ?? '';
  const runtime = 'inspectorUrl' in io
    ? inspectRuntime(execArgv, nodeOptions, /** @type {string | undefined} */ (io.inspectorUrl))
    : inspectRuntime(execArgv, nodeOptions);
  if (runtime.unsafe) {
    err('aigora-mcp: runtime_unsafe (unset NODE_OPTIONS — or set "env": { "NODE_OPTIONS": "" } in your MCP client config — and disable debugger auto-attach)');
    return 1;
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
      return typeof code === 'number' ? code : (signal ? 1 : 0);
    } finally {
      process.off('SIGTERM', onSigterm);
      process.off('SIGINT', onSigint);
    }
  }
  return null;
}

/** Return true when a local burner wallet setup exists under `~/.aigora/pay`. */
export function hasLocalWallet(env = process.env) {
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const dir = join(home, '.aigora', 'pay');
  return existsSync(join(dir, 'policy.json')) || existsSync(join(dir, 'ledger.sqlite'));
}

/** Parse argv (post-node, post-script) into a command descriptor. Pure. */
export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return { cmd: 'help' };
  if (cmd === 'run') {
    const i = rest.indexOf('--url');
    const eq = rest.find((a) => a.startsWith('--url='));
    const url = i >= 0 ? rest[i + 1] : eq ? eq.slice('--url='.length) : undefined;
    return { cmd: 'run', url };
  }
  if (cmd === 'init') {
    const eq = rest.find((a) => a.startsWith('--client='));
    const i = rest.indexOf('--client');
    const client = eq ? eq.slice('--client='.length) : i >= 0 ? rest[i + 1] : undefined;
    return { cmd: 'init', client };
  }
  if (cmd === 'wallet') {
    return { cmd: 'wallet', subcommand: rest[0], argv: rest };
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
    case 'init': {
      const snip = initSnippet(parsed.client);
      if (!snip.ok) {
        err(`Unknown --client. Supported: ${snip.clients.join(', ')}`);
        return 2;
      }
      try {
        const result = await install(snip.client, { env: io.env ?? process.env, platform: io.platform });
        if (!result.ok) {
          err(`Could not install Aigora MCP: ${result.error}`);
          return 2;
        }
        out(`Aigora MCP installed for ${snip.client}: ${result.path}`);
        if (result.preserved?.package || result.preserved?.url) {
          const kept = [
            ...(result.preserved.package ? [`version pin ${result.preserved.package}`] : []),
            ...(result.preserved.url ? [`custom --url ${displayUrl(result.preserved.url)}`] : []),
          ];
          out(`Preserved existing ${kept.join(' and ')}.`);
        }
        out('Quick test: ask your client to list Aigora MCP tools, then call find_agent with a short query.');
      } catch (error) {
        err(error instanceof Error ? error.message : String(error));
        return 2;
      }
      return 0;
    }
    case 'wallet': {
      const env = io.env ?? process.env;
      const subcommand = parsed.subcommand ?? parsed.argv?.[0];
      const skipGuard = Boolean(io.walletCli) || io.skipRuntimeGuard === true;
      if (!skipGuard && KEY_WALLET_SUBCOMMANDS.has(subcommand)) {
        const guardExit = await ensureSafeRuntime(env, err, io);
        if (guardExit !== null) return guardExit;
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
        runHost: io.runHost,
      });
    }
    case 'run': {
      const env = io.env ?? process.env;
      const usePay = typeof io.hasLocalWallet === 'function' ? io.hasLocalWallet(env) : hasLocalWallet(env);
      const targetUrl = displayUrl(resolveUrl(parsed.url, env));
      if (usePay) {
        if (!io.payBridge) {
          const guardExit = await ensureSafeRuntime(env, err, io);
          if (guardExit !== null) return guardExit;
        }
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
      // stdout belongs to the MCP protocol from here on — operator notes go to stderr.
      err(`[aigora-mcp] bridging stdio ⇄ ${targetUrl}`);
      try {
        const b = await bridge({ url: parsed.url, env: io.env });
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
