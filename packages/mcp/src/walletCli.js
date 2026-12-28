// Lazy-loaded wallet CLI entry for `@aigora/mcp wallet ...` (`dist/wallet-cli.js`).
// Wraps `packages/pay/src/cli.js` (human-presence gates, <= 5 USDC burner creation, zero-dep cross-OS keystores).
import { MAINNET, ROW } from '../../pay/src/chain.js';
import { allow, caps, freeze, log, retire, status, sweep, unfreeze, wallet } from '../../pay/src/cli.js';
import { mainnetFundingInfo } from '../../pay/src/funding.js';
import { payDir, resolvePayHome } from '../../pay/src/ledger.js';
import pkg from '../package.json' with { type: 'json' };

export { runOnboard } from './onboard.js';

export const PACKAGE_VERSION = pkg.version;
export const PINNED_PACKAGE = `@aigora/mcp@${PACKAGE_VERSION}`;

export const WALLET_HELP = `@aigora/mcp wallet — local petty-cash x402 burner wallet (<= 5 USDC)

Supported paying MCP clients: claude-code, codex, openclaw, opencode, antigravity
Read/intent-only MCP clients (no local payment tools): cursor, claude-desktop, claude-ai

Usage:
  npx -y ${PINNED_PACKAGE} wallet init [--client claude-code|codex|openclaw|opencode|antigravity] [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file-auto|file] [--headless] [--allow-assistant]
                                       (default client: claude-code; default network: celo-mainnet; pass --network celo-sepolia-rc for Celo Sepolia RC)
  npx -y ${PINNED_PACKAGE} wallet status
  npx -y ${PINNED_PACKAGE} wallet log
  npx -y ${PINNED_PACKAGE} wallet freeze
  npx -y ${PINNED_PACKAGE} wallet unfreeze
  npx -y ${PINNED_PACKAGE} wallet caps [--per-call U] [--daily U] [--total U] [--days N] [--burst-count N] [--burst-window S] [--renew] [--tier2-policy model_confirm|allowlist] [--tier3|--no-tier3] [--approval-mode auto|browser] [--headless]
  npx -y ${PINNED_PACKAGE} wallet allow --add <serviceKey> [--label <text>] | --remove <serviceKey> [--headless] [--allow-assistant] | --list
  npx -y ${PINNED_PACKAGE} wallet retire [--force] [--headless]
  npx -y ${PINNED_PACKAGE} wallet sweep --to <0xAddress> [--amount <usdc>] [--asset USDC|USDT|USAT]
  npx -y ${PINNED_PACKAGE} wallet help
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

/** Return the last value given for `--flag <v>` or `--flag=<v>` before `--`, or `fallback`. */
function flagValue(argv, flag, fallback) {
  const prefix = `${flag}=`;
  let value = fallback;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--') break;
    if (argv[i] === flag && typeof argv[i + 1] === 'string') {
      value = argv[i + 1];
      i += 1;
    } else if (argv[i]?.startsWith(prefix)) {
      value = argv[i].slice(prefix.length);
    }
  }
  return value;
}

function makeStream(fn) {
  return { write: (chunk) => fn(String(chunk).replace(/\n$/, '')) };
}

/**
 * Execute `aigora-mcp wallet <subcommand> ...`.
 * Supports injected `out`/`err`/`env`/`dir`/`io`/`keyStore`/`rpc`/`now`/`sweepImpl` for tests.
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
      let createdAddress;
      const code = await wallet({
        argv: createArgv,
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.io ? { io: opts.io } : {}),
        ...(opts.keyStore ? { keyStore: opts.keyStore } : {}),
        skipHostWiring: true,
        onCreated: (result) => {
          createdAddress = result?.address;
          outStream.write(`${JSON.stringify(result, null, 2)}\n`);
        },
      });
      if (code === 0) {
        const network = flagValue(createArgv, '--network', 'celo-mainnet');
        const isSepolia = network === 'celo-sepolia-rc';
        const chainLabel = isSepolia ? 'Celo Sepolia RC (11142220)' : 'Celo Mainnet (42220)';
        const rawClient = flagValue(createArgv, '--client', 'claude-code');
        const client = (rawClient === 'agy' || rawClient === 'antigravity-client') ? 'antigravity' : rawClient;
        const runSuffix = isSepolia ? ` --url ${ROW.mcpUrl}` : '';
        const runArgs = isSepolia ? ['-y', PINNED_PACKAGE, 'run', '--url', ROW.mcpUrl] : ['-y', PINNED_PACKAGE, 'run'];
        outStream.write(`Wallet network: ${network} (${chainLabel}).\n`);
        if (isSepolia) {
          outStream.write(`Funding: send Celo Sepolia USDC (${ROW.usdc}) on Celo Sepolia (chain ${ROW.chainId}) to the address above (<= 5 USDC recommended; 0 CELO gas needed for x402 payments).\n`);
        } else {
          const funding = createdAddress ? mainnetFundingInfo(createdAddress) : null;
          if (funding) {
            outStream.write(`Wallet address (checksummed): ${funding.checksumAddress}\n`);
          }
          outStream.write(`Funding: send native Celo USDC (${MAINNET.usdc}), USD₮, or USA₮ on Celo Mainnet (chain ${MAINNET.chainId}) to the address above (<= 5 USDC recommended). The sending wallet may pay a fee. Your local wallet needs 0 CELO for exact x402 payments.\n`);
          if (funding) {
            outStream.write(`  - Browser wallet (/fund): ${funding.fundUrl}\n`);
            outStream.write(`  - MiniPay (USD₮): ${funding.options[1].url}\n`);
            outStream.write(`  - Google Cloud × Self USA₮ Faucet (free Mainnet USA₮): ${funding.options[2].url}\n`);
            outStream.write(`  - Direct Celo Mainnet ERC-20 transfer (USDC, USD₮, or USA₮): ${funding.checksumAddress}\n`);
          }
        }
        outStream.write('Local payment tools are enabled for: claude-code, codex, openclaw, opencode, antigravity (cursor, claude-desktop, and claude-ai stay read/intent-only).\n');
        outStream.write('Off-chain receipt feedback telemetry is OFF by default; set AIGORA_RECEIPT_FEEDBACK_URL=default (or an https:// endpoint) in your MCP client env to opt in.\n');
        outStream.write(`Petty-cash reminder: <= 5 USDC recommended — fund only what you are willing to spend. Use \`npx -y ${PINNED_PACKAGE} wallet sweep --to <0xAddress>\` to recover remaining USDC or \`wallet retire\` to archive the burner.\n`);
        if (!isSepolia) {
          outStream.write(`For guided setup and funding, run \`npx -y ${PINNED_PACKAGE} onboard\` in your own terminal. If you have an Aigora plugin or connection, skip the manual commands below.\n`);
        }
        if (client === 'codex') {
          outStream.write(`Next step: run \`codex mcp add aigora -- npx -y ${PINNED_PACKAGE} run${runSuffix}\` (if you previously configured an unpinned @aigora/mcp@latest entry, update it to \`${PINNED_PACKAGE}\` before restarting Codex).\n`);
          outStream.write('Then open ~/.codex/config.toml, find the existing [mcp_servers.aigora] section created by that command (do not add a duplicate table header), and add under it:\n');
          outStream.write('  tool_timeout_sec = 330\n');
        } else if (client === 'opencode') {
          outStream.write("OpenCode 1.x: add under mcp in ~/.config/opencode/opencode.json. OpenCode 2.x: use mcp.servers and timeout: { execution: 330000 }.\n");
          outStream.write(JSON.stringify({ aigora: { type:'local', command:['npx',...runArgs], timeout:330000 } }, null, 2) + '\n');
        } else if (client === 'openclaw') {
          outStream.write(`Next step: add this server entry under mcp.servers in ~/.openclaw/openclaw.json (or update any unpinned @aigora/mcp@latest entry to \`${PINNED_PACKAGE}\`), then restart OpenClaw:\n`);
          outStream.write(`${JSON.stringify({ aigora: { command: 'npx', args: runArgs, requestTimeoutMs:330000 } }, null, 2)}\n`);
        } else if (client === 'antigravity') {
          outStream.write(`Next step: add this server entry under mcpServers in ~/.gemini/config/mcp_config.json (or update any unpinned @aigora/mcp@latest entry to \`${PINNED_PACKAGE}\`), then restart Antigravity:\n`);
          outStream.write(`${JSON.stringify({ aigora: { command: 'npx', args: runArgs } }, null, 2)}\n`);
        } else {
          outStream.write(`Next step: run \`claude mcp add --scope user aigora -- npx -y ${PINNED_PACKAGE} run${runSuffix}\` (if you previously configured an unpinned @aigora/mcp@latest entry in ~/.claude.json, update it to \`${PINNED_PACKAGE}\` before restarting Claude Code).\n`);
        }
      }
      if (code === 1 && subcommand === 'init') {
        errPrint(`Check an existing wallet with npx -y ${PINNED_PACKAGE} wallet status. For guided Mainnet setup, run npx -y ${PINNED_PACKAGE} onboard in your own terminal.`);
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
        argv: rest,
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
    case 'allow':
      return allow({
        argv: rest,
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.io ? { io: opts.io } : {}),
      });
    case 'retire':
      return retire({
        argv: rest,
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.io ? { io: opts.io } : {}),
        ...(opts.rpc ? { rpc: opts.rpc } : {}),
        ...(opts.keyStore ? { keyStore: opts.keyStore } : {}),
      });
    case 'sweep':
      return sweep({
        argv: rest,
        dir,
        out: outStream,
        env,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.io ? { io: opts.io } : {}),
        ...(opts.rpc ? { rpc: opts.rpc } : {}),
        ...(opts.keyStore ? { keyStore: opts.keyStore } : {}),
        ...(opts.sweepImpl ? { sweepImpl: opts.sweepImpl } : {}),
      });
    default:
      errPrint(`Unknown wallet command "${subcommand}".`);
      errPrint(WALLET_HELP);
      return 2;
  }
}
