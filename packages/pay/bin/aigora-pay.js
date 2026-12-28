#!/usr/bin/env -S node --disable-sigusr1
// aigora-pay: `serve` (the model's stdio MCP channel), `signer` (its key-holding child) and the human CLI.
// Wallet create and close wait on owner decisions.
import inspector from 'node:inspector';

const GUARDED = new Set(['serve', 'signer', 'wallet', 'unfreeze', 'caps', 'allow', 'retire', 'sweep']);
const [command] = process.argv.slice(2);
const hasNodeOptions = String(process.env.NODE_OPTIONS ?? '').trim().length > 0;
const hasUnexpectedExecArgv = process.execArgv.some(arg => arg !== '--disable-sigusr1');

if (GUARDED.has(command)) {
  // AD-15: strict allowlist — require --disable-sigusr1, refuse any other execArgv, any non-empty NODE_OPTIONS, or active inspector.
  if (!process.execArgv.includes('--disable-sigusr1') || hasUnexpectedExecArgv || hasNodeOptions || inspector.url()) {
    process.stderr.write('aigora-pay: runtime_unsafe\n');
    process.exit(1);
  }
}

if (command === 'serve') {
  await (await import('../src/server.js')).serve({ env: process.env });
} else if (command === 'signer') {
  const { payDir, resolvePayHome } = await import('../src/ledger.js');
  const { createSigner, runSigner } = await import('../src/signer.js');
  await runSigner(createSigner({ dir: payDir(resolvePayHome(process.env)), env: process.env }));
} else if (['status', 'log', 'freeze', 'unfreeze', 'caps', 'allow', 'wallet', 'retire', 'sweep'].includes(command)) {
  const { payDir, resolvePayHome } = await import('../src/ledger.js');
  process.exitCode = await (await import('../src/cli.js'))[command]({
    dir: payDir(resolvePayHome(process.env)),
    env: process.env,
    argv: process.argv.slice(3),
  });
} else {
  process.stderr.write('usage: aigora-pay serve | signer | status | log | freeze | unfreeze | caps | allow | wallet create|allow|retire|sweep\n');
  process.exitCode = 2;
}
