// Human CLI (spine AD-2, AD-10 + Provisional AD-405): status, log and freeze are ungated; unfreeze and
// caps pass the AD-10 gate. Wallet create makes a fresh <= 5 USDC burner key in memory (mainWallet: null);
// wallet use-existing and trial-mainnet are retired.
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, rmdirSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { assertLinuxLocalPrivatePathSync, assertLocalFilesystemSync, assertWin32LocalPrivatePaths } from '@aigora/sdk/direct/node/fs';
import { getAddress, isAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LEGACY_ROWS, MAINNET, ROW, ROWS, SWEEP_SEND_TIMEOUT_MS, allTokenBalances, nativeBalance, publicClient, rowAsset, rowAssets, sweepToken, sweepUsdc, usdcBalance } from './chain.js';
import { BURST, CAPS, MARKERS, PLATFORMS } from './config.js';
import { MIN_PASSPHRASE_LENGTH, assertSafeDir, backendFromService, createKeyStore, serviceName } from './keychain.js';
import { openLedger, payDir, resolvePayHome } from './ledger.js';
import { listedPriceAtomic, nextPolicy, policyGovernance, readPolicy, usdc, walletView } from './policy.js';
import { fundingStatus } from './funding.js';
import { purgeWalletResults, resultDirFor } from './resultStore.js';

const iso = ms => new Date(ms).toISOString();
const shell = value => /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
const BIN = fileURLToPath(new URL('../bin/aigora-pay.js', import.meta.url));

/** Pinned pay entries per host (AD-12 + Provisional AD-408 P2): each host's own entry, run or added by the human
 * after the wallet exists. Nothing writes a permission or approval rule, and nothing ever suggests a main wallet. */
const HOSTS = {
  'claude-code': { argv: bin => ['claude', 'mcp', 'add', '--transport', 'stdio', '--scope', 'user', 'aigora-pay', '--', 'node', '--disable-sigusr1', bin, 'serve'],
    note: () => [] },
  codex: { argv: bin => ['codex', 'mcp', 'add', 'aigora-pay', '--', 'node', '--disable-sigusr1', bin, 'serve'],
    note: () => ['Add `tool_timeout_sec = 330` under the existing `[mcp_servers.aigora-pay]` section in ~/.codex/config.toml yourself.'] },
  opencode: { argv: null,
    note: bin => [
      'OpenCode 1.x: add under mcp in ~/.config/opencode/opencode.json. For other versions use guided setup.',
      JSON.stringify({ 'aigora-pay': { type:'local', command:['node', '--disable-sigusr1', bin, 'serve'], timeout:330000 } }, null, 2),
    ] },
  openclaw: { argv: null,
    note: bin => [
      'Add this server entry under mcp.servers in ~/.openclaw/openclaw.json yourself:',
      JSON.stringify({ 'aigora-pay': { command: 'node', args: ['--disable-sigusr1', bin, 'serve'] } }, null, 2),
    ] },
  antigravity: { argv: null,
    note: bin => [
      'Add this server entry under mcpServers in ~/.gemini/config/mcp_config.json yourself:',
      JSON.stringify({ 'aigora-pay': { command: 'node', args: ['--disable-sigusr1', bin, 'serve'] } }, null, 2),
    ] },
};
const normalizeHost = client => (client === 'agy' || client === 'antigravity-client' ? 'antigravity' : client);
const hostRefusal = client => `host_unsupported: ${String(client)} is not supported; use opencode, claude-code, codex, openclaw, or antigravity (cursor and claude-desktop are read/intent-only)`;
/** The pinned host command as argv, for running it without a shell (null when host uses config-file setup). */
export function payEntryArgv(client, bin = BIN) {
  const host = normalizeHost(client);
  if (!Object.hasOwn(HOSTS, host)) throw Object.assign(new Error(hostRefusal(client)), { code: 'host_unsupported' });
  return HOSTS[host].argv ? HOSTS[host].argv(bin) : null;
}
/** The same entry as lines to print for the human. */
export function payEntry(client, bin = BIN) {
  const host = normalizeHost(client);
  const argv = payEntryArgv(client, bin);
  const notes = HOSTS[host].note(bin);
  return argv ? [argv.map(shell).join(' '), ...notes] : [...notes];
}

const isSandboxEnv = env => ['docker', 'podman', 'container', 'lxc'].includes(String(env.container ?? '').toLowerCase())
  || Boolean(env.SANDBOX);
const EPHEMERAL_FS_TYPES = new Set(['overlay', 'overlayfs', 'tmpfs', 'ramfs']);
const PERSISTENT_FS_TYPES = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'apfs', 'f2fs', 'ntfs', 'refs', 'hfs']);

function linuxMountFsType(targetPath) {
  try {
    const info = readFileSync('/proc/self/mountinfo', 'utf8');
    let bestLen = -1;
    let bestFs = null;
    for (const line of info.split('\n')) {
      if (!line) continue;
      const sep = line.indexOf(' - ');
      if (sep === -1) continue;
      const pre = line.slice(0, sep).split(' ');
      const post = line.slice(sep + 3).split(' ');
      const mountPoint = pre[4]?.replace(/\\040/g, ' ');
      const fsType = post[0];
      if (!mountPoint || !fsType) continue;
      if (targetPath === mountPoint || targetPath.startsWith(mountPoint === '/' ? '/' : `${mountPoint}/`)) {
        if (mountPoint.length > bestLen) {
          bestLen = mountPoint.length;
          bestFs = fsType.toLowerCase();
        }
      }
    }
    return bestFs;
  } catch {
    return null;
  }
}

async function detectMountKind(io, targetPath = undefined) {
  if (typeof io.fsType === 'function') {
    const raw = await io.fsType(targetPath).catch(() => null);
    const kind = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!kind) return 'uncertain';
    if (EPHEMERAL_FS_TYPES.has(kind)) return 'ephemeral';
    if (PERSISTENT_FS_TYPES.has(kind)) return 'persistent';
    return 'uncertain';
  }
  if (io.platform === 'linux' && process.platform === 'linux') {
    const fs = linuxMountFsType(targetPath || resolvePayHome(io.env));
    if (!fs) return 'uncertain';
    if (EPHEMERAL_FS_TYPES.has(fs)) return 'ephemeral';
    if (PERSISTENT_FS_TYPES.has(fs)) return 'persistent';
    return 'uncertain';
  }
  return 'persistent';
}

/** AD-10 / OA-770 presence gate: null when it passes, else the refusal code. */
export async function gate(io, wallet, item, opts = {}) {
  const effectiveOpts = opts?.humanOnly === true ? { ...opts, headless: false, allowAssistant: false } : opts;
  const effectiveIo = opts?.humanOnly === true && io ? { ...io, headless: false, allowAssistant: false } : io;
  const refused = await terminalGate(effectiveIo, effectiveOpts);
  if (refused) return refused;
  if (backendFromService(item?.service) === 'file-auto') return null;
  if (await effectiveIo.presence(wallet, item).catch(() => false) !== true) return 'presence_denied';
  return null;
}
/** Pre-prompt terminal, filesystem, and marker environment checks (OA-770 replaces ssh/no-GUI/generic-container hard blocks). */
export async function terminalEnvGate(io, { headless = false, allowAssistant = false, targetDir = undefined, humanOnly = false } = {}) {
  if (!PLATFORMS.includes(io.platform)) return 'platform_unsupported';
  const isHeadless = !humanOnly && (headless === true || io.headless === true);
  const assistantAllowed = !humanOnly && (allowAssistant === true || io.allowAssistant === true);
  if (!isHeadless && (!io.stdinTTY || !io.stdoutTTY)) return 'not_a_terminal';
  if (MARKERS.some(name => Object.hasOwn(io.env, name)) && !(isHeadless && assistantAllowed)) return 'agent_shell';
  const inContainer = isSandboxEnv(io.env) || await io.isSandbox?.().catch(() => false) === true;
  if (inContainer || typeof io.fsType === 'function') {
    const mountKind = await detectMountKind(io, targetDir);
    if (mountKind === 'ephemeral') return 'sandbox_environment';
    if (inContainer && mountKind === 'uncertain') {
      io.warn?.('Warning: wallet directory persistence could not be verified inside container; mount ~/.aigora persistently.');
    }
  }
  return null;
}
/** Random-code confirmation prompt; separated so unsupported-keystore checks fail before typing a code. */
async function terminalPromptGate(io, opts = {}) {
  if (opts?.humanOnly !== true && (opts?.headless === true || io?.headless === true)) return null;
  const code = randomBytes(5).toString('hex');
  if (String(await io.prompt(code)).trim() !== code) return 'code_mismatch';
  return null;
}
/** The gate up to the typed code. Wallet create uses key read-back as the OS/keystore presence step. */
async function terminalGate(io, opts = {}) {
  const envRefused = await terminalEnvGate(io, opts);
  if (envRefused) return envRefused;
  return terminalPromptGate(io, opts);
}

async function ask(question) {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try { return await reader.question(question); } finally { reader.close(); }
}

/** Masked TTY passphrase entry; never echoes characters, decodes streaming UTF-8, skips ANSI CSI escape sequences,
 * rejects cleanly on EOF/close, and refuses non-raw streams. */
export function askSecret(question, input = process.stdin, errOut = process.stderr) {
  return new Promise((resolve, reject) => {
    if (!input?.isTTY || typeof input.setRawMode !== 'function') {
      reject(Object.assign(new Error('not_a_terminal'), { code: 'not_a_terminal' }));
      return;
    }
    errOut.write(question);
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    const decoder = new StringDecoder('utf8');
    const chars = [];
    let escState = 0; // 0 = normal, 1 = saw ESC, 2 = inside CSI sequence
    let settled = false;
    const finish = (err, value = '') => {
      if (settled) return;
      settled = true;
      input.off('data', onData);
      input.off('end', onEof);
      input.off('close', onEof);
      try { input.setRawMode(wasRaw); } catch {}
      input.pause();
      errOut.write('\n');
      chars.fill('');
      if (err) reject(err); else resolve(value);
    };
    const onEof = () => finish(Object.assign(new Error('not_acknowledged'), { code: 'not_acknowledged' }));
    const onData = chunk => {
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      for (const ch of text) {
        const code = ch.codePointAt(0);
        if (escState === 1) {
          if (ch === '[') { escState = 2; continue; }
          escState = 0;
          continue;
        }
        if (escState === 2) {
          if (code !== undefined && code >= 0x40 && code <= 0x7e) escState = 0;
          continue;
        }
        if (ch === '\u001b') { escState = 1; continue; }
        if (ch === '\r' || ch === '\n') { finish(null, chars.join('')); return; }
        if (ch === '\u0003') { finish(Object.assign(new Error('not_acknowledged'), { code: 'not_acknowledged' })); return; }
        if (ch === '\u007f' || ch === '\b') chars.pop();
        else if (ch >= ' ') chars.push(ch);
      }
    };
    input.on('data', onData);
    input.once('end', onEof);
    input.once('close', onEof);
  });
}

/** The real terminal, GUI/sandbox checks, typed code, masked secret prompt and keystore read. */
export const terminal = (env, dir = payDir(), store = undefined) => ({
  env, platform: process.platform, stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY,
  isSandbox: async () => existsSync('/.dockerenv') || existsSync('/run/.containerenv'),
  aqua: async () => process.platform === 'darwin'
    ? (await promisify(execFile)('/bin/launchctl', ['managername'], { timeout: 5000 })).stdout.trim() === 'Aqua'
    : process.platform === 'linux'
      ? Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
      : true,
  prompt: code => ask(`Type ${code} to continue: `),
  ask,
  askSecret,
  warn: msg => process.stderr.write(`${msg}\n`),
  presence: async (wallet, item) => {
    const active = store ?? createKeyStore({ env, dir, askPassphrase: () => askSecret('Keystore passphrase: ') });
    return privateKeyToAccount(await active.read(item)).address.toLowerCase() === wallet;
  },
});

const printer = out => value => out.write(`${JSON.stringify(value)}\n`);
/** Run `work(ledger, wallet)` on the current wallet, after the gate when `io` is given.
 * @param {{ dir: string, out: any, now: () => number, env?: Record<string, string | undefined>, io?: any, gateOpts?: object, before?: (wallet: string) => string | null }} opts
 * @param {(ledger: any, wallet: string, print: (value: any) => void) => number} work */
async function onWallet({ dir, out, now, env = undefined, io = undefined, gateOpts = undefined, before = _wallet => null }, work) {
  const print = printer(out);
  let ledger;
  try { ledger = openLedger(dir, { now, env }); } catch (error) { print({ code: error.code ?? 'wallet_unavailable' }); return 1; }
  try {
    const wallet = ledger.currentWallet(), item = readPolicy(ledger.trustedPolicy()).value?.keychain;
    const refused = !wallet ? 'wallet_not_set_up' : before(wallet) ?? (io ? await gate(io, wallet, item, { ...gateOpts, targetDir: dir }) : null);
    if (refused) { print({ code: refused }); return 1; }
    return work(ledger, wallet, print);
  } finally { ledger.close(); }
}
/** `aigora-pay freeze` (ungated): a user freeze; every payment stops and no ask opens. */
export function freeze({ dir = payDir(), out = process.stdout, now = Date.now, env = undefined } = {}) {
  return onWallet({ dir, out, now, env }, (ledger, wallet, print) => { print({ frozen: true, changed: ledger.setFrozen(wallet, true) }); return 0; });
}
/** `aigora-pay unfreeze` (AD-10 human-TTY gated): lifts a user or burst freeze; never allows --headless or --allow-assistant. */
/** @type {import('node:util').ParseArgsOptionsConfig} */
const UNFREEZE_FLAGS = {};
export function unfreeze({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = terminal(env ?? {}, dir) } = {}) {
  try {
    parseArgs({ args: argv, options: UNFREEZE_FLAGS, strict: true, allowPositionals: false });
  } catch {
    out.write(`${JSON.stringify({ code: 'invalid_argument' })}\n`);
    return 2;
  }
  const gateOpts = { headless: false, allowAssistant: false, humanOnly: true };
  return onWallet({ dir, out, now, env, io, gateOpts }, (ledger, wallet, print) => {
    print({ frozen: false, changed: ledger.setFrozen(wallet, false) });
    return 0;
  });
}

/** @type {import('node:util').ParseArgsOptionsConfig} */
const CAPS_FLAGS = { 'per-call': { type: 'string' }, daily: { type: 'string' }, total: { type: 'string' }, days: { type: 'string' },
  'burst-count': { type: 'string' }, 'burst-window': { type: 'string' }, renew: { type: 'boolean' },
  'tier2-policy': { type: 'string' }, tier3: { type: 'boolean' }, 'no-tier3': { type: 'boolean' }, 'approval-mode': { type: 'string' },
  headless: { type: 'boolean' }, 'allow-assistant': { type: 'boolean' } };
const count = value => value === undefined ? undefined : /^\d{1,9}$/.test(value) ? Number(value) : NaN;
function isCapsTighteningOnly(base, changes) {
  if (!base || changes.renew === true) return false;
  if (changes.tier3Enabled === true) return false;
  if (changes.approvalMode === 'auto') return false;
  if (changes.tier2Policy === 'model_confirm') return false;
  if (changes.tier2Policy !== undefined && changes.tier2Policy !== 'allowlist') return false;
  if (changes.approvalMode !== undefined && changes.approvalMode !== 'browser') return false;
  for (const [name, key] of [['perCall', 'perCallAtomic'], ['daily', 'dailyAtomic'], ['total', 'totalAtomic']]) {
    if (changes[name] === undefined) continue;
    const atomic = listedPriceAtomic(changes[name]);
    if (atomic === null || BigInt(atomic) > BigInt(base.caps[key])) return false;
  }
  if (changes.days !== undefined) {
    if (!Number.isSafeInteger(changes.days) || changes.days < 1 || changes.days > 7) return false;
    if (changes.days * 86_400_000 > (base.validUntilMs - base.validFromMs)) return false;
  }
  if (changes.burstCount !== undefined && (!Number.isSafeInteger(changes.burstCount) || changes.burstCount < 1 || changes.burstCount > base.burst.count)) {
    return false;
  }
  if (changes.burstWindowSeconds !== undefined && (!Number.isSafeInteger(changes.burstWindowSeconds) || changes.burstWindowSeconds < base.burst.windowSeconds)) {
    return false;
  }
  return true;
}
/** `aigora-pay caps [--per-call U] [--daily U] [--total U] [--days N] [--burst-count N] [--burst-window S] [--renew] [--tier2-policy model_confirm|allowlist] [--tier3|--no-tier3] [--approval-mode auto|browser] [--headless] [--allow-assistant]` (Provisional AD-425: headless/assistant permitted only when strictly tightening rules) */
export async function caps({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = terminal(env ?? {}, dir) } = {}) {
  let changes, requestedHeadless = false, requestedAllowAssistant = false;
  try {
    const { values } = parseArgs({ args: argv, options: CAPS_FLAGS, strict: true, allowPositionals: false });
    if (values.tier3 && values['no-tier3']) throw new Error();
    const tier3Enabled = values.tier3 ? true : values['no-tier3'] ? false : undefined;
    changes = {
      perCall: values['per-call'],
      daily: values.daily,
      total: values.total,
      days: count(values.days),
      burstCount: count(values['burst-count']),
      burstWindowSeconds: count(values['burst-window']),
      renew: values.renew === true,
      ...(values['tier2-policy'] !== undefined ? { tier2Policy: values['tier2-policy'] } : {}),
      ...(tier3Enabled !== undefined ? { tier3Enabled } : {}),
      ...(values['approval-mode'] !== undefined ? { approvalMode: values['approval-mode'] } : {}),
    };
    requestedHeadless = values.headless === true;
    requestedAllowAssistant = values['allow-assistant'] === true;
  } catch { printer(out)({ code: 'usage' }); return 2; }
  const print = printer(out);
  let ledger;
  try { ledger = openLedger(dir, { now, env }); } catch (error) { print({ code: error.code ?? 'wallet_unavailable' }); return 1; }
  try {
    const wallet = ledger.currentWallet();
    if (!wallet) { print({ code: 'wallet_not_set_up' }); return 1; }
    const baseBytes = ledger.trustedPolicy();
    const expectedPreviousSha256 = baseBytes ? createHash('sha256').update(baseBytes).digest('hex') : null;
    const base = readPolicy(baseBytes).value;
    const trustedBase = base && base.wallet === wallet ? base : null;
    const tighteningOnly = isCapsTighteningOnly(trustedBase, changes);
    const gateOpts = tighteningOnly
      ? { headless: requestedHeadless, allowAssistant: requestedAllowAssistant, targetDir: dir }
      : { headless: false, allowAssistant: false, humanOnly: true, targetDir: dir };
    const item = trustedBase?.keychain;
    const refused = io ? await gate(io, wallet, item, gateOpts) : null;
    if (refused) { print({ code: refused }); return 1; }
    if (!trustedBase) { print({ code: 'policy_untrusted' }); return 1; }
    let bytes;
    try { bytes = nextPolicy(trustedBase, changes, now()); } catch (error) { print({ code: error.code ?? 'caps_refused' }); return 1; }
    try {
      ledger.writePolicy({ wallet, bytes, expectedPreviousSha256 });
    } catch (error) {
      if (error?.code === 'policy_changed') { print({ code: 'policy_changed' }); return 1; }
      throw error;
    }
    const p = readPolicy(bytes).value;
    const gov = policyGovernance(p);
    print({
      caps: { perCall: usdc(p.caps.perCallAtomic), daily: usdc(p.caps.dailyAtomic), total: usdc(p.caps.totalAtomic) },
      burst: p.burst,
      approvalMode: gov.approvalMode,
      tier2Policy: gov.tier2Policy,
      tier3Enabled: gov.tier3Enabled,
      validFrom: iso(p.validFromMs),
      validUntil: iso(p.validUntilMs),
    });
    return 0;
  } finally { ledger.close(); }
}

const ALLOW_FLAGS = /** @type {import('node:util').ParseArgsOptionsConfig} */ ({
  add: { type: 'string' },
  label: { type: 'string' },
  remove: { type: 'string' },
  list: { type: 'boolean' },
  headless: { type: 'boolean' },
  'allow-assistant': { type: 'boolean' },
});

/** `aigora-pay allow --add <serviceKey> [--label <text>] | --remove <serviceKey> [--headless] [--allow-assistant] | --list` (Provisional AD-425: --add always requires a human TTY) */
export async function allow({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = terminal(env ?? {}, dir) } = {}) {
  let action, serviceKey, label, gateOpts;
  try {
    const { values } = parseArgs({ args: argv, options: ALLOW_FLAGS, strict: true, allowPositionals: false });
    const modes = [values.add !== undefined, values.remove !== undefined, values.list === true].filter(Boolean).length;
    if (modes !== 1) throw new Error();
    if (values.list) {
      if (values.label !== undefined || values.headless === true || values['allow-assistant'] === true) throw new Error();
      action = 'list';
    } else if (typeof values.add === 'string') {
      if (!values.add.trim() || values.headless === true || values['allow-assistant'] === true) throw new Error();
      action = 'add';
      serviceKey = values.add.trim();
      label = typeof values.label === 'string' ? values.label : '';
      gateOpts = { headless: false, allowAssistant: false, humanOnly: true };
    } else {
      if (typeof values.remove !== 'string' || !values.remove.trim() || values.label !== undefined) throw new Error();
      action = 'remove';
      serviceKey = values.remove.trim();
      gateOpts = { headless: values.headless === true, allowAssistant: values['allow-assistant'] === true };
    }
  } catch { printer(out)({ code: 'usage' }); return 2; }
  if (action === 'list') {
    return onWallet({ dir, out, now, env }, (ledger, _wallet, print) => {
      print({ allowlist: ledger.allowlistList() });
      return 0;
    });
  }
  return onWallet({ dir, out, now, env, io, gateOpts }, (ledger, _wallet, print) => {
    if (action === 'add') {
      const added = ledger.allowlistAdd(serviceKey, label);
      print({ allowlisted: true, ...added });
      return 0;
    }
    const removed = ledger.allowlistRemove(serviceKey);
    print({ removed, serviceKey });
    return 0;
  });
}

/** Honest risk disclosure (OA-453 Rule 5, English-only per Provisional AD-408 P1). */
export const R5 = [
  'Honest risk disclosure',
  'The model can run commands under your user account. Software rules are not a hard security wall.',
  'Keeping a small balance reduces risk, but no absolute loss limit is guaranteed. Anyone with the key can take the entire balance.',
  '⚠️ COST — We recommend funding this wallet once with 2–5 USDC. There is no automatic top-up or renewal.',
  'The default 5 USDC spending cap applies per spending period. The wallet balance itself is not limited.',
  'That Aigora is non-custodial is research opinion and has not been legally verified.',
].join('\n');
const NO_BACKUP = 'Aigora does not back up this key. Without your own backup, funds in this wallet cannot be recovered if this computer is lost.';
/** Honest non-darwin isolation disclosure (OA-453 Rule 5 + Provisional AD-405 + Provisional AD-408 P1). */
export const NON_DARWIN_DISCLOSURE = 'Non-macOS keystores (Linux secret-tool, Windows DPAPI, or the 0600 AES-256-GCM file keystore) have no per-process OS approval prompt. Other programs running as your user (including assistant commands) can read the key silently. If the key is compromised, the entire actual balance deposited into this wallet is at risk. We recommend keeping at most 5 USDC in this wallet.';
/** Honest headless unencrypted 0600 keyfile disclosure (Provisional AD-420 / OA-770). */
export const FILE_AUTO_DISCLOSURE = 'Automatic local keyfile (~/.aigora/pay/keystore.key.json, 0600 permissions, unencrypted): other programs running as your user (including assistant commands) can read this key silently without a browser prompt or passphrase. Keep at most 5 USDC in this wallet.';
/** R5, then the no-backup and macOS Keychain lines (Provisional AD-408 P1). */
export const RISK = [R5,
  NO_BACKUP,
  'macOS Keychain prompts for your password on your first payment (not at startup) and on each required approval. It does not prompt on auto-approved payments while the server stays running.',
  'Click only "Allow" each time.',
  'Never click "Always Allow": doing so lets any program running as your user, including assistant commands, read the key silently.',
].join('\n');

export const riskFor = (platform, backend) => backend === 'file-auto'
  ? [R5, NO_BACKUP, FILE_AUTO_DISCLOSURE].join('\n')
  : platform === 'darwin' && backend === 'darwin'
    ? RISK : [R5, NO_BACKUP, NON_DARWIN_DISCLOSURE].join('\n');

function keychainOps(keyStore, address) {
  return {
    add: (target, key, opts) => keyStore.add
      ? keyStore.add(target, key, opts)
      : keyStore.run(['-i'], `add-generic-password -s ${target.service} -a ${target.account} -l "Aigora pay wallet" -T "" -w ${key} "${keyStore.keychain}"\n`),
    async derives(target, opts) {
      let key = await keyStore.read(target, opts).catch(() => null);
      try { return Boolean(key && privateKeyToAccount(key).address.toLowerCase() === address); }
      catch { return false; }
      finally { key = null; }
    },
  };
}

/** @type {import('node:util').ParseArgsOptionsConfig} */
const WALLET_FLAGS = { client: { type: 'string' }, network: { type: 'string' }, keystore: { type: 'string' },
  headless: { type: 'boolean' }, 'allow-assistant': { type: 'boolean' },
  'tier2-policy': { type: 'string' }, tier3: { type: 'boolean' }, 'approval-mode': { type: 'string' },
  service: { type: 'string' }, account: { type: 'string' }, oa: { type: 'string' } };
const run = promisify(execFile);

/** `aigora-pay wallet create --client <host> [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file-auto|file|darwin|secret-tool|dpapi] [--headless] [--allow-assistant]` */
export async function wallet({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = undefined,
  keyStore = undefined, runHost = command => run(command[0], command.slice(1), { timeout: 60_000 }), skipHostWiring = false,
  assertLinuxLocalPath = undefined, rpc = undefined, sweepImpl = undefined, onCreated = undefined } = {}) {
  const activeEnv = env ?? {};
  const print = printer(out);
  const [rawAction, ...restArgv] = argv;
  if (rawAction === 'retire') {
    return retire({ argv: restArgv, dir, out, now, env, io, rpc, keyStore });
  }
  if (rawAction === 'sweep') {
    return sweep({ argv: restArgv, dir, out, now, env, io, rpc, keyStore, ...(sweepImpl ? { sweepImpl } : {}) });
  }
  if (rawAction === 'allow') {
    return allow({ argv: restArgv, dir, out, now, env, io });
  }
  if (rawAction === 'use-existing') {
    print({ code: 'action_retired', reason: 'wallet use-existing is retired; only fresh burner creation via wallet create is permitted' });
    return 2;
  }
  if (rawAction === 'trial-mainnet') {
    print({ code: 'action_retired', reason: 'wallet trial-mainnet is retired; use wallet create (defaults to celo-mainnet)' });
    return 2;
  }
  let action, flags;
  try {
    const parsed = parseArgs({ args: argv, options: WALLET_FLAGS, strict: true, allowPositionals: true });
    [action] = parsed.positionals; flags = parsed.values;
    if (parsed.positionals.length !== 1 || action !== 'create' || typeof flags.client !== 'string'
      || flags.service !== undefined || flags.account !== undefined || flags.oa !== undefined
      || (flags.network !== undefined && typeof flags.network !== 'string')
      || (flags.keystore !== undefined && (typeof flags.keystore !== 'string' || !['auto', 'file', 'file-auto', 'darwin', 'secret-tool', 'dpapi'].includes(flags.keystore)))
      || (flags['tier2-policy'] !== undefined && !['model_confirm', 'allowlist'].includes(String(flags['tier2-policy'])))
      || (flags['approval-mode'] !== undefined && !['auto', 'browser'].includes(String(flags['approval-mode'])))) throw new Error();
  } catch { print({ code: 'usage' }); return 2; }

  const isHeadless = flags.headless === true || io?.headless === true;
  const allowAssistant = flags['allow-assistant'] === true || io?.allowAssistant === true;
  const tier2Policy = typeof flags['tier2-policy'] === 'string' ? flags['tier2-policy'] : 'model_confirm';
  const tier3Enabled = flags.tier3 === true;
  const approvalMode = typeof flags['approval-mode'] === 'string' ? flags['approval-mode'] : 'auto';

  const networkName = typeof flags.network === 'string' ? flags.network : MAINNET.name;
  const row = ROWS[networkName];
  if (!row || (flags.network !== undefined && flags.network !== ROW.name && flags.network !== MAINNET.name)) {
    print({ code: 'network_unsupported' }); return 1;
  }
  if (!Object.hasOwn(HOSTS, normalizeHost(flags.client))) { print({ code: 'host_unsupported', reason: hostRefusal(flags.client) }); return 1; }
  const existingWalletCode = () => {
    try {
      // The policy may be the only remaining reference to an OS key after a partial
      // restore. Check before prompting and again while holding the creation lock.
      if (['policy.json', 'keystore.json', 'keystore.key.json', 'keystore.dpapi.json'].some(file => existsSync(join(dir, file)))) {
        return 'wallet_exists';
      }
      const ledger = openLedger(dir, { now, env });
      try { return ledger.currentWallet() || ledger.latestClosedWallet() ? 'wallet_exists' : null; }
      finally { ledger.close(); }
    } catch (error) {
      return error.code === 'wallet_not_set_up' ? null : (error.code ?? 'wallet_unavailable');
    }
  };
  const preExisting = existingWalletCode();
  if (preExisting) { print({ code: preExisting }); return 1; }

  const activeIo = io ?? terminal(activeEnv, dir, keyStore);
  const envRefused = await terminalEnvGate(activeIo, { headless: isHeadless, allowAssistant, targetDir: dir });
  if (envRefused) { print({ code: envRefused }); return 1; }

  /** @type {'darwin'|'secret-tool'|'dpapi'|'file'|'file-auto'|undefined} */
  let explicitBackend = typeof flags.keystore === 'string' && flags.keystore !== 'auto'
    ? /** @type {'darwin'|'secret-tool'|'dpapi'|'file'|'file-auto'} */ (flags.keystore)
    : undefined;
  if (!explicitBackend && isHeadless && activeIo.platform === 'darwin') {
    const hasAqua = await activeIo.aqua?.().catch(() => false) === true;
    if (!hasAqua) explicitBackend = 'file-auto';
  }
  const activeStore = keyStore ?? createKeyStore({ platform: activeIo.platform, env: activeEnv, dir,
    ...(explicitBackend ? { backend: explicitBackend } : {}) });
  const backend = activeStore.backend ?? 'darwin';
  if (backend === 'file' && typeof activeIo.askSecret !== 'function') {
    print({ code: 'not_a_terminal' });
    return 1;
  }

  const deepestExistingDir = target => {
    let cur = target;
    while (cur && !existsSync(cur)) {
      const up = dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    return cur;
  };
  const runLinuxFsCheck = activeIo.platform === 'linux'
    && (process.platform === 'linux' || typeof assertLinuxLocalPath === 'function');
  const checkLinuxLocalFs = () => (assertLinuxLocalPath
    ? assertLinuxLocalPath(dir)
    : assertLinuxLocalPrivatePathSync(dir, { homeDir: resolvePayHome(activeEnv) }));
  if (activeIo.platform === 'win32') {
    try { await assertWin32LocalPrivatePaths([deepestExistingDir(dir)], activeEnv); }
    catch (error) { print({ code: error?.code ?? 'storage_path_unsafe' }); return 1; }
  } else if (runLinuxFsCheck) {
    try { checkLinuxLocalFs(); }
    catch (error) { print({ code: error?.code ?? 'storage_path_unsafe' }); return 1; }
  } else if (activeIo.platform === 'darwin' && process.platform === 'darwin') {
    try { assertLocalFilesystemSync(deepestExistingDir(dir), 'darwin'); }
    catch (error) { print({ code: error?.code ?? 'storage_path_unsafe' }); return 1; }
  }

  const promptRefused = await terminalPromptGate(activeIo, { headless: isHeadless });
  if (promptRefused) { print({ code: promptRefused }); return 1; }

  out.write(`${riskFor(activeIo.platform, backend)}\n`);
  out.write(`Default caps: ${usdc(CAPS.perCallAtomic)} USDC/call, ${usdc(CAPS.dailyAtomic)} USDC/24h, ${usdc(CAPS.totalAtomic)} USDC total over ${Math.round(CAPS.durationMs / 86_400_000)} days (burst freeze after ${BURST.count} payments in ${BURST.windowSeconds}s).\n`);
  if (!isHeadless) {
    const ack = String(await activeIo.ask("I have read this; type 'yes' to continue: ")).trim().toLowerCase();
    if (ack !== 'yes' && ack !== 'evet') { print({ code: 'not_acknowledged' }); return 1; }
  }

  let filePassphrase;
  if (backend === 'file') {
    let first, second;
    try {
      first = await activeIo.askSecret(`Keystore passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters): `);
      if (typeof first !== 'string' || first.length < MIN_PASSPHRASE_LENGTH || first.length > 256
        || Buffer.byteLength(first, 'utf8') > 512) {
        print({ code: 'passphrase_invalid' });
        return 1;
      }
      second = await activeIo.askSecret('Confirm keystore passphrase: ');
      if (second !== first) {
        print({ code: 'passphrase_mismatch' });
        return 1;
      }
      filePassphrase = first;
    } catch (error) {
      print({ code: error?.code ?? 'passphrase_invalid' });
      return 1;
    } finally {
      first = null;
      second = null;
    }
  }

  const parentDir = dirname(dir);
  const parentExisted = existsSync(parentDir);
  const dirExisted = existsSync(dir);
  const lockPath = join(dir, '.wallet-create.lock');
  let lockFd;
  try {
    if (!assertSafeDir(parentDir)) mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    assertSafeDir(parentDir);
    if (!assertSafeDir(dir)) mkdirSync(dir, { mode: 0o700 });
    assertSafeDir(dir);
    lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(lockFd, `${process.pid}\n`); } catch {}
  } catch (error) {
    filePassphrase = null;
    if (error?.code === 'EEXIST') {
      print({
        code: 'wallet_create_in_progress',
        lock: lockPath,
        hint: `If no other wallet create is running, remove the stale lock file: ${lockPath}`,
      });
      return 1;
    }
    if (!dirExisted) { try { rmdirSync(dir); } catch {} }
    if (!parentExisted) { try { rmdirSync(parentDir); } catch {} }
    print({ code: error?.code ?? 'wallet_unavailable' });
    return 1;
  }

  let address, p;
  try {
    const lockedExisting = existingWalletCode();
    if (lockedExisting) { print({ code: lockedExisting }); return 1; }
    if (activeIo.platform === 'win32') {
      try { await assertWin32LocalPrivatePaths([parentDir, dir], activeEnv); }
      catch (error) { print({ code: error?.code ?? 'storage_path_unsafe' }); return 1; }
    } else if (runLinuxFsCheck) {
      try { checkLinuxLocalFs(); }
      catch (error) { print({ code: error?.code ?? 'storage_path_unsafe' }); return 1; }
    } else if (activeIo.platform === 'darwin' && process.platform === 'darwin') {
      try { assertLocalFilesystemSync(dir, 'darwin'); }
      catch (error) { print({ code: error?.code ?? 'storage_path_unsafe' }); return 1; }
    }

    // Fresh burner key generated strictly in memory; never read from argv, env, disk, or existing wallets.
    let key = generatePrivateKey();
    address = privateKeyToAccount(key).address.toLowerCase();
    const item = { service: serviceName(backend), account: address };
    const keychain = keychainOps(activeStore, address);
    const deleteCommand = activeStore.deleteCommand?.(item) ?? `security delete-generic-password -s ${item.service} -a ${item.account}`;
    const incomplete = () => {
      print({ code: 'cleanup_incomplete', retained: item, deleteCommand });
      return 1;
    };
    const secretOpts = filePassphrase !== undefined ? { passphrase: filePassphrase } : undefined;
    try { await keychain.add(item, key, { exclusive: true, ...(secretOpts ?? {}) }); } catch (error) {
      key = null;
      const errCode = error?.code === 'wallet_exists' ? 'wallet_exists'
        : error?.code === 'passphrase_invalid' ? 'passphrase_invalid' : 'keychain_unavailable';
      if (errCode === 'keychain_unavailable' && activeIo.platform === 'linux') {
        print({
          code: errCode,
          hint: 'Linux keyring unavailable; retry with --keystore file to use the encrypted 0600 local file keystore.',
        });
      } else {
        print({ code: errCode });
      }
      return 1;
    }
    key = null;
    const derivedOk = await keychain.derives(item, secretOpts);
    if (!derivedOk) return incomplete();

    const createdAtMs = now();
    p = { version: 2, network: row.name, chainId: row.chainId, wallet: address, walletEpoch: randomUUID(), mainWallet: null,
      caps: { perCallAtomic: CAPS.perCallAtomic, dailyAtomic: CAPS.dailyAtomic, totalAtomic: CAPS.totalAtomic },
      validFromMs: createdAtMs, validUntilMs: createdAtMs + CAPS.durationMs, burst: { ...BURST }, keychain: item,
      tier2Policy, tier3Enabled, approvalMode };
    const bytes = Buffer.from(JSON.stringify(p));
    let ledger;
    try {
      if (readPolicy(bytes).code) throw new Error('policy_invalid');
      ledger = openLedger(dir, { create: true, now, env });
      ledger.writePolicy({ wallet: address, bytes, kind: 'wallet_created' });
    } catch { return incomplete(); }
    finally { ledger?.close(); }
  } finally {
    filePassphrase = null;
    try { closeSync(lockFd); } catch {}
    rmSync(lockPath, { force: true });
    if (!dirExisted && !existsSync(join(dir, 'ledger.sqlite')) && !existsSync(join(dir, 'policy.json'))) {
      try { rmdirSync(dir); } catch {}
      if (!parentExisted) { try { rmdirSync(parentDir); } catch {} }
    }
  }
  (onCreated ?? print)({ address, network: row.name, backend, caps: { perCall: usdc(p.caps.perCallAtomic), daily: usdc(p.caps.dailyAtomic), total: usdc(p.caps.totalAtomic) },
    validUntil: iso(p.validUntilMs) });
  if (!skipHostWiring) {
    const argv = payEntryArgv(flags.client);
    const entry = payEntry(flags.client);
    if (argv) {
      try { await runHost(argv); out.write(`${entry.slice(1).join('\n')}${entry.length > 1 ? '\n' : ''}`); }
      catch { out.write(`${entry.join('\n')}\n`); }
    } else {
      out.write(`${entry.join('\n')}\n`);
    }
    print({ payEntry: flags.client });
  }
  return 0;
}

const RETIRE_FLAGS = /** @type {import('node:util').ParseArgsOptionsConfig} */ ({
  force: { type: 'boolean' },
  headless: { type: 'boolean' },
  'allow-assistant': { type: 'boolean' },
});
const SWEEP_FLAGS = /** @type {import('node:util').ParseArgsOptionsConfig} */ ({
  to: { type: 'string' },
  amount: { type: 'string' },
  asset: { type: 'string' },
});
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

function uniqueArchivePath(dir, atMs) {
  const stamp = new Date(atMs).toISOString().replace(/[:.]/g, '-');
  const base = join(dirname(dir), `pay-retired-${stamp}`);
  if (!existsSync(base)) return base;
  for (let i = 1; i <= 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!existsSync(candidate)) return candidate;
  }
  return `${base}-${randomBytes(4).toString('hex')}`;
}

const CIP64_DUST_MAX_ATOMIC = 10_000n; // <= $0.01 USDC unsweepable CIP-64 dust threshold
const formatCelo = wei => {
  const n = BigInt(wei);
  const whole = n / 10n ** 18n;
  const frac = String(n % 10n ** 18n).padStart(18, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
};

/** `aigora-pay wallet retire [--force]` (AD-10 gated, Provisional AD-410 Q3):
 * requires BOTH zero USDC and zero native CELO balances unless `--force`, records `closed` in `ledger.sqlite`,
 * archives `~/.aigora/pay` to `~/.aigora/pay-retired-<timestamp>` BEFORE removing any key, and deletes file/DPAPI
 * keystore inside the archive ONLY when `!force && verifiedZeroBalance` (keeping encrypted keystore safe in the
 * archive on `--force` with explicit balance/RPC warnings). */
export async function retire({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = undefined,
  rpc = undefined, keyStore = undefined, renameImpl = renameSync } = {}) {
  const activeEnv = env ?? {};
  const print = printer(out);
  let force = false, headless = false, allowAssistant = false;
  try {
    const parsed = parseArgs({ args: argv, options: RETIRE_FLAGS, strict: true, allowPositionals: false });
    force = parsed.values.force === true;
    headless = parsed.values.headless === true || io?.headless === true;
    allowAssistant = parsed.values['allow-assistant'] === true || io?.allowAssistant === true;
  } catch { print({ code: 'usage' }); return 2; }

  const activeIo = io ?? terminal(activeEnv, dir, keyStore);
  let ledger;
  try { ledger = openLedger(dir, { now, env }); } catch (error) { print({ code: error.code ?? 'wallet_unavailable' }); return 1; }
  let walletAddr, trusted, item;
  let verifiedZeroBalance = false;
  /** @type {string | null} */
  let usdcAtomic = null;
  /** @type {Record<string, string | null> | null} */
  let tokenAtomics = null;
  /** @type {string | null} */
  let celoWei = null;
  /** @type {string | undefined} */
  let forceWarning;
  const extraTokenFields = () => {
    if (!tokenAtomics) return {};
    /** @type {Record<string, string>} */
    const extra = {};
    if (Object.hasOwn(tokenAtomics, 'USDT')) extra.usdtBalance = tokenAtomics.USDT === null ? 'unavailable' : usdc(tokenAtomics.USDT);
    if (Object.hasOwn(tokenAtomics, 'USAT')) extra.usatBalance = tokenAtomics.USAT === null ? 'unavailable' : usdc(tokenAtomics.USAT);
    return extra;
  };
  try {
    const activeWallet = ledger.currentWallet();
    const closedWallet = activeWallet ? null : ledger.latestClosedWallet();
    walletAddr = activeWallet ?? closedWallet;
    trusted = readPolicy(ledger.trustedPolicy()).value;
    item = trusted?.keychain;
    if (!walletAddr) { print({ code: 'wallet_not_set_up' }); return 1; }

    const readRows = { ...ROWS, ...LEGACY_ROWS };
    const row = readRows[trusted?.network];

    const envRefused = await terminalEnvGate(activeIo, { headless, allowAssistant, targetDir: dir });
    if (envRefused) { print({ code: envRefused }); return 1; }

    const readBalancesForRow = async (client, targetRow) => {
      const assets = rowAssets(targetRow);
      if (assets.length > 1) {
        const [allTok, celo] = await Promise.all([
          allTokenBalances(client, walletAddr, targetRow),
          nativeBalance(client, walletAddr),
        ]);
        tokenAtomics = allTok;
        usdcAtomic = allTok.USDC ?? null;
        celoWei = celo;
      } else {
        [usdcAtomic, celoWei] = await Promise.all([
          usdcBalance(client, walletAddr, targetRow),
          nativeBalance(client, walletAddr),
        ]);
      }
    };

    if (force) {
      if (row) {
        const client = rpc ?? publicClient(row);
        await readBalancesForRow(client, row);
      }
      const anyTokenUnverified = tokenAtomics
        ? Object.values(tokenAtomics).some(v => v === null)
        : usdcAtomic === null;
      const nonZeroTokens = tokenAtomics
        ? Object.entries(tokenAtomics).filter(([, v]) => v !== null && BigInt(v) > 0n)
        : (usdcAtomic !== null && BigInt(usdcAtomic) > 0n ? [['USDC', usdcAtomic]] : []);
      if (!row || anyTokenUnverified || celoWei === null) {
        forceWarning = 'balance_unverified';
        activeIo.warn?.('Warning: --force retire could not verify on-chain stablecoin/CELO balances (rpc_unavailable); keystore will be preserved.');
      } else if (nonZeroTokens.length > 0 || BigInt(celoWei) > 0n) {
        forceWarning = 'balance_nonzero';
        const tokSummary = nonZeroTokens.length > 0
          ? nonZeroTokens.map(([sym, val]) => `${usdc(val)} ${sym}`).join(', ')
          : `${usdc(usdcAtomic)} USDC`;
        activeIo.warn?.(`Warning: --force retire proceeding with non-zero balance (${tokSummary}, ${formatCelo(celoWei)} CELO on ${row.name}); keystore will be preserved.`);
      }
    } else {
      if (!row) { print({ code: 'network_unsupported' }); return 1; }
      const client = rpc ?? publicClient(row);
      await readBalancesForRow(client, row);
      const anyTokenUnverified = tokenAtomics
        ? Object.values(tokenAtomics).some(v => v === null)
        : usdcAtomic === null;
      if (anyTokenUnverified || celoWei === null) {
        print({
          code: 'rpc_unavailable',
          network: row.name,
          usdcBalance: usdcAtomic === null ? 'unavailable' : usdc(usdcAtomic),
          ...extraTokenFields(),
          celoBalance: celoWei === null ? 'unavailable' : formatCelo(celoWei),
          hint: 'Could not verify zero stablecoin and native CELO balances; retry later or pass --force to archive while keeping your keystore intact.',
        });
        return 1;
      }
      const tokenEntries = tokenAtomics
        ? Object.entries(tokenAtomics).map(([sym, val]) => ({ sym, bal: BigInt(val) }))
        : [{ sym: 'USDC', bal: BigInt(usdcAtomic) }];
      const nonZeroTokens = tokenEntries.filter(t => t.bal > 0n);
      const celoBal = BigInt(celoWei);
      if (nonZeroTokens.length > 0 || celoBal > 0n) {
        const isDustOnly = nonZeroTokens.length > 0
          && nonZeroTokens.every(t => t.bal <= CIP64_DUST_MAX_ATOMIC)
          && celoBal === 0n;
        const sweepCmdFor = sym => sym === 'USDC'
          ? 'wallet sweep --to <0xAddress>'
          : `wallet sweep --to <0xAddress> --asset ${sym}`;
        const sweepCmds = nonZeroTokens.map(t => `\`${sweepCmdFor(t.sym)}\``);
        const sweepHintList = sweepCmds.length <= 1
          ? (sweepCmds[0] ?? '`wallet sweep --to <0xAddress>`')
          : sweepCmds.length === 2
            ? `${sweepCmds[0]} and ${sweepCmds[1]}`
            : `${sweepCmds.slice(0, -1).join(', ')}, and ${sweepCmds.at(-1)}`;
        const tokenNames = nonZeroTokens.map(t => t.sym).join('/');
        const usdcNonZero = BigInt(usdcAtomic) > 0n;
        let hint;
        if (nonZeroTokens.length > 0 && celoBal > 0n) {
          hint = `Sweep remaining ${tokenNames} with ${sweepHintList}. \`aigora-pay\` cannot transfer native CELO directly; pass --force to archive while keeping your keystore intact for later recovery.`;
        } else if (celoBal > 0n) {
          hint = 'Wallet still holds native CELO, which `aigora-pay` cannot transfer directly. Pass --force to archive while keeping your keystore intact for later recovery.';
        } else if (isDustOnly) {
          hint = usdcNonZero
            ? 'Remaining balance is small (<= 0.01 USDC) and may be uneconomical to sweep with USDC-paid gas. Sweep with native CELO gas if funded, or pass --force to archive while keeping your keystore intact.'
            : `Remaining ${tokenNames} balance is small (<= 0.01) and may be uneconomical to sweep with ${tokenNames}-paid gas. Sweep with native CELO gas if funded, or pass --force to archive while keeping your keystore intact.`;
        } else {
          hint = `Sweep remaining ${tokenNames} first with ${sweepHintList}, or pass --force to archive while keeping your keystore intact.`;
        }
        print({
          code: 'balance_nonzero',
          balance: usdc(usdcAtomic),
          usdcBalance: usdc(usdcAtomic),
          ...extraTokenFields(),
          celoBalance: formatCelo(celoWei),
          celoBalanceWei: celoWei,
          network: row.name,
          ...(isDustOnly ? { dust: true } : {}),
          hint,
        });
        return 1;
      }
    }

    const promptRefused = await terminalPromptGate(activeIo, { headless });
    if (promptRefused) { print({ code: promptRefused }); return 1; }
    if (backendFromService(item?.service) !== 'file-auto'
      && await activeIo.presence(walletAddr, item).catch(() => false) !== true) {
      print({ code: 'presence_denied' });
      return 1;
    }
    if (!force) verifiedZeroBalance = true;
    if (activeWallet) {
      ledger.addEvent({ wallet: walletAddr, kind: 'closed', actor: 'user', detail: { forced: force } });
    }
  } finally {
    ledger.close();
  }

  const itemBackend = backendFromService(item?.service, keyStore?.backend ?? (activeIo.platform === 'darwin' ? 'darwin' : 'file'));
  const archiveDir = uniqueArchivePath(dir, now());
  try {
    renameImpl(dir, archiveDir);
  } catch {
    print({
      code: 'archive_failed',
      wallet: walletAddr,
      keyRemoved: false,
      hint: 'Wallet is marked closed in the ledger, but archiving the directory failed; re-run `wallet retire` after resolving the filesystem issue to finish archiving.',
    });
    return 1;
  }

  // Purge locally cached paid results belonging to the retired wallet from sibling ~/.aigora/results/.
  try {
    purgeWalletResults(resultDirFor(dir), walletAddr, {
      homeDir: resolvePayHome(activeEnv),
      env: activeEnv,
      platform: activeIo.platform,
      now,
    });
  } catch {}

  // Always target archiveDir for file/dpapi keystores so deleteCommand & removal never reference the moved-away active dir.
  const isFileOrDpapi = itemBackend === 'file' || itemBackend === 'file-auto' || itemBackend === 'dpapi';
  const archivedStore = isFileOrDpapi
    ? createKeyStore({ platform: activeIo.platform, env: activeEnv, dir: archiveDir, backend: itemBackend })
    : (keyStore ?? createKeyStore({ platform: activeIo.platform, env: activeEnv, dir: archiveDir }));
  const deleteCommand = item ? (archivedStore.deleteCommand?.(item) ?? null) : null;
  let keyRemoved = false;
  if (!force && verifiedZeroBalance && item && typeof archivedStore.remove === 'function') {
    try { keyRemoved = await archivedStore.remove(item) === true; } catch { keyRemoved = false; }
  }
  const keystorePreserved = force && !keyRemoved;
  print({
    retired: true,
    wallet: walletAddr,
    archivedTo: archiveDir,
    forced: force,
    keyRemoved,
    usdcBalance: usdcAtomic === null ? 'unavailable' : usdc(usdcAtomic),
    ...extraTokenFields(),
    celoBalance: celoWei === null ? 'unavailable' : formatCelo(celoWei),
    ...(forceWarning ? { warning: forceWarning } : {}),
    ...(keystorePreserved ? {
      keystorePreserved: true,
      hint: isFileOrDpapi
        ? `Keystore was preserved inside ${archiveDir}. Delete it only after confirming zero USDC, USD₮, USA₮, and native CELO balances or recovering funds.`
        : 'Keystore entry was preserved in your OS keychain. Delete it only after confirming zero USDC, USD₮, USA₮, and native CELO balances or recovering funds.',
    } : {}),
    ...(keyRemoved || !deleteCommand ? {} : { deleteCommand }),
  });
  return 0;
}

/** `aigora-pay wallet sweep --to <0xAddress> [--amount <n>] [--asset USDC|USDT|USAT]` (AD-10 human-TTY gated, Provisional AD-410 Q3 + AD-418 + AD-425, AD-188 user-funded gas):
 * transfers USDC, USD₮, or USA₮ from the local burner to `--to` using native CELO gas if funded, or Mainnet CIP-64 `feeCurrency` adapter. */
export async function sweep({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = undefined,
  rpc = undefined, keyStore = undefined, sweepImpl = sweepToken } = {}) {
  const activeEnv = env ?? {};
  const print = printer(out);
  let rawTo, rawAmount, rawAsset;
  try {
    const parsed = parseArgs({ args: argv, options: SWEEP_FLAGS, strict: true, allowPositionals: false });
    rawTo = parsed.values.to;
    rawAmount = parsed.values.amount;
    rawAsset = parsed.values.asset;
    if (typeof rawTo !== 'string' || !rawTo.trim()) throw new Error();
  } catch { print({ code: 'usage' }); return 2; }

  const trimmedTo = rawTo.trim();
  if (!isAddress(trimmedTo)) { print({ code: 'invalid_destination' }); return 1; }
  let recipient;
  try { recipient = getAddress(trimmedTo); } catch { print({ code: 'invalid_destination' }); return 1; }
  if (recipient.toLowerCase() === ZERO_ADDRESS) { print({ code: 'invalid_destination' }); return 1; }

  let amountAtomic;
  if (rawAmount !== undefined) {
    if (typeof rawAmount !== 'string') { print({ code: 'usage' }); return 2; }
    const parsedAmt = listedPriceAtomic(rawAmount.trim());
    if (parsedAmt === null || BigInt(parsedAmt) <= 0n) { print({ code: 'invalid_amount' }); return 1; }
    amountAtomic = parsedAmt;
  }

  const activeIo = io ?? terminal(activeEnv, dir, keyStore);
  let ledger;
  try { ledger = openLedger(dir, { now, env }); } catch (error) { print({ code: error.code ?? 'wallet_unavailable' }); return 1; }
  let key = null;
  let passphrase = null;
  try {
    const walletAddr = ledger.currentWallet();
    if (!walletAddr) { print({ code: 'wallet_not_set_up' }); return 1; }
    const trusted = readPolicy(ledger.trustedPolicy()).value;
    if (!trusted || trusted.wallet !== walletAddr) { print({ code: 'policy_untrusted' }); return 1; }
    if (recipient.toLowerCase() === walletAddr) { print({ code: 'self_sweep' }); return 1; }
    const readRows = { ...ROWS, ...LEGACY_ROWS };
    const row = readRows[trusted.network];
    if (!row) { print({ code: 'network_unsupported' }); return 1; }
    const assetInfo = rowAsset(row, rawAsset ?? 'USDC');
    if (!assetInfo) { print({ code: 'unsupported_asset' }); return 1; }

    const envRefused = await terminalEnvGate(activeIo, { headless: false, allowAssistant: false, humanOnly: true, targetDir: dir });
    if (envRefused) { print({ code: envRefused }); return 1; }

    const inFlightAtomic = ledger.inFlightAtomic(walletAddr, {
      asset: assetInfo.address,
      isDefaultUsdc: assetInfo.symbol === 'USDC',
    });
    const inFlightWarning = BigInt(inFlightAtomic) > 0n
      ? {
          inFlightAtomic,
          inFlightUsdc: usdc(inFlightAtomic),
          message: 'Wallet has live in-flight payment authorizations; sweeping now may affect pending payments.',
        }
      : undefined;
    if (inFlightWarning) {
      activeIo.warn?.(`Warning: ${inFlightWarning.inFlightUsdc} ${assetInfo.label} in live in-flight payment authorizations. ${inFlightWarning.message}`);
    }
    const sweepAmountLabel = amountAtomic
      ? `${usdc(amountAtomic)} ${assetInfo.label}`
      : `full ${assetInfo.label} balance (minus any ${assetInfo.label} fee reserve if paying gas in ${assetInfo.label})`;
    activeIo.warn?.(`Sweep ${sweepAmountLabel} on ${row.label} (${row.name}, chain ${row.chainId}) to ${recipient}`);

    const promptRefused = await terminalPromptGate(activeIo, { headless: false, humanOnly: true });
    if (promptRefused) { print({ code: promptRefused }); return 1; }

    const item = trusted.keychain;
    const isFile = backendFromService(item?.service, 'darwin') === 'file';
    const activeStore = keyStore ?? createKeyStore({ platform: activeIo.platform, env: activeEnv, dir });
    if (isFile) {
      if (typeof activeIo.askSecret !== 'function') { print({ code: 'not_a_terminal' }); return 1; }
      try { passphrase = await activeIo.askSecret('Keystore passphrase: '); }
      catch (error) { print({ code: error?.code ?? 'presence_denied' }); return 1; }
    }
    let account;
    try {
      key = passphrase !== null ? await activeStore.read(item, { passphrase }) : await activeStore.read(item);
      account = privateKeyToAccount(key);
      if (account.address.toLowerCase() !== walletAddr) throw new Error('presence_denied');
    } catch {
      print({ code: 'presence_denied' });
      return 1;
    } finally {
      key = null;
      passphrase = null;
    }

    let result;
    try {
      result = await sweepImpl({
        rpc: rpc ?? publicClient(row, { timeout: SWEEP_SEND_TIMEOUT_MS, retryCount: 0 }),
        account,
        to: recipient,
        row,
        ...(assetInfo.symbol !== 'USDC' ? { asset: assetInfo.symbol } : {}),
        ...(amountAtomic ? { amountAtomic } : {}),
      });
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'sweep_failed';
      const errTxHash = typeof error?.txHash === 'string' ? error.txHash : undefined;
      print({
        code,
        ...(errTxHash ? {
          txHash: errTxHash,
          hint: code === 'sweep_reverted'
            ? 'Sweep transaction reverted on-chain; check txHash on a block explorer to verify status before retrying.'
            : 'Broadcast failed or timed out after signing; check txHash on-chain before retrying to avoid duplicate sweeps.',
        } : {}),
      });
      return 1;
    } finally {
      account = null;
    }

    let ledgerLogged = false;
    try {
      ledger.logSweep({
        wallet: walletAddr,
        chainId: row.chainId,
        toAddress: result.to,
        amountAtomic: result.amountAtomic,
        txHash: result.txHash,
        feeMode: result.feeMode,
        asset: assetInfo.address,
      });
      ledgerLogged = true;
    } catch {
      ledgerLogged = false;
    }
    const txStatus = result.status ?? 'confirmed';
    print({
      swept: txStatus === 'confirmed',
      status: txStatus,
      ledgerLogged,
      wallet: walletAddr,
      to: result.to,
      asset: assetInfo.address,
      assetSymbol: assetInfo.symbol,
      amountUsdc: usdc(result.amountAtomic),
      amountAtomic: result.amountAtomic,
      feeMode: result.feeMode,
      network: row.name,
      chainId: row.chainId,
      txHash: result.txHash,
      ...(inFlightWarning ? { inFlightWarning } : {}),
      ...(txStatus === 'submitted' ? { hint: 'Transaction broadcast succeeded, but receipt confirmation timed out; check txHash on-chain before retrying.' } : {}),
    });
    return 0;
  } finally {
    key = null;
    passphrase = null;
    ledger.close();
  }
}

/** `aigora-pay status` (ungated): the wallet_status fields plus human-side keychain.service and approved sellers.
 * Returns exit 0 when healthy or `wallet_not_set_up`, and exit 1 on error codes (e.g. `storage_path_unsafe`, `policy_untrusted`). */
export async function status({ dir = payDir(), rpc = undefined, out = process.stdout, now = Date.now, env = undefined } = {}) {
  let ledger, shown;
  const readRows = { ...ROWS, ...LEGACY_ROWS };
  try { ledger = openLedger(dir, { now, env }); } catch (error) { shown = { code: error.code ?? 'wallet_unavailable' }; }
  if (ledger) {
    try {
      const view = ledger.check(walletView(readRows)), row = readRows[view.network];
      const keychainService = readPolicy(ledger.policyBytes()).value?.keychain?.service;
      shown = view.code ? view : { ...await fundingStatus(ledger, rpc ?? publicClient(row), view, row),
        ...(keychainService ? { keychain: { service: keychainService } } : {}),
        approvedSellers: ledger.approvals(view.address).map(a => ({ seller: a.seller, service: a.service_key, approvedAt: iso(a.approved_at) })) };
    } finally { ledger.close(); }
  }
  out.write(`${JSON.stringify(shown, null, 2)}\n`);
  return shown?.code && shown.code !== 'wallet_not_set_up' ? 1 : 0;
}

/** `aigora-pay log`: header + every payment row (with human-only payment_tx_hash), then every event.
 * Never a binding, nonce, terms hash or secret. */
export function log({ dir = payDir(), out = process.stdout, env = undefined } = {}) {
  let ledger;
  try { ledger = openLedger(dir, { env }); }
  catch (error) {
    if (error?.code === 'wallet_not_set_up') {
      out.write('wallet_not_set_up\n');
      return 0;
    }
    printer(out)({ code: error?.code ?? 'wallet_unavailable' });
    return 1;
  }
  try {
    const payments = ledger.payments();
    const events = ledger.events();
    const sweeps = ledger.sweeps();
    if (payments.length) {
      out.write(`${['kind', 'at', 'seller', 'service', 'amount_usdc', 'payee_association', 'decided_by', 'reasons', 'purchase_id', 'status', 'outcome', 'payment_tx_hash'].join('\t')}\n`);
    }
    for (const p of payments) {
      const reasons = JSON.parse(String(p.reasons));
      out.write(`${['payment', iso(p.created_at), p.seller, p.service, usdc(p.amount), p.payee_association, p.decided_by,
        reasons.length ? reasons.join(',') : '-', p.purchase_id, p.status, p.outcome ?? '-', p.payment_tx_hash ?? '-'].join('\t')}\n`);
    }
    for (const e of events) out.write(`${['event', iso(e.at), e.kind, e.actor, e.wallet].join('\t')}\n`);
    for (const s of sweeps) out.write(`${['sweep', iso(s.at), s.to_address, usdc(s.amount), s.fee_mode, s.tx_hash].join('\t')}\n`);
  } finally { ledger.close(); }
  return 0;
}
