import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDirectPurchaseResolved } from './directState.js';
import {
  LINUX_LOCAL_FS_TYPES,
  assertLinuxLocalPrivatePathSync,
  assertLocalFilesystemSync,
  assertWin32LocalPrivatePaths,
  assertWin32LocalPrivatePathsSync,
  canonicalizeHomePrefix,
  win32SystemBin,
} from './directNodeFsPolicy.js';

export {
  LINUX_LOCAL_FS_TYPES,
  assertLinuxLocalPrivatePathSync,
  assertLocalFilesystemSync,
  assertWin32LocalPrivatePaths,
  assertWin32LocalPrivatePathsSync,
  win32SystemBin,
};

// One connection per canonical lock file in this process. Holding a long
// transaction on data.sqlite would prevent persist-before-sign/send writes.
const processLocks = new Map();
const APPLICATION_ID = 0x41474952;
const MAX_JSON_BYTES = 1024 * 1024;
// Purchase records hold a validated <= 1 MiB provider result plus bounded purchase/quote/receipt metadata.
const MAX_PURCHASE_RECORD_BYTES = MAX_JSON_BYTES + 128 * 1024;
// Protocol2 uses fixed, separate pools. Unrelated names may serialize, but
// intent -> purchase nesting can never acquire the same physical lock file.
const SCHEMA_VERSION = 2;
const LOCK_STRIPES = 64;
const DATA_BUSY_TIMEOUT_MS = 3000;
const publicErrors = new Set(['storage_conflict', 'storage_value_invalid', 'storage_retention_blocked', 'storage_path_unsafe', 'storage_closed', 'storage_busy', 'lock_unavailable']);

function failure(code) { return Object.assign(new Error(code), { code }); }
function fail(code) { throw failure(code); }
function translate(error) {
  if (publicErrors.has(error?.code)) throw error;
  throw failure('storage_unavailable');
}
function key(value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 1024 || value.includes('\0')) fail('storage_value_invalid');
  return value;
}
function encoded(value, maxBytes = MAX_JSON_BYTES) {
  const ancestors = new Set();
  function visit(item, depth) {
    if (depth > 64) fail('storage_value_invalid');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || ancestors.has(item)) fail('storage_value_invalid');
    const prototype = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) fail('storage_value_invalid');
    if (Object.getOwnPropertySymbols(item).length) fail('storage_value_invalid');
    ancestors.add(item);
    const descriptors = Object.getOwnPropertyDescriptors(item);
    for (const [name, descriptor] of Object.entries(descriptors)) {
      if (Array.isArray(item) && name === 'length') continue;
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('storage_value_invalid');
      visit(descriptor.value, depth + 1);
    }
    if (Array.isArray(item) && (Object.keys(descriptors).length !== item.length + 1
      || Object.keys(descriptors).some((name) => name !== 'length'
        && (!/^(0|[1-9]\d*)$/.test(name) || Number(name) >= item.length)))) fail('storage_value_invalid');
    ancestors.delete(item);
  }
  visit(value, 0);
  const json = JSON.stringify(value);
  if (typeof json !== 'string' || Buffer.byteLength(json) > maxBytes) fail('storage_value_invalid');
  return json;
}
function version(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value >= Number.MAX_SAFE_INTEGER) fail('storage_conflict');
  return value;
}

function existingSidecars(path) {
  const found = [];
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (existing(path + suffix)) found.push(path + suffix);
  }
  return found;
}

function existingLockFiles(locksPath) {
  if (!existing(locksPath)) return [];
  const found = [];
  for (const name of readdirSync(locksPath)) {
    const full = join(locksPath, name);
    safePath(full, false);
    found.push(full);
  }
  return found;
}

function existing(path) {
  try { return process.platform === 'win32' ? lstatSync(path, { bigint: true }) : lstatSync(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function safePath(path, directory) {
  const info = existing(path);
  if (!info || info.isSymbolicLink()
    || (directory ? !info.isDirectory() : !info.isFile() || Number(info.nlink) !== 1)) fail('storage_path_unsafe');
  if (process.platform !== 'win32') {
    const uid = process.getuid?.();
    if (uid === undefined || Number(info.uid) !== uid || (Number(info.mode) & 0o777) !== (directory ? 0o700 : 0o600)) fail('storage_path_unsafe');
  } else if (info.ino === 0n) {
    fail('storage_path_unsafe');
  }
  return info;
}
function privateFile(path) {
  if (!existing(path)) {
    try { closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  return safePath(path, false);
}
function auxiliaries(path) {
  for (const suffix of ['-journal', '-wal', '-shm']) if (existing(path + suffix)) safePath(path + suffix, false);
}
function configure(db) {
  db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
  if (process.platform === 'darwin') db.exec('PRAGMA fullfsync=ON;');
}
function busy(error) { return (error?.errcode & 255) === 5; }
async function retryBusy(work, deadline) {
  for (;;) {
    if (performance.now() >= deadline) fail('storage_busy');
    try { return work(); }
    catch (error) {
      if (!busy(error)) throw error;
      if (performance.now() >= deadline) fail('storage_busy');
      await sleep(Math.min(10, Math.max(1, deadline - performance.now())));
    }
  }
}
async function sqlTransaction(connection, work, deadline, validate) {
  await retryBusy(() => { validate(); connection.exec('BEGIN IMMEDIATE'); }, deadline);
  try {
    // Only BEGIN is retried before work. COMMIT BUSY retains this transaction;
    // retry the commit itself, never replay a post-sign write or its CAS body.
    const result = work();
    await retryBusy(() => { validate(); connection.exec('COMMIT'); }, deadline);
    return result;
  } catch (error) {
    try { connection.exec('ROLLBACK'); } catch {}
    throw error;
  }
}
const SQLITE_JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
function hasHotRollbackJournal(journalPath) {
  const journal = existing(journalPath);
  if (!journal || !journal.isFile() || Number(journal.size) < 512) return false;
  let fd;
  try {
    fd = openSync(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const magic = Buffer.alloc(8);
    return readSync(fd, magic, 0, 8, 0) === 8 && magic.equals(SQLITE_JOURNAL_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}
function compatibleHeader(path, identity) {
  if (!identity.size) return;
  const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(100);
    if (readSync(file, header, 0, 100, 0) !== 100 || header.subarray(0, 16).toString('binary') !== 'SQLite format 3\0') fail('storage_path_unsafe');
    const app = header.readUInt32BE(68), schema = header.readUInt32BE(60);
    if (app === APPLICATION_ID && schema === SCHEMA_VERSION) return;
    // A hard crash during first-time schema init can leave a hot rollback journal (size >= 512, SQLite journal magic)
    // with app===0 && schema===0. Permit SQLite journal rollback only in that exact case; post-open init still fails closed on any non-internal table.
    if (app === 0 && schema === 0 && hasHotRollbackJournal(`${path}-journal`)) return;
    // Refuse an old protocol or foreign SQLite file before SQLite can recover or reconfigure it.
    fail('storage_path_unsafe');
  } finally { closeSync(file); }
}
function lockStripe(name) {
  const namespace = name.startsWith('aigora:intent:v1:') ? 'intent'
    : name.startsWith('aigora:direct:v1:') ? 'purchase' : null;
  if (!namespace) fail('lock_unavailable');
  const stripe = createHash('sha256').update(name).digest()[0] % LOCK_STRIPES;
  return `${namespace}-${String(stripe).padStart(2, '0')}`;
}
function sameFile(path, expected, directory) {
  const current = safePath(path, directory);
  if (current.dev !== expected.dev || current.ino !== expected.ino) fail('storage_path_unsafe');
}
function sameRealPath(path) {
  const actual = realpathSync(path);
  return process.platform === 'win32' ? actual.toLowerCase() === path.toLowerCase() : actual === path;
}

/** Node24 local adapter (darwin, linux, win32). node:sqlite is release-candidate in Node24.21.
 * A private local filesystem is mandatory; synced/network directories are not
 * supported. Never unlink lock databases while another client could open them.
 * Schema/protocol2 is incompatible with the old per-name protocol1: it is refused
 * without mutation. All clients must share this canonical directory/protocol.
 * 64 stripes per namespace bound files to128. Collisions serialize; callers must
 * use canonical intent -> purchase nesting, never nested same-pool acquisition.
 * @param {{directory:string,lockTimeoutMs?:number,homeDir?:string}} options
 */
export async function createNodeDirectStore(options) {
  const { directory: rawDirectory, lockTimeoutMs = 1000, homeDir = homedir() } = options ?? {};
  let db;
  let rootIdentity, dataIdentity, locksIdentity;
  let directory = typeof rawDirectory === 'string' ? rawDirectory : '';
  let dataPath = '';
  let locksPath = '';
  try {
    if (!['darwin', 'linux', 'win32'].includes(process.platform) || typeof rawDirectory !== 'string'
      || !isAbsolute(rawDirectory) || resolve(rawDirectory) !== rawDirectory) fail('storage_path_unsafe');
    if (process.platform === 'win32' && (rawDirectory.startsWith('\\\\') || rawDirectory.startsWith('//') || /[\0\r\n]/.test(rawDirectory))) {
      fail('storage_path_unsafe');
    }
    if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 30_000
      || Object.hasOwn(options, 'maxLockNames')) fail('storage_value_invalid');
    directory = process.platform === 'win32' ? rawDirectory : canonicalizeHomePrefix(rawDirectory, { homeDir });
    dataPath = join(directory, 'data.sqlite');
    locksPath = join(directory, 'locks');
    const parent = dirname(directory);
    safePath(parent, true);
    if (!sameRealPath(parent)) fail('storage_path_unsafe');
    const existedDir = !!existing(directory);
    const existedData = existedDir && !!existing(dataPath);
    const existedLocks = existedDir && !!existing(locksPath);
    let win32LocksChecked = false;
    if (process.platform === 'win32') {
      if (!existedDir) {
        await assertWin32LocalPrivatePaths([parent]);
      } else if (existedData && existedLocks) {
        if (!sameRealPath(directory) || !sameRealPath(locksPath)) fail('storage_path_unsafe');
        const dataSidecars = existingSidecars(dataPath);
        const lockFiles = existingLockFiles(locksPath);
        await assertWin32LocalPrivatePaths([parent, directory, dataPath, ...dataSidecars, locksPath, ...lockFiles]);
        win32LocksChecked = true;
      } else {
        if (!sameRealPath(directory)) fail('storage_path_unsafe');
        const dataSidecars = existedData ? existingSidecars(dataPath) : [];
        await assertWin32LocalPrivatePaths(existedData ? [parent, directory, dataPath, ...dataSidecars] : [parent, directory]);
      }
    }
    if (!existedDir) {
      try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error?.code !== 'EEXIST') throw error; }
    }
    rootIdentity = safePath(directory, true);
    if (!sameRealPath(directory)) fail('storage_path_unsafe');
    if (process.platform !== 'win32') {
      assertLocalFilesystemSync(directory);
    }
    dataIdentity = privateFile(dataPath);
    if (process.platform === 'win32' && !existedData) {
      const dataSidecars = existingSidecars(dataPath);
      await assertWin32LocalPrivatePaths(existedDir ? [dataPath, ...dataSidecars] : [directory, dataPath, ...dataSidecars]);
    }
    compatibleHeader(dataPath, dataIdentity);
    auxiliaries(dataPath);
    db = new DatabaseSync(dataPath, { timeout: 0 });
    const deadline = performance.now() + DATA_BUSY_TIMEOUT_MS;
    const validate = () => { sameFile(directory, rootIdentity, true); sameFile(dataPath, dataIdentity, false); auxiliaries(dataPath); };
    await retryBusy(() => { validate(); configure(db); }, deadline);
    await sqlTransaction(db, () => {
      const app = Number(db.prepare('PRAGMA application_id').get().application_id);
      const schema = Number(db.prepare('PRAGMA user_version').get().user_version);
      if (app === 0 && schema === 0) {
        if (db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().length) fail('storage_path_unsafe');
        db.exec(`CREATE TABLE records(owner_key TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,json TEXT,PRIMARY KEY(owner_key,id));
          CREATE TABLE intents(owner_key TEXT NOT NULL,digest TEXT NOT NULL,purchase_id TEXT NOT NULL,version INTEGER NOT NULL,json TEXT NOT NULL,PRIMARY KEY(owner_key,digest),UNIQUE(owner_key,purchase_id));
          PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION};`);
      } else if (app !== APPLICATION_ID || schema !== SCHEMA_VERSION) fail('storage_path_unsafe');
    }, deadline, validate);
    if (!existing(locksPath)) {
      try { mkdirSync(locksPath, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    locksIdentity = safePath(locksPath, true);
    if (process.platform === 'win32' && !win32LocksChecked) {
      if (!sameRealPath(locksPath)) fail('storage_path_unsafe');
      await assertWin32LocalPrivatePaths([locksPath, ...existingLockFiles(locksPath)]);
    }
  } catch (error) { try { db?.close(); } catch {} translate(error); }

  let closed = false;
  let activeLocks = 0;
  let pendingOperations = 0;
  let dataTail = Promise.resolve();
  const entries = new Map();
  const readVersions = new WeakMap();
  function guard() {
    if (closed) fail('storage_closed');
    sameFile(directory, rootIdentity, true);
    sameFile(locksPath, locksIdentity, true);
    sameFile(dataPath, dataIdentity, false);
    auxiliaries(dataPath);
  }
  function scheduled(work) {
    if (closed) return Promise.reject(failure('storage_closed'));
    const deadline = performance.now() + DATA_BUSY_TIMEOUT_MS;
    pendingOperations++;
    // One SQLite connection must never interleave another operation into an
    // open transaction while its COMMIT is awaiting an external reader.
    const result = dataTail.then(async () => {
      try { guard(); return await work(deadline); }
      catch (error) { translate(error); }
    });
    dataTail = result.then(() => undefined, () => undefined);
    return result.finally(() => { pendingOperations--; });
  }
  function transaction(work) {
    return scheduled((deadline) => sqlTransaction(db, work, deadline, guard));
  }
  function row(table, ownerKey, id) {
    const column = table === 'records' ? 'id' : 'digest';
    return db.prepare(`SELECT version,json FROM ${table} WHERE owner_key=? AND ${column}=?`).get(ownerKey, id);
  }
  function readRow(table, ownerKey, id) {
    key(ownerKey); key(id);
    return scheduled(async (deadline) => {
      const found = await retryBusy(() => { guard(); return row(table, ownerKey, id); }, deadline);
      return !found || found.json === null ? null : { version: version(Number(found.version)), value: JSON.parse(String(found.json)) };
    });
  }
  function cas(table, ownerKey, id, expectedVersion, value) {
    key(ownerKey); key(id);
    if (expectedVersion !== null) version(expectedVersion);
    const json = encoded(value, table === 'records' ? MAX_PURCHASE_RECORD_BYTES : MAX_JSON_BYTES);
    if (table === 'intents' && (!value || typeof value !== 'object' || Array.isArray(value))) fail('storage_value_invalid');
    const purchaseId = table === 'intents' ? key(value.purchaseId) : null;
    return transaction(() => {
      const previous = row(table, ownerKey, id);
      const absent = !previous || previous.json === null;
      if (expectedVersion === null ? !absent : absent || Number(previous.version) !== expectedVersion) fail('storage_conflict');
      const next = previous ? version(Number(previous.version)) + 1 : 1;
      if (table === 'records') {
        db.prepare('INSERT INTO records(owner_key,id,version,json) VALUES(?,?,?,?) ON CONFLICT(owner_key,id) DO UPDATE SET version=excluded.version,json=excluded.json').run(ownerKey, id, next, json);
      } else {
        try {
          db.prepare('INSERT INTO intents(owner_key,digest,purchase_id,version,json) VALUES(?,?,?,?,?) ON CONFLICT(owner_key,digest) DO UPDATE SET purchase_id=excluded.purchase_id,version=excluded.version,json=excluded.json').run(ownerKey, id, purchaseId, next, json);
        } catch (error) { if ((error.errcode & 255) === 19) fail('storage_conflict'); throw error; }
      }
      return next;
    });
  }
  function remove(ownerKey, id, expectedVersion) {
    key(ownerKey); key(id);
    if (expectedVersion !== null) version(expectedVersion);
    return transaction(() => {
      const previous = row('records', ownerKey, id);
      if (!previous || previous.json === null) {
        if (expectedVersion !== null) fail('storage_conflict');
        return null;
      }
      if (Number(previous.version) !== expectedVersion) fail('storage_conflict');
      const intent = db.prepare('SELECT digest,version,json FROM intents WHERE owner_key=? AND purchase_id=?').get(ownerKey, id);
      if (intent) {
        const record = JSON.parse(String(previous.json));
        if (!isDirectPurchaseResolved(record)) fail('storage_retention_blocked');
        const indexed = JSON.parse(String(intent.json));
        if (indexed.signingStarted && !record.payload && !indexed.retainedOutcome?.hasAuthorization) fail('storage_retention_blocked');
        if (typeof record.state !== 'string' || record.state.length > 64 || typeof record.payment !== 'string'
          || record.payment.length > 64 || !Number.isFinite(record.resolvedAt)) fail('storage_value_invalid');
        const retained = { ...indexed, retainedOutcome: {
          state: record.state, payment: record.payment, resolvedAt: record.resolvedAt, hasAuthorization: !!record.payload,
        } };
        db.prepare('UPDATE intents SET version=?,json=? WHERE owner_key=? AND digest=?').run(version(Number(intent.version)) + 1, encoded(retained), ownerKey, intent.digest);
      }
      const next = version(Number(previous.version)) + 1;
      db.prepare('UPDATE records SET version=?,json=NULL WHERE owner_key=? AND id=?').run(next, ownerKey, id);
      return next;
    });
  }
  function remember(ownerKey, id, found) {
    if (!found) return null;
    if (!found.value || typeof found.value !== 'object') fail('storage_value_invalid');
    readVersions.set(found.value, { ownerKey, id, version: found.version });
    return found.value;
  }
  function known(previous, ownerKey, id) {
    const remembered = previous && typeof previous === 'object' ? readVersions.get(previous) : null;
    if (!remembered || remembered.ownerKey !== ownerKey || remembered.id !== id) fail('storage_conflict');
    return remembered.version;
  }
  function lockEntry(name) {
    if (entries.has(name)) return entries.get(name);
    const path = join(locksPath, `${name}.sqlite`);
    let entry = processLocks.get(path);
    if (!entry) {
      const identity = privateFile(path);
      auxiliaries(path);
      const connection = new DatabaseSync(path, { timeout: 0 });
      try { configure(connection); } catch (error) { connection.close(); throw error; }
      entry = { path, identity, connection, held: false, references: 0 };
      processLocks.set(path, entry);
    }
    sameFile(path, entry.identity, false);
    entry.references++;
    entries.set(name, entry);
    return entry;
  }
  return {
    async read(ownerKey, id) { try { return readRow('records', ownerKey, id); } catch (error) { translate(error); } },
    async compareAndSwap(ownerKey, id, expectedVersion, value) { return cas('records', ownerKey, id, expectedVersion, value); },
    async remove(ownerKey, id, expectedVersion) { return remove(ownerKey, id, expectedVersion); },
    async readIntent(ownerKey, digest) { try { return readRow('intents', ownerKey, digest); } catch (error) { translate(error); } },
    async compareAndSwapIntent(ownerKey, digest, expectedVersion, value) { return cas('intents', ownerKey, digest, expectedVersion, value); },
    storage: {
      async get(ownerKey, id) { return remember(ownerKey, id, await readRow('records', ownerKey, id)); },
      async put(record, options) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) fail('storage_value_invalid');
        const { ownerKey, id } = record;
        const previous = options?.previous ?? record;
        const expected = readVersions.has(previous) ? known(previous, ownerKey, id) : previous === record ? null : fail('storage_conflict');
        const next = await cas('records', ownerKey, id, expected, record);
        readVersions.set(record, { ownerKey, id, version: next });
      },
      async remove(ownerKey, id, options) { return remove(ownerKey, id, known(options?.previous, ownerKey, id)); },
      async listUnresolved(ownerKey) {
        key(ownerKey);
        return scheduled(async (deadline) => {
          const rows = await retryBusy(() => { guard(); return db.prepare('SELECT json FROM records WHERE owner_key=? AND json IS NOT NULL').all(ownerKey); }, deadline);
          const values = rows.map((entry) => JSON.parse(String(entry.json)));
          return values.filter((entry) => entry.payload && !isDirectPurchaseResolved(entry)).map(({ id, serviceKey }) => ({ id, serviceKey }));
        });
      },
    },
    locks: {
      async request(name, options, work) {
        key(name);
        if (options?.mode !== 'exclusive' || typeof work !== 'function') fail('lock_unavailable');
        const stripe = lockStripe(name);
        const deadline = performance.now() + lockTimeoutMs;
        activeLocks++;
        let entry;
        let acquired = false;
        try {
          guard(); entry = lockEntry(stripe);
          while (!acquired) {
            guard(); sameFile(entry.path, entry.identity, false); auxiliaries(entry.path);
            if (!entry.held) {
              try { entry.connection.exec('BEGIN IMMEDIATE'); entry.held = true; acquired = true; }
              catch (error) { if (!busy(error)) throw error; }
            }
            if (!acquired) {
              if (performance.now() >= deadline) fail('lock_unavailable');
              await sleep(Math.min(10, Math.max(1, deadline - performance.now())));
            }
          }
          return await work();
        } finally {
          if (acquired) {
            try { entry.connection.exec('ROLLBACK'); }
            finally { entry.held = false; }
          }
          activeLocks--;
        }
      },
    },
    async close() {
      if (closed) return;
      if (activeLocks || pendingOperations) fail('storage_busy');
      db.close(); closed = true;
      for (const entry of entries.values()) {
        entry.references--;
        if (!entry.references) { entry.connection.close(); processLocks.delete(entry.path); }
      }
      entries.clear();
    },
  };
}
