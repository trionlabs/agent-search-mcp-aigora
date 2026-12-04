// The local spend ledger (spine AD-4, AD-6): payments, seller approvals and lifecycle/freeze events.
// It owns reservations and their atomicity. Decisions arrive as policy.js callbacks, run inside
// one BEGIN IMMEDIATE transaction with the policy bytes read under the same lock.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertWin32LocalPrivatePathsSync } from '@aigora/sdk/direct/node';

const APPLICATION_ID = 0x41475059;
const SCHEMA_VERSION = 1;
const BUSY_TIMEOUT_MS = 10_000;
// A settled or definitely unpaid outcome is no longer in flight against the balance.
const TERMINAL = "('canonical', 'finalized', 'closed_unpaid')";
const SCHEMA = `
CREATE TABLE payments (
  id INTEGER PRIMARY KEY,
  wallet TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  purchase_id TEXT NOT NULL,
  intent_digest TEXT NOT NULL,
  nonce TEXT NOT NULL,
  valid_before TEXT NOT NULL,
  seller TEXT NOT NULL,
  service_doc_id TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  service_key TEXT NOT NULL,
  pay_to TEXT NOT NULL,
  payee_association TEXT NOT NULL,
  amount_atomic INTEGER NOT NULL CHECK (amount_atomic > 0),
  terms_hash TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  decided_by TEXT NOT NULL CHECK (decided_by IN ('policy', 'human')),
  reasons TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved', 'signed', 'released')),
  outcome TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (purchase_id, nonce)
);
CREATE INDEX payments_spend ON payments (wallet, created_at);
CREATE TABLE approvals (
  wallet TEXT NOT NULL,
  seller TEXT NOT NULL,
  service_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  PRIMARY KEY (wallet, seller, service_key, fingerprint)
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  wallet TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('wallet_created', 'policy_changed', 'freeze', 'unfreeze', 'closed')),
  actor TEXT NOT NULL CHECK (actor = 'user' OR (actor = 'burst' AND kind = 'freeze')),
  detail TEXT NOT NULL
);
PRAGMA application_id = ${APPLICATION_ID};
PRAGMA user_version = ${SCHEMA_VERSION};`;

const fail = code => { throw Object.assign(new Error(code), { code }); };
const sha256 = value => createHash('sha256').update(value).digest('hex');

/** Canonical home directory resolver shared by CLI, bridge, and signer (env.HOME -> env.USERPROFILE -> os.homedir). */
export const resolvePayHome = (env = {}) => env?.HOME || env?.USERPROFILE || homedir();
/** ~/.aigora/pay: policy.json, ledger.sqlite and the SDK store. */
export const payDir = (home = homedir()) => join(home, '.aigora', 'pay');

/** false when absent; storage_path_unsafe unless this user's, not a link, with exactly this mode. */
function present(path, mode, directory, platform = process.platform) {
  let info;
  try { info = lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) fail('storage_path_unsafe');
  if (platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o777) !== mode)) fail('storage_path_unsafe');
  return true;
}

/** Open the ledger in `dir`. Nothing is created unless `create` (the gated wallet create, and tests). */
export function openLedger(dir, { create = false, now = Date.now, env = undefined, platform = process.platform,
  assertWin32Paths = assertWin32LocalPrivatePathsSync } = {}) {
  const file = join(dir, 'ledger.sqlite'), policyFile = join(dir, 'policy.json'), parent = dirname(dir);
  if (!present(dir, 0o700, true, platform)) {
    if (!create) fail('wallet_not_set_up');
    if (platform === 'win32') {
      let cur = parent;
      while (cur && !existsSync(cur)) {
        const up = dirname(cur);
        if (up === cur) break;
        cur = up;
      }
      if (cur) assertWin32Paths([cur], env);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  present(parent, 0o700, true, platform);
  if (!present(file, 0o600, false, platform)) {
    if (!create) fail('wallet_not_set_up');
    if (platform === 'win32') assertWin32Paths([parent, dir], env);
    closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600));
  }
  if (platform === 'win32') {
    const win32Paths = [parent, dir, file];
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (present(file + suffix, 0o600, false, platform)) win32Paths.push(file + suffix);
    }
    if (present(policyFile, 0o600, false, platform)) win32Paths.push(policyFile);
    assertWin32Paths(win32Paths, env);
  }
  const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
  function tx(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  try {
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
    if (process.platform === 'darwin') db.exec('PRAGMA fullfsync = ON;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (create && app === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) db.exec(SCHEMA);
      else if (app !== APPLICATION_ID || version !== SCHEMA_VERSION) fail('ledger_schema_mismatch');
    });
  } catch (error) { db.close(); throw error; }

  const policyBytes = () => present(policyFile, 0o600, false, platform) ? readFileSync(policyFile) : null;
  const latest = kinds => db.prepare(`SELECT kind, detail FROM events WHERE kind IN (${kinds}) ORDER BY id DESC LIMIT 1`).get();
  // The purchase being re-decided never counts its own unsigned reservations: they are obsolete
  // under the SDK intent lock, and counting them would block its own retry. Signed rows always count.
  const spend = (where, wallet, since, purchaseId) => db.prepare(`SELECT CAST(COALESCE(SUM(amount_atomic), 0) AS TEXT) AS total,
    COUNT(*) AS n FROM payments WHERE wallet = ? AND status != 'released' AND NOT (status = 'approved' AND purchase_id = ?)
    AND created_at ${where} ?`).get(wallet, purchaseId, since);
  const insertEvent = (wallet, kind, actor, detail, at) => Number(db.prepare(
    'INSERT INTO events (at, wallet, kind, actor, detail) VALUES (?, ?, ?, ?, ?)').run(at, wallet, kind, actor, JSON.stringify(detail)).lastInsertRowid);

  const frozenOf = wallet => db.prepare("SELECT kind FROM events WHERE wallet = ? AND kind IN ('freeze', 'unfreeze') ORDER BY id DESC LIMIT 1")
    .get(wallet)?.kind === 'freeze';

  /** State for decide(). Lifecycle and policy trust are global; the rest is per wallet. Every row but `released`
   * counts, except `q.purchaseId`'s own `approved` rows. */
  function snapshot(q) {
    const purchaseId = q.purchaseId ?? '';
    const life = latest("'wallet_created', 'closed'"), trusted = latest("'wallet_created', 'policy_changed'");
    return {
      lifecycle: life?.kind ?? null,
      policySha256: trusted ? JSON.parse(trusted.detail).policySha256 ?? null : null,
      frozen: frozenOf(q.wallet),
      spentDayAtomic: spend('>', q.wallet, q.daySinceMs, purchaseId).total,
      spentTotalAtomic: spend('>=', q.wallet, q.totalSinceMs, purchaseId).total,
      burstCount: spend('>', q.wallet, q.burstSinceMs, purchaseId).n,
      approvals: db.prepare('SELECT fingerprint FROM approvals WHERE wallet = ? AND seller = ? AND service_key = ? AND approved_at >= ?')
        .all(q.wallet, q.seller, q.alias, q.approvalsSinceMs).map(row => row.fingerprint),
    };
  }
  /** Run a decision callback for one purchase; a burst stop commits its freeze in this same transaction. */
  function settle(evaluate, at, purchaseId) {
    const decision = evaluate({ policyBytes: policyBytes(), snapshot: q => snapshot({ ...q, purchaseId }), now: at });
    if (decision.freeze) insertEvent(decision.freeze.wallet, 'freeze', decision.freeze.actor, {}, at);
    return decision;
  }

  return {
    snapshot,
    policyBytes,
    /** Dry run for `purchaseId`: decide without reserving. */
    check(evaluate, purchaseId = '') { return tx(() => settle(evaluate, now(), purchaseId)); },
    /** Re-decide on fresh state and insert one `approved` row. An ask passes only as `record.human`. */
    reserve(evaluate, record) {
      return tx(() => {
        const at = now(), decision = settle(evaluate, at, record.purchaseId);
        if (decision.result === 'stop') return { decision };
        if (decision.result === 'ask' && record.human !== true) return { decision: { result: 'stop', code: 'decision_changed' } };
        const binding = decision.binding;
        db.prepare("UPDATE payments SET status = 'released', updated_at = ? WHERE purchase_id = ? AND status = 'approved'").run(at, record.purchaseId);
        const { lastInsertRowid } = db.prepare(`INSERT INTO payments (wallet, chain_id, purchase_id, intent_digest, nonce, valid_before,
          seller, service_doc_id, input_sha256, service_key, pay_to, payee_association, amount_atomic, terms_hash, fingerprint,
          binding_json, decided_by, reasons, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)`).run(decision.wallet, binding.chainId,
          record.purchaseId, record.intentDigest, record.nonce, record.validBefore, binding.agentId, record.serviceDocId,
          record.inputSha256, decision.alias, String(binding.payTo).toLowerCase(), binding.payeeAssociation, BigInt(decision.amount),
          record.termsHash, decision.fingerprint, JSON.stringify(binding), decision.result === 'ask' ? 'human' : 'policy',
          JSON.stringify(decision.codes), at, at);
        return { decision, rowId: Number(lastInsertRowid) };
      });
    },
    /** approved → signed, only for this exact row, after the S1/S3 recheck; a human-decided row also records its approval.
     * The typed data's chain, the trusted policy's chain and the reservation's chain must all be the same. */
    markSigned({ rowId, nonce, payTo, amount, chainId }, recheck) {
      tx(() => {
        const at = now(), verdict = recheck({ policyBytes: policyBytes(), snapshot, now: at });
        if (verdict.result === 'stop') fail(verdict.code);
        if (chainId !== verdict.chainId) fail('reservation_mismatch');
        const { changes } = db.prepare(`UPDATE payments SET status = 'signed', updated_at = ? WHERE id = ? AND wallet = ?
          AND chain_id = ? AND status = 'approved' AND nonce = ? AND pay_to = ? AND amount_atomic = ?`)
          .run(at, rowId, verdict.wallet, verdict.chainId, nonce, String(payTo).toLowerCase(), BigInt(amount));
        if (Number(changes) !== 1) fail('reservation_mismatch');
        const row = db.prepare('SELECT wallet, seller, service_key, fingerprint, decided_by FROM payments WHERE id = ?').get(rowId);
        if (row.decided_by === 'human') {
          db.prepare(`INSERT INTO approvals (wallet, seller, service_key, fingerprint, approved_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (wallet, seller, service_key, fingerprint) DO UPDATE SET approved_at = excluded.approved_at`)
            .run(row.wallet, row.seller, row.service_key, row.fingerprint, at);
        }
      });
    },
    /** Release only these rows, and only while still `approved`. */
    release(rowIds) {
      return tx(() => rowIds.reduce((count, id) => count + Number(db.prepare(
        "UPDATE payments SET status = 'released', updated_at = ? WHERE id = ? AND status = 'approved'").run(now(), id).changes), 0));
    },
    addEvent({ wallet, kind, actor = 'user', detail = {} }) { return tx(() => insertEvent(wallet, kind, actor, detail, now())); },
    /** AD-4 policy write: rename the bytes into place and record them as trusted in one transaction.
     * On failure the old file is restored; a crash in between leaves payments stopped (policy_untrusted). */
    writePolicy({ wallet, bytes, kind = 'policy_changed' }) {
      const previous = policyBytes(), temp = join(dir, `.policy-${process.pid}.tmp`);
      const put = content => {
        rmSync(temp, { force: true });
        writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
        renameSync(temp, policyFile);
      };
      try {
        tx(() => {
          put(bytes);
          insertEvent(wallet, kind, 'user', { policySha256: sha256(bytes), policy: bytes.toString('utf8') }, now());
        });
      } catch (error) {
        if (previous) put(previous); else rmSync(policyFile, { force: true });
        throw error;
      }
    },
    /** The latest CLI-written policy, from the ledger's own copy (hash-checked), whatever policy.json now holds. */
    trustedPolicy() {
      const latest = db.prepare("SELECT detail FROM events WHERE kind IN ('wallet_created', 'policy_changed') ORDER BY id DESC LIMIT 1").get();
      const detail = latest ? JSON.parse(latest.detail) : null;
      return typeof detail?.policy === 'string' && sha256(detail.policy) === detail.policySha256 ? Buffer.from(detail.policy) : null;
    },
    /** The wallet of the latest create, unless it was closed since. Independent of policy.json, so a brake always works. */
    currentWallet() {
      const latest = db.prepare("SELECT kind, wallet FROM events WHERE kind IN ('wallet_created', 'closed') ORDER BY id DESC LIMIT 1").get();
      return latest?.kind === 'wallet_created' ? latest.wallet : null;
    },
    /** A user freeze or unfreeze; false when the wallet is already in that state. */
    setFrozen(wallet, frozen) {
      return tx(() => {
        if (frozenOf(wallet) === frozen) return false;
        insertEvent(wallet, frozen ? 'freeze' : 'unfreeze', 'user', {}, now());
        return true;
      });
    },
    /** Signed rows that could still settle: valid_before in the future and no terminal outcome. */
    inFlightAtomic(wallet) {
      return db.prepare(`SELECT CAST(COALESCE(SUM(amount_atomic), 0) AS TEXT) AS total FROM payments WHERE wallet = ?
        AND status = 'signed' AND CAST(valid_before AS INTEGER) > ? AND (outcome IS NULL OR outcome NOT IN ${TERMINAL})`)
        .get(wallet, Math.floor(now() / 1000)).total;
    },
    payments() {
      return db.prepare(`SELECT id, created_at, seller, json_extract(binding_json, '$.service') AS service,
        CAST(amount_atomic AS TEXT) AS amount, payee_association, decided_by, reasons, purchase_id, status, outcome
        FROM payments ORDER BY id`).all();
    },
    events() { return db.prepare('SELECT id, at, wallet, kind, actor FROM events ORDER BY id').all(); },
    /** AD-7 duplicate guard: a live row for the same seller, listing and input under another alias or operation. */
    purchaseExists({ wallet, seller, serviceDocId, inputSha256, alias, service, version }) {
      return !!db.prepare(`SELECT 1 FROM payments WHERE wallet = ? AND seller = ? AND service_doc_id = ? AND input_sha256 = ?
        AND status != 'released' AND (service_key != ? OR json_extract(binding_json, '$.service') != ?
        OR json_extract(binding_json, '$.version') != ?) LIMIT 1`).get(wallet, seller, serviceDocId, inputSha256, alias, service, version);
    },
    /** Retained bindings for recovery (AD-7): newest first, one per alias and version. */
    retainedBindings(wallet, seller, serviceDocId) {
      const seen = new Set(), found = [];
      for (const row of db.prepare(`SELECT service_key, binding_json FROM payments WHERE wallet = ? AND seller = ? AND service_doc_id = ?
        ORDER BY id DESC`).all(wallet, seller, serviceDocId)) {
        const binding = JSON.parse(row.binding_json), key = `${row.service_key}\n${binding.version}`;
        if (!seen.has(key)) { seen.add(key); found.push({ alias: row.service_key, binding }); }
      }
      return found;
    },
    /** The last public payment state of a purchase's signed rows (shown by `log`; ends in-flight counting). */
    setOutcome(purchaseId, payment) {
      tx(() => db.prepare("UPDATE payments SET outcome = ?, updated_at = ? WHERE purchase_id = ? AND status = 'signed'").run(payment, now(), purchaseId));
    },
    /** AD-406: verify an existing signed+settled row matches the receipt-feedback attestation being signed. */
    verifyAttestationRow({ rowId, chainId, payTo, amount, serviceDocId, registryAgentId }, recheck) {
      return tx(() => {
        const at = now(), verdict = recheck({ policyBytes: policyBytes(), snapshot, now: at });
        if (verdict.result === 'stop') fail(verdict.code);
        if (chainId !== verdict.chainId) fail('reservation_mismatch');
        const row = db.prepare(`SELECT id, binding_json FROM payments WHERE id = ? AND wallet = ? AND chain_id = ?
          AND status = 'signed' AND outcome IN ('canonical', 'finalized') AND pay_to = ? AND amount_atomic = ?
          AND service_doc_id = ?`).get(rowId, verdict.wallet, verdict.chainId, String(payTo).toLowerCase(),
          BigInt(amount), serviceDocId);
        if (!row) fail('reservation_mismatch');
        let binding;
        try { binding = JSON.parse(row.binding_json); } catch { fail('reservation_mismatch'); }
        if (String(binding?.registryAgentId ?? '') !== String(registryAgentId)) fail('reservation_mismatch');
        return true;
      });
    },
    /** Record a human approval of these exact terms (AD-9: a human-approved terms_refresh). */
    approve({ wallet, seller, alias, fingerprint }) {
      tx(() => db.prepare(`INSERT INTO approvals (wallet, seller, service_key, fingerprint, approved_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (wallet, seller, service_key, fingerprint) DO UPDATE SET approved_at = excluded.approved_at`).run(wallet, seller, alias, fingerprint, now()));
    },
    /** Seller approvals of a wallet, for the human's `status` only. */
    approvals(wallet) {
      return db.prepare('SELECT seller, service_key, approved_at FROM approvals WHERE wallet = ? ORDER BY approved_at').all(wallet);
    },
    settings() {
      return { synchronous: db.prepare('PRAGMA synchronous').get().synchronous, fullfsync: db.prepare('PRAGMA fullfsync').get().fullfsync,
        busyTimeout: db.prepare('PRAGMA busy_timeout').get().timeout };
    },
    close() { db.close(); },
  };
}
