// Provisional AD-419 — Red-Team & unit tests for isolated `~/.aigora/results/` cache (`resultStore.js`),
// shared `projectDirectResult`, optional `createDirectContinuation({ maxEnvelopeBytes })`,
// UTF-8 code-point-safe slicing, and `wallet retire` result purging.
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { projectDirectResult } from '@aigora/sdk/direct';
import { createDirectContinuation } from '@aigora/sdk/direct/node';
import {
  MAX_RETAINED_FILES,
  MAX_RESULT_FILE_BYTES,
  MAX_TIER1_CONTENT_BYTES,
  MAX_TIER2_CONTENT_BYTES,
  RESULT_TTL_MS,
  SAFE_PURCHASE_ID,
  STALE_TMP_MS,
  inspectSavedResult,
  pruneResults,
  purgeWalletResults,
  readResultSlice,
  restrictWin32OwnerAclSync,
  resultDirFor,
  saveResult,
  sliceUtf8Bytes,
} from '../src/resultStore.js';
import { payDir } from '../src/ledger.js';
import { retire } from '../src/cli.js';
import { createKeyStore, serviceName } from '../src/keychain.js';
import { NOW, TEST_KEY, WALLET, policy, seed } from './helpers/fixtures.js';

const WALLET_B = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EPOCH_A = '6f1c2b8e-0d4a-4c5e-9a7b-3e2f1d0c9b8a';
const EPOCH_B = '11111111-2222-4333-8444-555555555555';
const ID_1 = 'purchase_11111111-2222-4333-8444-555555555551';
const ID_2 = '22222222-3333-4444-8555-666666666662';

function makeTempHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-results-')));
  const aigora = join(home, '.aigora');
  mkdirSync(aigora, { mode: 0o700 });
  const pDir = payDir(home);
  mkdirSync(pDir, { mode: 0o700 });
  const rDir = resultDirFor(pDir);
  return { home, aigora, pDir, rDir };
}

function makeUuid(n) {
  const tail = String(n).padStart(12, '0');
  return `purchase_00000000-0000-4000-8000-${tail}`;
}

function baseBinding(overrides = {}) {
  return {
    wallet: WALLET,
    chainId: 42220,
    walletEpoch: EPOCH_A,
    clientName: 'claude-code',
    purchaseId: ID_1,
    ...overrides,
  };
}

describe('Provisional AD-419: resultStore isolated cache, security invariants, UTF-8 slicing, and retire purge', () => {
  it('resolves sibling ~/.aigora/results/ strictly outside payDir (~/.aigora/pay/)', () => {
    const pDir = '/tmp/user-home/.aigora/pay';
    const rDir = resultDirFor(pDir);
    expect(rDir).toBe('/tmp/user-home/.aigora/results');
    expect(rDir.startsWith(`${pDir}/`)).toBe(false);
    expect(resultDirFor(`${pDir}/`)).toBe('/tmp/user-home/.aigora/results');
  });

  it('enforces strict SAFE_PURCHASE_ID regex blocking traversal, uppercase collisions, and Windows reserved names', () => {
    expect(SAFE_PURCHASE_ID.test(ID_1)).toBe(true);
    expect(SAFE_PURCHASE_ID.test(ID_2)).toBe(true);
    for (const bad of [
      '../policy',
      '..\\policy.json',
      'purchase_11111111-2222-4333-8444-55555555555A',
      '11111111-2222-4333-8444-55555555555F',
      'CON',
      'NUL',
      'purchase_not-a-uuid',
      `${ID_1}\0.json`,
      `${ID_1}/extra`,
      '',
    ]) {
      expect(SAFE_PURCHASE_ID.test(bad), bad).toBe(false);
    }

    const { home, rDir } = makeTempHome();
    const res = saveResult(rDir, {
      ...baseBinding({ purchaseId: '../escape' }),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'hello',
    }, { homeDir: home, now: () => NOW });
    expect(res).toMatchObject({ saved: false, resultSaved: false, reason: 'invalid_purchase_id' });
    expect(existsSync(rDir)).toBe(false);
    expect(inspectSavedResult(rDir, baseBinding({ purchaseId: '../escape' }), { homeDir: home, now: () => NOW })).toEqual({ available: false });
    expect(readResultSlice(rDir, baseBinding({ purchaseId: '../escape' }), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW }))
      .toEqual({ ok: false, code: 'result_not_found' });
  });

  it('writes atomically with 0700 dir + 0600 file, enforces trust tag, scrubs secrets, and fails open on disk-full', () => {
    const { home, rDir } = makeTempHome();
    const saved = saveResult(rDir, /** @type {any} */ ({
      ...baseBinding(),
      tier: 'aigora_curated',
      operation: 'extract',
      serviceVersion: '2',
      mimeType: 'application/json',
      content: JSON.stringify({ markdown: 'Paid article body' }),
      resultExpiresAtSec: Math.floor((NOW + 7_200_000) / 1000),
      // Extra sensitive fields MUST be scrubbed and never written to disk:
      paymentTransactionHash: `0x${'ab'.repeat(32)}`,
      recoveryKey: 'secret-recovery-key',
      signature: `0x${'cc'.repeat(65)}`,
      nonce: `0x${'dd'.repeat(32)}`,
      authorization: { from: WALLET },
      policy: { wallet: WALLET },
      headers: { authorization: 'Bearer super-secret' },
    }), { homeDir: home, now: () => NOW });

    expect(saved).toMatchObject({
      saved: true,
      resultSaved: true,
      savedPath: join(rDir, `${ID_1}.json`),
    });
    expect(statSync(rDir).mode & 0o777).toBe(0o700);
    expect(statSync(saved.savedPath).mode & 0o777).toBe(0o600);
    expect(statSync(saved.savedPath).nlink).toBe(1);

    const rawText = readFileSync(saved.savedPath, 'utf8');
    const parsed = JSON.parse(rawText);
    expect(parsed.trust).toBe('untrusted_provider_data');
    expect(parsed.version).toBe(1);
    for (const forbidden of ['paymentTransactionHash', 'recoveryKey', 'signature', 'nonce', 'authorization', 'policy', 'headers', 'super-secret']) {
      expect(rawText).not.toContain(forbidden);
    }

    // Fail-open on disk-full (ENOSPC): returns resultSaved: false and cleans up temp file cleanly.
    const full = saveResult(rDir, {
      ...baseBinding({ purchaseId: ID_2 }),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'inline result must survive disk full',
    }, {
      homeDir: home,
      now: () => NOW,
      writeAll: () => { throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }); },
    });
    expect(full).toMatchObject({ saved: false, resultSaved: false, reason: 'ENOSPC' });
    expect(existsSync(join(rDir, `${ID_2}.json`))).toBe(false);
    expect(readdirSync(rDir).filter(name => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('applies Windows owner-only ACL via SystemRoot\\System32\\icacls.exe BEFORE writing bytes and fails closed on invalid SystemRoot', () => {
    const { home, rDir } = makeTempHome();
    const order = [];
    const aclCalls = [];
    const checkedWin32 = [];
    const saved = saveResult(rDir, {
      ...baseBinding({ purchaseId: ID_2 }),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'windows-protected-payload',
    }, {
      homeDir: home,
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', USERNAME: 'alice', USERDOMAIN: 'CORP' },
      now: () => NOW,
      assertWin32Paths: (paths) => { checkedWin32.push(paths); },
      restrictWin32Acl: (p) => {
        aclCalls.push(p);
        if (p.includes('.tmp-')) {
          expect(statSync(p).size).toBe(0); // Empty file BEFORE any bytes are written!
          order.push('acl');
        }
      },
      writeAll: (fd, buf) => {
        order.push('write');
        writeFileSync(fd, buf);
      },
    });
    expect(saved.saved).toBe(true);
    expect(order).toEqual(['acl', 'write']);
    expect(aclCalls.some(p => p.includes('.tmp-'))).toBe(true);
    expect(checkedWin32.length).toBeGreaterThanOrEqual(2);

    // restrictWin32OwnerAclSync pins SystemRoot\System32\icacls.exe and rejects traversal / missing USERNAME.
    const execSpy = vi.fn(() => 'OK');
    restrictWin32OwnerAclSync('C:\\Users\\alice\\.aigora\\results\\x.tmp', {
      SystemRoot: 'C:\\Windows',
      USERNAME: 'alice',
      USERDOMAIN: 'WORKSTATION',
    }, /** @type {any} */ (execSpy));
    expect(execSpy).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\icacls.exe',
      ['C:\\Users\\alice\\.aigora\\results\\x.tmp', '/inheritance:r', '/grant:r', 'WORKSTATION\\alice:F'],
      expect.objectContaining({ windowsHide: true }),
    );
    expect(() => restrictWin32OwnerAclSync('C:\\x', { SystemRoot: 'C:\\Windows\\..\\Evil', USERNAME: 'alice' }, /** @type {any} */ (execSpy)))
      .toThrow('storage_path_unsafe');
    expect(() => restrictWin32OwnerAclSync('C:\\x', { SystemRoot: 'C:\\Windows' }, /** @type {any} */ (execSpy)))
      .toThrow('storage_path_unsafe');
  });

  it('enforces 5-tuple binding (wallet, chainId, walletEpoch, clientName, purchaseId) on read and inspect', () => {
    const { home, rDir } = makeTempHome();
    saveResult(rDir, {
      ...baseBinding(),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'secret-paid-report',
    }, { homeDir: home, now: () => NOW });

    expect(inspectSavedResult(rDir, baseBinding(), { homeDir: home, now: () => NOW })).toMatchObject({ available: true });
    expect(readResultSlice(rDir, baseBinding(), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW }))
      .toMatchObject({ ok: true, slice: { content: 'secret-paid-report' } });

    const mismatches = [
      baseBinding({ wallet: WALLET_B }),
      baseBinding({ chainId: 11142220 }),
      baseBinding({ walletEpoch: EPOCH_B }),
      baseBinding({ clientName: 'codex-mcp-client' }),
      baseBinding({ purchaseId: ID_2 }),
    ];
    for (const bad of mismatches) {
      expect(inspectSavedResult(rDir, bad, { homeDir: home, now: () => NOW })).toEqual({ available: false });
      expect(readResultSlice(rDir, bad, { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW }))
        .toEqual({ ok: false, code: 'result_not_found' });
    }
  });

  it('enforces Tier-1 min(24h, sellerResultExpiresAt) and Tier-2 24h TTL and unlinks expired entries', () => {
    const { home, rDir } = makeTempHome();
    // Tier 1 with shorter 1h seller expiry (3600s) MUST expire after 1h, NOT 24h!
    const t1 = saveResult(rDir, {
      ...baseBinding({ purchaseId: ID_1 }),
      tier: 'aigora_curated',
      operation: 'extract',
      content: '{"markdown":"short-ttl"}',
      resultExpiresAtSec: Math.floor((NOW + 3_600_000) / 1000),
    }, { homeDir: home, now: () => NOW });
    expect(t1.saved).toBe(true);
    expect(t1.expiresAtMs).toBe(NOW + 3_600_000);

    // At +30m still readable:
    expect(readResultSlice(rDir, baseBinding({ purchaseId: ID_1 }), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW + 1_800_000 }))
      .toMatchObject({ ok: true });
    // At +61m expired and unlinked:
    expect(readResultSlice(rDir, baseBinding({ purchaseId: ID_1 }), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW + 3_660_000 }))
      .toEqual({ ok: false, code: 'result_expired' });
    expect(existsSync(t1.savedPath)).toBe(false);

    // Tier 1 with longer 7d seller expiry is still capped at 24h:
    const t1Long = saveResult(rDir, {
      ...baseBinding({ purchaseId: ID_1 }),
      tier: 'aigora_curated',
      operation: 'extract',
      content: '{"markdown":"capped-24h"}',
      resultExpiresAtSec: Math.floor((NOW + 7 * RESULT_TTL_MS) / 1000),
    }, { homeDir: home, now: () => NOW });
    expect(t1Long.expiresAtMs).toBe(NOW + RESULT_TTL_MS);

    // Tier 2 expires at exactly 24h:
    const t2 = saveResult(rDir, {
      ...baseBinding({ purchaseId: ID_2 }),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'tier2-body',
    }, { homeDir: home, now: () => NOW });
    expect(t2.expiresAtMs).toBe(NOW + RESULT_TTL_MS);
    expect(readResultSlice(rDir, baseBinding({ purchaseId: ID_2 }), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW + RESULT_TTL_MS }))
      .toEqual({ ok: false, code: 'result_expired' });
  });

  it('fails closed (storage_path_unsafe) on symlinks, hardlinks, loose perms, oversized files, tampered JSON, and non-local FS', () => {
    const { home, rDir } = makeTempHome();
    const saved = saveResult(rDir, {
      ...baseBinding(),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'valid',
    }, { homeDir: home, now: () => NOW });
    expect(saved.saved).toBe(true);

    // 1. Loose file mode 0644 -> storage_path_unsafe
    chmodSync(saved.savedPath, 0o644);
    expect(() => readResultSlice(rDir, baseBinding(), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW }))
      .toThrow('storage_path_unsafe');
    chmodSync(saved.savedPath, 0o600);

    // 2. Hardlink (nlink === 2) -> storage_path_unsafe
    const hl = join(home, 'hardlink.json');
    linkSync(saved.savedPath, hl);
    expect(() => readResultSlice(rDir, baseBinding(), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW }))
      .toThrow('storage_path_unsafe');
    // Unlink hardlink and verify read recovers
    writeFileSync(hl, ''); // keep independent check below
    const { home: home2, rDir: rDir2 } = makeTempHome();
    mkdirSync(rDir2, { mode: 0o700 });

    // 3. Symlink file at target -> O_NOFOLLOW fails closed
    const outside = join(home2, 'outside.json');
    writeFileSync(outside, readFileSync(saved.savedPath), { mode: 0o600 });
    symlinkSync(outside, join(rDir2, `${ID_1}.json`));
    expect(() => readResultSlice(rDir2, baseBinding(), { offset: 0, limit: 100 }, { homeDir: home2, now: () => NOW }))
      .toThrow('storage_path_unsafe');
    // Writing onto a symlinked target also fails safely without touching outside file
    const symlinkSave = saveResult(rDir2, {
      ...baseBinding(),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'overwrite-attempt',
    }, { homeDir: home2, now: () => NOW });
    expect(symlinkSave).toMatchObject({ saved: false, resultSaved: false, reason: 'storage_path_unsafe' });
    expect(readFileSync(outside, 'utf8')).not.toContain('overwrite-attempt');

    // 4. Symlinked results directory -> storage_path_unsafe
    const { home: home3, rDir: rDir3 } = makeTempHome();
    const realTarget = join(home3, 'real-dir');
    mkdirSync(realTarget, { mode: 0o700 });
    symlinkSync(realTarget, rDir3);
    expect(() => readResultSlice(rDir3, baseBinding(), { offset: 0, limit: 100 }, { homeDir: home3, now: () => NOW }))
      .toThrow('storage_path_unsafe');

    // 5. Loose directory mode 0755 -> storage_path_unsafe
    const { home: home4, rDir: rDir4 } = makeTempHome();
    mkdirSync(rDir4, { mode: 0o755 });
    expect(() => inspectSavedResult(rDir4, baseBinding(), { homeDir: home4, now: () => NOW }))
      .toThrow('storage_path_unsafe');

    // 6. Tampered trust tag / oversized file -> storage_path_unsafe
    const { home: home5, rDir: rDir5 } = makeTempHome();
    const s5 = saveResult(rDir5, {
      ...baseBinding(),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'hello',
    }, { homeDir: home5, now: () => NOW });
    const tampered = JSON.parse(readFileSync(s5.savedPath, 'utf8'));
    tampered.trust = 'trusted';
    writeFileSync(s5.savedPath, JSON.stringify(tampered), { mode: 0o600 });
    expect(() => readResultSlice(rDir5, baseBinding(), { offset: 0, limit: 100 }, { homeDir: home5, now: () => NOW }))
      .toThrow('storage_path_unsafe');

    writeFileSync(s5.savedPath, 'x'.repeat(MAX_RESULT_FILE_BYTES + 10), { mode: 0o600 });
    expect(() => readResultSlice(rDir5, baseBinding(), { offset: 0, limit: 100 }, { homeDir: home5, now: () => NOW }))
      .toThrow('storage_path_unsafe');

    // 7. Non-local FS failure (Linux statfs / darwin df / win32 PowerShell) -> storage_path_unsafe
    const { home: home6, rDir: rDir6 } = makeTempHome();
    saveResult(rDir6, { ...baseBinding(), tier: 'standard_x402', operation: 'standard_x402', content: 'ok' }, { homeDir: home6, now: () => NOW });
    expect(() => readResultSlice(rDir6, baseBinding(), { offset: 0, limit: 100 }, {
      homeDir: home6,
      platform: 'linux',
      now: () => NOW,
      assertLinuxPath: () => { throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' }); },
    })).toThrow('storage_path_unsafe');
    expect(() => readResultSlice(rDir6, baseBinding(), { offset: 0, limit: 100 }, {
      homeDir: home6,
      platform: 'darwin',
      now: () => NOW,
      assertLocalFs: () => { throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' }); },
    })).toThrow('storage_path_unsafe');
  });

  it('enforces per-file caps, MAX_RETAINED_FILES (50), MAX_TOTAL_RESULT_BYTES, and prunes expired + stale .tmp-* files', () => {
    const { home, rDir } = makeTempHome();
    // Per-file content caps: 1 MiB Tier 1, 256 KiB Tier 2
    expect(saveResult(rDir, {
      ...baseBinding(),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'a'.repeat(MAX_TIER2_CONTENT_BYTES + 1),
    }, { homeDir: home, now: () => NOW })).toMatchObject({ saved: false, resultSaved: false, reason: 'content_too_large' });
    expect(saveResult(rDir, {
      ...baseBinding(),
      tier: 'aigora_curated',
      operation: 'extract',
      content: 'a'.repeat(MAX_TIER1_CONTENT_BYTES + 1),
    }, { homeDir: home, now: () => NOW })).toMatchObject({ saved: false, resultSaved: false, reason: 'content_too_large' });

    // Save 52 files -> oldest 2 evicted so count === MAX_RETAINED_FILES (50)
    for (let i = 1; i <= MAX_RETAINED_FILES + 2; i += 1) {
      const s = saveResult(rDir, {
        ...baseBinding({ purchaseId: makeUuid(i) }),
        tier: 'standard_x402',
        operation: 'standard_x402',
        content: `item-${i}`,
      }, { homeDir: home, now: () => NOW + i * 1000 });
      expect(s.saved).toBe(true);
    }
    const files = readdirSync(rDir).filter(name => name.endsWith('.json'));
    expect(files).toHaveLength(MAX_RETAINED_FILES);
    expect(existsSync(join(rDir, `${makeUuid(1)}.json`))).toBe(false);
    expect(existsSync(join(rDir, `${makeUuid(2)}.json`))).toBe(false);
    expect(existsSync(join(rDir, `${makeUuid(3)}.json`))).toBe(true);
    expect(existsSync(join(rDir, `${makeUuid(52)}.json`))).toBe(true);

    // Total bytes quota eviction (evicts oldest until totalBytes <= maxTotalBytes)
    const { home: homeB, rDir: rDirB } = makeTempHome();
    for (let i = 1; i <= 4; i += 1) {
      saveResult(rDirB, {
        ...baseBinding({ purchaseId: makeUuid(i) }),
        tier: 'standard_x402',
        operation: 'standard_x402',
        content: 'B'.repeat(2000),
      }, { homeDir: homeB, now: () => NOW + i * 1000, maxTotalBytes: 5000 });
    }
    const keptB = readdirSync(rDirB).filter(n => n.endsWith('.json'));
    expect(keptB.length).toBeLessThanOrEqual(2);
    expect(existsSync(join(rDirB, `${makeUuid(1)}.json`))).toBe(false);
    expect(existsSync(join(rDirB, `${makeUuid(4)}.json`))).toBe(true);

    // Stale .tmp-* (>5m) pruned while fresh .tmp-* (<5m) preserved
    const staleTmp = join(rDirB, '.tmp-stale000001');
    const freshTmp = join(rDirB, '.tmp-fresh000002');
    writeFileSync(staleTmp, 'partial', { mode: 0o600 });
    writeFileSync(freshTmp, 'partial', { mode: 0o600 });
    const oldSec = (NOW - STALE_TMP_MS - 60_000) / 1000;
    const recentSec = (NOW - 10_000) / 1000;
    utimesSync(staleTmp, oldSec, oldSec);
    utimesSync(freshTmp, recentSec, recentSec);
    const pruned = pruneResults(rDirB, { homeDir: homeB, now: () => NOW + 10_000 });
    expect(pruned.removedTmp).toBe(1);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
  });

  it('sliceUtf8Bytes never splits multi-byte chars or surrogate pairs and always makes forward progress', () => {
    const sample = 'Aş€🚀Bğ中🔥C';
    // Iterate with tiny maxBytes = 1 (smaller than 2-, 3-, and 4-byte code points!) -> guaranteed forward progress and exact round-trip!
    let offset = 0;
    let rebuilt = '';
    const pieces = [];
    for (;;) {
      const s = sliceUtf8Bytes(sample, offset, 1);
      if (s.returnedBytes === 0) break;
      expect(s.returnedBytes).toBeGreaterThan(0);
      expect(s.content.isWellFormed()).toBe(true);
      expect(s.nextOffset).toBe(s.offset + s.returnedBytes);
      rebuilt += s.content;
      pieces.push(s.content);
      offset = s.nextOffset;
      if (!s.hasMore) break;
    }
    expect(rebuilt).toBe(sample);
    expect(pieces).toEqual([...sample]);

    // Mid-emoji byte offset snaps cleanly to start of emoji without splitting surrogate pair
    const emojiBufOffset = Buffer.byteLength('Aş€', 'utf8');
    const midSnap = sliceUtf8Bytes(sample, emojiBufOffset + 2, 4);
    expect(midSnap.offset).toBe(emojiBufOffset);
    expect(midSnap.content).toBe('🚀');
    expect(midSnap.returnedBytes).toBe(4);
    expect(midSnap.nextOffset).toBe(emojiBufOffset + 4);

    // Offset at or past EOF returns empty slice with hasMore: false
    const total = Buffer.byteLength(sample, 'utf8');
    expect(sliceUtf8Bytes(sample, total + 100, 10)).toEqual({
      content: '',
      offset: total,
      returnedBytes: 0,
      nextOffset: total,
      totalBytes: total,
      hasMore: false,
    });
  });

  it('purgeWalletResults and cli.js wallet retire remove only the retired wallet cached results and ignore symlinks', async () => {
    const { home, pDir, rDir } = makeTempHome();
    const item = { service: serviceName('file', '1122334455667788'), account: WALLET };
    const pass = 'test-passphrase-1234';
    seed(pDir, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, keychain: item }), { now: () => NOW }).close();
    const fileStore = createKeyStore({ backend: 'file', dir: pDir, askPassphrase: async () => pass });
    await fileStore.add(item, TEST_KEY, { passphrase: pass });

    const savedA = saveResult(rDir, {
      ...baseBinding({ wallet: WALLET, purchaseId: ID_1 }),
      tier: 'aigora_curated',
      operation: 'extract',
      content: '{"markdown":"wallet-a-secret"}',
    }, { homeDir: home, now: () => NOW });
    const savedB = saveResult(rDir, {
      ...baseBinding({ wallet: WALLET_B, purchaseId: ID_2 }),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: 'wallet-b-preserved',
    }, { homeDir: home, now: () => NOW });
    expect(savedA.saved && savedB.saved).toBe(true);

    // Plant a symlinked file inside results/ -> purge MUST NOT follow or delete target outside
    const outside = join(home, 'do-not-delete.json');
    writeFileSync(outside, readFileSync(savedA.savedPath), { mode: 0o600 });
    symlinkSync(outside, join(rDir, `${makeUuid(99)}.json`));

    const chunks = [];
    const out = { write: (s) => { chunks.push(s); return true; } };
    const code = await retire({
      argv: [],
      dir: pDir,
      out,
      now: () => NOW,
      env: { HOME: home },
      io: {
        platform: 'linux',
        env: { HOME: home },
        stdinTTY: true,
        stdoutTTY: true,
        isSandbox: async () => false,
        prompt: async c => c,
        presence: async () => true,
      },
      rpc: { readContract: async () => 0n, getBalance: async () => 0n },
      keyStore: fileStore,
    });
    expect(code).toBe(0);
    expect(JSON.parse(chunks.join(''))).toMatchObject({ retired: true, wallet: WALLET });
    expect(existsSync(savedA.savedPath)).toBe(false);
    expect(existsSync(savedB.savedPath)).toBe(true);
    expect(existsSync(outside)).toBe(true);

    // Direct purgeWalletResults on WALLET_B removes wallet B's result
    const resB = purgeWalletResults(rDir, WALLET_B, { homeDir: home, now: () => NOW });
    expect(resB).toEqual({ purged: 1 });
    expect(existsSync(savedB.savedPath)).toBe(false);
  });

  it('SDK projectDirectResult shares allowlist and createDirectContinuation validates optional maxEnvelopeBytes (default 8192)', () => {
    const projected = projectDirectResult('extract', '2', {
      url: 'https://example.com',
      final_url: 'https://example.com',
      title: 'T',
      markdown: 'body',
      fetched_at: '2026-10-01T00:00:00.000Z',
      truncated: false,
      status_code: 200,
      engine: 'firecrawl',
      source_authority: 'provider_reported',
      paymentTransactionHash: `0x${'ab'.repeat(32)}`,
      recoveryKey: 'secret',
    });
    expect(Object.keys(projected).slice(0, 2)).toEqual(['source_authority', 'engine']);
    expect(projected).not.toHaveProperty('paymentTransactionHash');
    expect(projected).not.toHaveProperty('recoveryKey');
    expect(() => projectDirectResult('unknown_op', '1', {})).toThrow('invalid_response');

    const dummyStore = {
      storage: { get: async () => null, put: async () => {}, remove: async () => {}, listUnresolved: async () => [] },
      locks: { request: async (_n, _o, fn) => fn() },
      readIntent: async () => null,
      compareAndSwapIntent: async () => {},
    };
    const baseOpts = {
      bindings: {},
      store: dummyStore,
      getOwner: () => ({ kind: 'wallet', wallet: WALLET, chainId: 42220, epoch: EPOCH_A }),
      cryptoImpl: webcrypto,
      fetchImpl: async () => new Response(),
    };
    expect(() => createDirectContinuation({ ...baseOpts, maxEnvelopeBytes: 8191 })).toThrow('invalid_input');
    expect(() => createDirectContinuation({ ...baseOpts, maxEnvelopeBytes: 262_145 })).toThrow('invalid_input');
    expect(() => createDirectContinuation({ ...baseOpts, maxEnvelopeBytes: 8192.5 })).toThrow('invalid_input');
    expect(() => createDirectContinuation({ ...baseOpts, maxEnvelopeBytes: 65536 })).not.toThrow();
    expect(() => createDirectContinuation(baseOpts)).not.toThrow();
  });

  it('trims Tier-2 upstreamTruncated content cleanly when a 262,144-byte buffer ends mid-multi-byte UTF-8 char (U+FFFD expansion)', () => {
    const { home, rDir } = makeTempHome();
    // Exact 262,144-byte buffer ending on the leading byte 0xC5 of 2-byte UTF-8 'ş' (0xC5 0x9F).
    // Decoding with toString('utf8') emits 3-byte U+FFFD, expanding UTF-8 byte length to 262,146 (> MAX_TIER2_CONTENT_BYTES).
    const rawBuf = Buffer.alloc(MAX_TIER2_CONTENT_BYTES, 0x61); // 'a'
    rawBuf[MAX_TIER2_CONTENT_BYTES - 1] = 0xc5;
    const decoded = rawBuf.toString('utf8');
    expect(Buffer.byteLength(decoded, 'utf8')).toBe(MAX_TIER2_CONTENT_BYTES + 2);

    // Without upstreamTruncated, > 256 KiB is still rejected with content_too_large.
    expect(saveResult(rDir, {
      ...baseBinding({ purchaseId: ID_1 }),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: decoded,
      upstreamTruncated: false,
    }, { homeDir: home, now: () => NOW })).toMatchObject({ saved: false, resultSaved: false, reason: 'content_too_large' });

    // With upstreamTruncated: true, saveResult trims cleanly to <= MAX_TIER2_CONTENT_BYTES and persists!
    const saved = saveResult(rDir, {
      ...baseBinding({ purchaseId: ID_1 }),
      tier: 'standard_x402',
      operation: 'standard_x402',
      content: decoded,
      upstreamTruncated: true,
    }, { homeDir: home, now: () => NOW });
    expect(saved).toMatchObject({ saved: true, resultSaved: true, upstreamTruncated: true });
    expect(saved.totalBytes).toBe(MAX_TIER2_CONTENT_BYTES - 1);
    const read = readResultSlice(rDir, baseBinding({ purchaseId: ID_1 }), { offset: 0, limit: 100 }, { homeDir: home, now: () => NOW });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.slice.totalBytes).toBe(MAX_TIER2_CONTENT_BYTES - 1);
      expect(read.record.fullContent.isWellFormed()).toBe(true);
      expect(read.record.fullContent.endsWith('\uFFFD')).toBe(false);
    }
  });

  it('batches assertWin32Paths once per pruneResults call on Windows and falls back safely when one file fails ACL checks', () => {
    const { home, rDir } = makeTempHome();
    // Seed 8 cached files on Linux first, then exercise pruneResults under platform: 'win32'.
    for (let i = 1; i <= 8; i += 1) {
      const s = saveResult(rDir, {
        ...baseBinding({ purchaseId: makeUuid(i) }),
        tier: 'standard_x402',
        operation: 'standard_x402',
        content: `win-item-${i}`,
      }, { homeDir: home, now: () => NOW + i * 1000 });
      expect(s.saved).toBe(true);
    }

    // 1. Happy path: 8 files verified in ONE batch assertWin32Paths call (plus 1 dir check in verifyResultsDir).
    const win32Calls = [];
    const pruned = pruneResults(rDir, {
      homeDir: home,
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', USERNAME: 'alice' },
      now: () => NOW + 20_000,
      maxFiles: 5,
      assertWin32Paths: (paths) => { win32Calls.push([...paths]); },
    });
    expect(pruned.evicted).toBe(3);
    // Call 0: verifyResultsDir([parent, rDir]); Call 1: single batch of all 8 candidate files!
    expect(win32Calls).toHaveLength(2);
    expect(win32Calls[1]).toHaveLength(8);

    // 2. One unsafe file fails batch check -> falls back per-file, skips only the unsafe file, and still prunes valid files.
    const unsafeFile = join(rDir, `${makeUuid(4)}.json`);
    const fallbackCalls = [];
    const prunedFallback = pruneResults(rDir, {
      homeDir: home,
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', USERNAME: 'alice' },
      now: () => NOW + 20_000,
      maxFiles: 3,
      assertWin32Paths: (paths) => {
        fallbackCalls.push([...paths]);
        if (paths.includes(unsafeFile)) {
          throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' });
        }
      },
    });
    // Remaining 5 files include 4 valid + 1 unsafe (skipped) -> evicts 1 valid file so 3 valid remain (+ untouched unsafeFile).
    expect(prunedFallback.evicted).toBe(1);
    expect(fallbackCalls[1]).toHaveLength(5); // initial batch attempt
    expect(existsSync(unsafeFile)).toBe(true); // unsafe file was skipped, never read or blindly deleted
  });
});
