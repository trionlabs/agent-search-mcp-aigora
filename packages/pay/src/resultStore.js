// Isolated local paid-result cache (Provisional AD-419, amending OA-485 on local MCP path only).
// Stores untrusted paid results strictly in sibling `~/.aigora/results/<purchaseId>.json`
// (NEVER inside `~/.aigora/pay/`), with atomic 0600 writes, TOCTOU-free O_NOFOLLOW+fstat reads,
// local-FS policy verification, 5-tuple owner/client binding, TTL & bounded disk quota, and UTF-8
// code-point-safe byte slicing. Never reads ambient env/argv globals or writes to stdout.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  assertLinuxLocalPrivatePathSync,
  assertLocalFilesystemSync,
  assertWin32LocalPrivatePathsSync,
  canonicalizeHomePrefix,
  win32SystemBin,
} from '@aigora/sdk/direct/node/fs';

export const RESULT_TTL_MS = 24 * 60 * 60 * 1000;
export const STALE_TMP_MS = 5 * 60 * 1000;
export const MAX_RETAINED_FILES = 50;
export const MAX_TOTAL_RESULT_BYTES = 32 * 1024 * 1024;
export const MAX_TIER1_CONTENT_BYTES = 1024 * 1024;
export const MAX_TIER2_CONTENT_BYTES = 256 * 1024;
// Upper bound on the serialized JSON file on disk (accommodates 1 MiB Tier-1 content after JSON escaping + metadata).
export const MAX_RESULT_FILE_BYTES = 2 * 1024 * 1024 + 65_536;
export const SAFE_PURCHASE_ID = /^(?:purchase_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const WALLET_RE = /^0x[0-9a-f]{40}$/;
const UNTRUSTED_TRUST = 'untrusted_provider_data';
const ALLOWED_TIERS = new Set(['aigora_curated', 'standard_x402']);
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** @param {string} code @returns {never} */
function fail(code) {
  throw Object.assign(new Error(code), { code });
}

/** Resolve sibling isolated results directory: `<dirname(payDir)>/results` (e.g. `~/.aigora/results`).
 * Strictly NEVER inside `payDir` (`~/.aigora/pay`).
 * @param {string} [payDirPath]
 * @returns {string}
 */
export function resultDirFor(payDirPath = join(homedir(), '.aigora', 'pay')) {
  if (typeof payDirPath !== 'string' || !payDirPath || /[\0\r\n]/.test(payDirPath)) fail('storage_path_unsafe');
  const resolved = resolve(payDirPath);
  return join(dirname(resolved), 'results');
}

/** Restrict a Windows file or directory to an owner-only ACL via SystemRoot\System32\icacls.exe.
 * Fails closed (`storage_path_unsafe`) if SystemRoot/USERNAME is missing or invalid.
 * @param {string} targetPath
 * @param {Record<string, string | undefined>} [env]
 * @param {(file: string, args: string[], options?: Record<string, unknown>) => unknown} [runExec]
 */
export function restrictWin32OwnerAclSync(targetPath, env = {}, runExec = undefined) {
  const username = typeof env?.USERNAME === 'string' ? env.USERNAME.trim() : '';
  if (!username || /[\0\r\n]/.test(username)) fail('storage_path_unsafe');
  const domain = typeof env?.USERDOMAIN === 'string' ? env.USERDOMAIN.trim() : '';
  if (domain && /[\0\r\n]/.test(domain)) fail('storage_path_unsafe');
  const icaclsBin = win32SystemBin('icacls.exe', env);
  if (!icaclsBin) fail('storage_path_unsafe');
  const principal = domain ? `${domain}\\${username}` : username;
  const exec = runExec ?? execFileSync;
  try {
    exec(icaclsBin, [targetPath, '/inheritance:r', '/grant:r', `${principal}:F`], {
      timeout: 10_000,
      maxBuffer: 4096,
      encoding: 'utf8',
      windowsHide: true,
    });
  } catch {
    fail('storage_path_unsafe');
  }
}

/** @param {string} p @param {NodeJS.Platform} platform */
function sameRealPath(p, platform) {
  let actual;
  try { actual = realpathSync(p); } catch { return false; }
  return platform === 'win32' ? actual.toLowerCase() === p.toLowerCase() : actual === p;
}

/** @param {string} p @returns {import('node:fs').Stats | null} */
function safeLstat(p) {
  try { return lstatSync(p); }
  catch (error) { if (error?.code === 'ENOENT') return null; fail('storage_path_unsafe'); }
}

/** @param {string} p @param {NodeJS.Platform} platform */
function assertPrivateDirPresent(p, platform) {
  const info = safeLstat(p);
  if (!info) return false;
  if (info.isSymbolicLink() || !info.isDirectory()) fail('storage_path_unsafe');
  if (platform !== 'win32') {
    const uid = process.getuid?.();
    if (uid === undefined || info.uid !== uid || (info.mode & 0o777) !== 0o700) fail('storage_path_unsafe');
  }
  if (!sameRealPath(p, platform)) fail('storage_path_unsafe');
  return true;
}

/** @param {string} p @param {NodeJS.Platform} platform */
function deepestExistingDir(p, platform) {
  let cur = p;
  for (;;) {
    const info = safeLstat(cur);
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) fail('storage_path_unsafe');
      if (!sameRealPath(cur, platform)) fail('storage_path_unsafe');
      return cur;
    }
    const up = dirname(cur);
    if (up === cur) fail('storage_path_unsafe');
    cur = up;
  }
}

/**
 * @typedef {object} ResultStoreFsOptions
 * @property {() => number} [now]
 * @property {NodeJS.Platform} [platform]
 * @property {Record<string, string | undefined>} [env]
 * @property {string} [homeDir]
 * @property {typeof assertLinuxLocalPrivatePathSync} [assertLinuxPath]
 * @property {typeof assertLocalFilesystemSync} [assertLocalFs]
 * @property {typeof assertWin32LocalPrivatePathsSync} [assertWin32Paths]
 * @property {(targetPath: string, env?: Record<string, string | undefined>) => void} [restrictWin32Acl]
 * @property {number} [maxFiles]
 * @property {number} [maxTotalBytes]
 * @property {(fd: number, data: Buffer) => void} [writeAll]
 */

/** Verify parent (`~/.aigora`) and `results` directory under local-FS policy.
 * On read (`create: false`), returns `{ exists: false }` if absent; fails closed (`storage_path_unsafe`) on any tampering.
 * @param {string} rawDir
 * @param {{ create: boolean }} mode
 * @param {ResultStoreFsOptions} [options]
 */
function verifyResultsDir(rawDir, { create }, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? {};
  const homeDir = options.homeDir ?? homedir();
  const assertLinuxPath = options.assertLinuxPath ?? assertLinuxLocalPrivatePathSync;
  const assertLocalFs = options.assertLocalFs ?? assertLocalFilesystemSync;
  const assertWin32Paths = options.assertWin32Paths ?? assertWin32LocalPrivatePathsSync;
  const restrictWin32Acl = options.restrictWin32Acl ?? restrictWin32OwnerAclSync;

  if (!['darwin', 'linux', 'win32'].includes(platform) || typeof rawDir !== 'string' || !rawDir
    || !isAbsolute(rawDir) || resolve(rawDir) !== rawDir || /[\0\r\n]/.test(rawDir)) {
    fail('storage_path_unsafe');
  }
  if (platform === 'win32' && (rawDir.startsWith('\\\\') || rawDir.startsWith('//'))) {
    fail('storage_path_unsafe');
  }

  const targetDir = platform === 'win32' ? rawDir : canonicalizeHomePrefix(rawDir, { homeDir });
  const parent = dirname(targetDir);

  if (!create) {
    if (!assertPrivateDirPresent(parent, platform)) return { exists: false, dir: targetDir, parent };
    if (!assertPrivateDirPresent(targetDir, platform)) return { exists: false, dir: targetDir, parent };
    if (platform === 'linux') assertLinuxPath(targetDir, { homeDir });
    else if (platform === 'darwin') assertLocalFs(targetDir, 'darwin');
    else assertWin32Paths([parent, targetDir], env);
    return { exists: true, dir: targetDir, parent };
  }

  // Pre-creation local-FS check on deepest existing ancestor before creating any directory.
  if (platform === 'linux') {
    assertLinuxPath(targetDir, { homeDir });
  } else if (platform === 'darwin') {
    assertLocalFs(deepestExistingDir(targetDir, platform), 'darwin');
  } else {
    assertWin32Paths([deepestExistingDir(targetDir, platform)], env);
  }

  if (!assertPrivateDirPresent(parent, platform)) {
    try { mkdirSync(parent, { mode: 0o700 }); } catch (error) { if (error?.code !== 'EEXIST') throw error; }
    if (platform === 'win32') restrictWin32Acl(parent, env);
    if (!assertPrivateDirPresent(parent, platform)) fail('storage_path_unsafe');
  }
  if (!assertPrivateDirPresent(targetDir, platform)) {
    try { mkdirSync(targetDir, { mode: 0o700 }); } catch (error) { if (error?.code !== 'EEXIST') throw error; }
    if (platform === 'win32') restrictWin32Acl(targetDir, env);
    if (!assertPrivateDirPresent(targetDir, platform)) fail('storage_path_unsafe');
  }

  if (platform === 'linux') assertLinuxPath(targetDir, { homeDir });
  else if (platform === 'darwin') assertLocalFs(targetDir, 'darwin');
  else assertWin32Paths([parent, targetDir], env);

  return { exists: true, dir: targetDir, parent };
}

/** @param {number} fd @param {Buffer} buf */
function defaultWriteAll(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) fail('storage_unavailable');
    offset += written;
  }
}

/** TOCTOU-free read: `openSync(O_RDONLY | O_NOFOLLOW)` + `fstatSync(fd)` checks BEFORE reading bytes.
 * Returns `null` on ENOENT; fails closed (`storage_path_unsafe`) on symlinks, hardlinks, bad mode/uid, or oversized files.
 * @param {string} filePath
 * @param {ResultStoreFsOptions} [options]
 * @param {{ skipWin32PathCheck?: boolean }} [internal]
 * @returns {{ text: string, size: number } | null}
 */
function readVerifiedFileSync(filePath, options = {}, internal = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? {};
  const assertWin32Paths = options.assertWin32Paths ?? assertWin32LocalPrivatePathsSync;

  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('storage_path_unsafe');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) fail('storage_path_unsafe');
    if (platform !== 'win32') {
      const uid = process.getuid?.();
      if (uid === undefined || stat.uid !== uid || (stat.mode & 0o777) !== 0o600) fail('storage_path_unsafe');
    } else if (!internal.skipWin32PathCheck) {
      assertWin32Paths([filePath], env);
    }
    if (stat.size > MAX_RESULT_FILE_BYTES) fail('storage_path_unsafe');
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(stat.size, 1), 65_536);
    const buf = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_RESULT_FILE_BYTES) fail('storage_path_unsafe');
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { text: Buffer.concat(chunks, total).toString('utf8'), size: total };
  } finally {
    try { closeSync(fd); } catch {}
  }
}

/** @param {string} text @returns {Record<string, any> | null} */
function parseRecordObject(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.version !== 1 || parsed.trust !== UNTRUSTED_TRUST) return null;
  if (typeof parsed.wallet !== 'string' || !WALLET_RE.test(parsed.wallet)) return null;
  if (!Number.isSafeInteger(parsed.chainId) || parsed.chainId <= 0) return null;
  if (typeof parsed.walletEpoch !== 'string' || !parsed.walletEpoch || parsed.walletEpoch.length > 256) return null;
  if (typeof parsed.clientName !== 'string' || !parsed.clientName || parsed.clientName.length > 128) return null;
  if (typeof parsed.purchaseId !== 'string' || !SAFE_PURCHASE_ID.test(parsed.purchaseId)) return null;
  if (typeof parsed.tier !== 'string' || !ALLOWED_TIERS.has(parsed.tier)) return null;
  if (typeof parsed.operation !== 'string' || !parsed.operation) return null;
  if (typeof parsed.serviceVersion !== 'string') return null;
  if (typeof parsed.mimeType !== 'string') return null;
  if (!Number.isSafeInteger(parsed.savedAtMs) || !Number.isSafeInteger(parsed.expiresAtMs)) return null;
  if (typeof parsed.content !== 'string') return null;
  const maxContent = parsed.tier === 'aigora_curated' ? MAX_TIER1_CONTENT_BYTES : MAX_TIER2_CONTENT_BYTES;
  const contentBytes = Buffer.byteLength(parsed.content, 'utf8');
  if (contentBytes > maxContent) return null;
  if (!Number.isSafeInteger(parsed.totalBytes) || parsed.totalBytes !== contentBytes) return null;
  return parsed;
}

/** @param {any} binding */
function normalizeBinding(binding) {
  if (!binding || typeof binding !== 'object') return null;
  const wallet = typeof binding.wallet === 'string' ? binding.wallet.toLowerCase() : '';
  if (!WALLET_RE.test(wallet)) return null;
  if (!Number.isSafeInteger(binding.chainId) || binding.chainId <= 0) return null;
  if (typeof binding.walletEpoch !== 'string' || !binding.walletEpoch || binding.walletEpoch.length > 256) return null;
  if (typeof binding.clientName !== 'string' || !binding.clientName || binding.clientName.length > 128) return null;
  if (typeof binding.purchaseId !== 'string' || !SAFE_PURCHASE_ID.test(binding.purchaseId)) return null;
  return {
    wallet,
    chainId: binding.chainId,
    walletEpoch: binding.walletEpoch,
    clientName: binding.clientName,
    purchaseId: binding.purchaseId,
  };
}

/** UTF-8 code-point-safe byte slicing. Never splits multi-byte characters or UTF-16 surrogate pairs,
 * and guarantees forward progress (`returnedBytes > 0`) whenever `offset < totalBytes`.
 * @param {string} text
 * @param {number} offset
 * @param {number} maxBytes
 */
export function sliceUtf8Bytes(text, offset, maxBytes) {
  if (typeof text !== 'string') fail('invalid_input');
  if (!Number.isSafeInteger(offset) || offset < 0) fail('invalid_input');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) fail('invalid_input');

  const buf = Buffer.from(text, 'utf8');
  const totalBytes = buf.length;
  if (offset >= totalBytes) {
    return {
      content: '',
      offset: totalBytes,
      returnedBytes: 0,
      nextOffset: totalBytes,
      totalBytes,
      hasMore: false,
    };
  }

  // Snap start backward if offset lands on a UTF-8 continuation byte (10xxxxxx).
  let start = offset;
  while (start > 0 && (buf[start] & 0xc0) === 0x80) start -= 1;

  let end = Math.min(totalBytes, start + maxBytes);
  // Snap end backward off any trailing continuation byte so we never split a multi-byte sequence.
  if (end < totalBytes) {
    while (end > start && (buf[end] & 0xc0) === 0x80) end -= 1;
  }
  // Guarantee forward progress even if maxBytes < single code point width (up to 4 UTF-8 bytes).
  if (end === start) {
    end = start + 1;
    while (end < totalBytes && (buf[end] & 0xc0) === 0x80) end += 1;
  }

  const returnedBytes = end - start;
  return {
    content: buf.subarray(start, end).toString('utf8'),
    offset: start,
    returnedBytes,
    nextOffset: end,
    totalBytes,
    hasMore: end < totalBytes,
  };
}

/** Verify all candidate JSON result paths in one Windows ACL/reparse batch call when `platform === 'win32'`.
 * Falls back to per-file checks if any single file fails the batch check so valid files are still processed safely.
 * @param {Array<{ full: string, stem: string }>} candidates
 * @param {ResultStoreFsOptions} options
 */
function batchVerifyWin32Candidates(candidates, options) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || candidates.length === 0) return false;
  const env = options.env ?? {};
  const assertWin32Paths = options.assertWin32Paths ?? assertWin32LocalPrivatePathsSync;
  try {
    assertWin32Paths(candidates.map(c => c.full), env);
    return true;
  } catch {
    return false;
  }
}

/** Opportunistic pruning of expired `*.json`, stale `.tmp-*` (>5m), and quota eviction
 * enforcing BOTH `MAX_RETAINED_FILES` (50) AND `MAX_TOTAL_RESULT_BYTES` (32 MiB), oldest `savedAtMs` first.
 * @param {string} dir
 * @param {ResultStoreFsOptions & { protectPurchaseId?: string }} [options]
 */
export function pruneResults(dir, options = {}) {
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const maxFiles = Number.isSafeInteger(options.maxFiles) && options.maxFiles >= 1 ? options.maxFiles : MAX_RETAINED_FILES;
  const maxTotalBytes = Number.isSafeInteger(options.maxTotalBytes) && options.maxTotalBytes >= 1
    ? options.maxTotalBytes : MAX_TOTAL_RESULT_BYTES;
  const protectPurchaseId = options.protectPurchaseId;

  const verified = verifyResultsDir(dir, { create: false }, options);
  if (!verified.exists) return { removedExpired: 0, removedTmp: 0, evicted: 0 };

  let removedExpired = 0;
  let removedTmp = 0;
  let evicted = 0;
  /** @type {Array<{ path: string, purchaseId: string, savedAtMs: number, size: number }>} */
  const retained = [];

  let names;
  try { names = readdirSync(verified.dir); } catch { return { removedExpired, removedTmp, evicted }; }

  /** @type {Array<{ full: string, stem: string }>} */
  const candidates = [];
  for (const name of names) {
    const full = join(verified.dir, name);
    if (name.startsWith('.tmp-')) {
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (!st.isSymbolicLink() && st.isFile() && nowMs - st.mtimeMs > STALE_TMP_MS) {
        try { rmSync(full, { force: true }); removedTmp += 1; } catch {}
      }
      continue;
    }
    if (!name.endsWith('.json')) continue;
    const stem = name.slice(0, -5);
    if (!SAFE_PURCHASE_ID.test(stem)) continue;
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
    candidates.push({ full, stem });
  }

  const win32BatchVerified = batchVerifyWin32Candidates(candidates, options);
  for (const { full, stem } of candidates) {
    let fileData;
    try { fileData = readVerifiedFileSync(full, options, { skipWin32PathCheck: win32BatchVerified }); } catch { continue; }
    if (!fileData) continue;
    const rec = parseRecordObject(fileData.text);
    if (!rec) continue;
    if (nowMs >= rec.expiresAtMs) {
      try { rmSync(full, { force: true }); removedExpired += 1; } catch {}
      continue;
    }
    retained.push({ path: full, purchaseId: stem, savedAtMs: rec.savedAtMs, size: fileData.size });
  }

  retained.sort((a, b) => (a.savedAtMs - b.savedAtMs) || (a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0));
  let totalBytes = retained.reduce((sum, item) => sum + item.size, 0);

  while (retained.length > maxFiles || totalBytes > maxTotalBytes) {
    let victimIdx = 0;
    if (protectPurchaseId && retained.length > 1 && retained[0].purchaseId === protectPurchaseId) {
      victimIdx = 1;
    }
    if (retained.length === 1 && protectPurchaseId && retained[0].purchaseId === protectPurchaseId) {
      break;
    }
    const [victim] = retained.splice(victimIdx, 1);
    if (!victim) break;
    try { rmSync(victim.path, { force: true }); evicted += 1; } catch {}
    totalBytes -= victim.size;
  }

  return { removedExpired, removedTmp, evicted };
}

/**
 * Atomically persist a paid result as `0600` JSON in `~/.aigora/results/<purchaseId>.json`.
 * Never persists secrets/auth/tx-hash/headers; always sets top-level `"trust": "untrusted_provider_data"`.
 * Fails open (`{ saved: false, resultSaved: false }`) on write/disk-full/unsafe-path errors so a paid call
 * NEVER loses its inline result.
 * @param {string} dir
 * @param {{
 *   wallet: string,
 *   chainId: number,
 *   walletEpoch: string,
 *   clientName: string,
 *   purchaseId: string,
 *   tier: 'aigora_curated' | 'standard_x402',
 *   operation: string,
 *   serviceVersion?: string,
 *   mimeType?: string,
 *   content: string,
 *   resultExpiresAtSec?: number | null,
 *   upstreamTruncated?: boolean,
 * }} input
 * @param {ResultStoreFsOptions} [options]
 */
export function saveResult(dir, input, options = {}) {
  const nowFn = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? {};
  const restrictWin32Acl = options.restrictWin32Acl ?? restrictWin32OwnerAclSync;
  const writeAll = options.writeAll ?? defaultWriteAll;

  let content = typeof input?.content === 'string' ? input.content : '';
  let contentBytes = Buffer.byteLength(content, 'utf8');
  const binding = normalizeBinding(input);
  if (!binding) {
    return { saved: false, resultSaved: false, reason: 'invalid_purchase_id', totalBytes: contentBytes };
  }
  const tier = input?.tier;
  if (!ALLOWED_TIERS.has(tier) || typeof input?.operation !== 'string' || !input.operation) {
    return { saved: false, resultSaved: false, reason: 'invalid_input', totalBytes: contentBytes };
  }
  const maxContentBytes = tier === 'aigora_curated' ? MAX_TIER1_CONTENT_BYTES : MAX_TIER2_CONTENT_BYTES;
  if (contentBytes > maxContentBytes) {
    if (input?.upstreamTruncated === true) {
      const trimmed = sliceUtf8Bytes(content, 0, maxContentBytes);
      content = trimmed.content;
      contentBytes = trimmed.returnedBytes;
    } else {
      return { saved: false, resultSaved: false, reason: 'content_too_large', totalBytes: contentBytes };
    }
  }

  const savedAtMs = nowFn();
  const defaultExpiryMs = savedAtMs + RESULT_TTL_MS;
  const sellerExpiryMs = tier === 'aigora_curated' && Number.isFinite(input.resultExpiresAtSec)
    ? Math.floor(Number(input.resultExpiresAtSec) * 1000)
    : null;
  const expiresAtMs = sellerExpiryMs !== null ? Math.min(defaultExpiryMs, sellerExpiryMs) : defaultExpiryMs;
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= savedAtMs) {
    return { saved: false, resultSaved: false, reason: 'result_expired', totalBytes: contentBytes };
  }

  // Allowlisted record ONLY — strictly excludes paymentTransactionHash, recoveryKey, signature, nonce, authorization, policy, and headers.
  const record = {
    version: 1,
    trust: UNTRUSTED_TRUST,
    wallet: binding.wallet,
    chainId: binding.chainId,
    walletEpoch: binding.walletEpoch,
    clientName: binding.clientName,
    purchaseId: binding.purchaseId,
    tier,
    operation: String(input.operation),
    serviceVersion: typeof input.serviceVersion === 'string' ? input.serviceVersion : '',
    mimeType: typeof input.mimeType === 'string' && input.mimeType ? input.mimeType : 'application/octet-stream',
    savedAtMs,
    expiresAtMs,
    totalBytes: contentBytes,
    upstreamTruncated: Boolean(input.upstreamTruncated),
    content,
  };

  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  if (payload.length > MAX_RESULT_FILE_BYTES) {
    return { saved: false, resultSaved: false, reason: 'content_too_large', totalBytes: contentBytes };
  }

  let tmpPath = null;
  let fd;
  try {
    const verified = verifyResultsDir(dir, { create: true }, options);
    const finalPath = join(verified.dir, `${binding.purchaseId}.json`);
    const existingInfo = safeLstat(finalPath);
    if (existingInfo) {
      if (existingInfo.isSymbolicLink() || !existingInfo.isFile() || existingInfo.nlink !== 1) {
        fail('storage_path_unsafe');
      }
      if (platform !== 'win32') {
        const uid = process.getuid?.();
        if (uid === undefined || existingInfo.uid !== uid || (existingInfo.mode & 0o777) !== 0o600) {
          fail('storage_path_unsafe');
        }
      }
    }

    tmpPath = join(verified.dir, `.tmp-${randomBytes(12).toString('hex')}`);
    fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW, 0o600);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) fail('storage_path_unsafe');
    if (platform !== 'win32') {
      const uid = process.getuid?.();
      if (uid === undefined || st.uid !== uid || (st.mode & 0o777) !== 0o600) fail('storage_path_unsafe');
    } else {
      // Apply owner-only Windows ACL to the empty temp file BEFORE writing any bytes.
      restrictWin32Acl(tmpPath, env);
    }

    writeAll(fd, payload);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, finalPath);
    tmpPath = null;

    try { pruneResults(dir, { ...options, protectPurchaseId: binding.purchaseId }); } catch {}

    return {
      saved: true,
      resultSaved: true,
      savedPath: finalPath,
      totalBytes: contentBytes,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      upstreamTruncated: record.upstreamTruncated,
    };
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    if (tmpPath) {
      try { rmSync(tmpPath, { force: true }); } catch {}
    }
    return {
      saved: false,
      resultSaved: false,
      reason: typeof error?.code === 'string' ? error.code : 'save_failed',
      totalBytes: contentBytes,
    };
  }
}

/** Read and verify a cached result record against the exact 5-tuple `(wallet, chainId, walletEpoch, clientName, purchaseId)`.
 * Throws `storage_path_unsafe` on tampered/symlinked directories or files (fail closed).
 * @param {string} dir
 * @param {{ wallet: string, chainId: number, walletEpoch: string, clientName: string, purchaseId: string }} bindingInput
 * @param {ResultStoreFsOptions} [options]
 */
function loadBoundRecord(dir, bindingInput, options = {}) {
  const binding = normalizeBinding(bindingInput);
  if (!binding) return { status: 'missing' };
  const verified = verifyResultsDir(dir, { create: false }, options);
  if (!verified.exists) return { status: 'missing' };

  const filePath = join(verified.dir, `${binding.purchaseId}.json`);
  const fileData = readVerifiedFileSync(filePath, options);
  if (!fileData) return { status: 'missing' };

  const rec = parseRecordObject(fileData.text);
  if (!rec) fail('storage_path_unsafe');

  if (rec.wallet !== binding.wallet
    || rec.chainId !== binding.chainId
    || rec.walletEpoch !== binding.walletEpoch
    || rec.clientName !== binding.clientName
    || rec.purchaseId !== binding.purchaseId) {
    return { status: 'mismatch' };
  }

  const nowMs = (options.now ?? Date.now)();
  if (nowMs >= rec.expiresAtMs) {
    try { rmSync(filePath, { force: true }); } catch {}
    return { status: 'expired' };
  }

  const totalBytes = Buffer.byteLength(rec.content, 'utf8');
  return {
    status: 'ok',
    record: rec,
    savedPath: filePath,
    totalBytes,
    expiresAt: new Date(rec.expiresAtMs).toISOString(),
  };
}

/** Check whether a bound, unexpired cached result exists for `purchaseId` without returning content.
 * Throws `storage_path_unsafe` on tampered/symlinked directories or files.
 * @param {string} dir
 * @param {{ wallet: string, chainId: number, walletEpoch: string, clientName: string, purchaseId: string }} bindingInput
 * @param {ResultStoreFsOptions} [options]
 */
export function inspectSavedResult(dir, bindingInput, options = {}) {
  const loaded = loadBoundRecord(dir, bindingInput, options);
  if (loaded.status !== 'ok') {
    return { available: false, ...(loaded.status === 'expired' ? { expired: true } : {}) };
  }
  return {
    available: true,
    savedPath: loaded.savedPath,
    totalBytes: loaded.totalBytes,
    expiresAt: loaded.expiresAt,
    expiresAtMs: loaded.record.expiresAtMs,
  };
}

/** Read a bound, unexpired cached result and return a UTF-8 code-point-safe byte slice.
 * Throws `storage_path_unsafe` on tampered/symlinked directories or files.
 * @param {string} dir
 * @param {{ wallet: string, chainId: number, walletEpoch: string, clientName: string, purchaseId: string }} bindingInput
 * @param {{ offset?: number, limit?: number }} [sliceOpts]
 * @param {ResultStoreFsOptions} [options]
 */
export function readResultSlice(dir, bindingInput, sliceOpts = {}, options = {}) {
  const loaded = loadBoundRecord(dir, bindingInput, options);
  if (loaded.status === 'expired') return { ok: false, code: 'result_expired' };
  if (loaded.status !== 'ok') return { ok: false, code: 'result_not_found' };

  const offset = sliceOpts.offset ?? 0;
  const limit = sliceOpts.limit ?? 60_000;
  const slice = sliceUtf8Bytes(loaded.record.content, offset, limit);
  return {
    ok: true,
    record: {
      purchaseId: loaded.record.purchaseId,
      tier: loaded.record.tier,
      operation: loaded.record.operation,
      serviceVersion: loaded.record.serviceVersion,
      mimeType: loaded.record.mimeType,
      trust: UNTRUSTED_TRUST,
      savedPath: loaded.savedPath,
      expiresAt: loaded.expiresAt,
      fullContent: loaded.record.content,
    },
    slice,
  };
}

/** Purge all cached results belonging to `wallet` (called during `wallet retire`).
 * Verifies directory safety and never follows symlinks.
 * @param {string} dir
 * @param {string} wallet
 * @param {ResultStoreFsOptions} [options]
 */
export function purgeWalletResults(dir, wallet, options = {}) {
  const normalizedWallet = typeof wallet === 'string' ? wallet.toLowerCase() : '';
  if (!WALLET_RE.test(normalizedWallet)) return { purged: 0 };

  const verified = verifyResultsDir(dir, { create: false }, options);
  if (!verified.exists) return { purged: 0 };

  const nowMs = (options.now ?? Date.now)();
  let purged = 0;
  let names;
  try { names = readdirSync(verified.dir); } catch { return { purged }; }

  /** @type {Array<{ full: string, stem: string }>} */
  const candidates = [];
  for (const name of names) {
    const full = join(verified.dir, name);
    if (name.startsWith('.tmp-')) {
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (!st.isSymbolicLink() && st.isFile() && nowMs - st.mtimeMs > STALE_TMP_MS) {
        try { rmSync(full, { force: true }); } catch {}
      }
      continue;
    }
    if (!name.endsWith('.json')) continue;
    const stem = name.slice(0, -5);
    if (!SAFE_PURCHASE_ID.test(stem)) continue;
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
    candidates.push({ full, stem });
  }

  const win32BatchVerified = batchVerifyWin32Candidates(candidates, options);
  for (const { full } of candidates) {
    let fileData;
    try { fileData = readVerifiedFileSync(full, options, { skipWin32PathCheck: win32BatchVerified }); } catch { continue; }
    if (!fileData) continue;
    const rec = parseRecordObject(fileData.text);
    if (!rec) continue;
    if (rec.wallet === normalizedWallet) {
      try { rmSync(full, { force: true }); purged += 1; } catch {}
    }
  }
  return { purged };
}
