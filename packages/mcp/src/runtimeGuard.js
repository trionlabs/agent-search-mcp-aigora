// AD-15 runtime isolation check shared between `cli.js` (burner `run`) and `paySigner.js` (isolated signer).
// Kept dependency-free so `dist/cli.js` does not eager-load `viem` or `@x402/*` on startup.
import inspector from 'node:inspector';

const INJECTED = /^(-r|-e|-p|--inspect[\w-]*|--require|--import|--loader|--experimental-loader|--heapsnapshot[\w-]*|--heap-prof[\w-]*|--cpu-prof[\w-]*|--diagnostic-dir|--report[\w-]*|--debug[\w-]*|--no-disable-sigusr1|--test[\w-]*|--eval|--print|--config[\w-]*|--experimental-(?:default-)?config-file|--build-snapshot-config)(=|$)/;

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
  const options = [...execArgv, ...String(nodeOptions ?? '').replace(/["'\\]/g, '').split(/\s+/)]
    .filter(Boolean)
    .map((arg) => arg.replace(/_/g, '-'));
  const unsafe = Boolean(inspectorUrl) || options.some((arg) => INJECTED.test(arg));
  const missingDisableSigusr1 = !execArgv.includes('--disable-sigusr1');
  return { unsafe, missingDisableSigusr1, safe: !unsafe && !missingDisableSigusr1 };
}

/**
 * Verify AD-15 runtime isolation: `--disable-sigusr1` present, no inspector, no preload flags.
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
