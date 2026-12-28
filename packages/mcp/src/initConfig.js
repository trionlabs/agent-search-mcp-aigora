import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { CLIENTS, SERVER_ENTRY } from './clientConfig.js';
import pkg from '../package.json' with { type: 'json' };

const PINNED_PACKAGE_ARG = /^@aigora\/mcp@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const HTTP_ENTRY_TYPES = new Set(['http', 'sse', 'streamable-http', 'streamablehttp']);
const PINNED_DEFAULT_PACKAGE = `@aigora/mcp@${pkg.version}`;

export const packageArgument = arg => arg.startsWith('--package=') ? arg.slice('--package='.length) : arg;

/** Return true when a local burner wallet setup exists under `~/.aigora/pay`. */
export function hasLocalWallet(env = process.env) {
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const dir = join(home, '.aigora', 'pay');
  return existsSync(join(dir, 'policy.json')) || existsSync(join(dir, 'ledger.sqlite'));
}

/**
 * Validate an explicit `--url` value from an existing `aigora` entry. Refuses malformed, empty,
 * flag-like, control-character, or non-http(s) URLs so `init` never silently drops `--url` and
 * redirects an existing `env.AIGORA_API_KEY` to the default production host.
 * @param {unknown} raw
 * @param {string} configPath
 * @returns {string}
 */
function validatePreservedUrl(raw, configPath) {
  if (typeof raw !== 'string') {
    throw new Error(`Refusing to replace malformed aigora --url in ${configPath}`);
  }
  const candidate = raw.trim();
  if (candidate.length === 0 || candidate.startsWith('-') || /[\0\r\n]/.test(candidate)) {
    throw new Error(`Refusing to replace malformed aigora --url in ${configPath}`);
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Refusing to replace malformed aigora --url in ${configPath}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Refusing to replace malformed aigora --url in ${configPath}`);
  }
  return candidate;
}

/**
 * Extract an already-pinned `@aigora/mcp@x.y.z` package spec and/or custom `--url` override from an
 * existing `aigora` entry so re-running `init` never downgrades a wallet user's version pin to
 * `@latest` or strips a custom `--url` while carrying over `env.AIGORA_API_KEY`.
 * Handles launcher delimiters before `run` (e.g. `npm exec -- @aigora/mcp@0.3.1 run --url ...`)
 * and fails closed on malformed/missing `--url` values.
 * @param {readonly string[] | undefined} args
 * @param {string} configPath
 * @returns {{ pinnedPackage: string | null, customUrl: string | null }}
 */
function extractPreservedArgs(args, configPath) {
  if (!Array.isArray(args)) return { pinnedPackage: null, customUrl: null };
  let pinnedPackage = null;
  let customUrl = null;
  let sawRun = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      if (sawRun) break;
      continue;
    }
    if (!sawRun && arg === 'run') {
      sawRun = true;
      continue;
    }
    const pkgCandidate = packageArgument(arg);
    if (pinnedPackage === null && PINNED_PACKAGE_ARG.test(pkgCandidate)) {
      pinnedPackage = pkgCandidate;
      continue;
    }
    if (arg === '--url') {
      customUrl = validatePreservedUrl(args[i + 1], configPath);
      i += 1;
    } else if (arg.startsWith('--url=')) {
      customUrl = validatePreservedUrl(arg.slice('--url='.length), configPath);
    }
  }
  return { pinnedPackage, customUrl };
}

/** Resolve the canonical config file + root key for a supported MCP client. */
export function initTarget(client, env = process.env, os = platform()) {
  const home = env.HOME || env.USERPROFILE;
  if (!home) return { ok: false, error: 'home_not_found' };

  if (client === 'claude-code') {
    return { ok: true, path: join(home, '.claude.json'), rootKey: 'mcpServers' };
  }
  if (client === 'cursor') {
    return { ok: true, path: join(home, '.cursor', 'mcp.json'), rootKey: 'mcpServers' };
  }
  if (client === 'claude-desktop') {
    const path =
      os === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : os === 'win32'
          ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
          : join(home, '.config', 'Claude', 'claude_desktop_config.json');
    return { ok: true, path, rootKey: 'mcpServers' };
  }
  return { ok: false, error: 'unknown_client' };
}

/**
 * Windows ignores 0600: give the still-empty file an owner-only ACL (no inherited entries) before any secret lands.
 * @param {string} path
 * @param {NodeJS.ProcessEnv} env
 * @param {(file: string, args: string[]) => Promise<unknown>} [exec]
 */
export async function restrictToOwnerOnWindows(path, env, exec = promisify(execFile)) {
  if (!env.USERNAME) throw new Error('Cannot restrict the config file to the current Windows user: USERNAME is unset');
  const user = env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME;
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!systemRoot) throw new Error('Cannot restrict the config file to the current Windows user: SystemRoot is unset');
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:\\/.test(systemRoot) || /[\0\r\n]/.test(systemRoot)
    || systemRoot.split(/[\\/]+/).includes('..')) {
    throw new Error('Cannot restrict the config file to the current Windows user: SystemRoot is invalid');
  }
  await exec(win32.join(systemRoot, 'System32', 'icacls.exe'), [path, '/inheritance:r', '/grant:r', `${user}:F`]);
}

async function readJson(path) {
  try {
    const raw = await readFile(path, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('config root must be an object');
    return parsed;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {};
    if (error instanceof SyntaxError) throw new Error(`Refusing to overwrite invalid JSON at ${path}`);
    throw error;
  }
}

/**
 * Merge only the `aigora` server entry and atomically replace the client config.
 * @param {string} client
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, restrictToOwner?: (path: string) => Promise<unknown>, hasLocalWallet?: (env: NodeJS.ProcessEnv) => boolean }} [opts]
 */
export async function installClientConfig(client, opts = {}) {
  const env = opts.env ?? process.env;
  const target = initTarget(client, env, opts.platform);
  if (!target.ok) return target;

  const config = await readJson(target.path);
  const current = config[target.rootKey];
  if (current != null && (Array.isArray(current) || typeof current !== 'object')) {
    throw new Error(`Refusing to replace non-object ${target.rootKey} in ${target.path}`);
  }
  // Every client keeps a user-added aigora.env (an optional key or URL override) and refuses malformed maps.
  if (current === null) throw new Error(`Refusing to replace non-object ${target.rootKey} in ${target.path}`);
  const existing = current?.aigora;
  if (existing !== undefined && (!existing || Array.isArray(existing) || typeof existing !== 'object')) {
    throw new Error(`Refusing to replace non-object aigora in ${target.path}`);
  }
  const existingType = typeof existing?.type === 'string' ? existing.type.trim().toLowerCase() : '';
  if (existing && (existing.url !== undefined || existing.serverUrl !== undefined || HTTP_ENTRY_TYPES.has(existingType))) {
    throw new Error(
      `Refusing to overwrite existing hosted HTTP/SSE aigora entry in ${target.path}. Remove or disable it manually before switching to the stdio bridge.`,
    );
  }
  const userEnv = existing?.env;
  if (userEnv !== undefined && (!userEnv || Array.isArray(userEnv) || typeof userEnv !== 'object')) {
    throw new Error(`Refusing to replace non-object aigora.env in ${target.path}`);
  }
  if (existing?.args !== undefined && (!Array.isArray(existing.args) || !existing.args.every((item) => typeof item === 'string'))) {
    throw new Error(`Refusing to replace invalid aigora.args in ${target.path}`);
  }
  const { pinnedPackage, customUrl } = extractPreservedArgs(existing?.args, target.path);
  const walletEnv = userEnv ? { ...env, ...userEnv } : env;
  const walletPresent = typeof opts.hasLocalWallet === 'function' ? opts.hasLocalWallet(walletEnv) : hasLocalWallet(walletEnv);
  const autoPinned = walletPresent && !pinnedPackage ? PINNED_DEFAULT_PACKAGE : null;
  const defaultPackage = autoPinned ?? SERVER_ENTRY.args[0];
  const args = [
    pinnedPackage ?? defaultPackage,
    ...SERVER_ENTRY.args.slice(1),
    ...(customUrl ? ['--url', customUrl] : []),
  ];
  const entry = {
    command: SERVER_ENTRY.command,
    args,
    ...(userEnv === undefined ? {} : { env: userEnv }),
  };
  const next = {
    ...config,
    [target.rootKey]: { ...(current || {}), aigora: entry },
  };

  await mkdir(dirname(target.path), { recursive: true });
  // An unpredictable name created exclusively: a file or symlink planted in a shared directory is never written through.
  const temp = `${target.path}.aigora-tmp-${randomBytes(8).toString('hex')}`;
  const os = opts.platform ?? platform();
  const restrictToOwner = opts.restrictToOwner
    ?? (os === 'win32' ? (path) => restrictToOwnerOnWindows(path, opts.env ?? process.env) : null);
  const file = await open(temp, 'wx', 0o600);
  try {
    if (restrictToOwner) await restrictToOwner(temp);
    await file.writeFile(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await file.close();
    await rename(temp, target.path);
  } catch (error) {
    await file.close().catch(() => {});
    await rm(temp, { force: true });
    throw error;
  }
  const preserved = pinnedPackage || customUrl
    ? {
        ...(pinnedPackage ? { package: pinnedPackage } : {}),
        ...(customUrl ? { url: customUrl } : {}),
      }
    : undefined;
  return {
    ok: true,
    path: target.path,
    ...(preserved ? { preserved } : {}),
    ...(autoPinned ? { autoPinned } : {}),
  };
}

/**
 * Return true when an existing config file or parent app directory indicates `client` is installed.
 * @param {string} client
 * @param {string} targetPath
 * @param {string} home
 * @returns {boolean}
 */
function isClientDetected(client, targetPath, home) {
  if (client === 'claude-code') {
    return existsSync(targetPath) || existsSync(join(home, '.claude'));
  }
  return existsSync(targetPath) || existsSync(dirname(targetPath));
}

/**
 * Atomically install or merge the `aigora` entry for every supported client in `CLIENTS`.
 * By default (`onlyDetected ?? true`), skips clients that are not detected on disk so
 * `--client=all` never creates stray config directories for uninstalled apps. Each client config
 * is updated independently so invalid JSON or a hosted HTTP/SSE entry on one client never modifies
 * that file or blocks installing healthy sibling clients.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, restrictToOwner?: (path: string) => Promise<unknown>, hasLocalWallet?: (env: NodeJS.ProcessEnv) => boolean, install?: typeof installClientConfig, onlyDetected?: boolean }} [opts]
 */
export async function installAllClientConfigs(opts = {}) {
  const env = opts.env ?? process.env;
  const installOne = opts.install ?? installClientConfig;
  const onlyDetected = opts.onlyDetected ?? true;
  const home = env.HOME || env.USERPROFILE || '';
  /** @type {Array<Record<string, any>>} */
  const results = [];
  for (const client of CLIENTS) {
    try {
      if (onlyDetected) {
        const target = initTarget(client, env, opts.platform);
        if (!target.ok) {
          results.push({ client, ...target });
          continue;
        }
        if (!isClientDetected(client, target.path, home)) {
          results.push({
            client,
            ok: true,
            skipped: true,
            reason: 'client_not_detected',
            path: target.path,
          });
          continue;
        }
      }
      const result = await installOne(client, opts);
      results.push({ client, ...result });
    } catch (error) {
      results.push({
        client,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    ok: results.every((entry) => entry.ok),
    results,
  };
}
