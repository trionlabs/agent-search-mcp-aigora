// Cross-OS zero-dep key store adapters (spine AD-3 + Provisional AD-405).
// - darwin: /usr/bin/security with -T "" (per-read OS prompt isolation).
// - linux: secret-tool (libsecret) via stdin/stdout, or 0600 AES-256-GCM + scrypt (N=2^17) keystore fallback.
// - win32: PowerShell DPAPI (CurrentUser ProtectedData) via stdin/stdout, or 0600 AES-256-GCM + scrypt fallback.
// Note: Non-darwin stores lack per-process OS read prompts (same-user processes can read silently); the
// <= 5 USDC burner balance is the true worst-case bound (OA-453 Rule 5).
// Sibling packages/sdk/src/directNodeStore.js enforces private local filesystems on darwin, linux, and win32.
import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { assertWin32LocalPrivatePaths, win32SystemBin } from '@aigora/sdk/direct/node/fs';

export { win32SystemBin };

export const SERVICE = 'org.aigora.pay';
export const LINUX_SECRET_TOOL_PATHS = Object.freeze(['/usr/bin/secret-tool', '/bin/secret-tool']);
const BACKEND_TAG = { 'secret-tool': 'st', dpapi: 'dpapi', file: 'file', 'file-auto': 'fa' };
export function serviceName(backend = 'darwin', id = randomBytes(8).toString('hex')) {
  const tag = BACKEND_TAG[backend];
  return tag ? `${SERVICE}.${tag}.${id}` : `${SERVICE}.${id}`;
}
export function backendFromService(service, fallback) {
  if (typeof service === 'string') {
    if (service.startsWith(`${SERVICE}.st.`)) return 'secret-tool';
    if (service.startsWith(`${SERVICE}.dpapi.`)) return 'dpapi';
    if (service.startsWith(`${SERVICE}.file.`)) return 'file';
    if (service.startsWith(`${SERVICE}.fa.`)) return 'file-auto';
    if (service === SERVICE || /^org\.aigora\.pay\.[0-9a-f]{16}$/.test(service)) return 'darwin';
  }
  return fallback;
}
export const MIN_PASSPHRASE_LENGTH = 12;
export const SCRYPT_PARAMS = Object.freeze({ N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });

const KEY_HEX = /^0x[0-9a-fA-F]{64}$/;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const normalizeKey = raw => {
  const key = String(raw ?? '').trim().replace(/^(0x)?/, '0x');
  if (!KEY_HEX.test(key)) fail('wallet_locked');
  return key;
};
const zero = (...buffers) => { for (const b of buffers) if (Buffer.isBuffer(b)) b.fill(0); };

const psQuote = value => `'${String(value).replace(/'/g, "''")}'`;
const shQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;

const exec = (bin, args, input = '', timeoutMs = 60_000) => new Promise((resolve, reject) => {
  const child = execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: 'utf8', windowsHide: true },
    (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: typeof stderr === 'string' ? stderr : '' }));
      else resolve(stdout);
    });
  child.stdin?.on?.('error', () => {});
  child.stdin?.end(input);
});

/** @param {string} cmd @param {string} [platform] */
function isSafeAbsoluteBin(cmd, platform = process.platform) {
  if (typeof cmd !== 'string' || !cmd || /[\0\r\n]/.test(cmd)) return false;
  return platform === 'win32' ? /^[A-Za-z]:\\/.test(cmd) : isAbsolute(cmd);
}

function defaultHasCommand(cmd, _env = {}, platform = process.platform) {
  if (!isSafeAbsoluteBin(cmd, platform)) return false;
  try {
    if (platform !== 'win32' && !statSync(cmd).isFile()) return false;
    accessSync(cmd, constants.X_OK);
    return true;
  } catch { return false; }
}

/** @param {{ secretToolBin?: string, env?: Record<string, string | undefined>, hasCommand?: Function, platform?: string, requireExecutable?: boolean }} [opts] */
function resolveLinuxSecretToolBin({ secretToolBin = undefined, env = {}, hasCommand = defaultHasCommand, platform = process.platform, requireExecutable = true } = {}) {
  if (secretToolBin !== undefined) {
    if (!isSafeAbsoluteBin(secretToolBin, platform)) return null;
    if (requireExecutable && !hasCommand(secretToolBin, env, platform)) return null;
    return secretToolBin;
  }
  for (const candidate of LINUX_SECRET_TOOL_PATHS) {
    if (hasCommand(candidate, env, platform)) return candidate;
  }
  return null;
}

export function assertSafeDir(dir) {
  let info;
  try { info = lstatSync(dir); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (info.isSymbolicLink() || !info.isDirectory()) fail('storage_path_unsafe');
  if (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700)) fail('storage_path_unsafe');
  return true;
}

function assertSafeFile(filePath, expectedMode = 0o600) {
  let info;
  try { info = lstatSync(filePath); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) fail('storage_path_unsafe');
  if (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o777) !== expectedMode)) fail('storage_path_unsafe');
  return true;
}

function writeAtomicPrivate(filePath, content, { exclusive = false } = {}) {
  const dir = dirname(filePath);
  if (!assertSafeDir(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeDir(dir);
  if (existsSync(filePath)) {
    if (exclusive) fail('wallet_exists');
    assertSafeFile(filePath, 0o600);
  }
  const temp = `${filePath}.tmp.${randomBytes(6).toString('hex')}`;
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeSync(fd, content, 0, 'utf8'); }
  catch (error) { rmSync(temp, { force: true }); throw error; }
  finally { closeSync(fd); }
  if (exclusive) {
    try {
      linkSync(temp, filePath);
      rmSync(temp, { force: true });
      return;
    } catch (error) {
      rmSync(temp, { force: true });
      if (error?.code === 'EEXIST') fail('wallet_exists');
      fail('keychain_unavailable');
    }
  }
  try { renameSync(temp, filePath); }
  catch (error) { rmSync(temp, { force: true }); throw error; }
}

const aadFor = item => Buffer.from(`aigora-keystore-v1:${item.service}:${item.account}`, 'utf8');

/** Encrypt a 0x private key with AES-256-GCM + scrypt (N=2^17). Zeros sensitive buffers in finally. */
export function encryptKeyRecord(item, key, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH || passphrase.length > 256
    || Buffer.byteLength(passphrase, 'utf8') > 512) fail('passphrase_invalid');
  const validKey = normalizeKey(key);
  const salt = randomBytes(32), iv = randomBytes(12);
  let passBuf, derivedKey, keyBuf;
  try {
    passBuf = Buffer.from(passphrase, 'utf8');
    derivedKey = scryptSync(passBuf, salt, 32, SCRYPT_PARAMS);
    keyBuf = Buffer.from(validKey, 'utf8');
    const cipher = createCipheriv('aes-256-gcm', derivedKey, iv);
    cipher.setAAD(aadFor(item));
    const ciphertext = Buffer.concat([cipher.update(keyBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: 1, kdf: 'scrypt', kdfParams: { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p },
      cipher: 'aes-256-gcm', service: item.service, account: item.account,
      salt: salt.toString('hex'), iv: iv.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex'),
    };
  } finally { zero(passBuf, derivedKey, keyBuf); }
}

/** Decrypt an AES-256-GCM + scrypt record. Rejects wrong passphrase or tampered AAD/tag with wallet_locked. */
export function decryptKeyRecord(record, item, passphrase) {
  if (!record || record.version !== 1 || record.kdf !== 'scrypt' || record.cipher !== 'aes-256-gcm'
    || record.service !== item.service || String(record.account).toLowerCase() !== String(item.account).toLowerCase()
    || record.kdfParams?.N !== SCRYPT_PARAMS.N || record.kdfParams?.r !== SCRYPT_PARAMS.r || record.kdfParams?.p !== SCRYPT_PARAMS.p) {
    fail('wallet_locked');
  }
  if (typeof passphrase !== 'string' || !passphrase.length) fail('wallet_locked');
  let passBuf, derivedKey, plainBuf;
  try {
    passBuf = Buffer.from(passphrase, 'utf8');
    const salt = Buffer.from(record.salt, 'hex'), iv = Buffer.from(record.iv, 'hex');
    const tag = Buffer.from(record.tag, 'hex'), ciphertext = Buffer.from(record.ciphertext, 'hex');
    if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16 || !ciphertext.length) fail('wallet_locked');
    derivedKey = scryptSync(passBuf, salt, 32, SCRYPT_PARAMS);
    const decipher = createDecipheriv('aes-256-gcm', derivedKey, iv);
    decipher.setAAD(aadFor(item));
    decipher.setAuthTag(tag);
    plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return normalizeKey(plainBuf.toString('utf8'));
  } catch (error) {
    if (error?.code === 'wallet_locked' || error?.code === 'storage_path_unsafe') throw error;
    fail('wallet_locked');
  } finally { zero(passBuf, derivedKey, plainBuf); }
}

const DPAPI_PROTECT_PS = [
  'Add-Type -AssemblyName System.Security;',
  '$entropyLine = [Console]::In.ReadLine();',
  '$secretLine = [Console]::In.ReadLine();',
  'if ($null -eq $entropyLine -or $null -eq $secretLine) { exit 2 };',
  '$enc = [System.Text.Encoding]::UTF8;',
  '$bytes = [System.Security.Cryptography.ProtectedData]::Protect($enc.GetBytes($secretLine.Trim()), $enc.GetBytes($entropyLine), [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
  '[Console]::Out.WriteLine([Convert]::ToBase64String($bytes))',
].join(' ');

const DPAPI_UNPROTECT_PS = [
  'Add-Type -AssemblyName System.Security;',
  '$entropyLine = [Console]::In.ReadLine();',
  '$blobLine = [Console]::In.ReadLine();',
  'if ($null -eq $entropyLine -or $null -eq $blobLine) { exit 2 };',
  '$enc = [System.Text.Encoding]::UTF8;',
  '$raw = [System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($blobLine.Trim()), $enc.GetBytes($entropyLine), [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
  '[Console]::Out.WriteLine($enc.GetString($raw))',
].join(' ');

/** @param {{ platform?: string, env?: Record<string, string | undefined>, dir?: string, bin?: string, keychain?: string, backend?: string, secretToolBin?: string, powershellBin?: string, hasCommand?: Function }} opts */
function resolveBackend({ platform = process.platform, env = {}, dir, bin, keychain, backend, secretToolBin = undefined,
  powershellBin = undefined, hasCommand = defaultHasCommand }) {
  if (backend) return backend;
  if (bin || keychain) return 'darwin';
  if (dir && existsSync(join(dir, 'keystore.json'))) return 'file';
  if (dir && existsSync(join(dir, 'keystore.key.json'))) return 'file-auto';
  if (dir && platform === 'win32' && existsSync(join(dir, 'keystore.dpapi.json'))) return 'dpapi';
  if (platform === 'darwin') {
    const isSshHeadless = Boolean((env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY)
      && !env.__CFBundleIdentifier && !env.Apple_PubSub_Socket_Render);
    return isSshHeadless ? 'file-auto' : 'darwin';
  }
  if (platform === 'linux') {
    const hasGui = Boolean((env.DISPLAY || env.WAYLAND_DISPLAY) && env.DBUS_SESSION_BUS_ADDRESS);
    const resolvedBin = resolveLinuxSecretToolBin({ secretToolBin, env, hasCommand, platform, requireExecutable: true });
    return hasGui && resolvedBin ? 'secret-tool' : 'file-auto';
  }
  if (platform === 'win32') {
    const psBin = powershellBin ?? win32SystemBin('WindowsPowerShell\\v1.0\\powershell.exe', env);
    return psBin && hasCommand(psBin, env, platform) ? 'dpapi' : 'file-auto';
  }
  fail('platform_unsupported');
}

/** Create a cross-OS key store adapter. Defaults to macOS `security` when `bin`/`keychain` are given
 * or `platform === 'darwin'`; selects `secret-tool`, `dpapi`, `file-auto`, or `0600` AES-256-GCM + `scrypt` `file` otherwise.
 * @param {{bin?: string, keychain?: string, timeoutMs?: number, platform?: string, env?: Record<string,string|undefined>, dir?: string, backend?: 'darwin'|'secret-tool'|'dpapi'|'file'|'file-auto', secretToolBin?: string, powershellBin?: string, keystorePath?: string, fileAutoPath?: string, dpapiPath?: string, askPassphrase?: (mode:'create'|'unlock')=>Promise<string>, hasCommand?: (cmd:string, env?:object, platform?:string)=>boolean, assertWin32Paths?: (paths:string[], env?:Record<string,string|undefined>)=>Promise<unknown>}} [options] */
export function createKeyStore(options = {}) {
  const {
    bin = '/usr/bin/security',
    keychain = join(homedir(), 'Library', 'Keychains', 'login.keychain-db'),
    timeoutMs = 60_000,
    dir = join(homedir(), '.aigora', 'pay'),
    env = {},
    secretToolBin = undefined,
    powershellBin = undefined,
    keystorePath = join(dir, 'keystore.json'),
    fileAutoPath = join(dir, 'keystore.key.json'),
    dpapiPath = join(dir, 'keystore.dpapi.json'),
    askPassphrase,
    hasCommand = defaultHasCommand,
    assertWin32Paths = assertWin32LocalPrivatePaths,
  } = options;
  const resolvedPowershellBin = powershellBin ?? win32SystemBin('WindowsPowerShell\\v1.0\\powershell.exe', env);
  const effectivePlatform = options.platform ?? process.platform;
  const resolvedSecretToolBin = resolveLinuxSecretToolBin({
    secretToolBin,
    env,
    hasCommand,
    platform: effectivePlatform,
    requireExecutable: false,
  });
  const backend = resolveBackend({ ...options, dir });
  const runWin32PathCheck = process.platform === 'win32'
    || (effectivePlatform === 'win32' && typeof options.assertWin32Paths === 'function');
  const run = (args, input = '') => exec(bin, args, input, timeoutMs);
  const entropyFor = item => `aigora-dpapi-v1:${item.service}:${item.account}`;

  const adapters = {
    darwin: {
      async add(item, key) {
        const line = `add-generic-password -s ${item.service} -a ${item.account} -l "Aigora pay wallet" -T "" -w ${key} "${keychain}"\n`;
        await run(['-i'], line);
      },
      /** The 0x key of a `{service, account}` item. Missing gives wallet_not_set_up; a denial, timeout
       * or anything but a 32-byte hex key gives wallet_locked, retryable later. */
      async read({ service, account }) {
        let output;
        try { output = await run(['find-generic-password', '-s', service, '-a', account, '-w', keychain]); }
        catch (error) { fail(error?.code === 44 ? 'wallet_not_set_up' : 'wallet_locked'); }
        return normalizeKey(output);
      },
      deleteCommand: item => `security delete-generic-password -s ${item.service} -a ${item.account}`,
      async remove() { return false; },
    },
    'secret-tool': {
      run: (args, input = '') => {
        if (!resolvedSecretToolBin) return Promise.reject(Object.assign(new Error('keychain_unavailable'), { code: 'keychain_unavailable' }));
        return exec(resolvedSecretToolBin, args, input, timeoutMs);
      },
      async add(item, key) {
        if (!resolvedSecretToolBin) fail('keychain_unavailable');
        await exec(resolvedSecretToolBin, ['store', '--label=Aigora pay wallet', 'service', item.service, 'account', item.account], `${key}\n`, timeoutMs);
      },
      async read({ service, account }) {
        if (!resolvedSecretToolBin) fail('wallet_locked');
        let output;
        try { output = await exec(resolvedSecretToolBin, ['lookup', 'service', service, 'account', account], '', timeoutMs); }
        catch (error) {
          const stderr = String(error?.stderr ?? '').trim();
          fail(error?.code === 1 && stderr === '' ? 'wallet_not_set_up' : 'wallet_locked');
        }
        if (!String(output ?? '').trim()) fail('wallet_not_set_up');
        return normalizeKey(output);
      },
      deleteCommand: item => `secret-tool clear service ${item.service} account ${item.account}`,
      async remove() { return false; },
    },
    dpapi: {
      async add(item, key, opts = {}) {
        if (!resolvedPowershellBin) fail('keychain_unavailable');
        const validKey = normalizeKey(key);
        const protectedBase64 = (await exec(resolvedPowershellBin, ['-NoProfile', '-NonInteractive', '-Command', DPAPI_PROTECT_PS],
          `${entropyFor(item)}\n${validKey}\n`, timeoutMs)).trim();
        if (!protectedBase64) fail('wallet_locked');
        writeAtomicPrivate(dpapiPath, JSON.stringify({ version: 1, backend: 'dpapi', service: item.service, account: item.account, protectedBase64 }),
          { exclusive: opts?.exclusive === true });
      },
      async read(item) {
        if (!assertSafeFile(dpapiPath, 0o600)) fail('wallet_not_set_up');
        if (runWin32PathCheck) await assertWin32Paths([dirname(dpapiPath), dpapiPath], env);
        if (!resolvedPowershellBin) fail('wallet_locked');
        let record;
        try { record = JSON.parse(readFileSync(dpapiPath, 'utf8')); } catch { fail('wallet_locked'); }
        if (!record || record.version !== 1 || record.backend !== 'dpapi' || record.service !== item.service
          || String(record.account).toLowerCase() !== String(item.account).toLowerCase() || typeof record.protectedBase64 !== 'string') {
          fail('wallet_locked');
        }
        let output;
        try {
          output = await exec(resolvedPowershellBin, ['-NoProfile', '-NonInteractive', '-Command', DPAPI_UNPROTECT_PS],
            `${entropyFor(item)}\n${record.protectedBase64}\n`, timeoutMs);
        } catch { fail('wallet_locked'); }
        return normalizeKey(output);
      },
      deleteCommand: () => `Remove-Item -LiteralPath ${psQuote(dpapiPath)}`,
      async remove() {
        if (!assertSafeFile(dpapiPath, 0o600)) return false;
        rmSync(dpapiPath, { force: true });
        return true;
      },
    },
    file: {
      /** @param {any} item @param {string} key @param {{ passphrase?: string, exclusive?: boolean }} [opts] */
      async add(item, key, { passphrase = undefined, exclusive = undefined } = {}) {
        let secret = passphrase;
        try {
          if (secret === undefined) {
            if (typeof askPassphrase !== 'function') fail('passphrase_invalid');
            secret = await askPassphrase('create');
          }
          const record = encryptKeyRecord(item, key, secret);
          writeAtomicPrivate(keystorePath, JSON.stringify(record), { exclusive: exclusive === true });
        } finally { secret = null; }
      },
      /** @param {any} item @param {{ passphrase?: string }} [opts] */
      async read(item, { passphrase = undefined } = {}) {
        if (!assertSafeFile(keystorePath, 0o600)) fail('wallet_not_set_up');
        if (runWin32PathCheck) await assertWin32Paths([dirname(keystorePath), keystorePath], env);
        let record;
        try { record = JSON.parse(readFileSync(keystorePath, 'utf8')); } catch { fail('wallet_locked'); }
        let secret = passphrase;
        try {
          if (secret === undefined) {
            if (typeof askPassphrase !== 'function') fail('wallet_locked');
            secret = await askPassphrase('unlock');
          }
          return decryptKeyRecord(record, item, secret);
        } finally { secret = null; }
      },
      deleteCommand: () => ((options.platform ?? process.platform) === 'win32'
        ? `Remove-Item -LiteralPath ${psQuote(keystorePath)}`
        : `rm -f ${shQuote(keystorePath)}`),
      async remove() {
        if (!assertSafeFile(keystorePath, 0o600)) return false;
        rmSync(keystorePath, { force: true });
        return true;
      },
    },
    'file-auto': {
      /** Store a validated 0x private key in a 0600 local keyfile without passphrase encryption (OA-770 headless mode). */
      async add(item, key, { exclusive = undefined } = {}) {
        const validKey = normalizeKey(key);
        const record = { version: 1, backend: 'file-auto', service: item.service, account: item.account, key: validKey };
        writeAtomicPrivate(fileAutoPath, JSON.stringify(record), { exclusive: exclusive === true });
      },
      async read(item) {
        if (!assertSafeFile(fileAutoPath, 0o600)) fail('wallet_not_set_up');
        if (runWin32PathCheck) await assertWin32Paths([dirname(fileAutoPath), fileAutoPath], env);
        let record;
        try { record = JSON.parse(readFileSync(fileAutoPath, 'utf8')); } catch { fail('wallet_locked'); }
        if (!record || record.version !== 1 || record.backend !== 'file-auto'
          || record.service !== item.service || String(record.account).toLowerCase() !== String(item.account).toLowerCase()
          || typeof record.key !== 'string') {
          fail('wallet_locked');
        }
        return normalizeKey(record.key);
      },
      deleteCommand: () => ((options.platform ?? process.platform) === 'win32'
        ? `Remove-Item -LiteralPath ${psQuote(fileAutoPath)}`
        : `rm -f ${shQuote(fileAutoPath)}`),
      async remove() {
        if (!assertSafeFile(fileAutoPath, 0o600)) return false;
        rmSync(fileAutoPath, { force: true });
        return true;
      },
    },
  };

  if (!Object.hasOwn(adapters, backend)) fail('platform_unsupported');
  const adapterFor = item => adapters[backendFromService(item?.service, backend)];
  return {
    backend,
    ...(backend === 'darwin' ? { keychain, run } : {}),
    ...(backend === 'secret-tool' ? { run: adapters['secret-tool'].run } : {}),
    ...(backend === 'dpapi' ? { dpapiPath } : {}),
    ...(backend === 'file' ? { keystorePath } : {}),
    ...(backend === 'file-auto' ? { keystorePath: fileAutoPath } : {}),
    add: (item, key, opts) => adapterFor(item).add(item, key, opts),
    read: (item, opts) => adapterFor(item).read(item, opts),
    remove: item => adapterFor(item).remove(item),
    deleteCommand: item => adapterFor(item).deleteCommand(item),
  };
}
