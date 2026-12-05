// AD-15 runtime isolation check shared between `cli.js` (burner `run`) and `paySigner.js` (isolated signer).
// Kept dependency-free so `dist/cli.js` does not eager-load `viem` or `@x402/*` on startup.
// Uses a strict allowlist (any non-empty NODE_OPTIONS or any execArgv other than `--disable-sigusr1` is unsafe)
// rather than a bypassable flag denylist (eliminating Node 24 `--openssl-config`/`--snapshot-blob`/`--use-env-proxy`).
import inspector from 'node:inspector';

/**
 * Inspect AD-15 runtime isolation flags without loading heavy wallet dependencies.
 * @param {readonly string[]} [execArgv]
 * @param {string} [nodeOptions]
 * @param {string | undefined} [inspectorUrl]
 */
export function inspectRuntime(
  execArgv = process.execArgv,
  nodeOptions = process.env.NODE_OPTIONS ?? '',
  inspectorUrl = inspector.url(),
) {
  const hasNodeOptions = String(nodeOptions ?? '').trim().length > 0;
  const hasUnexpectedExecArgv = execArgv.some((arg) => arg !== '--disable-sigusr1');
  const unsafe = Boolean(inspectorUrl) || hasNodeOptions || hasUnexpectedExecArgv;
  const missingDisableSigusr1 = !execArgv.includes('--disable-sigusr1');
  return { unsafe, missingDisableSigusr1, safe: !unsafe && !missingDisableSigusr1 };
}

/**
 * Verify AD-15 runtime isolation: `--disable-sigusr1` only, empty NODE_OPTIONS, and no active inspector.
 * @param {readonly string[]} [execArgv]
 * @param {string} [nodeOptions]
 * @param {string | undefined} [inspectorUrl]
 */
export function assertSafeRuntime(
  execArgv = process.execArgv,
  nodeOptions = process.env.NODE_OPTIONS ?? '',
  inspectorUrl = inspector.url(),
) {
  return inspectRuntime(execArgv, nodeOptions, inspectorUrl).safe;
}
