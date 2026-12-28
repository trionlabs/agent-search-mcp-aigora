// Client setup is additive. Inspect only structured settings and validate the effective
// configuration again after each write. Never run existing MCP commands to discover them.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, constants, mkdir, mkdtemp, open, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_MCP_URL, validateBridgeConfig } from './bridge.js';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { conflict, installText, optionalText, safeLabel } from './onboardFiles.js';
import { hasCodexMcpServerTable, readCodexAigoraPlugin, stripCodexMcpServerTables } from './onboardCodex.js';
import { inspectOpenCode } from './onboardOpenCode.js';
import { packageArgument, restrictToOwnerOnWindows } from './initConfig.js';
import pkg from '../package.json' with { type: 'json' };

const pin = '@aigora/mcp@' + pkg.version;
const payArgs = ['-y', pin, 'serve-pay'];
const execute = promisify(execFile);
const parseSemver = v => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const currentSemver = parseSemver(pkg.version);
const compareSemver = (a, b) => (a[0] !== b[0] ? Math.sign(a[0] - b[0]) : a[1] !== b[1] ? Math.sign(a[1] - b[1]) : Math.sign(a[2] - b[2]));
const isAigoraSpecShape = spec => typeof spec === 'string' && /^@aigora\/mcp(?:@(?:latest|\d+\.\d+\.\d+))?$/.test(spec);
const isExactPinnedSpec = spec => typeof spec === 'string' && /^@aigora\/mcp@\d+\.\d+\.\d+$/.test(spec);
const safeSpecLabel = spec => (typeof spec === 'string' && /^@aigora\/mcp(?:@[\w.-]+)?$/.test(spec) ? spec : 'a non-Aigora package');
const isNewerSpec = spec => {
  const m = /^@aigora\/mcp@(\d+\.\d+\.\d+)$/.exec(String(spec ?? ''));
  if (!m || !currentSemver) return false;
  const parsed = parseSemver(m[1]);
  return Boolean(parsed && compareSemver(parsed, currentSemver) > 0);
};
const isOlderOrFloatingSpec = spec => {
  if (spec === '@aigora/mcp' || spec === '@aigora/mcp@latest') return true;
  const m = /^@aigora\/mcp@(\d+\.\d+\.\d+)$/.exec(String(spec ?? ''));
  if (!m || !currentSemver) return false;
  const parsed = parseSemver(m[1]);
  return Boolean(parsed && compareSemver(parsed, currentSemver) < 0);
};
const snapshotHash = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex');
export const clientNames = { 'claude-code':'Claude Code', codex:'Codex', opencode:'OpenCode', openclaw:'OpenClaw', antigravity:'Antigravity' };
const clientBins = { 'claude-code':'claude', codex:'codex', opencode:'opencode', openclaw:'openclaw', antigravity:'agy' };
const WIN32_ALLOWED_EXTS = new Set(['.exe', '.com', '.cmd', '.bat']);
const WIN32_CMD_UNSAFE_RE = /[\0\r\n&|<>^%!]/;

function envKey(env, key) {
  if (!env || typeof env !== 'object') return null;
  if (typeof env[key] === 'string') return key;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return k;
  }
  return null;
}

function envValue(env, key) {
  const found = envKey(env, key);
  return found ? env[found] : undefined;
}

function normalizeDirForCompare(dir, isWin) {
  const resolved = (isWin ? win32 : posix).resolve(dir);
  const trimmed = resolved.length > (isWin ? 3 : 1) ? resolved.replace(/[\\/]+$/, '') : resolved;
  return isWin ? trimmed.toLowerCase() : trimmed;
}

function ancestorNodeModulesBins(cwd, isWin) {
  const pathMod = isWin ? win32 : posix;
  const blocked = new Set();
  for (let cur = pathMod.resolve(cwd); ; cur = pathMod.dirname(cur)) {
    blocked.add(normalizeDirForCompare(pathMod.join(cur, 'node_modules', '.bin'), isWin));
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
  }
  return blocked;
}

function homeNormsFrom(env, isWin, explicitHomes) {
  const raw = [];
  if (Array.isArray(explicitHomes)) {
    raw.push(...explicitHomes);
  } else if (env && typeof env === 'object') {
    const h = envValue(env, 'HOME');
    const up = envValue(env, 'USERPROFILE');
    const hd = envValue(env, 'HOMEDRIVE');
    const hp = envValue(env, 'HOMEPATH');
    if (h) raw.push(h);
    if (up) raw.push(up);
    if (hd && hp) raw.push(hd + hp);
  }
  return raw.filter(Boolean).map(d => normalizeDirForCompare(d, isWin));
}

function isSameOrAncestor(candidate, target, sep, isWin) {
  if (candidate === target) return true;
  if (candidate.length <= (isWin ? 3 : 1)) {
    return isWin ? target.startsWith(candidate) : target.startsWith('/');
  }
  return target.startsWith(candidate + sep);
}

/**
 * Filter PATH entries to safe absolute directories, excluding relative entries,
 * each working directory, ancestor `node_modules/.bin` directories (which `npx`/`npm exec`
 * prepends to PATH on all operating systems), and subtrees of untrusted project directories.
 * When cwd is the user's home directory (or an ancestor of it), trusted user installation
 * subdirectories (e.g. `~/.local/bin`, `~/.nvm/.../bin`, `%APPDATA%\npm`) are preserved
 * while exact cwd and ancestor `node_modules/.bin` entries remain excluded.
 * @param {string | undefined} rawPath
 * @param {{ platform?: NodeJS.Platform, cwds?: string[], env?: NodeJS.ProcessEnv, homeDirs?: string[] }} [opts]
 * @returns {string[]}
 */
export function filterSafePathDirs(rawPath, opts = {}) {
  if (!rawPath || typeof rawPath !== 'string') return [];
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const pathMod = isWin ? win32 : posix;
  const sep = isWin ? '\\' : '/';
  const rawCwds = (opts.cwds?.length ? opts.cwds : [process.cwd()]).filter(Boolean);
  const cwdNorms = rawCwds.map(c => normalizeDirForCompare(c, isWin));
  const homeNorms = homeNormsFrom(opts.env, isWin, opts.homeDirs);
  const blockedNodeBins = new Set();
  for (const c of rawCwds) {
    for (const b of ancestorNodeModulesBins(c, isWin)) blockedNodeBins.add(b);
  }
  const safe = [];
  for (const rawEntry of rawPath.split(isWin ? ';' : ':')) {
    const dir = isWin ? rawEntry.trim().replace(/^"+|"+$/g, '') : rawEntry;
    if (!dir || dir === '.' || dir === '..' || !pathMod.isAbsolute(dir)) continue;
    const norm = normalizeDirForCompare(dir, isWin);
    if (blockedNodeBins.has(norm)) continue;
    const blockedByCwd = cwdNorms.some(cNorm => {
      if (norm === cNorm) return true;
      if (cNorm.length <= (isWin ? 3 : 1)) return false;
      if (homeNorms.some(h => isSameOrAncestor(cNorm, h, sep, isWin))) return false;
      return norm.startsWith(cNorm + sep);
    });
    if (blockedByCwd) continue;
    safe.push(pathMod.resolve(dir));
  }
  return safe;
}

/**
 * Build a sanitized child environment whose PATH excludes untrusted cwd/node_modules/.bin
 * entries and sets NoDefaultCurrentDirectoryInExePath=1 on Windows.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ platform?: NodeJS.Platform, cwds?: string[], homeDirs?: string[] }} [opts]
 */
export function sanitizeChildPathEnv(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const next = { ...env };
  const key = isWin ? envKey(env, 'PATH') : (typeof env?.PATH === 'string' ? 'PATH' : null);
  if (key) {
    next[key] = filterSafePathDirs(env[key], { platform, cwds: opts.cwds, env, homeDirs: opts.homeDirs }).join(isWin ? ';' : ':');
  }
  if (isWin) next.NoDefaultCurrentDirectoryInExePath = '1';
  return next;
}

/**
 * Probe a bare client executable strictly from safe absolute PATH directories.
 * Distinguishes `found`, `unusable` (exists but unreadable/non-executable), and `missing`.
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ platform?: NodeJS.Platform, cwd?: string, homeDirs?: string[], checkFile?: (candidate: string) => Promise<boolean | 'found' | 'unusable' | 'absent'> }} [opts]
 * @returns {Promise<{ status: 'found', path: string } | { status: 'unusable' } | { status: 'missing' }>}
 */
export async function probeClientExecutable(name, env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const pathMod = isWin ? win32 : posix;
  if (!name || typeof name !== 'string' || /[\\/]/.test(name)) return { status: 'missing' };
  const rawPath = isWin ? envValue(env, 'PATH') : env?.PATH;
  const safeDirs = filterSafePathDirs(rawPath, { platform, cwds: [opts.cwd ?? process.cwd()], env, homeDirs: opts.homeDirs });
  if (!safeDirs.length) return { status: 'missing' };

  const checkCandidate = opts.checkFile ?? (async candidate => {
    try {
      const info = await stat(candidate);
      if (!info.isFile()) return 'absent';
      if (!isWin) await access(candidate, constants.X_OK);
      return 'found';
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'absent';
      return 'unusable';
    }
  });

  let candidates;
  if (isWin) {
    const rawExt = envValue(env, 'PATHEXT') ?? '.EXE;.COM;.CMD;.BAT';
    const exts = [];
    for (const part of rawExt.split(';')) {
      const ext = part.trim().toLowerCase();
      if (WIN32_ALLOWED_EXTS.has(ext) && !exts.includes(ext)) exts.push(ext);
    }
    if (!exts.length) exts.push('.exe', '.com', '.cmd', '.bat');
    candidates = exts.map(ext => name + ext);
  } else {
    candidates = [name];
  }

  let sawUnusable = false;
  for (const baseDir of safeDirs) {
    for (const candidate of candidates) {
      const fullPath = pathMod.join(baseDir, candidate);
      const outcome = await checkCandidate(fullPath);
      if (outcome === true || outcome === 'found') return { status: 'found', path: fullPath };
      if (outcome === 'unusable') sawUnusable = true;
    }
  }
  return sawUnusable ? { status: 'unusable' } : { status: 'missing' };
}

/**
 * Resolve a bare client executable strictly from safe absolute directories in PATH.
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ platform?: NodeJS.Platform, cwd?: string, checkFile?: (candidate: string) => Promise<boolean | 'found' | 'unusable' | 'absent'> }} [opts]
 * @returns {Promise<string | null>}
 */
export async function resolveClientExecutable(name, env = process.env, opts = {}) {
  const probed = await probeClientExecutable(name, env, opts);
  return probed.status === 'found' ? probed.path : null;
}

function quoteWin32Arg(value) {
  if (value.length === 0) return '""';
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
}

/**
 * Build a safe execFile invocation for a verified absolute executable on Windows or POSIX.
 * Filters untrusted cwd and ancestor node_modules/.bin entries from the inherited PATH,
 * sets NoDefaultCurrentDirectoryInExePath=1 on win32, and routes npm .cmd/.bat shims
 * strictly through validated %SystemRoot%\System32\cmd.exe /d /s /c after rejecting shell metacharacters.
 * @param {string} resolvedExe
 * @param {string[]} args
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, cwd?: string, launchCwd?: string }} [opts]
 */
export function buildClientInvocation(resolvedExe, args, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  // Sanitize only against the untrusted launch directory (not a trusted probeCwd such as HOME).
  const cwds = [opts.launchCwd ?? opts.cwd ?? process.cwd()];
  const safeEnv = sanitizeChildPathEnv(env, { platform, cwds });
  if (platform !== 'win32') {
    return { file: resolvedExe, args, extraOpts: { env: safeEnv } };
  }
  if (!/\.(?:cmd|bat)$/i.test(resolvedExe)) {
    return { file: resolvedExe, args, extraOpts: { env: safeEnv } };
  }
  const systemRoot = envValue(env, 'SystemRoot') ?? envValue(process.env, 'SystemRoot');
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:\\/.test(systemRoot)
    || /[\0\r\n]/.test(systemRoot) || systemRoot.split(/[\\/]+/).includes('..')) {
    throw conflict();
  }
  if (WIN32_CMD_UNSAFE_RE.test(resolvedExe) || args.some(arg => typeof arg !== 'string' || WIN32_CMD_UNSAFE_RE.test(arg))) {
    throw conflict();
  }
  const cmdExe = win32.join(systemRoot, 'System32', 'cmd.exe');
  const commandLine = `"${quoteWin32Arg(resolvedExe)}${args.length ? ' ' + args.map(quoteWin32Arg).join(' ') : ''}"`;
  return {
    file: cmdExe,
    args: ['/d', '/s', '/c', commandLine],
    extraOpts: { env: safeEnv, windowsVerbatimArguments: true },
  };
}

// Some Linux Claude builds exit 0 with empty stdout on a Node socketpair.
// Retry only the read-only request with an unlinked, owner-only descriptor.
async function run(exe, args, options = {}, launchCwd = undefined) {
  const pathMod = process.platform === 'win32' ? win32 : posix;
  const untrustedCwd = launchCwd ?? options.cwd ?? process.cwd();
  const resolved = pathMod.isAbsolute(exe)
    ? exe
    : await resolveClientExecutable(exe, options.env ?? process.env, { cwd: untrustedCwd });
  if (!resolved) throw Object.assign(new Error('ENOENT: ' + exe), { code: 'ENOENT' });
  const inv = buildClientInvocation(resolved, args, { env: options.env ?? process.env, cwd: options.cwd, launchCwd: untrustedCwd });
  // These are noninteractive config commands. Some clients wait for EOF on
  // piped stdin and may ignore a normal termination request while waiting.
  const execOpts = /** @type {import('node:child_process').ExecFileOptions} */ ({
    ...options,
    ...inv.extraOpts,
    killSignal: 'SIGKILL',
    maxBuffer: 1_048_576,
  });
  const pending = execute(inv.file, inv.args, execOpts);
  pending.child.stdin?.end();
  const result = { stdout:String((await pending).stdout) };
  const baseName = pathMod.basename(resolved).replace(/\.(?:exe|com|cmd|bat)$/i, '').toLowerCase();
  if (process.platform !== 'linux' || baseName !== 'claude' || args[0] !== 'plugin' || result.stdout.trim()) return result;
  const dir = await mkdtemp(join(tmpdir(), 'aigora-plugins-'));
  const path = join(dir, 'list');
  let file;
  try {
    file = await open(path, 'wx+', 0o600);
    await unlink(path);
    const child = spawn(inv.file, inv.args, { ...execOpts, stdio:['ignore',file.fd,'ignore'], killSignal:'SIGKILL' });
    const [code] = await once(child, 'close');
    const {size} = await file.stat();
    if (code !== 0 || !size || size > 1_048_576) throw conflict();
    const data = Buffer.alloc(size);
    if ((await file.read(data,0,size,0)).bytesRead !== size) throw conflict();
    return { stdout:data.toString('utf8') };
  } finally { await file?.close(); await rm(dir, {recursive:true,force:true}); }
}
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

/** @typedef {(exe:string, args:string[], options:any) => Promise<{stdout:string}>} ClientExec */
/**
 * Probe all supported clients using verified absolute executables from safe PATH entries.
 * Returns healthy installed clients separately from unreadable/broken installations so free
 * discovery can continue while payment setup still fails closed.
 * @param {NodeJS.ProcessEnv} env
 * @param {ClientExec} [exec]
 * @param {{ cwd?: string, platform?: NodeJS.Platform, resolveExecutable?: typeof resolveClientExecutable, probeExecutable?: typeof probeClientExecutable }} [opts]
 * @returns {Promise<{ installed: string[], unavailable: string[], resolvedBins: Record<string, string> }>}
 */
export async function detectClientsWithStatus(env, exec = run, opts = {}) {
  const clients = Object.keys(clientNames);
  const useResolver = exec === run || typeof opts.resolveExecutable === 'function' || typeof opts.probeExecutable === 'function';
  const probeCwd = env?.HOME || env?.USERPROFILE || tmpdir();
  const resolvedBins = /** @type {Record<string, string>} */ ({});
  const statuses = await Promise.all(clients.map(async name => {
    const bin = clientBins[name];
    let target = bin;
    let resolvedOnDisk = false;
    if (useResolver) {
      let probed;
      if (typeof opts.probeExecutable === 'function') {
        probed = await opts.probeExecutable(bin, env, { platform: opts.platform, cwd: opts.cwd });
      } else if (typeof opts.resolveExecutable === 'function') {
        const found = await opts.resolveExecutable(bin, env, { platform: opts.platform, cwd: opts.cwd });
        probed = found ? { status: 'found', path: found } : { status: 'missing' };
      } else {
        probed = await probeClientExecutable(bin, env, { platform: opts.platform, cwd: opts.cwd });
      }
      if (probed.status === 'missing') return 'missing';
      if (probed.status === 'unusable') return 'unavailable';
      target = probed.path;
      resolvedOnDisk = true;
    }
    try {
      const execOpts = { env, cwd: probeCwd, windowsHide: true, timeout: 5000 };
      if (exec === run) await run(target, ['--version'], execOpts, opts.cwd ?? process.cwd());
      else await exec(target, ['--version'], execOpts);
      if (resolvedOnDisk) resolvedBins[name] = target;
      return 'ok';
    } catch (error) {
      // Once a real file was resolved on disk, even ENOENT (e.g. broken shebang) means a broken install, not absent.
      return !resolvedOnDisk && error?.code === 'ENOENT' ? 'missing' : 'unavailable';
    }
  }));
  const installed = clients.filter((_, i) => statuses[i] === 'ok');
  const unavailable = clients.filter((_, i) => statuses[i] === 'unavailable');
  return { installed, unavailable, resolvedBins };
}

/** @param {NodeJS.ProcessEnv} env @param {ClientExec} [exec] @param {{ cwd?: string, platform?: NodeJS.Platform, resolveExecutable?: typeof resolveClientExecutable }} [opts] */
export async function detectClients(env, exec = run, opts = {}) {
  const { installed, unavailable } = await detectClientsWithStatus(env, exec, opts);
  if (unavailable.length) throw Object.assign(conflict(), { code:'client_unavailable' });
  return installed;
}

function isDirectAigoraBin(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const norm = value.trim().replace(/\\/g, '/');
  const base = norm.split('/').pop() ?? '';
  return /^aigora-mcp(?:\.(?:cmd|exe|bat))?$/i.test(base)
    || /(?:^|\/)(?:(?:@aigora|packages)\/mcp|aigora-mcp)\/bin\/mcp\.js$/i.test(norm);
}

function relevant(name, item) {
  return /(^|:)aigora(-pay)?$/i.test(name)
    || item?.url === DEFAULT_MCP_URL
    || item?.serverUrl === DEFAULT_MCP_URL
    || isDirectAigoraBin(item?.command)
    || (Array.isArray(item?.args) && item.args.some(a => typeof a === 'string' && (a.includes('@aigora/mcp') || isDirectAigoraBin(a))));
}

export function classifySetup(entries, env = {}) {
  if (!object(entries)) throw conflict('Client MCP server list is not a valid object.');
  let discovery = false, payments = false;
  let paymentIssue;
  let paymentDetail;
  for (const [name, item] of Object.entries(entries)) {
    if (!relevant(name, item)) continue;
    const label = safeLabel(name);
    if (!object(item) || item.enabled === false || item.disabled === true) {
      throw conflict(`MCP entry "${label}" is disabled or invalid.`);
    }
    if (item.url === DEFAULT_MCP_URL && ['http', 'streamable_http'].includes(item.type) && !item.command) {
      if (name === 'aigora-pay') throw conflict('MCP entry "aigora-pay" cannot use hosted HTTP discovery.');
      if (discovery) throw conflict(`Multiple Aigora discovery entries found (including "${label}").`);
      discovery = true;
      continue;
    }
    if (item.command !== 'npx' && floatingBridge(item)) {
      throw Object.assign(conflict(`MCP entry "${label}" runs an unpinned Aigora binary directly.`), { code: 'pin_required' });
    }
    const args = item.args?.[0] === '-y' ? item.args.slice(1) : item.args;
    const mainnetRun = Array.isArray(args) && args[1] === 'run' && args.length === 4
      && args[2] === '--url' && args[3] === DEFAULT_MCP_URL;
    if (item.command !== 'npx' || (item.type && item.type !== 'stdio') || !Array.isArray(args)
      || (args.length !== 2 && !mainnetRun) || (item.env && Object.keys(item.env).some(k => k !== 'AIGORA_API_KEY'
        && !(k === 'NODE_OPTIONS' && item.env[k] === ''))) || item.env_vars?.length || item.url) {
      const reason = item.url
        ? `MCP entry "${label}" points to a custom URL.`
        : (item.env && Object.keys(item.env).some(k => k !== 'AIGORA_API_KEY' && !(k === 'NODE_OPTIONS' && item.env[k] === '')))
          ? `MCP entry "${label}" defines custom environment variables.`
          : item.env_vars?.length
            ? `MCP entry "${label}" forwards custom env_vars.`
            : `MCP entry "${label}" uses custom command or arguments.`;
      throw conflict(reason);
    }
    const [spec, action] = args;
    if (spec !== pin) {
      const displaySpec = safeSpecLabel(spec);
      const specDetail = isNewerSpec(spec)
        ? `MCP entry "${label}" uses newer ${displaySpec}; run npx -y ${displaySpec} onboard instead.`
        : `MCP entry "${label}" uses ${displaySpec} instead of ${pin}.`;
      if (action !== 'run' || !isAigoraSpecShape(spec)) {
        throw Object.assign(conflict(specDetail), { code: 'pin_required' });
      }
      paymentIssue = 'pin_required';
      paymentDetail = specDetail;
    } else if (item.tool_timeout_sec !== undefined && !(item.tool_timeout_sec >= 330)) {
      paymentIssue = 'timeout_required';
      paymentDetail = `MCP entry "${label}" needs a tool timeout of at least 330 seconds.`;
    }
    if (payments) throw conflict(`Multiple Aigora payment entries found (including "${label}").`);
    if (action === 'run') {
      if (name === 'aigora-pay') throw conflict('MCP entry "aigora-pay" cannot use the unified "run" command.');
      if (discovery) throw conflict(`Multiple Aigora discovery entries found (duplicate "${label}" alongside hosted/plugin discovery).`);
      // The public catalog preview is independent of this user's stdio bridge.
      // Reject a bridge that cannot start or would select another deployment.
      const { url } = validateBridgeConfig({ url: mainnetRun ? args[3] : undefined, env: { ...env, ...item.env } });
      if (url.href !== DEFAULT_MCP_URL) throw conflict(`MCP entry "${label}" resolves to a non-default MCP URL.`);
      discovery = true;
    } else if (action !== 'serve-pay' || name === 'aigora') {
      throw conflict(`MCP entry "${label}" has an unsupported Aigora action.`);
    }
    payments = true;
  }
  return { discovery, payments, ...(paymentIssue ? { paymentIssue, paymentDetail } : {}) };
}

async function jsonConfig(path, label = 'configuration file') {
  const raw = await optionalText(path);
  let parsed;
  try {
    parsed = JSON.parse(raw ?? '{}');
  } catch {
    throw conflict(`Invalid JSON in ${label}.`);
  }
  if (!object(parsed)) throw conflict(`Expected a JSON object in ${label}.`);
  return parsed;
}

function claudeEntries(config) {
  if (config.mcpServers !== undefined && !object(config.mcpServers)) {
    throw conflict('Claude Code "mcpServers" setting is not an object.');
  }
  return config.mcpServers ?? {};
}

// A unified bridge discovers a shared wallet on its next start, even in a
// different client. Inspect package arguments only. Never run the MCP server.
function floatingBridge(entry) {
  const args = entry?.args;
  if (!Array.isArray(args) || (!args.includes('run') && !args.includes('serve-pay'))) return false;
  const hasPinnedSpec = args.some(arg => typeof arg === 'string' && /^@aigora\/mcp@\d+\.\d+\.\d+$/.test(packageArgument(arg)));
  if (args.some(arg => typeof arg === 'string' && /^@aigora\/mcp(?:@|$)/.test(packageArgument(arg))
    && !/^@aigora\/mcp@\d+\.\d+\.\d+$/.test(packageArgument(arg)))) {
    return true;
  }
  return !hasPinnedSpec && (isDirectAigoraBin(entry?.command) || args.some(arg => isDirectAigoraBin(arg)));
}

function aigoraPlugin(plugins) {
  if (!Array.isArray(plugins)) throw conflict('Claude Code plugin list did not return an array.');
  const matches = plugins.filter(p => object(p) && (p.name === 'aigora'
    || p.mcpServerNamespace === 'aigora'
    || String(p.pluginId ?? p.id ?? '').startsWith('aigora@')));
  if (!matches.length) return null;
  for (const plugin of matches) {
    const id = plugin.pluginId ?? plugin.id;
    if (id !== 'aigora@aigora') {
      throw conflict(`Unrecognized Claude Code Aigora plugin (${safeLabel(id)}).`);
    }
    if (plugin.enabled !== true) {
      throw conflict(`Claude Code plugin aigora@aigora is disabled (scope: ${safeLabel(plugin.scope ?? 'unknown')}).`);
    }
    const pluginServers = claudeEntries(plugin);
    const serverNames = Object.keys(pluginServers);
    if (serverNames.length !== 1 || pluginServers.aigora?.url !== DEFAULT_MCP_URL) {
      throw conflict('Claude Code plugin aigora@aigora does not expose https://mcp.aigora.org/mcp.');
    }
  }
  const userMatches = matches.filter(p => p.scope === 'user');
  if (userMatches.length === 0) {
    throw conflict('Claude Code plugin aigora@aigora is only installed in project/local scope, not user scope.');
  }
  if (userMatches.length > 1) {
    throw conflict('Multiple user-scoped aigora@aigora plugins found in Claude Code.');
  }
  return userMatches[0];
}

async function claudeSettings(home, cwd, env = {}) {
  const config = await jsonConfig(join(home, '.claude.json'), '~/.claude.json');
  const entries = { ...claudeEntries(config) };
  const savedProjectPairs = Object.entries(config.projects ?? {});
  const savedProjects = savedProjectPairs.map(([, p]) => p);
  const scopes = [config, ...savedProjects];
  let projectConflict = false;
  let projectDetail = /** @type {string | undefined} */ (undefined);
  // Project scope may be disabled or still awaiting trust. Don't silently install a
  // second global server of the same name or treat that project as user-wide consent.
  for (let path = resolve(cwd); ; path = dirname(path)) {
    const local = config.projects?.[path] ?? {};
    const project = await jsonConfig(join(path, '.mcp.json'), '.mcp.json');
    scopes.push(project);
    if (Object.entries(claudeEntries(project)).some(([name, value]) => relevant(name, value))) {
      projectConflict = true;
      projectDetail ??= 'A project .mcp.json file defines an Aigora MCP server.';
    } else if (Object.entries(claudeEntries(local)).some(([name, value]) => relevant(name, value))) {
      projectConflict = true;
      projectDetail ??= 'Claude Code project-scoped settings in ~/.claude.json define an Aigora MCP server.';
    } else if (local.disabledMcpServers?.some(name => relevant(name, entries[name]))) {
      projectConflict = true;
      projectDetail ??= 'An Aigora MCP server is listed in disabledMcpServers for this project.';
    }
    if (path === dirname(path)) break;
  }
  const floating = scopes.some(scope => Object.values(claudeEntries(scope)).some(floatingBridge));
  let otherProjectSharesWallet = false;
  let otherProjectIssue = /** @type {string | null} */ (null);
  let otherProjectDetail = /** @type {string | undefined} */ (undefined);
  for (const [projPath, proj] of savedProjectPairs) {
    if (!object(proj)) continue;
    const projEntries = claudeEntries(proj);
    if (!Object.entries(projEntries).some(([name, value]) => relevant(name, value))) continue;
    const projLabel = safeLabel(projPath, 64);
    try {
      const state = classifySetup(projEntries, env);
      if (state.paymentIssue) {
        if (otherProjectIssue !== 'client_conflict') {
          otherProjectIssue = state.paymentIssue;
          otherProjectDetail ??= state.paymentDetail
            ? `Saved Claude Code project "${projLabel}" has an incompatible Aigora entry: ${state.paymentDetail}`
            : `Saved Claude Code project "${projLabel}" has an outdated Aigora entry.`;
        }
      } else if (state.payments) {
        otherProjectSharesWallet = true;
      }
    } catch (error) {
      if (error?.code === 'pin_required') {
        otherProjectIssue ??= 'pin_required';
        otherProjectDetail ??= error.detail
          ? `Saved Claude Code project "${projLabel}" has an unpinned Aigora entry: ${error.detail}`
          : `Saved Claude Code project "${projLabel}" has an unpinned Aigora entry.`;
      } else {
        otherProjectIssue = 'client_conflict';
        otherProjectDetail = error?.detail
          ? `Saved Claude Code project "${projLabel}" has a conflicting Aigora entry: ${error.detail}`
          : `Saved Claude Code project "${projLabel}" has a conflicting Aigora entry.`;
      }
    }
  }
  return { entries, projectConflict, projectDetail, floating, otherProjectSharesWallet, otherProjectIssue, otherProjectDetail };
}

async function readClaude(home, cwd, query, env) {
  const { entries, projectConflict, projectDetail, floating, otherProjectIssue, otherProjectDetail } = await claudeSettings(home, cwd, env);
  if (projectConflict) throw conflict(projectDetail);
  const plugin = aigoraPlugin(await query('claude', ['plugin', 'list', '--json']));
  if (plugin) {
    const server = claudeEntries(plugin).aigora;
    if (plugin.scope !== 'user' || server?.url !== DEFAULT_MCP_URL || Object.hasOwn(entries, 'plugin:aigora:aigora')) {
      throw conflict('Claude Code plugin aigora@aigora conflicts with an existing MCP server entry.');
    }
    entries['plugin:aigora:aigora'] = server;
  }
  const state = classifySetup(entries, env);
  const issue = floating ? 'pin_required' : (state.paymentIssue ?? otherProjectIssue);
  const detail = floating
    ? 'Claude Code has an unpinned @aigora/mcp bridge entry.'
    : (state.paymentDetail ?? otherProjectDetail);
  return issue ? { ...state, paymentIssue: issue, paymentDetail: detail } : state;
}

async function codexServers(query, home = undefined) {
  const servers = await query('codex', ['mcp', 'list', '--json'], home);
  if (!Array.isArray(servers) || servers.some(s => typeof s.name !== 'string' || !object(s.transport))) {
    throw conflict('codex mcp list returned an unexpected JSON shape.');
  }
  return servers;
}

async function loadCodexEntries(query, home) {
  const entries = Object.create(null);
  for (const server of await codexServers(query, home)) {
    if (!relevant(server.name, server.transport)) continue;
    const label = safeLabel(server.name);
    const detail = await query('codex', ['mcp', 'get', server.name, '--json'], home);
    if (Object.hasOwn(entries, server.name) || detail.name !== server.name) {
      throw conflict(`Duplicate or inconsistent Codex MCP entry "${label}".`);
    }
    if (detail.enabled !== true || server.enabled !== true) {
      throw conflict(`Codex MCP entry "${label}" is disabled.`);
    }
    if (detail.enabled_tools != null || detail.disabled_tools?.length) {
      throw conflict(`Codex MCP entry "${label}" has custom tool filters.`);
    }
    if (!object(detail.transport)) {
      throw conflict(`Codex MCP entry "${label}" has an invalid transport.`);
    }
    entries[server.name] = {
      ...detail.transport,
      tool_timeout_sec: detail.tool_timeout_sec ?? null,
      ...(detail.startup_timeout_sec != null ? { startup_timeout_sec: detail.startup_timeout_sec } : {}),
      ...(detail.required != null ? { required: detail.required } : {}),
    };
  }
  return entries;
}

async function readCodex(query, home, env, plugin = null) {
  const entries = await loadCodexEntries(query, home);
  // Codex includes plugin servers in mcp list/get. A plugin name by itself
  // cannot establish that the expected transport is actually available.
  if (plugin && entries.aigora?.url !== DEFAULT_MCP_URL) {
    throw conflict('Codex plugin aigora@aigora is enabled in config.toml, but "aigora" does not expose https://mcp.aigora.org/mcp.');
  }
  return classifySetup(entries, env);
}

const codexSection = kind => (kind === 'payments'
  ? '[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ' + JSON.stringify(payArgs) + '\ntool_timeout_sec = 330\n'
  : '[mcp_servers.aigora]\nurl = "' + DEFAULT_MCP_URL + '"\n');

async function validateCodexStage(query, stage, env) {
  try {
    return await readCodex(query, stage, env, null);
  } catch (error) {
    const inner = typeof error?.detail === 'string' && error.detail ? ` ${error.detail}` : '';
    const wrapped = conflict(`Codex staging validation failed; config.toml was not modified.${inner}`);
    if (error?.code === 'client_unavailable') wrapped.code = 'client_unavailable';
    throw wrapped;
  }
}

// Only add a complete new table. Let Codex parse and verify the proposed TOML in a
// private staging directory before replacing anything. Preserve unrelated bytes verbatim.
async function addCodex(home, env, query, kind) {
  const path = join(home, 'config.toml');
  const before = await optionalText(path);
  const section = codexSection(kind);
  const stage = await mkdtemp(join(home, '.aigora-'));
  const proposed = join(stage, 'config.toml');
  try {
    const file = await open(proposed, 'wx', 0o600);
    try {
      if (process.platform === 'win32') await restrictToOwnerOnWindows(proposed, env);
      await file.writeFile((before ?? '') + '\n' + section, 'utf8');
    } finally { await file.close(); }
    const check = await validateCodexStage(query, stage, env);
    if (!check[kind] || (kind === 'payments' && check.paymentIssue)) {
      const inner = typeof check.paymentDetail === 'string' && check.paymentDetail ? ` ${check.paymentDetail}` : '';
      throw conflict(`Codex staging validation failed; config.toml was not modified.${inner}`);
    }
    if (await optionalText(path) !== before) {
      throw conflict('Codex config.toml changed before updating; config.toml was not modified.');
    }
    await rename(proposed, path);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

async function replaceCodexAigora(home, env, query, { removeNames, addSections, expectDiscovery, expectPayments, expectedBefore }) {
  const path = join(home, 'config.toml');
  const before = await optionalText(path);
  if (before === null) throw conflict('Codex config.toml disappeared before updating.');
  if (expectedBefore !== undefined && before !== expectedBefore) {
    throw conflict('Codex config.toml changed while waiting for confirmation.');
  }
  const stripped = stripCodexMcpServerTables(before, removeNames);
  if (!stripped.ok) throw conflict(stripped.reason);
  const eol = stripped.eol;
  const formattedSections = addSections.map(s => (eol === '\r\n' ? s.replace(/\n/g, '\r\n') : s));
  const base = stripped.text.replace(/(?:\r?\n)+$/, '');
  const nextText = (base ? base + eol + eol : '') + formattedSections.join(eol);
  const stage = await mkdtemp(join(home, '.aigora-'));
  const proposed = join(stage, 'config.toml');
  try {
    const file = await open(proposed, 'wx', 0o600);
    try {
      if (process.platform === 'win32') await restrictToOwnerOnWindows(proposed, env);
      await file.writeFile(nextText, 'utf8');
    } finally { await file.close(); }
    const check = await validateCodexStage(query, stage, env);
    if ((expectDiscovery && !check.discovery) || (expectPayments && (!check.payments || check.paymentIssue))) {
      const inner = typeof check.paymentDetail === 'string' && check.paymentDetail ? ` ${check.paymentDetail}` : '';
      throw conflict(`Codex staging validation failed; config.toml was not modified.${inner}`);
    }
    if (await optionalText(path) !== before) {
      throw conflict('Codex config.toml changed before updating; config.toml was not modified.');
    }
    await rename(proposed, path);
    return nextText;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/** @returns {Promise<{ restored: boolean, concurrentChange: boolean }>} */
async function restoreCodexConfig(home, env, originalText, expectedCurrent) {
  const path = join(home, 'config.toml');
  if (expectedCurrent !== undefined && await optionalText(path) !== expectedCurrent) {
    return { restored: false, concurrentChange: true };
  }
  const stage = await mkdtemp(join(home, '.aigora-restore-'));
  const proposed = join(stage, 'config.toml');
  try {
    const file = await open(proposed, 'wx', 0o600);
    try {
      if (process.platform === 'win32') await restrictToOwnerOnWindows(proposed, env);
      await file.writeFile(originalText, 'utf8');
    } finally { await file.close(); }
    if (expectedCurrent !== undefined && await optionalText(path) !== expectedCurrent) {
      return { restored: false, concurrentChange: true };
    }
    await rename(proposed, path);
    return { restored: true, concurrentChange: false };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/** @returns {{ kind: 'http' | 'run' | 'serve-pay', spec: string | null, timeoutOk: boolean } | null} */
function isCleanUpgradeEntry(name, item, env, { requirePinned = false } = {}) {
  if (name !== 'aigora' && name !== 'aigora-pay') return null;
  if (!object(item) || item.enabled === false || item.disabled === true) return null;
  if (item.toolFilter || item.sslVerify === false || item.enabled_tools != null || item.disabled_tools?.length) return null;
  if (item.bearer_token_env_var || item.http_headers_helper || item.http_headers_helper_env_vars?.length) return null;
  if (item.env_vars?.length || item.cwd || item.oauth) return null;
  if (item.startup_timeout_sec != null || item.required != null) return null;
  if (object(item.timeout) && Object.keys(item.timeout).some(k => k !== 'execution')) return null;
  if (typeof item.tool_timeout_sec === 'number' && item.tool_timeout_sec > 330) return null;
  if (object(item.env) && Object.keys(item.env).length > 0) return null;
  if ((object(item.http_headers) && Object.keys(item.http_headers).length > 0)
    || (object(item.env_http_headers) && Object.keys(item.env_http_headers).length > 0)
    || (object(item.headers) && Object.keys(item.headers).length > 0)) return null;

  if (name === 'aigora' && item.url === DEFAULT_MCP_URL
    && ['http', 'streamable_http'].includes(item.type) && !item.command) {
    return { kind: 'http', spec: null, timeoutOk: true };
  }
  if (item.command !== 'npx' || (item.type && item.type !== 'stdio') || item.url) return null;
  const args = item.args?.[0] === '-y' ? item.args.slice(1) : item.args;
  if (!Array.isArray(args)) return null;
  const spec = args[0];
  if (!isAigoraSpecShape(spec) || isNewerSpec(spec)) return null;
  if (requirePinned && !isExactPinnedSpec(spec)) return null;
  const timeoutOk = item.tool_timeout_sec === undefined || item.tool_timeout_sec >= 330;

  if (name === 'aigora' && args[1] === 'run'
    && (args.length === 2 || (args.length === 4 && args[2] === '--url' && args[3] === DEFAULT_MCP_URL))) {
    try {
      const { url } = validateBridgeConfig({ url: args.length === 4 ? args[3] : undefined, env });
      if (url.href !== DEFAULT_MCP_URL) return null;
    } catch { return null; }
    return { kind: 'run', spec, timeoutOk };
  }
  if (name === 'aigora-pay' && args.length === 2 && args[1] === 'serve-pay') {
    return { kind: 'serve-pay', spec, timeoutOk };
  }
  return null;
}

function buildUpgradePlan({ client, entries, hasActivePlugin, phase, env, requirePinned = false }) {
  const rel = Object.entries(entries).filter(([name, item]) => relevant(name, item));
  if (!rel.length) return null;
  /** @type {Map<string, { kind: 'http' | 'run' | 'serve-pay', spec: string | null, timeoutOk: boolean }>} */
  const parsed = new Map();
  for (const [name, item] of rel) {
    const info = isCleanUpgradeEntry(name, item, env, { requirePinned });
    if (!info) return null;
    parsed.set(name, info);
  }
  const aigoraInfo = parsed.get('aigora');
  const payInfo = parsed.get('aigora-pay');
  const withTimeoutNote = client !== 'claude-code' && client !== 'antigravity' ? ' with 330s timeout' : '';
  const needsPayUpdate = Boolean(payInfo && (isOlderOrFloatingSpec(payInfo.spec) || !payInfo.timeoutOk));
  const needsRunUpdate = Boolean(aigoraInfo?.kind === 'run' && (isOlderOrFloatingSpec(aigoraInfo.spec) || !aigoraInfo.timeoutOk));
  /** @type {Array<{ action: 'remove' | 'set', name: 'aigora' | 'aigora-pay', kind?: 'discovery' | 'payments', exists: boolean }>} */
  const ops = [];
  /** @type {string[]} */
  const summary = [];

  if (hasActivePlugin) {
    if (aigoraInfo) {
      ops.push({ action: 'remove', name: 'aigora', exists: true });
      const stopNote = aigoraInfo.kind === 'run'
        ? ' Local payment tools from this entry stop until you complete local payment setup.'
        : '';
      summary.push(`Remove duplicate "aigora" entry (${aigoraInfo.kind === 'http' ? 'hosted URL' : aigoraInfo.spec + ' run'}); the aigora@aigora plugin already provides discovery.${stopNote}`);
    }
    if (needsPayUpdate && payInfo) {
      ops.push({ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true });
      summary.push(`Update "aigora-pay" (${payInfo.spec} serve-pay) to ${pin} serve-pay${withTimeoutNote}.`);
    }
  } else if (aigoraInfo?.kind === 'run' && payInfo) {
    ops.push({ action: 'set', name: 'aigora', kind: 'discovery', exists: true });
    summary.push(`Replace legacy "aigora" (${aigoraInfo.spec} run) with hosted discovery (${DEFAULT_MCP_URL}).`);
    if (needsPayUpdate) {
      ops.push({ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true });
      summary.push(`Update "aigora-pay" (${payInfo.spec} serve-pay) to ${pin} serve-pay${withTimeoutNote}.`);
    }
  } else if (needsPayUpdate && payInfo) {
    ops.push({ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true });
    summary.push(`Update "aigora-pay" (${payInfo.spec} serve-pay) to ${pin} serve-pay${withTimeoutNote}.`);
  } else if (phase === 'payments' && needsRunUpdate && aigoraInfo) {
    ops.push({ action: 'set', name: 'aigora', kind: 'discovery', exists: true });
    ops.push({ action: 'set', name: 'aigora-pay', kind: 'payments', exists: false });
    summary.push(`Replace legacy "aigora" (${aigoraInfo.spec} run) with hosted discovery (${DEFAULT_MCP_URL}) and add "aigora-pay" (${pin} serve-pay${withTimeoutNote}).`);
  }

  return ops.length ? { client, phase, ops, summary, hasActivePlugin, requirePinned: Boolean(requirePinned) } : null;
}

/** @param {string} client
 * @param {{env?: NodeJS.ProcessEnv, cwd?: string, exec?: ClientExec, resolvedBin?: string}} [options] */
export function connectClient(client, { env = process.env, cwd = process.cwd(), exec = run, resolvedBin = undefined } = {}) {
  const home = env.HOME || env.USERPROFILE;
  if (!home || !Object.hasOwn(clientNames, client)) throw conflict('Unsupported client or missing HOME directory.');
  const codexHome = resolve(cwd, env.CODEX_HOME || join(home, '.codex'));
  const claudeHome = resolve(cwd, env.CLAUDE_CONFIG_DIR || home);
  const antigravityHome = resolve(cwd, env.ANTIGRAVITY_CONFIG_DIR || join(home, '.gemini', 'config'));
  const antigravityConfigPath = join(antigravityHome, 'mcp_config.json');
  const binFor = exe => (resolvedBin && exe === clientBins[client] ? resolvedBin : exe);
  const runClientCmd = async (exe, args, timeout = 15000, dir = undefined) => {
    const label = `${exe} ${args.slice(0, 2).join(' ')}`.trim();
    // Isolate Codex staging validation (`dir !== codexHome`) in a private 0o700 empty cwd under
    // tmpdir() so Codex does not overlay live `<cwd>/.codex/config.toml` (e.g. trusted `$HOME`)
    // on top of staged `CODEX_HOME/config.toml`, while keeping launch `cwd` for PATH sanitization.
    const isCodexStaging = exe === 'codex' && Boolean(dir && resolve(cwd, dir) !== codexHome);
    const stageCwd = isCodexStaging ? await mkdtemp(join(tmpdir(), 'aigora-codex-cwd-')) : undefined;
    try {
      const execOpts = {
        env: dir ? { ...env, CODEX_HOME: dir } : env,
        cwd: stageCwd ?? cwd,
        timeout,
        windowsHide: true,
      };
      try {
        return exec === run
          ? await run(binFor(exe), args, execOpts, cwd)
          : await exec(binFor(exe), args, execOpts);
      } catch (error) {
        if (error?.killed || error?.signal === 'SIGKILL' || error?.code === 'ETIMEDOUT') {
          throw Object.assign(conflict(`${label} timed out after ${Math.round(timeout / 1000)}s.`), { code: 'client_unavailable' });
        }
        const exitInfo = Number.isInteger(error?.code)
          ? `exited with code ${error.code}`
          : (error?.code ? `failed (${safeLabel(error.code, 24)})` : 'failed to run');
        throw Object.assign(conflict(`${label} ${exitInfo}.`), { code: 'client_unavailable' });
      }
    } finally {
      if (stageCwd) await rm(stageCwd, { recursive: true, force: true });
    }
  };
  const query = async (exe, args, dir = undefined) => {
    const label = `${exe} ${args.slice(0, 2).join(' ')}`.trim();
    const { stdout } = await runClientCmd(exe, args, 10000, dir);
    try {
      return JSON.parse(stdout);
    } catch {
      throw conflict(`${label} returned invalid JSON.`);
    }
  };
  const openCode = () => inspectOpenCode({ home, env, cwd, exec: (exe, args, opts) => exec(binFor(exe), args, opts), relevant, floatingBridge, classifySetup });
  const clawEntries = async () => {
    if (env.OPENCLAW_PROFILE || env.OPENCLAW_HOME) {
      throw conflict('OpenClaw override environment variable (OPENCLAW_PROFILE or OPENCLAW_HOME) is set.');
    }
    const entries = await query('openclaw', ['mcp','list','--json']);
    if (!object(entries)) throw conflict('openclaw mcp list returned an unexpected JSON shape.');
    for (const [name, server] of Object.entries(entries)) {
      if (!relevant(name,server)) continue;
      const label = safeLabel(name);
      if (!object(server) || server.toolFilter || server.sslVerify === false) {
        throw conflict(`OpenClaw MCP entry "${label}" has custom tool filters or disabled TLS verification.`);
      }
      if (server.url && server.transport === 'streamable-http') server.type = 'http';
      else if (server.command && (!server.transport || server.transport === 'stdio')) {
        server.type = 'stdio';
        server.tool_timeout_sec = Number.isSafeInteger(server.requestTimeoutMs) ? server.requestTimeoutMs / 1000 : null;
      } else throw conflict(`OpenClaw MCP entry "${label}" has an unsupported transport.`);
    }
    return entries;
  };
  const readAntigravity = async () => {
    const raw = await optionalText(antigravityConfigPath);
    let parsed;
    try {
      parsed = JSON.parse(raw && raw.trim() ? raw : '{}');
    } catch {
      throw conflict('Invalid JSON in Antigravity mcp_config.json.');
    }
    if (!object(parsed)) throw conflict('Expected a JSON object in Antigravity mcp_config.json.');
    if (parsed.mcpServers !== undefined && !object(parsed.mcpServers)) {
      throw conflict('Antigravity "mcpServers" setting is not an object.');
    }
    const rawServers = parsed.mcpServers ?? {};
    const entries = Object.create(null);
    for (const [name, item] of Object.entries(rawServers)) {
      if (object(item) && !item.command && (typeof item.url === 'string' || typeof item.serverUrl === 'string')) {
        const normalized = { ...item, url: item.url ?? item.serverUrl, type: item.type ?? 'http' };
        delete normalized.serverUrl;
        entries[name] = normalized;
      } else {
        entries[name] = item;
      }
    }
    return { rawText: raw, parsed, entries };
  };
  const writeAntigravityOps = async (expectedBefore, ops) => {
    const raw = await optionalText(antigravityConfigPath);
    if (raw !== expectedBefore) throw conflict('Antigravity mcp_config.json changed before updating.');
    let parsed;
    try {
      parsed = JSON.parse(raw && raw.trim() ? raw : '{}');
    } catch {
      throw conflict('Invalid JSON in Antigravity mcp_config.json.');
    }
    if (!object(parsed)) throw conflict('Expected a JSON object in Antigravity mcp_config.json.');
    if (parsed.mcpServers !== undefined && !object(parsed.mcpServers)) {
      throw conflict('Antigravity "mcpServers" setting is not an object.');
    }
    const nextServers = { ...(parsed.mcpServers ?? {}) };
    for (const op of ops) {
      if (op.action === 'remove') delete nextServers[op.name];
      else {
        nextServers[op.name] = op.kind === 'payments'
          ? { command: 'npx', args: payArgs }
          : { url: DEFAULT_MCP_URL };
      }
    }
    const nextConfig = { ...parsed, mcpServers: nextServers };
    await installText(antigravityConfigPath, raw, JSON.stringify(nextConfig, null, 2) + '\n', env);
  };
  const inspect = async () => {
    if (client === 'opencode') return classifySetup((await openCode()).entries,env);
    if (client === 'openclaw') return classifySetup(await clawEntries(),env);
    if (client === 'claude-code') return readClaude(claudeHome, cwd, query, env);
    if (client === 'antigravity') return classifySetup((await readAntigravity()).entries, env);
    const plugin = await readCodexAigoraPlugin(codexHome);
    return readCodex(query, codexHome, env, plugin);
  };
  async function checkWalletPin() {
    const floating = client === 'opencode' ? (await openCode()).floating
      : client === 'openclaw' ? Object.values(await clawEntries()).some(floatingBridge)
      : client === 'antigravity' ? Object.values((await readAntigravity()).entries).some(floatingBridge)
      : client === 'codex'
      ? (await codexServers(query)).some(server => server.enabled !== false && floatingBridge(server.transport))
      : (await claudeSettings(claudeHome, cwd)).floating;
    if (floating) {
      throw Object.assign(conflict(`${clientNames[client]} has an unpinned @aigora/mcp bridge entry.`), { code:'pin_required' });
    }
  }
  async function inspectOtherWalletAccess() {
    await checkWalletPin();
    let state;
    let extraSharesWallet = false;
    if (client === 'codex') {
      const hasCodexHome = await stat(codexHome).then(info => info.isDirectory(), () => false);
      const plugin = hasCodexHome ? await readCodexAigoraPlugin(codexHome) : null;
      state = await readCodex(query, hasCodexHome ? codexHome : undefined, env, plugin);
    } else if (client === 'claude-code') {
      const settings = await claudeSettings(claudeHome, cwd, env);
      if (settings.otherProjectIssue) {
        throw Object.assign(conflict(settings.otherProjectDetail), { code: settings.otherProjectIssue });
      }
      extraSharesWallet = settings.otherProjectSharesWallet;
      state = await inspect();
    } else {
      state = await inspect();
    }
    if (state.paymentIssue) {
      throw Object.assign(conflict(state.paymentDetail), { code: state.paymentIssue });
    }
    return { sharesWallet: Boolean(state.payments || extraSharesWallet) };
  }
  async function planUpgrade(phase = 'discovery', { requirePinned = false } = {}) {
    try {
      if (client === 'claude-code') {
        const settings = await claudeSettings(claudeHome, cwd, env);
        if (settings.projectConflict || settings.otherProjectIssue) return null;
        const plugin = aigoraPlugin(await query('claude', ['plugin', 'list', '--json']));
        const plan = buildUpgradePlan({ client, entries: settings.entries, hasActivePlugin: Boolean(plugin), phase, env, requirePinned });
        if (!plan) return null;
        const originals = Object.fromEntries(plan.ops.filter(o => o.exists).map(o => [o.name, settings.entries[o.name]]));
        // Hash only MCP servers + plugin state (not raw ~/.claude.json), because `claude plugin list`
        // itself updates unrelated top-level metadata fields (numStartups, firstStartTime, etc.).
        const fingerprint = snapshotHash({
          client,
          phase,
          requirePinned: Boolean(requirePinned),
          entries: settings.entries,
          plugin: plugin ? { id: plugin.pluginId ?? plugin.id, url: claudeEntries(plugin).aigora?.url ?? null } : null,
          ops: plan.ops,
        });
        return { ...plan, fingerprint, originals };
      }
      if (client === 'codex') {
        const plugin = await readCodexAigoraPlugin(codexHome);
        const entries = await loadCodexEntries(query, codexHome);
        if (plugin && entries.aigora?.url !== DEFAULT_MCP_URL) return null;
        const before = await optionalText(join(codexHome, 'config.toml'));
        if (before === null) return null;
        // Codex includes plugin-provided `aigora` in `codex mcp list`. Only treat `aigora` as an
        // editable duplicate if `[mcp_servers.aigora]` is actually declared in user `config.toml`.
        const editableEntries = { ...entries };
        const hasEditableAigora = hasCodexMcpServerTable(before, 'aigora');
        if (plugin && !hasEditableAigora) delete editableEntries.aigora;
        const plan = buildUpgradePlan({
          client,
          entries: editableEntries,
          hasActivePlugin: Boolean(plugin && hasEditableAigora),
          phase,
          env,
          requirePinned,
        });
        if (!plan) return null;
        const removeNames = plan.ops.filter(o => o.exists).map(o => o.name);
        const canStrip = stripCodexMcpServerTables(before, removeNames);
        if (!canStrip.ok) return null;
        const fingerprint = snapshotHash({ client, phase, requirePinned: Boolean(requirePinned), before, plugin: Boolean(plugin), ops: plan.ops });
        return { ...plan, hasActivePlugin: Boolean(plugin), fingerprint, expectedBefore: before };
      }
      if (client === 'opencode') {
        const snapshot = await openCode();
        const plan = buildUpgradePlan({ client, entries: snapshot.entries, hasActivePlugin: false, phase, env, requirePinned });
        if (!plan) return null;
        const fingerprint = snapshotHash({ client, phase, requirePinned: Boolean(requirePinned), rawText: snapshot.rawText, ops: plan.ops });
        return { ...plan, fingerprint, expectedBefore: snapshot.rawText };
      }
      if (client === 'antigravity') {
        const ag = await readAntigravity();
        const plan = buildUpgradePlan({ client, entries: ag.entries, hasActivePlugin: false, phase, env, requirePinned });
        if (!plan) return null;
        const fingerprint = snapshotHash({ client, phase, requirePinned: Boolean(requirePinned), rawText: ag.rawText ?? '', ops: plan.ops });
        return { ...plan, fingerprint, expectedBefore: ag.rawText };
      }
      const entries = await clawEntries();
      const plan = buildUpgradePlan({ client, entries, hasActivePlugin: false, phase, env, requirePinned });
      if (!plan) return null;
      const fingerprint = snapshotHash({ client, phase, requirePinned: Boolean(requirePinned), entries, ops: plan.ops });
      return { ...plan, fingerprint };
    } catch {
      return null;
    }
  }
  async function applyUpgrade(plan) {
    if (!plan || plan.client !== client || !Array.isArray(plan.ops) || !plan.ops.length || !plan.fingerprint) {
      throw conflict('Invalid upgrade plan.');
    }
    // Bind execution to the exact configuration snapshot approved by the user.
    const fresh = await planUpgrade(plan.phase ?? 'discovery', { requirePinned: Boolean(plan.requirePinned) });
    if (!fresh || fresh.fingerprint !== plan.fingerprint) {
      throw conflict(`${clientNames[client]} configuration changed while waiting for confirmation. Run onboard again to review the current settings.`);
    }
    /** @type {string | undefined} */
    let codexWrittenText;
    if (client === 'codex') {
      const removeNames = plan.ops.filter(o => o.exists).map(o => o.name);
      const addSections = plan.ops.filter(o => o.action === 'set').map(o => codexSection(o.kind));
      codexWrittenText = await replaceCodexAigora(codexHome, env, query, {
        removeNames,
        addSections,
        expectDiscovery: plan.ops.some(o => o.action === 'set' && o.kind === 'discovery'),
        expectPayments: plan.ops.some(o => o.action === 'set' && o.kind === 'payments'),
        expectedBefore: plan.expectedBefore,
      });
    } else if (client === 'claude-code') {
      for (const op of plan.ops) {
        if (op.exists) {
          await runClientCmd('claude', ['mcp', 'remove', '--scope', 'user', op.name]);
        }
        if (op.action === 'set') {
          const args = op.kind === 'payments'
            ? ['stdio', 'aigora-pay', '--', 'npx', ...payArgs]
            : ['http', 'aigora', DEFAULT_MCP_URL];
          try {
            await runClientCmd('claude', ['mcp', 'add', '--scope', 'user', '--transport', ...args]);
          } catch {
            let restored = false;
            const orig = plan.originals?.[op.name];
            if (op.exists && orig) {
              try {
                await runClientCmd('claude', ['mcp', 'add-json', '--scope', 'user', op.name, JSON.stringify(orig)]);
                restored = true;
              } catch { /* best-effort rollback */ }
            }
            throw conflict(restored
              ? `Claude Code failed to add updated "${op.name}" and restored the previous entry. Check Claude Code and retry onboard.`
              : `Claude Code removed "${op.name}" but failed to add the replacement. Re-run onboard to restore it.`);
          }
        }
      }
    } else if (client === 'opencode') {
      const snapshot = await openCode();
      const mapped = plan.ops.map(op => (op.action === 'remove'
        ? { action: 'remove', name: op.name }
        : {
          action: 'set',
          name: op.name,
          value: op.kind === 'payments'
            ? { command: 'npx', args: payArgs, requestTimeoutMs: 330000 }
            : { url: DEFAULT_MCP_URL, transport: 'streamable-http' },
        }));
      await snapshot.apply(mapped, plan.expectedBefore);
    } else if (client === 'antigravity') {
      await writeAntigravityOps(plan.expectedBefore, plan.ops);
    } else {
      for (const op of plan.ops) {
        if (op.action === 'remove') {
          await runClientCmd('openclaw', ['mcp', 'remove', op.name]);
        } else {
          const value = op.kind === 'payments'
            ? { command: 'npx', args: payArgs, requestTimeoutMs: 330000 }
            : { url: DEFAULT_MCP_URL, transport: 'streamable-http' };
          await runClientCmd('openclaw', ['mcp', 'set', op.name, JSON.stringify(value)]);
        }
      }
    }
    let updated;
    try {
      updated = await inspect();
      const expectsDiscovery = Boolean(plan.hasActivePlugin || plan.ops.some(o => o.action === 'set' && o.kind === 'discovery'));
      const expectsPayments = plan.ops.some(o => o.action === 'set' && o.kind === 'payments');
      if ((expectsDiscovery && !updated.discovery) || (expectsPayments && (!updated.payments || updated.paymentIssue))) {
        throw conflict(`${clientNames[client]} configuration still did not verify after upgrading.`);
      }
    } catch (verifyError) {
      if (client === 'codex' && typeof plan.expectedBefore === 'string') {
        let rollback = { restored: false, concurrentChange: false };
        try {
          rollback = await restoreCodexConfig(codexHome, env, plan.expectedBefore, codexWrittenText);
        } catch { /* best-effort rollback */ }
        const baseDetail = typeof verifyError?.detail === 'string' && verifyError.detail ? verifyError.detail + ' ' : '';
        if (rollback.concurrentChange) {
          throw conflict(`${baseDetail}Skipped restoring Codex config.toml because it was modified concurrently; inspect ~/.codex/config.toml before retrying.`);
        }
        if (rollback.restored && plan.hasActivePlugin && plan.ops.some(o => o.action === 'remove' && o.name === 'aigora')) {
          throw conflict('Codex plugin aigora@aigora is enabled in config.toml, but did not expose https://mcp.aigora.org/mcp after removing duplicate [mcp_servers.aigora]. Restored your previous Codex config.toml. Reinstall or disable [plugins."aigora@aigora"] in ~/.codex/config.toml and retry.');
        }
        throw conflict(rollback.restored
          ? `${baseDetail}Restored your previous Codex config.toml.`
          : `${baseDetail}Failed to restore previous Codex config.toml; inspect ~/.codex/config.toml before retrying.`);
      }
      throw verifyError;
    }
    return updated;
  }
  return {
    inspect,
    checkWalletPin,
    inspectOtherWalletAccess,
    planUpgrade,
    applyUpgrade,
    async ensure(kind) {
      // The first query sets CODEX_HOME explicitly. Codex requires it to exist.
      if (client === 'codex') await mkdir(codexHome, { recursive:true, mode:0o700 });
      const current = await inspect();
      if (kind === 'payments' && current.paymentIssue) {
        throw Object.assign(conflict(current.paymentDetail), { code: current.paymentIssue });
      }
      if (kind === 'payments' && !current.discovery) {
        throw conflict(`${clientNames[client]} discovery is not configured.`);
      }
      if (current[kind]) return current;
      if (client === 'codex') await addCodex(codexHome, env, query, kind);
      else if (client === 'antigravity') {
        const ag = await readAntigravity();
        if (classifySetup(ag.entries, env)[kind]) throw conflict('Antigravity configuration changed concurrently.');
        await writeAntigravityOps(ag.rawText, [{ action: 'set', name: kind === 'payments' ? 'aigora-pay' : 'aigora', kind }]);
      }
      else if (client === 'opencode' || client === 'openclaw') {
        const name = kind === 'payments' ? 'aigora-pay' : 'aigora';
        const value = kind === 'payments' ? { command:'npx', args:payArgs, requestTimeoutMs:330000 }
          : { url:DEFAULT_MCP_URL, transport:'streamable-http' };
        if (client === 'opencode') {
          const snapshot = await openCode();
          if (classifySetup(snapshot.entries,env)[kind]) throw conflict('OpenCode configuration changed concurrently.');
          await snapshot.add(name,value);
        } else {
          await runClientCmd('openclaw', ['mcp','set',name,JSON.stringify(value)]);
        }
      } else {
        const args = kind === 'payments'
          ? ['stdio', 'aigora-pay', '--', 'npx', ...payArgs]
          : ['http', 'aigora', DEFAULT_MCP_URL];
        await runClientCmd('claude', ['mcp', 'add', '--scope', 'user', '--transport', ...args]);
      }
      const updated = await inspect();
      if (!updated[kind] || !updated.discovery || (kind === 'payments' && updated.paymentIssue)) {
        throw conflict(`${clientNames[client]} configuration could not be verified after writing.`);
      }
      return updated;
    },
  };
}
