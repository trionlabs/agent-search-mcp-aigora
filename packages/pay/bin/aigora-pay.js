#!/usr/bin/env -S node --disable-sigusr1
// aigora-pay: `serve` (the model's stdio MCP channel), `signer` (its key-holding child) and the human CLI.
// Wallet create and close wait on owner decisions.
import inspector from 'node:inspector';

const INJECTED = /^(-r|-e|-p|--inspect[\w-]*|--require|--import|--loader|--experimental-loader|--heapsnapshot[\w-]*|--heap-prof[\w-]*|--cpu-prof[\w-]*|--diagnostic-dir|--report[\w-]*|--debug[\w-]*|--no-disable-sigusr1|--test[\w-]*|--eval|--print|--config[\w-]*|--experimental-(?:default-)?config-file|--build-snapshot-config)(=|$)/;
const GUARDED = new Set(['serve', 'signer', 'wallet', 'unfreeze', 'caps']);
const [command] = process.argv.slice(2);
// Node splits NODE_OPTIONS on spaces with "double quotes" and backslash escapes, and reads `_` as `-`
// in option names. Dropping every quote and backslash over-matches, which only refuses more.
const options = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').replace(/["'\\]/g, '').split(/\s+/)]
  .map(arg => arg.replace(/_/g, '-'));

if (GUARDED.has(command)) {
  // AD-15: no inspector and no injected code in the model-facing server, key-holding signer, or key-handling CLI commands.
  if (!process.execArgv.includes('--disable-sigusr1') || inspector.url() || options.some(arg => INJECTED.test(arg))) {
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
} else if (['status', 'log', 'freeze', 'unfreeze', 'caps', 'wallet'].includes(command)) {
  const { payDir, resolvePayHome } = await import('../src/ledger.js');
  process.exitCode = await (await import('../src/cli.js'))[command]({
    dir: payDir(resolvePayHome(process.env)),
    env: process.env,
    argv: process.argv.slice(3),
  });
} else {
  process.stderr.write('usage: aigora-pay serve | signer | status | log | freeze | unfreeze | caps | wallet create\n');
  process.exitCode = 2;
}
