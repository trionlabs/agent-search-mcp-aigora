// Story 3.2 (US-M6-LW-008): the atomic spend ledger and `aigora-pay log`.
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { openLedger, openLedgerAsync } from '../src/ledger.js';
import { evaluate, fingerprint, recheck } from '../src/policy.js';
import { ROW, ROWS } from '../src/chain.js';
import { log } from '../src/cli.js';
import { ALIAS, AGENT_DOC_ID, NOW, PROFILES, WALLET, bytes, candidate, context, details, policy, record, seed, sha } from './helpers/fixtures.js';

const run = promisify(execFile);
const child = fileURLToPath(new URL('./helpers/ledgerChild.mjs', import.meta.url));
const payDir = () => join(mkdtempSync(join(tmpdir(), 'aigora-pay-')), '.aigora', 'pay');
let clock = NOW;
const now = () => clock;
function open(options = {}) {
  clock = NOW;
  const dir = payDir();
  return { dir, ledger: seed(dir, policy(), { now, ...options }) };
}
const input = (overrides = {}) => ({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details(), ...overrides });
const rows = dir => {
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT * FROM payments ORDER BY id').all(); } finally { db.close(); }
};
const query = (overrides = {}) => ({ wallet: WALLET, seller: AGENT_DOC_ID, alias: ALIAS, daySinceMs: NOW - 86_400_000,
  totalSinceMs: policy().validFromMs, burstSinceMs: NOW - 60_000, approvalsSinceMs: policy().validFromMs, ...overrides });
/** Reserve one auto-approved payment: a human first approves the seller (A3), then signs. */
function approveSeller(ledger) {
  const { rowId } = ledger.reserve(evaluate(input()), record({ human: true, purchaseId: 'first', nonce: `0x${'1'.repeat(64)}` }));
  ledger.markSigned({ rowId, nonce: `0x${'1'.repeat(64)}`, payTo: candidate().payTo, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: details().validBefore }, recheck(ROWS));
  clock += 61_000;
}

describe('reserve()', () => {
  it('re-decides on fresh state and inserts one approved row with everything the spine lists', () => {
    const { dir, ledger } = open();
    approveSeller(ledger);
    const { decision, rowId } = ledger.reserve(evaluate(input()), record());
    expect(decision).toMatchObject({ result: 'auto' });
    const row = rows(dir).find(r => r.id === rowId);
    expect(row).toMatchObject({ wallet: WALLET, chain_id: 11142220, purchase_id: 'purchase-1', intent_digest: 'f'.repeat(64),
      seller: AGENT_DOC_ID, service_doc_id: 'service-opaque-01', input_sha256: 'd'.repeat(64), service_key: ALIAS,
      pay_to: candidate().payTo, payee_association: 'registered_agent_wallet', amount_atomic: 50000, terms_hash: 'e'.repeat(64),
      fingerprint: fingerprint(candidate()), decided_by: 'policy', reasons: '[]', status: 'approved', outcome: null, created_at: clock });
    expect(JSON.parse(row.binding_json)).toEqual(candidate());
  });

  it('inserts nothing on a stop, and an unconsumed ask becomes decision_changed', () => {
    const { dir, ledger } = open();
    expect(ledger.reserve(evaluate(input()), record())).toEqual({ decision: { result: 'stop', code: 'decision_changed' } });
    expect(ledger.reserve(evaluate(input({ context: context({ listedPriceAtomic: '1' }) })), record({ human: true })))
      .toEqual({ decision: { result: 'stop', code: 'price_mismatch' } });
    expect(rows(dir)).toEqual([]);
    const { decision } = ledger.reserve(evaluate(input()), record({ human: true }));
    expect(decision).toMatchObject({ result: 'ask', codes: ['new_seller_or_terms'] });
    expect(rows(dir)).toMatchObject([{ decided_by: 'human', reasons: '["new_seller_or_terms"]' }]);
  });

  it("releases the same purchase's older approved rows, and only those", () => {
    const { dir, ledger } = open();
    ledger.reserve(evaluate(input()), record({ human: true }));
    ledger.reserve(evaluate(input()), record({ human: true, purchaseId: 'other', nonce: `0x${'2'.repeat(64)}` }));
    ledger.reserve(evaluate(input()), record({ human: true, nonce: `0x${'3'.repeat(64)}` }));
    expect(rows(dir).map(r => [r.purchase_id, r.status])).toEqual([['purchase-1', 'released'], ['other', 'approved'], ['purchase-1', 'approved']]);
  });

  it("does not let a purchase's abandoned reservation block its own retry; other purchases and signed rows still count", () => {
    clock = NOW;
    const dir = payDir();
    const ledger = seed(dir, policy({ caps: { perCallAtomic: '100000', dailyAtomic: '100000', totalAtomic: '100000' } }), { now });
    const big = candidate({ amount: '100000' });
    const decideFor = purchaseId => evaluate(input({ context: context({ candidate: big, listedPriceAtomic: '100000' }),
      details: details(big, { purchaseId }) }));
    const pay = (purchaseId, digit) => ledger.reserve(decideFor(purchaseId), record({ human: true, purchaseId, nonce: `0x${digit.repeat(64)}` }));
    expect(pay('p', '1').rowId).toBeTypeOf('number'); // then a crash: neither signed nor released
    expect(pay('p', '2').rowId).toBeTypeOf('number');
    expect(ledger.check(decideFor('p'), 'p')).toMatchObject({ result: 'ask' });
    expect(ledger.check(decideFor('q'), 'q')).toEqual({ result: 'stop', code: 'daily_cap_reached' });
    clock += 25 * 3_600_000;
    const { rowId } = pay('p', '3');
    expect(rowId).toBeTypeOf('number');
    expect(pay('q', '4').decision).toEqual({ result: 'stop', code: 'daily_cap_reached' });
    expect(rows(dir).map(r => [r.purchase_id, r.status])).toEqual([['p', 'released'], ['p', 'released'], ['p', 'approved']]);
    ledger.markSigned({ rowId, nonce: `0x${'3'.repeat(64)}`, payTo: big.payTo, amount: '100000', chainId: 11142220, validAfter: '0', validBefore: details().validBefore }, recheck(ROWS));
    clock += 25 * 3_600_000;
    expect(pay('p', '5').decision).toEqual({ result: 'stop', code: 'total_cap_reached' });
    expect(pay('q', '6').decision).toEqual({ result: 'stop', code: 'total_cap_reached' });
  });

  it('re-reads the policy bytes on every pass: an edit outside the CLI stops the next payment', () => {
    const { dir, ledger } = open();
    writeFileSync(join(dir, 'policy.json'), bytes(policy({ caps: { perCallAtomic: '100000', dailyAtomic: '100000', totalAtomic: '100000' } })));
    expect(ledger.reserve(evaluate(input()), record({ human: true })).decision).toEqual({ result: 'stop', code: 'policy_untrusted' });
  });

  it('lets two processes race near a cap without ever passing it together', async () => {
    const { dir } = open();
    const results = await Promise.all(['a', 'b'].map(name => run(process.execPath, [child, dir, name, '10'])));
    const got = results.map(r => Number(r.stdout));
    const live = rows(dir).filter(r => r.status !== 'released');
    expect(got[0] + got[1]).toBe(5);
    expect(live.reduce((sum, r) => sum + BigInt(r.amount_atomic), 0n)).toBe(1_000_000n);
  }, 30_000);
});

describe('burst freeze', () => {
  function burst() {
    const env = open();
    approveSeller(env.ledger);
    for (let i = 0; i < 5; i++) {
      expect(env.ledger.reserve(evaluate(input()), record({ purchaseId: `p${i}`, nonce: `0x${String(i).repeat(64)}` })).rowId).toBeTypeOf('number');
    }
    return env;
  }
  it('commits a freeze (actor burst) from a dry run, and it persists', () => {
    const { dir, ledger } = burst();
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'stop', code: 'burst_frozen' });
    expect(rows(dir)).toHaveLength(6);
    ledger.close();
    const reopened = openLedger(dir, { now });
    expect(reopened.events().at(-1)).toMatchObject({ kind: 'freeze', actor: 'burst', wallet: WALLET });
    clock += 3_600_000;
    expect(reopened.check(evaluate(input()))).toEqual({ result: 'stop', code: 'wallet_frozen' });
  });
  it('commits the freeze from inside reserve() too, without the payment row', () => {
    const { dir, ledger } = burst();
    expect(ledger.reserve(evaluate(input()), record({ purchaseId: 'p6' })).decision).toMatchObject({ code: 'burst_frozen' });
    expect(rows(dir)).toHaveLength(6);
    expect(ledger.snapshot(query()).frozen).toBe(true);
  });
  it('does not count released rows', () => {
    const { ledger } = burst();
    const ids = ledger.payments().filter(p => p.status === 'approved').map(p => p.id);
    expect(ledger.release(ids)).toBe(5);
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'auto' });
  });
});

describe('markSigned()', () => {
  const signing = (rowId, overrides = {}) => ({ rowId, nonce: details().nonce, payTo: candidate().payTo, amount: '50000', chainId: 11142220,
    validAfter: '0', validBefore: details().validBefore, ...overrides });
  it('moves approved to signed once, only on an exact match including valid_before (changes() = 1) and enforces validAfter < validBefore', () => {
    const { dir, ledger } = open();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    for (const bad of [{ nonce: `0x${'8'.repeat(64)}` }, { payTo: `0x${'e'.repeat(40)}` }, { amount: '50001' }, { rowId: rowId + 1 }, { chainId: 42220 },
      { validBefore: String(BigInt(details().validBefore) + 1n) }]) {
      expect(() => ledger.markSigned(signing(rowId, bad), recheck(ROWS))).toThrow('reservation_mismatch');
    }
    for (const badWindow of [
      { validAfter: details().validBefore, validBefore: details().validBefore },
      { validAfter: String(BigInt(details().validBefore) + 1n), validBefore: details().validBefore },
      { validAfter: 'bad', validBefore: details().validBefore },
      { validAfter: '0', validBefore: undefined },
    ]) {
      expect(() => ledger.markSigned(signing(rowId, badWindow), recheck(ROWS))).toThrow('typed_data_refused');
    }
    ledger.markSigned(signing(rowId, { payTo: candidate().payTo.toUpperCase().replace('0X', '0x') }), recheck(ROWS));
    expect(() => ledger.markSigned(signing(rowId), recheck(ROWS))).toThrow('reservation_mismatch');
    expect(rows(dir)[0].status).toBe('signed');
  });
  it('lets a freeze during signing win', () => {
    const { ledger } = open();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
    expect(() => ledger.markSigned(signing(rowId), recheck(ROWS))).toThrow('wallet_frozen');
    ledger.addEvent({ wallet: WALLET, kind: 'unfreeze' });
    ledger.markSigned(signing(rowId), recheck(ROWS));
  });
  it('re-checks S1: an untrusted policy refuses', () => {
    const { dir, ledger } = open();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    writeFileSync(join(dir, 'policy.json'), bytes(policy({ burst: { count: 1, windowSeconds: 60 } })));
    expect(() => ledger.markSigned(signing(rowId), recheck(ROWS))).toThrow('policy_untrusted');
  });
  it('refuses markSigned with policy_changed when trusted policy changes mid-approval', () => {
    const { dir, ledger } = open();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    const tightened = policy({ caps: { perCallAtomic: '10000', dailyAtomic: '100000', totalAtomic: '1000000' } });
    ledger.writePolicy({ wallet: WALLET, bytes: bytes(tightened) });
    expect(() => ledger.markSigned(signing(rowId), recheck(ROWS))).toThrow('policy_changed');
    expect(rows(dir)[0].status).toBe('approved');
  });
  it('refuses markSigned with policy_expired when policy validity window has passed or has not started', () => {
    const { dir, ledger } = open();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    const p = policy();
    clock = p.validUntilMs;
    expect(() => ledger.markSigned(signing(rowId), recheck(ROWS))).toThrow('policy_expired');
    clock = p.validFromMs - 1;
    expect(() => ledger.markSigned(signing(rowId), recheck(ROWS))).toThrow('policy_expired');
    expect(rows(dir)[0].status).toBe('approved');
  });
  it("records a human-decided payment's approval, and renews it in a new window", () => {
    const { dir, ledger } = open();
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'ask', codes: ['new_seller_or_terms'] });
    approveSeller(ledger);
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'auto' });
    const renewed = policy({ validFromMs: clock });
    writeFileSync(join(dir, 'policy.json'), bytes(renewed));
    ledger.addEvent({ wallet: WALLET, kind: 'policy_changed', detail: { policySha256: sha(bytes(renewed)) } });
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'ask', codes: ['new_seller_or_terms'] });
    const nonce = `0x${'4'.repeat(64)}`;
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true, purchaseId: 'again', nonce }));
    ledger.markSigned(signing(rowId, { nonce }), recheck(ROWS));
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'auto' });
  });
});

describe('sums, release and events', () => {
  it('counts every non-released row, as decimal strings, "0" when empty', () => {
    const { ledger } = open();
    expect(ledger.snapshot(query())).toMatchObject({ spentDayAtomic: '0', spentTotalAtomic: '0', burstCount: 0, approvals: [] });
    const a = ledger.reserve(evaluate(input()), record({ human: true })).rowId;
    const b = ledger.reserve(evaluate(input()), record({ human: true, purchaseId: 'b', nonce: `0x${'2'.repeat(64)}` })).rowId;
    expect(ledger.snapshot(query())).toMatchObject({ spentDayAtomic: '100000', spentTotalAtomic: '100000', burstCount: 2 });
    expect(ledger.release([b, a + 1000])).toBe(1);
    expect(ledger.release([b])).toBe(0);
    expect(ledger.snapshot(query())).toMatchObject({ spentDayAtomic: '50000', burstCount: 1 });
    expect(ledger.snapshot(query({ daySinceMs: clock }))).toMatchObject({ spentDayAtomic: '0', spentTotalAtomic: '50000' });
  });
  it('release touches only approved rows', () => {
    const { ledger } = open();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    ledger.markSigned({ rowId, nonce: details().nonce, payTo: candidate().payTo, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: details().validBefore }, recheck(ROWS));
    expect(ledger.release([rowId])).toBe(0);
    expect(ledger.payments()[0].status).toBe('signed');
  });
  it('sums live signed (including non-expired closed_unpaid) and competing approved rows in inFlightAtomic, excluding own rowId', () => {
    const { dir, ledger } = open();
    const sign = (purchaseId, nonce, validBefore) => {
      const { rowId } = ledger.reserve(evaluate(input()), record({ human: true, purchaseId, nonce, validBefore }));
      expect(rowId, purchaseId).toBeTypeOf('number');
      ledger.markSigned({ rowId, nonce, payTo: candidate().payTo, amount: '50000', chainId: 11142220, validAfter: '0', validBefore }, recheck(ROWS));
      return rowId;
    };
    expect(ledger.inFlightAtomic(WALLET)).toBe('0');
    const s = Math.floor(NOW / 1000);
    sign('expired', `0x${'2'.repeat(64)}`, String(s + 60));
    const unpaidExpired = sign('unpaid-expired', `0x${'6'.repeat(64)}`, String(s + 60));
    clock = NOW + 61_000;
    const liveValidBefore = String(s + 300);
    sign('live', `0x${'1'.repeat(64)}`, liveValidBefore);
    const settled = sign('settled', `0x${'3'.repeat(64)}`, liveValidBefore);
    const unpaidLive = sign('unpaid-live', `0x${'5'.repeat(64)}`, liveValidBefore);
    const { rowId: unsignedRowId } = ledger.reserve(evaluate(input()), record({ human: true, purchaseId: 'unsigned', nonce: `0x${'4'.repeat(64)}`, validBefore: liveValidBefore }));
    expect(unsignedRowId).toBeTypeOf('number');
    const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
    db.prepare("UPDATE payments SET outcome='finalized' WHERE id=?").run(settled);
    db.prepare("UPDATE payments SET outcome='closed_unpaid' WHERE id IN (?, ?)").run(unpaidLive, unpaidExpired);
    db.close();
    // Includes live (50k) + non-expired closed_unpaid (50k) + live approved unsigned (50k) = 150k.
    expect(ledger.inFlightAtomic(WALLET)).toBe('150000');
    expect(ledger.inFlightRows(WALLET)).toHaveLength(3);
    // Excluding unsigned's own rowId leaves live + non-expired closed_unpaid = 100k.
    expect(ledger.inFlightAtomic(WALLET, { excludeRowId: unsignedRowId })).toBe('100000');
    expect(ledger.inFlightRows(WALLET, { excludeRowId: unsignedRowId })).toHaveLength(2);
    // Invalid validBefore in reserve fails with typed_data_refused.
    for (const badValidBefore of ['0', '-1', 'bad', undefined]) {
      expect(() => ledger.reserve(evaluate(input()), record({ human: true, purchaseId: 'bad-vb', nonce: `0x${'7'.repeat(64)}`, validBefore: badValidBefore })))
        .toThrow('typed_data_refused');
    }
    // Once clock advances past valid_before, expired rows (including closed_unpaid) drop out.
    clock = NOW + 301_000;
    expect(ledger.inFlightAtomic(WALLET)).toBe('0');
    expect(ledger.inFlightRows(WALLET)).toEqual([]);
  });
  it('takes "latest" and the frozen state by the greatest id, not by time', () => {
    const { ledger } = open();
    clock = NOW + 10_000; ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
    clock = NOW - 10_000; ledger.addEvent({ wallet: WALLET, kind: 'unfreeze' });
    expect(ledger.snapshot(query()).frozen).toBe(false);
    ledger.addEvent({ wallet: WALLET, kind: 'closed' });
    expect(ledger.snapshot(query()).lifecycle).toBe('closed');
    expect(() => ledger.addEvent({ wallet: WALLET, kind: 'unfreeze', actor: 'burst' })).toThrow();
  });
});

describe('writePolicy() (Story 3.4)', () => {
  it('publishes the bytes and their trusted copy in one transaction', () => {
    const { dir, ledger } = open();
    const lower = bytes(policy({ caps: { perCallAtomic: '10000', dailyAtomic: '100000', totalAtomic: '100000' } }));
    ledger.writePolicy({ wallet: WALLET, bytes: lower });
    expect(readFileSync(join(dir, 'policy.json'))).toEqual(lower);
    expect(statSync(join(dir, 'policy.json')).mode & 0o777).toBe(0o600);
    expect(ledger.trustedPolicy()).toEqual(lower);
    expect(ledger.events().at(-1)).toMatchObject({ kind: 'policy_changed', actor: 'user', wallet: WALLET });
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'ask' });
  });
  it('restores the old file when the transaction fails, and stays trusted', () => {
    const { dir, ledger } = open();
    const before = readFileSync(join(dir, 'policy.json')), events = ledger.events().length;
    expect(() => ledger.writePolicy({ wallet: WALLET, bytes: bytes(policy({ burst: { count: 1, windowSeconds: 60 } })), kind: 'bogus' })).toThrow();
    expect(readFileSync(join(dir, 'policy.json'))).toEqual(before);
    expect(ledger.events()).toHaveLength(events);
    expect(ledger.check(evaluate(input()))).toMatchObject({ result: 'ask' });
  });
  it('restores the old file before ROLLBACK when COMMIT fails with SQLITE_BUSY under a concurrent reader lock', () => {
    const { dir, ledger: seeded } = open();
    const before = readFileSync(join(dir, 'policy.json'));
    const events = seeded.events().length;
    seeded.close();

    // Open with short busyTimeoutMs so COMMIT fails quickly when blocked by a concurrent reader SHARED lock.
    const writer = openLedger(dir, { now, busyTimeoutMs: 50 });
    const reader = new DatabaseSync(join(dir, 'ledger.sqlite'));
    try {
      // Acquire SHARED lock on reader: BEGIN IMMEDIATE (RESERVED) + INSERT succeed, then COMMIT (EXCLUSIVE) fails SQLITE_BUSY!
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM events').get();
      const updated = bytes(policy({ caps: { perCallAtomic: '10000', dailyAtomic: '100000', totalAtomic: '100000' } }));
      expect(() => writer.writePolicy({ wallet: WALLET, bytes: updated })).toThrow(/locked|busy/i);
      reader.exec('ROLLBACK');

      // policy.json MUST be restored to `before`, no temp files left behind, and ledger stays trusted.
      expect(readFileSync(join(dir, 'policy.json'))).toEqual(before);
      expect(readdirSync(dir).filter(name => name.startsWith('.policy-'))).toEqual([]);
      expect(writer.events()).toHaveLength(events);
      expect(writer.check(evaluate(input()))).toMatchObject({ result: 'ask' });
    } finally {
      try { reader.close(); } catch {}
      writer.close();
    }
  });
  it('keeps no trusted copy for a hand-edited file', () => {
    const { dir, ledger } = open();
    const trusted = ledger.trustedPolicy();
    writeFileSync(join(dir, 'policy.json'), bytes(policy({ mainWallet: `0x${'9'.repeat(40)}` })));
    expect(ledger.trustedPolicy()).toEqual(trusted);
    expect(ledger.check(evaluate(input()))).toEqual({ result: 'stop', code: 'policy_untrusted' });
  });
});

describe('open and reopen', () => {
  it('reopens with FULL sync, fullfsync and a busy timeout of at least 10 s', () => {
    const { dir, ledger } = open();
    ledger.close();
    const settings = openLedger(dir).settings();
    expect(settings.synchronous).toBe(2);
    expect(settings.busyTimeout).toBeGreaterThanOrEqual(10_000);
    if (process.platform === 'darwin') expect(settings.fullfsync).toBe(1);
  });
  it.each([['application_id', 1], ['user_version', 99]])('refuses a %s mismatch without migrating', (pragma, value) => {
    const { dir, ledger } = open();
    ledger.close();
    const db = new DatabaseSync(join(dir, 'ledger.sqlite')); db.exec(`PRAGMA ${pragma}=${value}`); db.close();
    expect(() => openLedger(dir)).toThrow('ledger_schema_mismatch');
  });
  it('never creates anything unless asked', () => {
    const dir = payDir();
    expect(() => openLedger(dir)).toThrow('wallet_not_set_up');
    expect(existsSync(join(dir, '..'))).toBe(false);
  });
  it('refuses a symlinked or group-readable ledger', () => {
    const { dir, ledger } = open();
    ledger.close();
    chmodSync(join(dir, 'ledger.sqlite'), 0o644);
    expect(() => openLedger(dir)).toThrow('storage_path_unsafe');
    chmodSync(join(dir, 'ledger.sqlite'), 0o600);
    renameSync(join(dir, 'ledger.sqlite'), join(dir, 'real.sqlite'));
    symlinkSync(join(dir, 'real.sqlite'), join(dir, 'ledger.sqlite'));
    expect(() => openLedger(dir)).toThrow('storage_path_unsafe');
  });
  it('safely and idempotently migrates an existing pre-0.2.2 SQLite database missing payment_tx_hash and attested_at', () => {
    const dir = payDir();
    const seedLedger = seed(dir, policy(), { now });
    const { rowId } = seedLedger.reserve(evaluate(input()), record({ human: true }));
    seedLedger.markSigned({ rowId, nonce: details().nonce, payTo: candidate().payTo, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: details().validBefore }, recheck(ROWS));
    seedLedger.close();

    // Recreate the pre-0.2.2 `payments` table without payment_tx_hash and attested_at, preserving existing row data.
    const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
    db.exec(`
      ALTER TABLE payments RENAME TO payments_new;
      CREATE TABLE payments (
        id INTEGER PRIMARY KEY, wallet TEXT NOT NULL, chain_id INTEGER NOT NULL, purchase_id TEXT NOT NULL,
        intent_digest TEXT NOT NULL, nonce TEXT NOT NULL, valid_before TEXT NOT NULL, seller TEXT NOT NULL,
        service_doc_id TEXT NOT NULL, input_sha256 TEXT NOT NULL, service_key TEXT NOT NULL, pay_to TEXT NOT NULL,
        payee_association TEXT NOT NULL, amount_atomic INTEGER NOT NULL CHECK (amount_atomic > 0),
        terms_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, binding_json TEXT NOT NULL,
        decided_by TEXT NOT NULL CHECK (decided_by IN ('policy', 'human')), reasons TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('approved', 'signed', 'released')), outcome TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (purchase_id, nonce)
      );
      INSERT INTO payments SELECT id, wallet, chain_id, purchase_id, intent_digest, nonce, valid_before, seller,
        service_doc_id, input_sha256, service_key, pay_to, payee_association, amount_atomic, terms_hash,
        fingerprint, binding_json, decided_by, reasons, status, outcome, created_at, updated_at FROM payments_new;
      DROP TABLE payments_new;
    `);
    const beforeCols = db.prepare('PRAGMA table_info(payments)').all().map(c => c.name);
    expect(beforeCols).not.toContain('payment_tx_hash');
    expect(beforeCols).not.toContain('attested_at');
    expect(beforeCols).not.toContain('policy_sha256');
    db.close();

    // Reopening via openLedger upgrades cleanly without corrupting or locking out existing wallet data.
    const upgraded = openLedger(dir, { now });
    const afterDb = new DatabaseSync(join(dir, 'ledger.sqlite'));
    const afterCols = afterDb.prepare('PRAGMA table_info(payments)').all().map(c => c.name);
    expect(afterCols).toContain('policy_sha256');
    // Pre-migration approved rows lacking policy_sha256 fail closed with policy_changed.
    const legacyNonce = `0x${'9'.repeat(64)}`;
    afterDb.prepare(`INSERT INTO payments (wallet, chain_id, purchase_id, intent_digest, nonce, valid_before, seller,
      service_doc_id, input_sha256, service_key, pay_to, payee_association, amount_atomic, terms_hash, fingerprint,
      binding_json, decided_by, reasons, status, created_at, updated_at)
      VALUES (?, 11142220, 'legacy-p', 'd', ?, ?, 's', 'sd', 'i', 'k', ?, 'registered_agent_wallet', 50000, 't', 'f', '{}',
      'policy', '[]', 'approved', ?, ?)`).run(WALLET, legacyNonce, details().validBefore, candidate().payTo.toLowerCase(), NOW, NOW);
    const legacyRowId = Number(afterDb.prepare("SELECT id FROM payments WHERE purchase_id = 'legacy-p'").get().id);
    afterDb.close();
    expect(() => upgraded.markSigned({
      rowId: legacyRowId, nonce: legacyNonce, payTo: candidate().payTo, amount: '50000',
      chainId: 11142220, validAfter: '0', validBefore: details().validBefore,
    }, recheck(ROWS))).toThrow('policy_changed');
    upgraded.release([legacyRowId]);
    expect(upgraded.currentWallet()).toBe(WALLET);
    expect(upgraded.payments()).toHaveLength(2);
    const txHash = `0x${'ab'.repeat(32)}`;
    upgraded.setOutcome('purchase-1', 'canonical', txHash);
    // Subsequent setOutcome with a different hash must NOT overwrite the recorded payment_tx_hash.
    upgraded.setOutcome('purchase-1', 'finalized', `0x${'cd'.repeat(32)}`);
    expect(upgraded.markAttested({
      rowId, chainId: 11142220, payTo: candidate().payTo, amount: '50000',
      serviceDocId: 'service-opaque-01', registryAgentId: '1', paymentTxHash: txHash,
    }, recheck(ROWS))).toBe(true);
    // Durable single-use: second attestation fails even after close + reopen.
    upgraded.close();
    const reopened = openLedger(dir, { now });
    expect(() => reopened.markAttested({
      rowId, chainId: 11142220, payTo: candidate().payTo, amount: '50000',
      serviceDocId: 'service-opaque-01', registryAgentId: '1', paymentTxHash: txHash,
    }, recheck(ROWS))).toThrow('reservation_mismatch');
    // Single-use per (chain_id, payment_tx_hash) across ALL rows: a second row carrying the same tx hash is also refused!
    const secondNonce = `0x${'2'.repeat(64)}`;
    const { rowId: rowId2 } = reopened.reserve(evaluate(input()), record({ human: true, purchaseId: 'purchase-2', nonce: secondNonce }));
    reopened.markSigned({ rowId: rowId2, nonce: secondNonce, payTo: candidate().payTo, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: details().validBefore }, recheck(ROWS));
    reopened.setOutcome('purchase-2', 'canonical', txHash);
    expect(() => reopened.markAttested({
      rowId: rowId2, chainId: 11142220, payTo: candidate().payTo, amount: '50000',
      serviceDocId: 'service-opaque-01', registryAgentId: '1', paymentTxHash: txHash,
    }, recheck(ROWS))).toThrow('reservation_mismatch');
    reopened.close();
  });
  it('invokes assertWin32Paths on win32 during openLedger and fails closed with storage_path_unsafe before opening SQLite', () => {
    const { dir, ledger } = open();
    ledger.close();
    const seen = [];
    const okCheck = vi.fn((paths, env) => { seen.push({ paths, env }); });
    const reopened = openLedger(dir, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      assertWin32Paths: okCheck,
    });
    reopened.close();
    expect(okCheck).toHaveBeenCalledTimes(1);
    expect(seen[0].env).toEqual({ SystemRoot: 'C:\\Windows' });
    expect(seen[0].paths).toEqual(expect.arrayContaining([
      join(dir, '..'),
      dir,
      join(dir, 'ledger.sqlite'),
      join(dir, 'policy.json'),
    ]));

    const failCheck = vi.fn(() => { throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' }); });
    expect(() => openLedger(dir, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      assertWin32Paths: failCheck,
    })).toThrow('storage_path_unsafe');
    expect(failCheck).toHaveBeenCalledTimes(1);
  });

  it('openLedgerAsync verifies win32 paths asynchronously and ledger.payments() projects payment_tx_hash', async () => {
    const { dir, ledger } = open();
    const d = details();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    ledger.markSigned({ rowId, nonce: d.nonce, payTo: candidate().payTo, amount: '50000', chainId: ROW.chainId, validAfter: '0', validBefore: d.validBefore }, recheck(ROWS));
    const txHash = `0x${'ef'.repeat(32)}`;
    ledger.setOutcome('purchase-1', 'canonical', txHash);
    ledger.close();

    const seen = [];
    const asyncOk = vi.fn(async (paths, env) => { seen.push({ paths, env }); });
    const reopened = await openLedgerAsync(dir, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      assertWin32Paths: asyncOk,
    });
    expect(reopened.payments()[0].payment_tx_hash).toBe(txHash);
    reopened.close();
    expect(asyncOk).toHaveBeenCalledTimes(1);
    expect(seen[0].paths).toEqual(expect.arrayContaining([
      join(dir, '..'),
      dir,
      join(dir, 'ledger.sqlite'),
      join(dir, 'policy.json'),
    ]));

    const asyncFail = vi.fn(async () => { throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' }); });
    await expect(openLedgerAsync(dir, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      assertWin32Paths: asyncFail,
    })).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    // Any sidecar appearing between openLedgerAsync's async check and openLedger's sync open is still verified!
    const journalPath = join(dir, 'ledger.sqlite-journal');
    const syncDeltaSeen = [];
    const asyncBeforeSidecar = vi.fn(async () => {
      writeFileSync(journalPath, '', { mode: 0o600 });
    });
    const syncDeltaCheck = vi.fn((paths, env) => { syncDeltaSeen.push({ paths, env }); });
    const reopenedDelta = await openLedgerAsync(dir, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      assertWin32Paths: asyncBeforeSidecar,
      assertWin32PathsSync: syncDeltaCheck,
    });
    reopenedDelta.close();
    expect(syncDeltaCheck).toHaveBeenCalledTimes(1);
    expect(syncDeltaSeen[0].paths).toEqual([journalPath]);
  });

  it('Must-Fix #2 & AD-410: writePolicy never clobbers policy.json when BEGIN IMMEDIATE fails, supports sweeps, getPurchaseById, and recordApproval=false', () => {
    const { dir, ledger } = open();
    const policyFile = join(dir, 'policy.json');
    const updatedBytes = bytes(policy({ caps: { perCallAtomic: '50000', dailyAtomic: '500000', totalAtomic: '2000000' } }));
    // Open contender BEFORE blocker acquires BEGIN EXCLUSIVE so contender's writePolicy fails at BEGIN IMMEDIATE.
    const contender = openLedger(dir, { now: () => NOW });
    const blocker = new DatabaseSync(join(dir, 'ledger.sqlite'));
    try {
      blocker.exec('BEGIN EXCLUSIVE');
      // Simulate the lock holder having written newer policy bytes before contender's writePolicy tries BEGIN IMMEDIATE.
      writeFileSync(policyFile, updatedBytes, { mode: 0o600 });
      expect(() => contender.writePolicy({ wallet: WALLET, bytes: bytes(policy({ caps: { perCallAtomic: '40000', dailyAtomic: '400000', totalAtomic: '1000000' } })) })).toThrow();
    } finally {
      try { blocker.exec('ROLLBACK'); } catch {}
      blocker.close();
      contender.close();
    }
    // Contender's pre-lock BEGIN IMMEDIATE failure MUST NOT clobber policy.json with stale bytes!
    expect(readFileSync(policyFile)).toEqual(updatedBytes);

    // Restore original policy on disk and test post-rename rollback inside tx (insertEvent trigger abort -> restores previous).
    const originalBytes = bytes(policy());
    writeFileSync(policyFile, originalBytes, { mode: 0o600 });
    const faultDb = new DatabaseSync(join(dir, 'ledger.sqlite'));
    faultDb.exec("CREATE TRIGGER abort_policy_event BEFORE INSERT ON events WHEN NEW.kind = 'policy_changed' BEGIN SELECT RAISE(ABORT, 'synthetic_abort'); END;");
    faultDb.close();
    expect(() => ledger.writePolicy({ wallet: WALLET, bytes: updatedBytes })).toThrow();
    expect(readFileSync(policyFile)).toEqual(originalBytes);

    // Tier 2 markSigned({ recordApproval: false }) + getPurchaseById (omits secrets/txHash) + logSweep/sweeps.
    const d = details();
    const { rowId } = ledger.reserve(evaluate(input()), record({ human: true }));
    ledger.markSigned({
      rowId, nonce: d.nonce, payTo: candidate().payTo, amount: '50000',
      chainId: ROW.chainId, validAfter: '0', validBefore: d.validBefore, recordApproval: false,
    }, recheck(ROWS));
    expect(ledger.approvals(WALLET)).toEqual([]);
    const txHash = `0x${'cd'.repeat(32)}`;
    ledger.setOutcome('purchase-1', 'settled', txHash);
    expect(ledger.inFlightAtomic(WALLET)).toBe('0');
    const summary = ledger.getPurchaseById(WALLET, 'purchase-1');
    expect(summary).toMatchObject({
      purchaseId: 'purchase-1',
      status: 'signed',
      outcome: 'settled',
      settled: true,
      amountAtomic: '50000',
    });
    expect(JSON.stringify(summary)).not.toContain(txHash);
    expect(JSON.stringify(summary)).not.toContain(d.nonce);

    const sweepHash = `0x${'ab'.repeat(32)}`;
    ledger.logSweep({ wallet: WALLET, chainId: 42220, toAddress: `0x${'4'.repeat(40)}`, amountAtomic: '123456', txHash: sweepHash, feeMode: 'cip64_usdc' });
    expect(ledger.sweeps()).toMatchObject([{
      wallet: WALLET, chain_id: 42220, to_address: `0x${'4'.repeat(40)}`, amount: '123456', tx_hash: sweepHash, fee_mode: 'cip64_usdc',
    }]);
    ledger.close();
  }, 20_000);
});

describe('aigora-pay log', () => {
  const capture = () => { const out = []; return { out, write: text => out.push(text) }; };
  it('prints payments and events, without bindings, nonces or terms hashes', () => {
    const { dir, ledger } = open();
    approveSeller(ledger);
    ledger.reserve(evaluate(input()), record());
    const stdout = capture();
    expect(log({ dir, out: stdout })).toBe(0);
    const text = stdout.out.join('');
    expect(text).toContain(['payment', new Date(NOW).toISOString(), AGENT_DOC_ID, 'extract', '0.050000', 'registered_agent_wallet',
      'human', 'new_seller_or_terms', 'first', 'signed', '-'].join('\t'));
    expect(text).toContain(['payment', new Date(clock).toISOString(), AGENT_DOC_ID, 'extract', '0.050000', 'registered_agent_wallet',
      'policy', '-', 'purchase-1', 'approved', '-'].join('\t'));
    expect(text).toContain(['event', new Date(NOW).toISOString(), 'wallet_created', 'user', WALLET].join('\t'));
    for (const secretish of [details().nonce, 'e'.repeat(64), 'f'.repeat(64), 'd'.repeat(64), 'inputSchemaHash']) expect(text).not.toContain(secretish);
  });
  it('says wallet_not_set_up and creates nothing without a wallet', () => {
    const home = mkdtempSync(join(tmpdir(), 'aigora-home-'));
    const stdout = capture();
    expect(log({ dir: join(home, '.aigora', 'pay'), out: stdout })).toBe(0);
    expect(stdout.out.join('')).toBe('wallet_not_set_up\n');
    expect(readdirSync(home)).toEqual([]);
  });
});
