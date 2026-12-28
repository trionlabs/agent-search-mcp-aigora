#!/usr/bin/env node
// `npx @aigora/mcp …` entry — thin shell over the generated single-file release bundle.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const cmd = argv[0];
const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
const isHelpFlag = argv.includes('--help') || argv.includes('-h');
const hasWallet = () => {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const dir = join(home, '.aigora', 'pay');
  return existsSync(join(dir, 'policy.json')) || existsSync(join(dir, 'ledger.sqlite'));
};

if (nodeMajor < 24 && (cmd === 'wallet' || cmd === 'onboard' || cmd === 'serve-pay' || (cmd === 'run' && !isHelpFlag && hasWallet()))) {
  process.stderr.write(
    `aigora-mcp: Node.js 24+ is required for local burner wallet commands and wallet-mode \`run\` (current: v${process.versions.node}). Upgrade to Node 24 LTS (https://nodejs.org/).\n`,
  );
  process.exit(1);
}

const bundleUrl = new URL('../dist/cli.js', import.meta.url);
const { execute, parseArgs } = await import(bundleUrl.href);

const code = await execute(parseArgs(argv));
if (cmd === 'discover') {
  // Let Node drain buffered stdout/stderr cleanly (e.g. `discover --json` into a slow pipe).
  process.exitCode = code;
} else {
  // `run` resolves when the bridge closes (client hung up) — exiting then is correct for npx lifetimes.
  process.exit(code);
}
