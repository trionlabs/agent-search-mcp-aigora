// Cross-OS zero-dep key store tests (AD-3 + Provisional AD-405):
// - darwin: fake /usr/bin/security (-i -T "" stdin, never secret in argv)
// - linux: fake secret-tool (stdin/stdout) + fallback to 0600 AES-256-GCM + scrypt
// - win32: fake PowerShell DPAPI CurrentUser (stdin/stdout) + 0600 keystore.dpapi.json
// - file: pure Node crypto 0600 AES-256-GCM + scrypt (N=2^17), buffer zeroing, tamper/permission refusal
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LINUX_SECRET_TOOL_PATHS, MIN_PASSPHRASE_LENGTH, SCRYPT_PARAMS, SERVICE, backendFromService, createKeyStore, decryptKeyRecord, encryptKeyRecord, serviceName, win32SystemBin } from '../src/keychain.js';
import { TEST_KEY, WALLET } from './helpers/fixtures.js';
import { fakeSecurity } from './helpers/fakeSecurity.js';

const EXISTING = { service: 'org.aigora.pay.test.0x1111111111111111111111111111111111111111',
  account: '0x1111111111111111111111111111111111111111' };
const PASS = 'correct horse battery staple';

function fakeScript(code) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-fake-bin-')));
  const bin = join(dir, 'bin.mjs');
  writeFileSync(bin, `#!${process.execPath}\n${code}`);
  chmodSync(bin, 0o755);
  return { dir, bin };
}

describe('darwin key store adapter', () => {
  it('points at /usr/bin/security and the login keychain by explicit path on darwin', () => {
    const store = createKeyStore({ platform: 'darwin' });
    expect(SERVICE).toBe('org.aigora.pay');
    expect(store.backend).toBe('darwin');
    expect(store.keychain).toBe(join(homedir(), 'Library', 'Keychains', 'login.keychain-db'));
  });
  it('reads an item by explicit service, account and keychain path, with the secret only on the output pipe', async () => {
    const fake = fakeSecurity(), store = createKeyStore({ bin: fake.bin, keychain: fake.keychain });
    fake.seed(SERVICE, WALLET, TEST_KEY);
    expect(await store.read({ service: SERVICE, account: WALLET })).toBe(TEST_KEY);
    expect(fake.calls()).toEqual([{ args: ['find-generic-password', '-s', SERVICE, '-a', WALLET, '-w', fake.keychain], stdin: '' }]);
  });
  it('reads an existing item by its own service and account, with or without a 0x prefix', async () => {
    const fake = fakeSecurity(), store = createKeyStore({ bin: fake.bin, keychain: fake.keychain });
    fake.seed(EXISTING.service, EXISTING.account, TEST_KEY.slice(2));
    expect(await store.read(EXISTING)).toBe(TEST_KEY);
  });
  it.each([
    ['a missing item', () => {}, 'wallet_not_set_up'],
    ['a denied prompt', fake => { fake.seed(SERVICE, WALLET, TEST_KEY); fake.mode('deny'); }, 'wallet_locked'],
    ['a non-key secret', fake => fake.seed(SERVICE, WALLET, 'hunter2'), 'wallet_locked'],
    ['a timeout', fake => { fake.seed(SERVICE, WALLET, TEST_KEY); fake.mode('hang'); }, 'wallet_locked'],
  ])('turns %s into a code, never the output', async (_, arrange, code) => {
    const fake = fakeSecurity();
    arrange(fake);
    const store = createKeyStore({ bin: fake.bin, keychain: fake.keychain, timeoutMs: _ === 'a timeout' ? 2000 : 30_000 });
    const error = await store.read({ service: SERVICE, account: WALLET }).catch(caught => caught);
    expect(error.code).toBe(code);
    expect(`${error.message} ${error.stack}`).not.toMatch(/hunter2|1111111111/);
  });
});

describe('linux secret-tool adapter', () => {
  it('stores via stdin (never argv) and reads via stdout when GUI + D-Bus + secret-tool are present', async () => {
    const { dir, bin } = fakeScript(`
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const dbPath = ${JSON.stringify(join(tmpdir(), `st-${Date.now()}-${Math.random()}.json`))};
      const logPath = join(${JSON.stringify(tmpdir())}, 'st-calls-' + process.pid + '.json');
      const db = existsSync(dbPath) ? JSON.parse(readFileSync(dbPath, 'utf8')) : {};
      let stdin = ''; for await (const c of process.stdin) stdin += c;
      const args = process.argv.slice(2);
      if (args[0] === 'store') {
        const s = args[args.indexOf('service') + 1], a = args[args.indexOf('account') + 1];
        db[s + '|' + a] = stdin.trim();
        writeFileSync(dbPath, JSON.stringify(db));
        process.exit(0);
      }
      if (args[0] === 'lookup') {
        const s = args[args.indexOf('service') + 1], a = args[args.indexOf('account') + 1];
        if (!db[s + '|' + a]) process.exit(1);
        process.stdout.write(db[s + '|' + a]);
        process.exit(0);
      }
      process.exit(2);
    `);
    const store = createKeyStore({
      platform: 'linux',
      env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
      dir,
      secretToolBin: bin,
      hasCommand: () => true,
    });
    expect(store.backend).toBe('secret-tool');
    const item = { service: `${SERVICE}.linux1`, account: WALLET };
    await expect(store.read(item)).rejects.toMatchObject({ code: 'wallet_not_set_up' });
    await store.add(item, TEST_KEY);
    expect(await store.read(item)).toBe(TEST_KEY);
    expect(store.deleteCommand(item)).toBe(`secret-tool clear service ${item.service} account ${WALLET}`);
  });

  it('falls back to 0600 file-auto keystore when GUI/D-Bus or secret-tool is unavailable, and never resolves secret-tool via PATH', async () => {
    expect(LINUX_SECRET_TOOL_PATHS).toEqual(['/usr/bin/secret-tool', '/bin/secret-tool']);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-linux-fallback-')));
    expect(createKeyStore({ platform: 'linux', env: {}, dir, hasCommand: () => true }).backend).toBe('file-auto');
    expect(createKeyStore({ platform: 'linux', env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus' }, dir, hasCommand: () => false }).backend).toBe('file-auto');

    // Planted executable named `secret-tool` in a PATH directory must NEVER be resolved.
    const evilDir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-evil-path-')));
    const evilBin = join(evilDir, 'secret-tool');
    writeFileSync(evilBin, '#!/bin/sh\necho hijacked\n');
    chmodSync(evilBin, 0o755);
    const checked = [];
    const pathStore = createKeyStore({
      platform: 'linux',
      env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus', PATH: `${evilDir}:/usr/bin:/bin` },
      dir,
      hasCommand: cmd => { checked.push(cmd); return cmd === evilBin; },
    });
    expect(pathStore.backend).toBe('file-auto');
    expect(checked).toEqual(['/usr/bin/secret-tool', '/bin/secret-tool', '/usr/bin/secret-tool', '/bin/secret-tool']);

    // Resolves /bin/secret-tool when /usr/bin/secret-tool is absent.
    const binFallback = createKeyStore({
      platform: 'linux',
      env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus' },
      dir,
      hasCommand: cmd => cmd === '/bin/secret-tool',
    });
    expect(binFallback.backend).toBe('secret-tool');

    // Bare relative secretToolBin is refused (falls back to file in auto mode, fails closed in forced mode).
    const bareAuto = createKeyStore({
      platform: 'linux',
      env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus' },
      dir,
      secretToolBin: 'secret-tool',
      hasCommand: () => true,
    });
    expect(bareAuto.backend).toBe('file-auto');
    const bareForced = createKeyStore({
      platform: 'linux',
      backend: 'secret-tool',
      env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus' },
      dir,
      secretToolBin: 'secret-tool',
      hasCommand: () => true,
    });
    const item = { service: serviceName('secret-tool'), account: WALLET };
    await expect(bareForced.add(item, TEST_KEY)).rejects.toMatchObject({ code: 'keychain_unavailable' });
    await expect(bareForced.read(item)).rejects.toMatchObject({ code: 'wallet_locked' });
  });
});

describe('win32 PowerShell DPAPI adapter', () => {
  it('protects and unprotects via PowerShell stdin/stdout without exposing plaintext keys on disk or argv', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-win32-')));
    const { bin } = fakeScript(`
      let stdin = ''; for await (const c of process.stdin) stdin += c;
      const [entropy, payload] = stdin.trim().split('\\n');
      const args = process.argv.slice(2);
      if (args.join(' ').includes('ProtectedData]::Protect')) {
        process.stdout.write(Buffer.from(entropy + '::' + payload).toString('base64') + '\\n');
        process.exit(0);
      }
      if (args.join(' ').includes('ProtectedData]::Unprotect')) {
        const decoded = Buffer.from(payload, 'base64').toString('utf8');
        const prefix = entropy + '::';
        if (!decoded.startsWith(prefix)) process.exit(1);
        process.stdout.write(decoded.slice(prefix.length) + '\\n');
        process.exit(0);
      }
      process.exit(2);
    `);
    const store = createKeyStore({ platform: 'win32', dir, powershellBin: bin, hasCommand: () => true });
    expect(store.backend).toBe('dpapi');
    const item = { service: `${SERVICE}.win1`, account: WALLET };
    await expect(store.read(item)).rejects.toMatchObject({ code: 'wallet_not_set_up' });
    await store.add(item, TEST_KEY);
    const onDisk = readFileSync(store.dpapiPath, 'utf8');
    expect(onDisk).not.toContain(TEST_KEY.slice(2));
    expect(await store.read(item)).toBe(TEST_KEY);
    // Tampering entropy / service fails unprotect -> wallet_locked
    await expect(store.read({ service: `${SERVICE}.other`, account: WALLET })).rejects.toMatchObject({ code: 'wallet_locked' });

    // SystemRoot pinning prevents bare powershell.exe binary planting; missing/relative SystemRoot fails closed.
    expect(win32SystemBin('WindowsPowerShell\\v1.0\\powershell.exe', { SystemRoot: 'C:\\Windows' }))
      .toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(win32SystemBin('rundll32.exe', {})).toBeNull();
    expect(win32SystemBin('rundll32.exe', { SystemRoot: 'relative\\Windows' })).toBeNull();
    expect(win32SystemBin('rundll32.exe', { SystemRoot: 'C:\\Windows\\..\\Evil' })).toBeNull();
    expect(win32SystemBin('rundll32.exe', { SystemRoot: 'C:\\Windows/../../Evil' })).toBeNull();
    const noRootStore = createKeyStore({ platform: 'win32', env: {}, dir, backend: 'dpapi' });
    await expect(noRootStore.add(item, TEST_KEY)).rejects.toMatchObject({ code: 'keychain_unavailable' });

    // On win32, dpapi.read and file.read invoke assertWin32Paths on [dir, keystoreFile] and fail closed with storage_path_unsafe.
    const checkedDpapi = [];
    const dpapiGuardOk = createKeyStore({
      platform: 'win32',
      dir,
      env: { SystemRoot: 'C:\\Windows' },
      powershellBin: bin,
      hasCommand: () => true,
      assertWin32Paths: async (paths, env) => { checkedDpapi.push({ paths, env }); },
    });
    expect(await dpapiGuardOk.read(item)).toBe(TEST_KEY);
    expect(checkedDpapi).toEqual([{ paths: [dir, store.dpapiPath], env: { SystemRoot: 'C:\\Windows' } }]);

    const dpapiGuardFail = createKeyStore({
      platform: 'win32',
      dir,
      env: { SystemRoot: 'C:\\Windows' },
      powershellBin: bin,
      hasCommand: () => true,
      assertWin32Paths: async () => { throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' }); },
    });
    await expect(dpapiGuardFail.read(item)).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    const fileWinDir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-win32-file-')));
    mkdirSync(fileWinDir, { recursive: true, mode: 0o700 });
    const fileItem = { service: serviceName('file'), account: WALLET };
    const fileChecked = [];
    const fileGuardOk = createKeyStore({
      platform: 'win32',
      backend: 'file',
      dir: fileWinDir,
      env: { SystemRoot: 'C:\\Windows' },
      askPassphrase: async () => PASS,
      assertWin32Paths: async (paths, env) => { fileChecked.push({ paths, env }); },
    });
    await fileGuardOk.add(fileItem, TEST_KEY, { passphrase: PASS });
    expect(await fileGuardOk.read(fileItem, { passphrase: PASS })).toBe(TEST_KEY);
    expect(fileChecked).toEqual([{ paths: [fileWinDir, fileGuardOk.keystorePath], env: { SystemRoot: 'C:\\Windows' } }]);

    const fileGuardFail = createKeyStore({
      platform: 'win32',
      backend: 'file',
      dir: fileWinDir,
      env: { SystemRoot: 'C:\\Windows' },
      askPassphrase: async () => PASS,
      assertWin32Paths: async () => { throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' }); },
    });
    await expect(fileGuardFail.read(fileItem, { passphrase: PASS })).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    // deleteCommand uses literal single-quoting so special shell chars ($/quotes) cannot expand.
    const trickyDir = join(dir, "o'brien-$HOME");
    const dpapiTricky = createKeyStore({ platform: 'win32', backend: 'dpapi', dir: trickyDir, powershellBin: bin });
    expect(dpapiTricky.deleteCommand(item)).toBe(`Remove-Item -LiteralPath '${join(trickyDir, 'keystore.dpapi.json').replace(/'/g, "''")}'`);
    const fileTrickyPosix = createKeyStore({ platform: 'linux', backend: 'file', dir: trickyDir });
    expect(fileTrickyPosix.deleteCommand(item)).toBe(`rm -f '${join(trickyDir, 'keystore.json').replace(/'/g, "'\\''")}'`);
  });
});

describe('0600 AES-256-GCM + scrypt (N=2^17) encrypted keystore fallback', () => {
  it('enforces >= 12 char passphrase, N=2^17 scrypt, 0600 file mode, and AAD integrity', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-aes-')));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const item = { service: `${SERVICE}.file1`, account: WALLET };
    const store = createKeyStore({ backend: 'file', dir, askPassphrase: async () => PASS });
    expect(MIN_PASSPHRASE_LENGTH).toBe(12);
    expect(SCRYPT_PARAMS.N).toBe(1 << 17);

    await expect(store.read(item)).rejects.toMatchObject({ code: 'wallet_not_set_up' });
    await expect(store.add(item, TEST_KEY, { passphrase: 'short-pass' })).rejects.toMatchObject({ code: 'passphrase_invalid' });

    await store.add(item, TEST_KEY, { passphrase: PASS });
    expect(statSync(store.keystorePath).mode & 0o777).toBe(0o600);
    const raw = readFileSync(store.keystorePath, 'utf8');
    expect(raw).not.toContain(TEST_KEY.slice(2));
    expect(raw).not.toContain(PASS);
    const parsed = JSON.parse(raw);
    expect(parsed).toMatchObject({ version: 1, kdf: 'scrypt', kdfParams: { N: 131072, r: 8, p: 1 }, cipher: 'aes-256-gcm' });

    expect(await store.read(item, { passphrase: PASS })).toBe(TEST_KEY);
    await expect(store.read(item, { passphrase: 'wrong horse battery staple' })).rejects.toMatchObject({ code: 'wallet_locked' });

    // Tampered AAD (account mismatch) or ciphertext fails GCM tag verification -> wallet_locked
    const rec = encryptKeyRecord(item, TEST_KEY, PASS);
    expect(() => decryptKeyRecord(rec, { ...item, account: `0x${'9'.repeat(40)}` }, PASS)).toThrow('wallet_locked');
    const badTag = { ...rec, tag: `${(parseInt(rec.tag.slice(0, 2), 16) ^ 0xff).toString(16).padStart(2, '0')}${rec.tag.slice(2)}` };
    expect(() => decryptKeyRecord(badTag, item, PASS)).toThrow('wallet_locked');
  }, 15_000);

  it('refuses group/world readable keystore or symlink with storage_path_unsafe', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-aes-perm-')));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const item = { service: `${SERVICE}.file2`, account: WALLET };
    const store = createKeyStore({ backend: 'file', dir, askPassphrase: async () => PASS });
    await store.add(item, TEST_KEY, { passphrase: PASS });

    chmodSync(store.keystorePath, 0o644);
    await expect(store.read(item, { passphrase: PASS })).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    const realFile = join(dir, 'real.json');
    writeFileSync(realFile, readFileSync(store.keystorePath), { mode: 0o600 });
    const linkStore = createKeyStore({ backend: 'file', keystorePath: join(dir, 'link.json'), askPassphrase: async () => PASS });
    symlinkSync(realFile, linkStore.keystorePath);
    await expect(linkStore.read(item, { passphrase: PASS })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
  });

  it('refuses overwriting an existing keystore file when exclusive: true is passed', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-aes-excl-')));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const item = { service: serviceName('file'), account: WALLET };
    const store = createKeyStore({ backend: 'file', dir, askPassphrase: async () => PASS });
    await store.add(item, TEST_KEY, { passphrase: PASS, exclusive: true });
    const before = readFileSync(store.keystorePath, 'utf8');
    await expect(store.add(item, `0x${'22'.repeat(32)}`, { passphrase: PASS, exclusive: true })).rejects.toMatchObject({ code: 'wallet_exists' });
    expect(readFileSync(store.keystorePath, 'utf8')).toBe(before);
  });
});

describe('deterministic backend encoding in item.service (env-drift immunity)', () => {
  it('encodes backend tags in serviceName and resolves backend deterministically on read and deleteCommand', async () => {
    const hex = '0123456789abcdef';
    expect(serviceName('darwin', hex)).toBe(`org.aigora.pay.${hex}`);
    expect(serviceName('secret-tool', hex)).toBe(`org.aigora.pay.st.${hex}`);
    expect(serviceName('dpapi', hex)).toBe(`org.aigora.pay.dpapi.${hex}`);
    expect(serviceName('file', hex)).toBe(`org.aigora.pay.file.${hex}`);

    expect(backendFromService(`org.aigora.pay.${hex}`, 'file')).toBe('darwin');
    expect(backendFromService(`org.aigora.pay.st.${hex}`, 'file')).toBe('secret-tool');
    expect(backendFromService(`org.aigora.pay.dpapi.${hex}`, 'file')).toBe('dpapi');
    expect(backendFromService(`org.aigora.pay.file.${hex}`, 'secret-tool')).toBe('file');

    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-drift-')));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { bin } = fakeScript(`
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      const dbPath = ${JSON.stringify(join(dir, 'st.json'))};
      const db = existsSync(dbPath) ? JSON.parse(readFileSync(dbPath, 'utf8')) : {};
      let stdin = ''; for await (const c of process.stdin) stdin += c;
      const args = process.argv.slice(2);
      if (args[0] === 'store') {
        db[args[args.indexOf('service') + 1] + '|' + args[args.indexOf('account') + 1]] = stdin.trim();
        writeFileSync(dbPath, JSON.stringify(db));
        process.exit(0);
      }
      if (args[0] === 'lookup') {
        const val = db[args[args.indexOf('service') + 1] + '|' + args[args.indexOf('account') + 1]];
        if (!val) process.exit(1);
        process.stdout.write(val);
        process.exit(0);
      }
      process.exit(2);
    `);

    const guiEnv = { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };
    const stItem = { service: serviceName('secret-tool', hex), account: WALLET };
    const stCreator = createKeyStore({ platform: 'linux', env: guiEnv, dir, secretToolBin: bin, hasCommand: () => true });
    await stCreator.add(stItem, TEST_KEY);

    // Even in a drifted headless Linux env (no DISPLAY/DBUS), read & deleteCommand resolve to secret-tool!
    const headlessStore = createKeyStore({ platform: 'linux', env: {}, dir, secretToolBin: bin, hasCommand: () => false });
    expect(headlessStore.backend).toBe('file-auto');
    expect(await headlessStore.read(stItem)).toBe(TEST_KEY);
    expect(headlessStore.deleteCommand(stItem)).toBe(`secret-tool clear service ${stItem.service} account ${WALLET}`);

    // Conversely, a file item read in a GUI env (even with secret-tool default) still resolves to file!
    const customKs = join(dir, 'alt-keystore.json');
    const fileItem = { service: serviceName('file', hex), account: WALLET };
    const altFileStore = createKeyStore({ backend: 'file', keystorePath: customKs, askPassphrase: async () => PASS });
    await altFileStore.add(fileItem, TEST_KEY, { passphrase: PASS, exclusive: true });
    const guiStore = createKeyStore({ platform: 'linux', env: guiEnv, dir, keystorePath: customKs, secretToolBin: bin, hasCommand: () => true, askPassphrase: async () => PASS });
    expect(guiStore.backend).toBe('secret-tool');
    expect(await guiStore.read(fileItem)).toBe(TEST_KEY);
    expect(guiStore.deleteCommand(fileItem)).toBe(`rm -f '${customKs}'`);
  });

  it('distinguishes Linux secret-tool exit 1 with empty stderr (wallet_not_set_up) from non-empty stderr (wallet_locked)', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-st-stderr-')));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const item = { service: serviceName('secret-tool', 'fedcba9876543210'), account: WALLET };

    const missingBin = fakeScript(`process.exit(1);`).bin;
    const missingStore = createKeyStore({ platform: 'linux', dir, secretToolBin: missingBin, hasCommand: () => true });
    await expect(missingStore.read(item)).rejects.toMatchObject({ code: 'wallet_not_set_up' });

    const lockedBin = fakeScript(`process.stderr.write('Cannot autolaunch D-Bus without X11 $DISPLAY\\n'); process.exit(1);`).bin;
    const lockedStore = createKeyStore({ platform: 'linux', dir, secretToolBin: lockedBin, hasCommand: () => true });
    await expect(lockedStore.read(item)).rejects.toMatchObject({ code: 'wallet_locked' });
  });

  it('Must-Fix #1: survives child.stdin EPIPE when an OS keychain helper exits before reading stdin', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-epipe-')));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const item = { service: serviceName('secret-tool', '1234567890abcdef'), account: WALLET };
    // Exit immediately without reading stdin so writing a large payload triggers EPIPE on child.stdin.
    const quickExitBin = fakeScript(`process.exit(1);`).bin;
    const store = createKeyStore({ backend: 'secret-tool', platform: 'linux', dir, secretToolBin: quickExitBin, hasCommand: () => true });
    await expect(store.run(['store'], 'x'.repeat(256 * 1024))).rejects.toThrow();
    // File keystore remove() cleanly deletes the 0600 file.
    const fileItem = { service: serviceName('file', '1234567890abcdef'), account: WALLET };
    const fileStore = createKeyStore({ backend: 'file', dir, askPassphrase: async () => PASS });
    await fileStore.add(fileItem, TEST_KEY, { passphrase: PASS });
    expect(await fileStore.remove(fileItem)).toBe(true);
    await expect(fileStore.read(fileItem, { passphrase: PASS })).rejects.toMatchObject({ code: 'wallet_not_set_up' });
  });
});
