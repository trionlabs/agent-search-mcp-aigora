// Lazy-loaded wallet CLI entry for `@aigora/mcp wallet ...` (`dist/wallet-cli.js`).
// Wraps `packages/pay/src/cli.js` (human-presence gates, <= 5 USDC burner creation, zero-dep cross-OS keystores).
import { caps, freeze, log, status, unfreeze, wallet } from '../../pay/src/cli.js';
import { payDir, resolvePayHome } from '../../pay/src/ledger.js';

export const WALLET_HELP = `@aigora/mcp wallet — local petty-cash x402 burner wallet (<= 5 USDC)

Usage:
  npx @aigora/mcp wallet init [--client claude-code|codex] [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file]
                              (default network: celo-mainnet; pass --network celo-sepolia-rc for Celo Sepolia RC)
  npx @aigora/mcp wallet status
  npx @aigora/mcp wallet log
  npx @aigora/mcp wallet freeze
  npx @aigora/mcp wallet unfreeze
  npx @aigora/mcp wallet caps [--per-call U] [--daily U] [--total U] [--days N] [--burst-count N] [--burst-window S] [--renew]
  npx @aigora/mcp wallet help
`;

function createArgvWithDefaults(rest) {
  const args = ['create'];
  const hasClient = rest.some((arg) => arg === '--client' || arg.startsWith('--client='));
  const hasNetwork = rest.some((arg) => arg === '--network' || arg.startsWith('--network='));
  if (!hasClient) args.push('--client', 'claude-code');
  if (!hasNetwork) args.push('--network', 'celo-mainnet');
  args.push(...rest);
  return args;
}

function selectedClient(argv) {
  let value = 'claude-code';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--') break;
    if (argv[i] === '--client' && typeof argv[i + 1] === 'string') {
      value = argv[i + 1];
      i += 1;
    } else if (argv[i]?.startsWith('--client=')) {
      value = argv[i].slice('--client='.length);
    }
  }
  return value;
}

function selectedNetwork(argv, fallback = 'celo-mainnet') {
  let value = fallback;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--') break;
    if (argv[i] === '--network' && typeof argv[i + 1] === 'string') {
      value = argv[i + 1];
      i += 1;
    } else if (argv[i]?.startsWith('--network=')) {
      value = argv[i].slice('--network='.length);
    }
  }
  return value;
}

function makeStream(fn) {
  return { write: (chunk) => fn(String(chunk).replace(/\n$/, '')) };
}

/**
 * Execute `aigora-mcp wallet <subcommand> ...`.
 * Supports injected `out`/`err`/`env`/`dir`/`io`/`keyStore`/`rpc`/`now`/`runHost` for tests.
 */
export async function runWalletCli(argv = [], opts = {}) {
  const [subcommand, ...rest] = argv;
  const env = opts.env ?? process.env;
  const dir = opts.dir ?? payDir(resolvePayHome(env));
  const outStream = opts.outStream ?? (opts.out ? makeStream(opts.out) : process.stdout);
  const errPrint = opts.err ?? ((s) => process.stderr.write(s + '\n'));
  const outPrint = opts.out ?? ((s) => process.stdout.write(s + '\n'));

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    outPrint(WALLET_HELP);
    return 0;
  }

  switch (subcommand) {
    case 'init':
    case 'create': {
      const createArgv = subcommand === 'init' ? createArgvWithDefaults(rest) : ['create', ...rest];
      const code = await wallet({
        argv: createArgv,
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.io ? { io: opts.io } : {}),
        ...(opts.keyStore ? { keyStore: opts.keyStore } : {}),
        skipHostWiring: true,
      });
      if (code === 0) {
        const network = selectedNetwork(createArgv, subcommand === 'init' ? 'celo-mainnet' : 'celo-sepolia-rc');
        const chainLabel = network === 'celo-mainnet' ? 'Celo Mainnet (42220)' : 'Celo Sepolia RC (11142220)';
        outStream.write(`Wallet network: ${network} (${chainLabel}).\n`);
        if (selectedClient(createArgv) === 'codex') {
          outStream.write('Next step: run `codex mcp add aigora -- npx @aigora/mcp@latest run` (or restart Codex) and add to ~/.codex/config.toml:\n');
          outStream.write('[mcp_servers.aigora]\n');
          outStream.write('tool_timeout_sec = 330\n');
        } else {
          outStream.write('Next step: run `npx @aigora/mcp init --client=claude-code` (if not already configured) or restart your MCP client.\n');
        }
      }
      return code;
    }
    case 'use-existing':
    case 'trial-mainnet':
      return wallet({
        argv: [subcommand, ...rest],
        dir,
        out: outStream,
        env,
      });
    case 'status':
      return status({
        dir,
        out: outStream,
        env,
        ...(opts.rpc ? { rpc: opts.rpc } : {}),
        ...(opts.now ? { now: opts.now } : {}),
      });
    case 'log':
      return log({ dir, out: outStream, env });
    case 'freeze':
      return freeze({
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
      });
    case 'unfreeze':
      return unfreeze({
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.io ? { io: opts.io } : {}),
      });
    case 'caps':
      return caps({
        argv: rest,
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.io ? { io: opts.io } : {}),
      });
    default:
      errPrint(`Unknown wallet command "${subcommand}".`);
      errPrint(WALLET_HELP);
      return 2;
  }
}
