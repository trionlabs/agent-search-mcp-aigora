// Human CLI (spine AD-2, AD-10 + Provisional AD-405): status, log and freeze are ungated; unfreeze and
// caps pass the AD-10 gate. Wallet create makes a fresh <= 5 USDC burner key in memory (mainWallet: null);
// wallet use-existing and trial-mainnet are retired.
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, openSync, renameSync, rmSync, rmdirSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { assertLinuxLocalPrivatePathSync, assertLocalFilesystemSync, assertWin32LocalPrivatePaths } from '@aigora/sdk/direct/node/fs';
import { getAddress, isAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LEGACY_ROWS, MAINNET, ROW, ROWS, SWEEP_SEND_TIMEOUT_MS, nativeBalance, publicClient, sweepUsdc, usdcBalance } from './chain.js';
import { BURST, CAPS, MARKERS, PLATFORMS } from './config.js';
import { MIN_PASSPHRASE_LENGTH, assertSafeDir, backendFromService, createKeyStore, serviceName } from './keychain.js';
import { openLedger, payDir, resolvePayHome } from './ledger.js';
import { listedPriceAtomic, nextPolicy, readPolicy, usdc, walletView, withBalance } from './policy.js';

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
  openclaw: { argv: null,
    note: bin => [
      'Add this server entry under mcp.servers in ~/.openclaw/openclaw.json yourself:',
      JSON.stringify({ 'aigora-pay': { command: 'node', args: ['--disable-sigusr1', bin, 'serve'] } }, null, 2),
    ] },
};
const hostRefusal = client => `host_unsupported: ${String(client)} is not supported; use claude-code, codex, or openclaw (cursor and claude-desktop are read/intent-only)`;
/** The pinned host command as argv, for running it without a shell (null when host uses config-file setup). */
export function payEntryArgv(client, bin = BIN) {
  if (!Object.hasOwn(HOSTS, client)) throw Object.assign(new Error(hostRefusal(client)), { code: 'host_unsupported' });
  return HOSTS[client].argv ? HOSTS[client].argv(bin) : null;
}
/** The same entry as lines to print for the human. */
export function payEntry(client, bin = BIN) {
  const argv = payEntryArgv(client, bin);
  const notes = HOSTS[client].note(bin);
  return argv ? [argv.map(shell).join(' '), ...notes] : [...notes];
}

const isSandboxEnv = env => ['docker', 'podman', 'container', 'lxc'].includes(String(env.container ?? '').toLowerCase())
  || Boolean(env.SANDBOX);

/** AD-10 human-presence gate: null when it passes, else the refusal code. A barrier with R5's stated
 * limit, not a wall: a same-user shell can fake a TTY or unset markers, and non-darwin stores do not prompt per read. */
export async function gate(io, wallet, item) {
  const refused = await terminalGate(io);
  if (refused) return refused;
  if (await io.presence(wallet, item).catch(() => false) !== true) return 'presence_denied';
  return null;
}
/** Pre-prompt terminal, GUI, sandbox and marker environment checks (OA-453 Rule 2). */
async function terminalEnvGate(io) {
  if (!PLATFORMS.includes(io.platform)) return 'platform_unsupported';
  if (io.env.SSH_CONNECTION || io.env.SSH_TTY) return 'ssh_session';
  if (!io.stdinTTY || !io.stdoutTTY) return 'not_a_terminal';
  if (MARKERS.some(name => Object.hasOwn(io.env, name))) return 'agent_shell';
  if (isSandboxEnv(io.env) || await io.isSandbox?.().catch(() => false) === true) return 'sandbox_environment';
  if (io.platform === 'darwin') {
    if (await io.aqua().catch(() => false) !== true) return 'no_gui_session';
  } else if (io.aqua && await io.aqua().catch(() => false) !== true) {
    return 'no_gui_session';
  }
  return null;
}
/** Random-code confirmation prompt; separated so unsupported-keystore checks fail before typing a code. */
async function terminalPromptGate(io) {
  const code = randomBytes(5).toString('hex');
  if (String(await io.prompt(code)).trim() !== code) return 'code_mismatch';
  return null;
}
/** The gate up to the typed code. Wallet create uses key read-back as the OS/keystore presence step. */
async function terminalGate(io) {
  const envRefused = await terminalEnvGate(io);
  if (envRefused) return envRefused;
  return terminalPromptGate(io);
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
const terminal = (env, dir = payDir(), store) => ({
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
 * @param {{ dir: string, out: any, now: () => number, env?: Record<string, string | undefined>, io?: any, before?: (wallet: string) => string | null }} opts
 * @param {(ledger: any, wallet: string, print: (value: any) => void) => number} work */
async function onWallet({ dir, out, now, env = undefined, io = undefined, before = _wallet => null }, work) {
  const print = printer(out);
  let ledger;
  try { ledger = openLedger(dir, { now, env }); } catch (error) { print({ code: error.code ?? 'wallet_unavailable' }); return 1; }
  try {
    const wallet = ledger.currentWallet(), item = readPolicy(ledger.trustedPolicy()).value?.keychain;
    const refused = !wallet ? 'wallet_not_set_up' : before(wallet) ?? (io ? await gate(io, wallet, item) : null);
    if (refused) { print({ code: refused }); return 1; }
    return work(ledger, wallet, print);
  } finally { ledger.close(); }
}
/** `aigora-pay freeze` (ungated): a user freeze; every payment stops and no ask opens. */
export function freeze({ dir = payDir(), out = process.stdout, now = Date.now, env = undefined } = {}) {
  return onWallet({ dir, out, now, env }, (ledger, wallet, print) => { print({ frozen: true, changed: ledger.setFrozen(wallet, true) }); return 0; });
}
/** `aigora-pay unfreeze` (gated): the only way to lift a user or burst freeze. */
export function unfreeze({ dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = terminal(env ?? {}, dir) } = {}) {
  return onWallet({ dir, out, now, env, io }, (ledger, wallet, print) => { print({ frozen: false, changed: ledger.setFrozen(wallet, false) }); return 0; });
}

/** @type {import('node:util').ParseArgsOptionsConfig} */
const CAPS_FLAGS = { 'per-call': { type: 'string' }, daily: { type: 'string' }, total: { type: 'string' }, days: { type: 'string' },
  'burst-count': { type: 'string' }, 'burst-window': { type: 'string' }, renew: { type: 'boolean' } };
const count = value => value === undefined ? undefined : /^\d{1,9}$/.test(value) ? Number(value) : NaN;
/** `aigora-pay caps [--per-call U] [--daily U] [--total U] [--days N] [--burst-count N] [--burst-window S] [--renew]`
 * (gated). Builds on the ledger's trusted copy, so it also restores trust after a hand edit. */
export async function caps({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = terminal(env ?? {}, dir) } = {}) {
  let changes;
  try {
    const { values } = parseArgs({ args: argv, options: CAPS_FLAGS, strict: true, allowPositionals: false });
    changes = { perCall: values['per-call'], daily: values.daily, total: values.total, days: count(values.days),
      burstCount: count(values['burst-count']), burstWindowSeconds: count(values['burst-window']), renew: values.renew === true };
  } catch { printer(out)({ code: 'usage' }); return 2; }
  return onWallet({ dir, out, now, env, io }, (ledger, wallet, print) => {
    const base = readPolicy(ledger.trustedPolicy()).value;
    if (!base || base.wallet !== wallet) { print({ code: 'policy_untrusted' }); return 1; }
    let bytes;
    try { bytes = nextPolicy(base, changes, now()); } catch (error) { print({ code: error.code ?? 'caps_refused' }); return 1; }
    ledger.writePolicy({ wallet, bytes });
    const p = readPolicy(bytes).value;
    print({ caps: { perCall: usdc(p.caps.perCallAtomic), daily: usdc(p.caps.dailyAtomic), total: usdc(p.caps.totalAtomic) },
      burst: p.burst, validFrom: iso(p.validFromMs), validUntil: iso(p.validUntilMs) });
    return 0;
  });
}

/** Honest risk disclosure (OA-453 Rule 5, English-only per Provisional AD-408 P1). */
export const R5 = 'Honest risk disclosure: because the model can run commands under your user account, software rules are not a hard security wall; a small burner balance reduces risk, but no absolute loss limit is guaranteed. ⚠️ COST — one-time recommended funding is 2–5 USDC (5 USDC cap); no automatic top-up or renewal; current spending allowance is 0 USDC. That Aigora is non-custodial is research opinion and has not been legally verified.';
const NO_BACKUP = 'Aigora does not back up this key. Without your own backup, funds in this wallet cannot be recovered if this computer is lost.';
/** Honest non-darwin isolation disclosure (OA-453 Rule 5 + Provisional AD-405 + Provisional AD-408 P1). */
export const NON_DARWIN_DISCLOSURE = 'Non-macOS keystores (Linux secret-tool, Windows DPAPI, or the 0600 AES-256-GCM file keystore) have no per-process OS approval prompt: other programs running as your user (including assistant commands) can read the key silently. If the key is compromised, the entire actual balance deposited into this wallet is at risk (recommended cap <= 5 USDC).';
/** R5, then the no-backup and macOS Keychain lines (Provisional AD-408 P1). */
export const RISK = [R5,
  NO_BACKUP,
  'macOS Keychain prompts for your password on your first payment (not at startup) and on each required approval. It does not prompt on auto-approved payments while the server stays running.',
  'Click only "Allow" each time.',
  'Never click "Always Allow": doing so lets any program running as your user, including assistant commands, read the key silently.',
].join('\n');

export const riskFor = (platform, backend) => platform === 'darwin' && backend === 'darwin'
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
  service: { type: 'string' }, account: { type: 'string' }, oa: { type: 'string' } };
const run = promisify(execFile);

/** `aigora-pay wallet create --client <host> [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file]`
 * (gated, Story 2.1 + Provisional AD-405 / AD-408). Defaults to Celo Mainnet (`celo-mainnet`, chain 42220);
 * pass `--network celo-sepolia-rc` for explicit testnet usage. Generates a fresh <= 5 USDC burner key in memory
 * via generatePrivateKey() and stores it in the active cross-OS keystore with mainWallet: null.
 * `wallet use-existing` and `wallet trial-mainnet` are retired (hard-rejected with exit code 2). */
export async function wallet({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = undefined,
  keyStore = undefined, runHost = command => run(command[0], command.slice(1), { timeout: 60_000 }), skipHostWiring = false,
  assertLinuxLocalPath = undefined, rpc = undefined, sweepImpl = undefined } = {}) {
  const activeEnv = env ?? {};
  const print = printer(out);
  const [rawAction, ...restArgv] = argv;
  if (rawAction === 'retire') {
    return retire({ argv: restArgv, dir, out, now, env, io, rpc, keyStore });
  }
  if (rawAction === 'sweep') {
    return sweep({ argv: restArgv, dir, out, now, env, io, rpc, keyStore, ...(sweepImpl ? { sweepImpl } : {}) });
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
      || (flags.keystore !== undefined && (typeof flags.keystore !== 'string' || !['auto', 'file'].includes(flags.keystore)))) throw new Error();
  } catch { print({ code: 'usage' }); return 2; }

  const networkName = typeof flags.network === 'string' ? flags.network : MAINNET.name;
  const row = ROWS[networkName];
  if (!row || (flags.network !== undefined && flags.network !== ROW.name && flags.network !== MAINNET.name)) {
    print({ code: 'network_unsupported' }); return 1;
  }
  if (!Object.hasOwn(HOSTS, flags.client)) { print({ code: 'host_unsupported', reason: hostRefusal(flags.client) }); return 1; }
  const existingWalletCode = () => {
    try {
      const ledger = openLedger(dir, { now, env });
      const current = ledger.currentWallet();
      ledger.close();
      return current ? 'wallet_exists' : null;
    } catch (error) {
      return error.code === 'wallet_not_set_up' ? null : (error.code ?? 'wallet_unavailable');
    }
  };
  const preExisting = existingWalletCode();
  if (preExisting) { print({ code: preExisting }); return 1; }

  const activeIo = io ?? terminal(activeEnv, dir, keyStore);
  const envRefused = await terminalEnvGate(activeIo);
  if (envRefused) { print({ code: envRefused }); return 1; }

  const activeStore = keyStore ?? createKeyStore({ platform: activeIo.platform, env: activeEnv, dir,
    ...(flags.keystore === 'file' ? { backend: 'file' } : {}) });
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

  const promptRefused = await terminalPromptGate(activeIo);
  if (promptRefused) { print({ code: promptRefused }); return 1; }

  out.write(`${riskFor(activeIo.platform, backend)}\n`);
  out.write(`Default caps: ${usdc(CAPS.perCallAtomic)} USDC/call, ${usdc(CAPS.dailyAtomic)} USDC/24h, ${usdc(CAPS.totalAtomic)} USDC total over ${Math.round(CAPS.durationMs / 86_400_000)} days (burst freeze after ${BURST.count} payments in ${BURST.windowSeconds}s).\n`);
  const ack = String(await activeIo.ask("I have read this; type 'yes' to continue: ")).trim().toLowerCase();
  if (ack !== 'yes' && ack !== 'evet') { print({ code: 'not_acknowledged' }); return 1; }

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
    if (existsSync(join(dir, 'keystore.json')) || existsSync(join(dir, 'keystore.dpapi.json'))) {
      print({ code: 'wallet_exists' });
      return 1;
    }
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
    p = { version: 1, network: row.name, chainId: row.chainId, wallet: address, walletEpoch: randomUUID(), mainWallet: null,
      caps: { perCallAtomic: CAPS.perCallAtomic, dailyAtomic: CAPS.dailyAtomic, totalAtomic: CAPS.totalAtomic },
      validFromMs: createdAtMs, validUntilMs: createdAtMs + CAPS.durationMs, burst: { ...BURST }, keychain: item };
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
  print({ address, network: row.name, backend, caps: { perCall: usdc(p.caps.perCallAtomic), daily: usdc(p.caps.dailyAtomic), total: usdc(p.caps.totalAtomic) },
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

const RETIRE_FLAGS = /** @type {import('node:util').ParseArgsOptionsConfig} */ ({ force: { type: 'boolean' } });
const SWEEP_FLAGS = /** @type {import('node:util').ParseArgsOptionsConfig} */ ({ to: { type: 'string' }, amount: { type: 'string' } });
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
  let force = false;
  try {
    const parsed = parseArgs({ args: argv, options: RETIRE_FLAGS, strict: true, allowPositionals: false });
    force = parsed.values.force === true;
  } catch { print({ code: 'usage' }); return 2; }

  const activeIo = io ?? terminal(activeEnv, dir, keyStore);
  let ledger;
  try { ledger = openLedger(dir, { now, env }); } catch (error) { print({ code: error.code ?? 'wallet_unavailable' }); return 1; }
  let walletAddr, trusted, item;
  let verifiedZeroBalance = false;
  /** @type {string | null} */
  let usdcAtomic = null;
  /** @type {string | null} */
  let celoWei = null;
  /** @type {string | undefined} */
  let forceWarning;
  try {
    const activeWallet = ledger.currentWallet();
    const closedWallet = activeWallet ? null : ledger.latestClosedWallet();
    walletAddr = activeWallet ?? closedWallet;
    trusted = readPolicy(ledger.trustedPolicy()).value;
    item = trusted?.keychain;
    if (!walletAddr) { print({ code: 'wallet_not_set_up' }); return 1; }

    const readRows = { ...ROWS, ...LEGACY_ROWS };
    const row = readRows[trusted?.network];

    const envRefused = await terminalEnvGate(activeIo);
    if (envRefused) { print({ code: envRefused }); return 1; }

    if (force) {
      if (row) {
        const client = rpc ?? publicClient(row);
        [usdcAtomic, celoWei] = await Promise.all([
          usdcBalance(client, walletAddr, row),
          nativeBalance(client, walletAddr),
        ]);
      }
      if (!row || usdcAtomic === null || celoWei === null) {
        forceWarning = 'balance_unverified';
        activeIo.warn?.('Warning: --force retire could not verify on-chain USDC/CELO balances (rpc_unavailable); keystore will be preserved.');
      } else if (BigInt(usdcAtomic) > 0n || BigInt(celoWei) > 0n) {
        forceWarning = 'balance_nonzero';
        activeIo.warn?.(`Warning: --force retire proceeding with non-zero balance (${usdc(usdcAtomic)} USDC, ${formatCelo(celoWei)} CELO on ${row.name}); keystore will be preserved.`);
      }
    } else {
      if (!row) { print({ code: 'network_unsupported' }); return 1; }
      const client = rpc ?? publicClient(row);
      [usdcAtomic, celoWei] = await Promise.all([
        usdcBalance(client, walletAddr, row),
        nativeBalance(client, walletAddr),
      ]);
      if (usdcAtomic === null || celoWei === null) {
        print({
          code: 'rpc_unavailable',
          network: row.name,
          usdcBalance: usdcAtomic === null ? 'unavailable' : usdc(usdcAtomic),
          celoBalance: celoWei === null ? 'unavailable' : formatCelo(celoWei),
          hint: 'Could not verify zero USDC and native CELO balances; retry later or pass --force to archive while keeping your keystore intact.',
        });
        return 1;
      }
      const usdcBal = BigInt(usdcAtomic);
      const celoBal = BigInt(celoWei);
      if (usdcBal > 0n || celoBal > 0n) {
        const isUsdcDustOnly = usdcBal > 0n && usdcBal <= CIP64_DUST_MAX_ATOMIC && celoBal === 0n;
        let hint;
        if (usdcBal > 0n && celoBal > 0n) {
          hint = 'Sweep remaining USDC with `wallet sweep --to <0xAddress>`. `aigora-pay` cannot transfer native CELO directly; pass --force to archive while keeping your keystore intact for later recovery.';
        } else if (celoBal > 0n) {
          hint = 'Wallet still holds native CELO, which `aigora-pay` cannot transfer directly. Pass --force to archive while keeping your keystore intact for later recovery.';
        } else if (isUsdcDustOnly) {
          hint = 'Remaining balance is small (<= 0.01 USDC) and may be uneconomical to sweep with USDC-paid gas. Sweep with native CELO gas if funded, or pass --force to archive while keeping your keystore intact.';
        } else {
          hint = 'Sweep remaining USDC first with `wallet sweep --to <0xAddress>`, or pass --force to archive while keeping your keystore intact.';
        }
        print({
          code: 'balance_nonzero',
          balance: usdc(usdcAtomic),
          usdcBalance: usdc(usdcAtomic),
          celoBalance: formatCelo(celoWei),
          celoBalanceWei: celoWei,
          network: row.name,
          ...(isUsdcDustOnly ? { dust: true } : {}),
          hint,
        });
        return 1;
      }
    }

    const promptRefused = await terminalPromptGate(activeIo);
    if (promptRefused) { print({ code: promptRefused }); return 1; }
    if (await activeIo.presence(walletAddr, item).catch(() => false) !== true) {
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

  // Always target archiveDir for file/dpapi keystores so deleteCommand & removal never reference the moved-away active dir.
  const isFileOrDpapi = itemBackend === 'file' || itemBackend === 'dpapi';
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
    celoBalance: celoWei === null ? 'unavailable' : formatCelo(celoWei),
    ...(forceWarning ? { warning: forceWarning } : {}),
    ...(keystorePreserved ? {
      keystorePreserved: true,
      hint: isFileOrDpapi
        ? `Keystore was preserved inside ${archiveDir}. Delete it only after confirming zero USDC and native CELO balances or recovering funds.`
        : 'Keystore entry was preserved in your OS keychain. Delete it only after confirming zero USDC and native CELO balances or recovering funds.',
    } : {}),
    ...(keyRemoved || !deleteCommand ? {} : { deleteCommand }),
  });
  return 0;
}

/** `aigora-pay wallet sweep --to <0xAddress> [--amount <usdc>]` (AD-10 gated, Provisional AD-410 Q3, AD-188 user-funded gas):
 * transfers USDC from the local burner to `--to` using native CELO gas if funded, or Mainnet CIP-64 USDC `feeCurrency` adapter. */
export async function sweep({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = undefined, io = undefined,
  rpc = undefined, keyStore = undefined, sweepImpl = sweepUsdc } = {}) {
  const activeEnv = env ?? {};
  const print = printer(out);
  let rawTo, rawAmount;
  try {
    const parsed = parseArgs({ args: argv, options: SWEEP_FLAGS, strict: true, allowPositionals: false });
    rawTo = parsed.values.to;
    rawAmount = parsed.values.amount;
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

    const envRefused = await terminalEnvGate(activeIo);
    if (envRefused) { print({ code: envRefused }); return 1; }

    const inFlightAtomic = ledger.inFlightAtomic(walletAddr);
    const inFlightWarning = BigInt(inFlightAtomic) > 0n
      ? {
          inFlightAtomic,
          inFlightUsdc: usdc(inFlightAtomic),
          message: 'Wallet has live in-flight payment authorizations; sweeping now may affect pending payments.',
        }
      : undefined;
    if (inFlightWarning) {
      activeIo.warn?.(`Warning: ${inFlightWarning.inFlightUsdc} USDC in live in-flight payment authorizations. ${inFlightWarning.message}`);
    }
    const sweepAmountLabel = amountAtomic
      ? `${usdc(amountAtomic)} USDC`
      : 'full USDC balance (minus any USDC fee reserve if paying gas in USDC)';
    activeIo.warn?.(`Sweep ${sweepAmountLabel} on ${row.label} (${row.name}, chain ${row.chainId}) to ${recipient}`);

    const promptRefused = await terminalPromptGate(activeIo);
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
      shown = view.code ? view : { ...withBalance(view, await usdcBalance(rpc ?? publicClient(row), view.address, row)),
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
