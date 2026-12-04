// Human CLI (spine AD-2, AD-10 + Provisional AD-405): status, log and freeze are ungated; unfreeze and
// caps pass the AD-10 gate. Wallet create makes a fresh <= 5 USDC burner key in memory (mainWallet: null);
// wallet use-existing and trial-mainnet are retired.
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, openSync, rmSync, rmdirSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { assertWin32LocalPrivatePaths } from '@aigora/sdk/direct/node';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { LEGACY_ROWS, MAINNET, ROW, ROWS, publicClient, usdcBalance } from './chain.js';
import { BURST, CAPS, MARKERS, PLATFORMS } from './config.js';
import { MIN_PASSPHRASE_LENGTH, assertSafeDir, createKeyStore, serviceName } from './keychain.js';
import { openLedger, payDir } from './ledger.js';
import { nextPolicy, readPolicy, usdc, walletView, withBalance } from './policy.js';

const iso = ms => new Date(ms).toISOString();
const shell = value => /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
const BIN = fileURLToPath(new URL('../bin/aigora-pay.js', import.meta.url));

/** Pinned pay entries per host (AD-12): each host's own `mcp add`, run by the human after the wallet
 * exists. Nothing writes a permission or approval rule, and nothing ever suggests a main wallet. */
const HOSTS = {
  'claude-code': { argv: bin => ['claude', 'mcp', 'add', '--transport', 'stdio', '--scope', 'user', 'aigora-pay', '--', 'node', '--disable-sigusr1', bin, 'serve'],
    note: [] },
  codex: { argv: bin => ['codex', 'mcp', 'add', 'aigora-pay', '--', 'node', '--disable-sigusr1', bin, 'serve'],
    note: ['Add these lines to ~/.codex/config.toml yourself:', '[mcp_servers.aigora-pay]', 'tool_timeout_sec = 330'] },
};
const hostRefusal = client => `host_unsupported: ${String(client)} is not supported; use claude-code or codex`;
/** The pinned host command as argv, for running it without a shell. */
export function payEntryArgv(client, bin = BIN) {
  if (!Object.hasOwn(HOSTS, client)) throw Object.assign(new Error(hostRefusal(client)), { code: 'host_unsupported' });
  return HOSTS[client].argv(bin);
}
/** The same entry as lines to print for the human. */
export const payEntry = (client, bin = BIN) => [payEntryArgv(client, bin).map(shell).join(' '), ...HOSTS[client].note];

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

/** Masked TTY passphrase entry; never echoes characters, decodes streaming UTF-8, skips ANSI CSI escape sequences, and refuses non-raw streams. */
function askSecret(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
      reject(Object.assign(new Error('not_a_terminal'), { code: 'not_a_terminal' }));
      return;
    }
    process.stderr.write(question);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const decoder = new StringDecoder('utf8');
    const chars = [];
    let escState = 0; // 0 = normal, 1 = saw ESC, 2 = inside CSI sequence
    const finish = (err, value = '') => {
      process.stdin.off('data', onData);
      try { process.stdin.setRawMode(wasRaw); } catch {}
      process.stdin.pause();
      process.stderr.write('\n');
      chars.fill('');
      if (err) reject(err); else resolve(value);
    };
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
    process.stdin.on('data', onData);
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
  prompt: code => ask(`Devam etmek için ${code} yaz: `),
  ask,
  askSecret,
  presence: async (wallet, item) => {
    const active = store ?? createKeyStore({ env, dir, askPassphrase: () => askSecret('Keystore parolası: ') });
    return privateKeyToAccount(await active.read(item)).address.toLowerCase() === wallet;
  },
});

const printer = out => value => out.write(`${JSON.stringify(value)}\n`);
/** Run `work(ledger, wallet)` on the current wallet, after the gate when `io` is given. */
async function onWallet({ dir, out, now, env = undefined, io, before = () => null }, work) {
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
export function unfreeze({ dir = payDir(), out = process.stdout, now = Date.now, env = {}, io = terminal(env, dir) } = {}) {
  return onWallet({ dir, out, now, env, io }, (ledger, wallet, print) => { print({ frozen: false, changed: ledger.setFrozen(wallet, false) }); return 0; });
}

const CAPS_FLAGS = { 'per-call': { type: 'string' }, daily: { type: 'string' }, total: { type: 'string' }, days: { type: 'string' },
  'burst-count': { type: 'string' }, 'burst-window': { type: 'string' }, renew: { type: 'boolean' } };
const count = value => value === undefined ? undefined : /^\d{1,9}$/.test(value) ? Number(value) : NaN;
/** `aigora-pay caps [--per-call U] [--daily U] [--total U] [--days N] [--burst-count N] [--burst-window S] [--renew]`
 * (gated). Builds on the ledger's trusted copy, so it also restores trust after a hand edit. */
export async function caps({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = {}, io = terminal(env, dir) } = {}) {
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

/** OA-453 rule 5, byte-equal to the approved text. */
export const R5 = 'Dürüst risk kurulumda söylenir. Model kullanıcının hesabıyla komut çalıştırabildiği için yazılım kuralları tam bir duvar değildir; küçük bakiye riski azaltır, ama mutlak bir kayıp sınırı garanti edilmez. ⚠️ ÜCRET — tek seferlik önerilen yükleme 2–5 USDC, tavan 5 USDC; otomatik yenileme yok; mevcut harcama yetkisi 0 USDC. Aigora\'nın emanetçi sayılmaması araştırmanın görüşüdür; hukuken doğrulanmadı.';
const NO_BACKUP = 'Aigora anahtarı yedeklemez. Senin ayrı bir yedeğin yoksa, bilgisayar kaybolursa cüzdandaki paraya erişilemez.';
/** Honest non-darwin isolation disclosure (OA-453 Rule 5 + Provisional AD-405). */
export const NON_DARWIN_DISCLOSURE = 'macOS dışı anahtar depolarında (Linux secret-tool, Windows DPAPI veya 0600 AES-256-GCM dosya deposu) süreç bazlı işletim sistemi onay penceresi yoktur: aynı kullanıcıdaki diğer programlar (asistanın komutları dahil) anahtarı sessizce okuyabilir; anahtar ele geçirilirse cüzdana yatırılan gerçek bakiyenin tamamı risk altındadır (önerilen tavan <= 5 USDC).';
/** R5, then the no-backup and keychain lines the owner approved with the Q4 defaults (2026-10-29). */
export const RISK = [R5,
  NO_BACKUP,
  'Keychain şifreni ödeme programı açılırken ve her zorunlu onayda sorar. Onay gerektirmeyen ödemelerde sormaz, çünkü program açık kaldığı sürece anahtarı bellekte tutar.',
  'Her seferinde yalnız "İzin Ver"e bas.',
  '"Her Zaman İzin Ver"e asla basma: o zaman bu kullanıcıdaki her program, asistanın komutları dahil, anahtarı sessizce okuyabilir.',
].join('\n');

export const riskFor = (platform, backend) => platform === 'darwin' && backend === 'darwin'
  ? RISK : [R5, NO_BACKUP, NON_DARWIN_DISCLOSURE].join('\n');

function keychainOps(keyStore, address) {
  return {
    add: (target, key, opts) => keyStore.add
      ? keyStore.add(target, key, opts)
      : keyStore.run(['-i'], `add-generic-password -s ${target.service} -a ${target.account} -l "Aigora pay wallet" -T "" -w ${key} "${keyStore.keychain}"\n`),
    async derives(target, opts) {
      const key = await keyStore.read(target, opts).catch(() => null);
      try { return key && privateKeyToAccount(key).address.toLowerCase() === address ? key : null; } catch { return null; }
    },
  };
}

const WALLET_FLAGS = { client: { type: 'string' }, network: { type: 'string' }, keystore: { type: 'string' },
  service: { type: 'string' }, account: { type: 'string' }, oa: { type: 'string' } };
const run = promisify(execFile);

/** `aigora-pay wallet create --client <host> [--network celo-sepolia-rc|celo-mainnet] [--keystore auto|file]`
 * (gated, Story 2.1 + Provisional AD-405). Generates a fresh <= 5 USDC burner key in memory via
 * generatePrivateKey() and stores it in the active cross-OS keystore with mainWallet: null.
 * `wallet use-existing` and `wallet trial-mainnet` are retired (hard-rejected with exit code 2). */
export async function wallet({ argv = [], dir = payDir(), out = process.stdout, now = Date.now, env = {}, io = undefined,
  keyStore = undefined, runHost = command => run(command[0], command.slice(1), { timeout: 60_000 }), skipHostWiring = false } = {}) {
  const print = printer(out);
  const [rawAction] = argv;
  if (rawAction === 'use-existing') {
    print({ code: 'action_retired', reason: 'wallet use-existing is retired; only fresh burner creation via wallet create is permitted' });
    return 2;
  }
  if (rawAction === 'trial-mainnet') {
    print({ code: 'action_retired', reason: 'wallet trial-mainnet is retired; use wallet create --network celo-mainnet' });
    return 2;
  }
  let action, flags;
  try {
    const parsed = parseArgs({ args: argv, options: WALLET_FLAGS, strict: true, allowPositionals: true });
    [action] = parsed.positionals; flags = parsed.values;
    if (parsed.positionals.length !== 1 || action !== 'create' || typeof flags.client !== 'string'
      || flags.service !== undefined || flags.account !== undefined || flags.oa !== undefined
      || (flags.keystore !== undefined && !['auto', 'file'].includes(flags.keystore))) throw new Error();
  } catch { print({ code: 'usage' }); return 2; }

  const row = ROWS[flags.network ?? ROW.name];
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

  const activeIo = io ?? terminal(env, dir, keyStore);
  const envRefused = await terminalEnvGate(activeIo);
  if (envRefused) { print({ code: envRefused }); return 1; }

  const activeStore = keyStore ?? createKeyStore({ platform: activeIo.platform, env, dir,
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
  if (activeIo.platform === 'win32') {
    try { await assertWin32LocalPrivatePaths([deepestExistingDir(dir)], env); }
    catch (error) { print({ code: error?.code ?? 'storage_path_unsafe' }); return 1; }
  }

  const promptRefused = await terminalPromptGate(activeIo);
  if (promptRefused) { print({ code: promptRefused }); return 1; }

  out.write(`${riskFor(activeIo.platform, backend)}\n`);
  if (String(await activeIo.ask("Okudum; devam etmek için 'evet' yaz: ")).trim() !== 'evet') { print({ code: 'not_acknowledged' }); return 1; }

  let filePassphrase;
  if (backend === 'file') {
    let first, second;
    try {
      first = await activeIo.askSecret(`Keystore parolası (en az ${MIN_PASSPHRASE_LENGTH} karakter): `);
      if (typeof first !== 'string' || first.length < MIN_PASSPHRASE_LENGTH || first.length > 256
        || Buffer.byteLength(first, 'utf8') > 512) {
        print({ code: 'passphrase_invalid' });
        return 1;
      }
      second = await activeIo.askSecret('Keystore parolasını tekrar gir: ');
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
      try { await assertWin32LocalPrivatePaths([parentDir, dir], env); }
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
      print({ code: errCode });
      return 1;
    }
    key = null;
    const derived = await keychain.derives(item, secretOpts);
    if (!derived) return incomplete();

    p = { version: 1, network: row.name, chainId: row.chainId, wallet: address, walletEpoch: randomUUID(), mainWallet: null,
      caps: { perCallAtomic: CAPS.perCallAtomic, dailyAtomic: CAPS.dailyAtomic, totalAtomic: CAPS.totalAtomic },
      validFromMs: now(), validUntilMs: now() + CAPS.durationMs, burst: { ...BURST }, keychain: item };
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
    const entry = payEntry(flags.client);
    try { await runHost(payEntryArgv(flags.client)); out.write(`${entry.slice(1).join('\n')}${entry.length > 1 ? '\n' : ''}`); }
    catch { out.write(`${entry.join('\n')}\n`); }
    print({ payEntry: flags.client });
  }
  return 0;
}

/** `aigora-pay status` (ungated): the wallet_status fields plus the approved sellers, which stay human-side.
 * ponytail: raw JSON until ARAYÜZ-1 approves the status copy. */
export async function status({ dir = payDir(), rpc = undefined, out = process.stdout, now = Date.now, env = undefined } = {}) {
  let ledger, shown;
  const readRows = { ...ROWS, ...LEGACY_ROWS };
  try { ledger = openLedger(dir, { now, env }); } catch (error) { shown = { code: error.code ?? 'wallet_unavailable' }; }
  if (ledger) {
    try {
      const view = ledger.check(walletView(readRows)), row = readRows[view.network];
      shown = view.code ? view : { ...withBalance(view, await usdcBalance(rpc ?? publicClient(row), view.address, row)),
        approvedSellers: ledger.approvals(view.address).map(a => ({ seller: a.seller, service: a.service_key, approvedAt: iso(a.approved_at) })) };
    } finally { ledger.close(); }
  }
  out.write(`${JSON.stringify(shown, null, 2)}\n`);
  return 0;
}

/** `aigora-pay log`: every payment row, then every event. Never a binding, nonce, hash or secret.
 * ponytail: raw tab-separated fields until ARAYÜZ-1 approves the log copy. */
export function log({ dir = payDir(), out = process.stdout, env = undefined } = {}) {
  let ledger;
  try { ledger = openLedger(dir, { env }); }
  catch (error) {
    if (error.code !== 'wallet_not_set_up') throw error;
    out.write('wallet_not_set_up\n');
    return 0;
  }
  try {
    for (const p of ledger.payments()) {
      const reasons = JSON.parse(p.reasons);
      out.write(`${['payment', iso(p.created_at), p.seller, p.service, usdc(p.amount), p.payee_association, p.decided_by,
        reasons.length ? reasons.join(',') : '-', p.purchase_id, p.status, p.outcome ?? '-'].join('\t')}\n`);
    }
    for (const e of ledger.events()) out.write(`${['event', iso(e.at), e.kind, e.actor, e.wallet].join('\t')}\n`);
  } finally { ledger.close(); }
  return 0;
}
