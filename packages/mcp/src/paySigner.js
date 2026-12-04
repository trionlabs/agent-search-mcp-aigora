// AD-15 isolated key-holding signer entry for `@aigora/mcp` (`dist/pay-signer.js`).
// Runs ONLY as a dedicated child process spawned with `--disable-sigusr1`, no inspector, and no injected loaders.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { payDir, resolvePayHome } from '../../pay/src/ledger.js';
import { createSigner, runSigner } from '../../pay/src/signer.js';
import { assertSafeRuntime } from './runtimeGuard.js';

export { assertSafeRuntime };

export async function main(env = process.env) {
  if (!assertSafeRuntime(process.execArgv, env.NODE_OPTIONS ?? '')) {
    process.stderr.write('aigora-mcp pay-signer: runtime_unsafe\n');
    return 1;
  }
  await runSigner(createSigner({ dir: payDir(resolvePayHome(env)), env }));
  return 0;
}

const isEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntry) {
  process.exitCode = await main();
}
