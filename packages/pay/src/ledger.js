// The local spend ledger (spine AD-4, AD-6): payments, seller approvals and lifecycle/freeze events.
// It owns reservations and their atomicity. Decisions arrive as policy.js callbacks, run inside
// one BEGIN IMMEDIATE transaction with the policy bytes read under the same lock.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertWin32LocalPrivatePaths, assertWin32LocalPrivatePathsSync } from '@aigora/sdk/direct/node/fs';

const APPLICATION_ID = 0x41475059;
const SCHEMA_VERSION = 1;
const BUSY_TIMEOUT_MS = 10_000;
// Only on-chain settled outcomes are already reflected in balanceOf; non-expired closed_unpaid authorizations remain in flight.
const SETTLED = "('canonical', 'finalized', 'settled')";
const UINT = /^(0|[1-9]\d{0,77})$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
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
  payment_tx_hash TEXT,
  attested_at INTEGER,
  policy_sha256 TEXT,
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
CREATE TABLE sweeps (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  wallet TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  to_address TEXT NOT NULL,
  amount_atomic INTEGER NOT NULL CHECK (amount_atomic > 0),
  tx_hash TEXT NOT NULL,
  fee_mode TEXT NOT NULL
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

/** Async variant of `openLedger` that runs Windows PowerShell volume/ACL verification asynchronously
 * (via `assertWin32LocalPrivatePaths`) before opening SQLite so MCP tool calls never block the event loop.
 * Tracks already-verified paths in a Set so any newly created file or newly appeared SQLite sidecar is still verified. */
export async function openLedgerAsync(dir, { create = false, now = Date.now, env = undefined, platform = process.platform,
  assertWin32Paths = assertWin32LocalPrivatePaths, assertWin32PathsSync = assertWin32LocalPrivatePathsSync } = {}) {
  if (platform === 'win32') {
    const verified = new Set();
    const file = join(dir, 'ledger.sqlite'), policyFile = join(dir, 'policy.json'), parent = dirname(dir);
    if (!present(dir, 0o700, true, platform)) {
      if (!create) fail('wallet_not_set_up');
      let cur = parent;
      while (cur && !existsSync(cur)) {
        const up = dirname(cur);
        if (up === cur) break;
        cur = up;
      }
      if (cur) {
        await assertWin32Paths([cur], env);
        verified.add(cur);
      }
    } else {
      present(parent, 0o700, true, platform);
      const hasFile = present(file, 0o600, false, platform);
      if (!hasFile && !create) fail('wallet_not_set_up');
      const win32Paths = hasFile ? [parent, dir, file] : [parent, dir];
      if (hasFile) {
        for (const suffix of ['-journal', '-wal', '-shm']) {
          if (present(file + suffix, 0o600, false, platform)) win32Paths.push(file + suffix);
        }
        if (present(policyFile, 0o600, false, platform)) win32Paths.push(policyFile);
      }
      await assertWin32Paths(win32Paths, env);
      for (const p of win32Paths) verified.add(p);
    }
    return openLedger(dir, {
      create,
      now,
      env,
      platform,
      assertWin32Paths: (paths, checkEnv) => {
        const remaining = paths.filter(p => !verified.has(p));
        if (remaining.length > 0) {
          assertWin32PathsSync(remaining, checkEnv);
          for (const p of remaining) verified.add(p);
        }
      },
    });
  }
  return openLedger(dir, { create, now, env, platform });
}

/** Open the ledger in `dir`. Nothing is created unless `create` (the gated wallet create, and tests). */
export function openLedger(dir, { create = false, now = Date.now, env = undefined, platform = process.platform,
  assertWin32Paths = assertWin32LocalPrivatePathsSync, busyTimeoutMs = BUSY_TIMEOUT_MS } = {}) {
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
  const timeout = Number.isInteger(busyTimeoutMs) && busyTimeoutMs > 0 ? busyTimeoutMs : BUSY_TIMEOUT_MS;
  const db = new DatabaseSync(file, { timeout });
  function tx(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  }
  try {
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
    if (platform === 'darwin') db.exec('PRAGMA fullfsync = ON;');
    tx(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (create && app === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema').get()) db.exec(SCHEMA);
      else if (app !== APPLICATION_ID || version !== SCHEMA_VERSION) fail('ledger_schema_mismatch');
      else {
        const columns = new Set(db.prepare('PRAGMA table_info(payments)').all().map(col => col.name));
        if (!columns.has('payment_tx_hash')) db.exec('ALTER TABLE payments ADD COLUMN payment_tx_hash TEXT');
        if (!columns.has('attested_at')) db.exec('ALTER TABLE payments ADD COLUMN attested_at INTEGER');
        if (!columns.has('policy_sha256')) db.exec('ALTER TABLE payments ADD COLUMN policy_sha256 TEXT');
        db.exec(`CREATE TABLE IF NOT EXISTS sweeps (
          id INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          wallet TEXT NOT NULL,
          chain_id INTEGER NOT NULL,
          to_address TEXT NOT NULL,
          amount_atomic INTEGER NOT NULL CHECK (amount_atomic > 0),
          tx_hash TEXT NOT NULL,
          fee_mode TEXT NOT NULL
        );`);
      }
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
      policySha256: trusted ? JSON.parse(String(trusted.detail)).policySha256 ?? null : null,
      frozen: frozenOf(q.wallet),
      spentDayAtomic: spend('>', q.wallet, q.daySinceMs, purchaseId).total,
      spentTotalAtomic: spend('>=', q.wallet, q.totalSinceMs, purchaseId).total,
      burstCount: spend('>', q.wallet, q.burstSinceMs, purchaseId).n,
      approvals: db.prepare('SELECT fingerprint FROM approvals WHERE wallet = ? AND seller = ? AND service_key = ? AND approved_at >= ?')
        .all(q.wallet, q.seller, q.alias, q.approvalsSinceMs).map(row => row.fingerprint),
    };
  }
  /** Run a decision callback for one purchase; a burst stop commits its freeze in this same transaction. */
  function settle(evaluate, at, purchaseId, rawPolicy = policyBytes()) {
    const decision = evaluate({ policyBytes: rawPolicy, snapshot: q => snapshot({ ...q, purchaseId }), now: at });
    if (decision.freeze) insertEvent(decision.freeze.wallet, 'freeze', decision.freeze.actor, {}, at);
    return decision;
  }

  return {
    snapshot,
    policyBytes,
    /** Dry run for `purchaseId`: decide without reserving. */
    check(evaluate, purchaseId = '') { return tx(() => settle(evaluate, now(), purchaseId)); },
    /** Re-decide on fresh state and insert one `approved` row bound to the exact policy sha256. An ask passes only as `record.human`. */
    reserve(evaluate, record) {
      return tx(() => {
        const at = now(), rawPolicy = policyBytes(), decision = settle(evaluate, at, record.purchaseId, rawPolicy);
        if (decision.result === 'stop') return { decision };
        if (decision.result === 'ask' && record.human !== true) return { decision: { result: 'stop', code: 'decision_changed' } };
        const policySha256 = rawPolicy ? sha256(rawPolicy) : null;
        if (!policySha256) fail('policy_untrusted');
        const binding = decision.binding;
        const validBeforeStr = String(record.validBefore ?? '');
        if (!UINT.test(validBeforeStr) || BigInt(validBeforeStr) <= 0n) fail('typed_data_refused');
        const canonicalValidBefore = String(BigInt(validBeforeStr));
        db.prepare("UPDATE payments SET status = 'released', updated_at = ? WHERE purchase_id = ? AND status = 'approved'").run(at, record.purchaseId);
        const { lastInsertRowid } = db.prepare(`INSERT INTO payments (wallet, chain_id, purchase_id, intent_digest, nonce, valid_before,
          seller, service_doc_id, input_sha256, service_key, pay_to, payee_association, amount_atomic, terms_hash, fingerprint,
          binding_json, decided_by, reasons, status, policy_sha256, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`).run(decision.wallet, binding.chainId,
          record.purchaseId, record.intentDigest, record.nonce, canonicalValidBefore, binding.agentId, record.serviceDocId,
          record.inputSha256, decision.alias, String(binding.payTo).toLowerCase(), binding.payeeAssociation, BigInt(decision.amount),
          record.termsHash, decision.fingerprint, JSON.stringify(binding), decision.result === 'ask' ? 'human' : 'policy',
          JSON.stringify(decision.codes), policySha256, at, at);
        return { decision, rowId: Number(lastInsertRowid), policySha256 };
      });
    },
    /** approved → signed, only for this exact row, after the S1/S3 + window + policy-hash recheck; a human-decided row also records its approval
     * unless `recordApproval === false` (Tier 2 standard x402 mandatory per-call human approval never writes to `approvals`).
     * The typed data's chain, validBefore, the trusted policy's chain/sha256 and the reservation's chain/sha256 must all match,
     * and validAfter < validBefore must hold strictly. */
    markSigned({ rowId, nonce, payTo, amount, chainId, validAfter, validBefore, recordApproval = true }, recheck) {
      const afterStr = String(validAfter ?? ''), beforeStr = String(validBefore ?? '');
      if (!UINT.test(afterStr) || !UINT.test(beforeStr) || BigInt(afterStr) >= BigInt(beforeStr)) {
        fail('typed_data_refused');
      }
      const canonicalValidBefore = String(BigInt(beforeStr));
      const normalizedPayTo = String(payTo).toLowerCase();
      const atomic = BigInt(amount);
      tx(() => {
        const at = now(), rawPolicy = policyBytes(), verdict = recheck({ policyBytes: rawPolicy, snapshot, now: at });
        if (verdict.result === 'stop') fail(verdict.code);
        if (chainId !== verdict.chainId) fail('reservation_mismatch');
        const currentPolicySha256 = verdict.policySha256 ?? (rawPolicy ? sha256(rawPolicy) : null);
        if (!currentPolicySha256) fail('policy_untrusted');
        const candidate = db.prepare(`SELECT wallet, seller, service_key, fingerprint, decided_by, policy_sha256 FROM payments
          WHERE id = ? AND wallet = ? AND chain_id = ? AND status = 'approved' AND nonce = ? AND pay_to = ?
          AND amount_atomic = ? AND valid_before = ?`)
          .get(rowId, verdict.wallet, verdict.chainId, nonce, normalizedPayTo, atomic, canonicalValidBefore);
        if (!candidate) fail('reservation_mismatch');
        if (!candidate.policy_sha256 || candidate.policy_sha256 !== currentPolicySha256) fail('policy_changed');
        const { changes } = db.prepare(`UPDATE payments SET status = 'signed', updated_at = ? WHERE id = ? AND wallet = ?
          AND chain_id = ? AND status = 'approved' AND nonce = ? AND pay_to = ? AND amount_atomic = ? AND valid_before = ?
          AND policy_sha256 = ?`)
          .run(at, rowId, verdict.wallet, verdict.chainId, nonce, normalizedPayTo, atomic, canonicalValidBefore, currentPolicySha256);
        if (Number(changes) !== 1) fail('reservation_mismatch');
        if (candidate.decided_by === 'human' && recordApproval !== false) {
          db.prepare(`INSERT INTO approvals (wallet, seller, service_key, fingerprint, approved_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (wallet, seller, service_key, fingerprint) DO UPDATE SET approved_at = excluded.approved_at`)
            .run(candidate.wallet, candidate.seller, candidate.service_key, candidate.fingerprint, at);
        }
      });
    },
    /** Release only these rows, and only while still `approved`. */
    release(rowIds) {
      return tx(() => rowIds.reduce((count, id) => count + Number(db.prepare(
        "UPDATE payments SET status = 'released', updated_at = ? WHERE id = ? AND status = 'approved'").run(now(), id).changes), 0));
    },
    addEvent({ wallet, kind, actor = 'user', detail = {} }) { return tx(() => insertEvent(wallet, kind, actor, detail, now())); },
    /** AD-4 policy write: read prior bytes under BEGIN IMMEDIATE, rename new bytes via a unique temp file,
     * and record them as trusted in one transaction. Pre-lock failures never touch policy.json; post-rename failures
     * (including COMMIT failures such as SQLITE_BUSY) restore previous bytes BEFORE ROLLBACK releases the write lock. */
    writePolicy({ wallet, bytes, kind = 'policy_changed' }) {
      const temp = join(dir, `.policy-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
      const put = content => {
        rmSync(temp, { force: true });
        writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
        renameSync(temp, policyFile);
      };
      let previous = null;
      let replaced = false;
      let inTx = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        inTx = true;
        previous = policyBytes();
        put(bytes);
        replaced = true;
        insertEvent(wallet, kind, 'user', { policySha256: sha256(bytes), policy: bytes.toString('utf8') }, now());
        db.exec('COMMIT');
        inTx = false;
      } catch (error) {
        if (replaced) {
          try {
            if (previous) put(previous);
            else rmSync(policyFile, { force: true });
          } catch {}
        }
        if (inTx) {
          try { db.exec('ROLLBACK'); } catch {}
        }
        throw error;
      } finally {
        try { rmSync(temp, { force: true }); } catch {}
      }
    },
    /** The latest CLI-written policy, from the ledger's own copy (hash-checked), whatever policy.json now holds. */
    trustedPolicy() {
      const latest = db.prepare("SELECT detail FROM events WHERE kind IN ('wallet_created', 'policy_changed') ORDER BY id DESC LIMIT 1").get();
      const detail = latest ? JSON.parse(String(latest.detail)) : null;
      return typeof detail?.policy === 'string' && sha256(detail.policy) === detail.policySha256 ? Buffer.from(detail.policy) : null;
    },
    /** The wallet of the latest create, unless it was closed since. Independent of policy.json, so a brake always works. */
    currentWallet() {
      const latest = db.prepare("SELECT kind, wallet FROM events WHERE kind IN ('wallet_created', 'closed') ORDER BY id DESC LIMIT 1").get();
      return latest?.kind === 'wallet_created' && typeof latest.wallet === 'string' ? latest.wallet : null;
    },
    /** The wallet of the latest lifecycle event when it is `closed` (allows resuming an interrupted `wallet retire` archive). */
    latestClosedWallet() {
      const latest = db.prepare("SELECT kind, wallet FROM events WHERE kind IN ('wallet_created', 'closed') ORDER BY id DESC LIMIT 1").get();
      return latest?.kind === 'closed' && typeof latest.wallet === 'string' ? latest.wallet : null;
    },
    /** A user freeze or unfreeze; false when the wallet is already in that state. */
    setFrozen(wallet, frozen) {
      return tx(() => {
        if (frozenOf(wallet) === frozen) return false;
        insertEvent(wallet, frozen ? 'freeze' : 'unfreeze', 'user', {}, now());
        return true;
      });
    },
    /** Live authorizations & competing reservations that could still settle against balance:
     * non-expired signed rows without on-chain settlement (including non-expired closed_unpaid)
     * plus competing live approved rows (excluding `excludeRowId` when checking funding for that row). */
    inFlightRows(wallet, opts = undefined) {
      const excludeRowId = typeof opts === 'number' ? opts : opts?.excludeRowId;
      const exclude = Number.isSafeInteger(excludeRowId) ? excludeRowId : null;
      return db.prepare(`SELECT id, CAST(amount_atomic AS TEXT) AS amount FROM payments
        WHERE wallet = ? AND CAST(valid_before AS INTEGER) > ? AND (
          (status = 'signed' AND (outcome IS NULL OR outcome NOT IN ${SETTLED}))
          OR (status = 'approved' AND (? IS NULL OR id != ?))
        )`).all(wallet, Math.floor(now() / 1000), exclude, exclude);
    },
    /** Sum of live in-flight rows (see `inFlightRows`). */
    inFlightAtomic(wallet, opts = undefined) {
      let total = 0n;
      for (const row of this.inFlightRows(wallet, opts)) total += BigInt(String(row.amount));
      return String(total);
    },
    payments() {
      return db.prepare(`SELECT id, created_at, seller, json_extract(binding_json, '$.service') AS service,
        CAST(amount_atomic AS TEXT) AS amount, payee_association, decided_by, reasons, purchase_id, status, outcome, payment_tx_hash
        FROM payments ORDER BY id`).all();
    },
    /** Model-safe purchase status summary by purchaseId (Provisional AD-410). Never exposes binding_json, nonce, terms_hash or tx hash. */
    getPurchaseById(wallet, purchaseId) {
      if (typeof wallet !== 'string' || typeof purchaseId !== 'string' || !purchaseId.trim()) return null;
      const row = db.prepare(`SELECT id, purchase_id, chain_id, seller, service_doc_id, service_key,
        json_extract(binding_json, '$.service') AS service,
        json_extract(binding_json, '$.tier') AS tier,
        pay_to, payee_association, CAST(amount_atomic AS TEXT) AS amount,
        decided_by, reasons, status, outcome, created_at, updated_at
        FROM payments WHERE wallet = ? AND purchase_id = ?
        ORDER BY CASE WHEN status != 'released' THEN 0 ELSE 1 END, id DESC LIMIT 1`).get(wallet, purchaseId);
      if (!row) return null;
      let reasons = [];
      try { reasons = JSON.parse(String(row.reasons)); } catch {}
      return {
        purchaseId: String(row.purchase_id),
        chainId: Number(row.chain_id),
        tier: row.tier === 'standard_x402' || row.payee_association === 'standard_x402' ? 'standard_x402' : 'aigora_curated',
        seller: String(row.seller),
        service: row.service ? String(row.service) : String(row.service_key),
        serviceDocId: String(row.service_doc_id),
        payTo: String(row.pay_to),
        amountAtomic: String(row.amount),
        status: String(row.status),
        outcome: row.outcome ? String(row.outcome) : null,
        decidedBy: String(row.decided_by),
        reasons,
        settled: ['canonical', 'finalized', 'settled'].includes(String(row.outcome ?? '')),
        createdAt: new Date(Number(row.created_at)).toISOString(),
        updatedAt: new Date(Number(row.updated_at)).toISOString(),
      };
    },
    logSweep({ wallet, chainId, toAddress, amountAtomic, txHash, feeMode }) {
      const amount = BigInt(String(amountAtomic ?? '0'));
      if (amount <= 0n || typeof txHash !== 'string' || !HEX32.test(txHash)) fail('invalid_sweep');
      return tx(() => Number(db.prepare(`INSERT INTO sweeps (at, wallet, chain_id, to_address, amount_atomic, tx_hash, fee_mode)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(now(), String(wallet).toLowerCase(), Number(chainId),
        String(toAddress).toLowerCase(), amount, txHash.toLowerCase(), String(feeMode)).lastInsertRowid));
    },
    sweeps() {
      return db.prepare(`SELECT id, at, wallet, chain_id, to_address, CAST(amount_atomic AS TEXT) AS amount, tx_hash, fee_mode
        FROM sweeps ORDER BY id`).all();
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
        const binding = JSON.parse(String(row.binding_json)), key = `${row.service_key}\n${binding.version}`;
        if (!seen.has(key)) { seen.add(key); found.push({ alias: row.service_key, binding }); }
      }
      return found;
    },
    /** The last public payment state (and optional settled tx hash) of a purchase's signed rows.
     * Once payment_tx_hash is persisted, subsequent calls never overwrite it. */
    setOutcome(purchaseId, payment, paymentTxHash = undefined) {
      const txHash = typeof paymentTxHash === 'string' && HEX32.test(paymentTxHash) ? paymentTxHash.toLowerCase() : null;
      tx(() => {
        if (txHash) {
          db.prepare(`UPDATE payments SET outcome = ?, payment_tx_hash = COALESCE(payment_tx_hash, ?), updated_at = ?
            WHERE purchase_id = ? AND status = 'signed'`).run(payment, txHash, now(), purchaseId);
        } else {
          db.prepare("UPDATE payments SET outcome = ?, updated_at = ? WHERE purchase_id = ? AND status = 'signed'")
            .run(payment, now(), purchaseId);
        }
      });
    },
    /** AD-406: atomically verify and durably consume one settled signed row for its exact payment_tx_hash. */
    markAttested({ rowId, chainId, payTo, amount, serviceDocId, registryAgentId, paymentTxHash }, recheck) {
      return tx(() => {
        const at = now(), verdict = recheck({ policyBytes: policyBytes(), snapshot, now: at });
        if (verdict.result === 'stop') fail(verdict.code);
        if (chainId !== verdict.chainId) fail('reservation_mismatch');
        if (typeof paymentTxHash !== 'string' || !HEX32.test(paymentTxHash)) fail('reservation_mismatch');
        const normalizedHash = paymentTxHash.toLowerCase();
        const normalizedPayTo = String(payTo).toLowerCase();
        const atomic = BigInt(amount);
        // Enforce single-use per (chain_id, payment_tx_hash) across all rows, not just per rowId.
        const alreadyAttested = db.prepare(`SELECT 1 FROM payments WHERE chain_id = ? AND payment_tx_hash = ?
          AND attested_at IS NOT NULL LIMIT 1`).get(verdict.chainId, normalizedHash);
        if (alreadyAttested) fail('reservation_mismatch');
        const row = db.prepare(`SELECT id, binding_json FROM payments WHERE id = ? AND wallet = ? AND chain_id = ?
          AND status = 'signed' AND outcome IN ('canonical', 'finalized') AND pay_to = ? AND amount_atomic = ?
          AND service_doc_id = ? AND payment_tx_hash = ? AND attested_at IS NULL`)
          .get(rowId, verdict.wallet, verdict.chainId, normalizedPayTo, atomic, serviceDocId, normalizedHash);
        if (!row) fail('reservation_mismatch');
        let binding;
        try { binding = JSON.parse(String(row.binding_json)); } catch { fail('reservation_mismatch'); }
        if (String(binding?.registryAgentId ?? '') !== String(registryAgentId)) fail('reservation_mismatch');
        const { changes } = db.prepare(`UPDATE payments SET attested_at = ?, updated_at = ? WHERE id = ? AND wallet = ?
          AND chain_id = ? AND status = 'signed' AND outcome IN ('canonical', 'finalized') AND pay_to = ?
          AND amount_atomic = ? AND service_doc_id = ? AND payment_tx_hash = ? AND attested_at IS NULL`)
          .run(at, at, rowId, verdict.wallet, verdict.chainId, normalizedPayTo, atomic, serviceDocId, normalizedHash);
        if (Number(changes) !== 1) fail('reservation_mismatch');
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
