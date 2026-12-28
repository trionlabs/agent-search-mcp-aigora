import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const implementationURL = new URL('../src/directNodeStore.js', import.meta.url);
const childScript = fileURLToPath(new URL('./helpers/directNodeStoreChild.mjs', import.meta.url));
const roots = [];
const stores = [];
const children = [];
const ownerA = 'owner:A';
const ownerB = 'owner:B';
const intentLock = (id) => `aigora:intent:v1:${ownerA}:${id}`;
const purchaseLock = (id) => `aigora:direct:v1:${ownerA}:${id}`;
const stripe = (name) => createHash('sha256').update(name).digest()[0] % 64;
function matchingLock(make, desired, equal = true) {
  for (let n = 0; n < 10000; n++) { const name = make(`fixture-${n}`); if ((stripe(name) === desired) === equal) return name; }
  throw new Error('Could not choose deterministic lock fixture');
}
const record = (id = 'purchase-1', extra = {}) => ({ ownerKey: ownerA, id, state: 'draft', ...extra });
let nextRequest = 1;

async function factory() {
  let module = {};
  const exists = await lstat(implementationURL).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (exists) module = await import(implementationURL.href);
  // Missing implementation is an explicit RED assertion, not an import crash.
  expect(module.createNodeDirectStore, 'Node durable versioned store is not implemented').toBeTypeOf('function');
  return module.createNodeDirectStore;
}
async function fixture() {
  const create = await factory();
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-node-store-test-'));
  await chmod(root, 0o700);
  roots.push(root);
  const directory = join(root, 'store');
  const store = await create({ directory, lockTimeoutMs: 150 });
  stores.push(store);
  return { create, root, directory, store };
}
async function listing(directory) {
  const entries = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const info = await lstat(path);
    entries.push({ path, directory: entry.isDirectory(), mode: info.mode & 0o777, ino: info.ino });
    if (entry.isDirectory()) entries.push(...await listing(path));
  }
  return entries;
}
function waitMessage(child, id, event) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error(`Fixture timed out waiting for ${event}: ${child.stderr}`)), 5000);
    const inspect = () => {
      const found = child.messages.find((message) => message.id === id && message.event === event);
      if (found) finish(null, found);
    };
    function finish(error, value) {
      clearTimeout(timeout);
      child.waiters.delete(inspect);
      if (error) reject(error); else resolve(value);
    }
    child.waiters.add(inspect);
    inspect();
  });
}
async function startChild(directory, root) {
  const process = spawn(globalThis.process.execPath, [childScript, directory], {
    cwd: root,
    env: { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const child = { process, messages: [], waiters: new Set(), stderr: '', exited: false };
  child.exit = new Promise((resolve) => process.once('exit', (code, signal) => { child.exited = true; resolve({ code, signal }); }));
  process.stderr.on('data', (bytes) => { child.stderr += bytes.toString(); });
  process.on('message', (message) => { child.messages.push(message); for (const waiter of child.waiters) waiter(); });
  children.push(child);
  await waitMessage(child, undefined, 'ready');
  return child;
}
function send(child, action, details = {}) {
  const id = nextRequest++;
  child.process.send({ id, action, ...details });
  return id;
}
async function bounded(promise) {
  let timeout;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Child exit timed out')), 5000); })]);
  } finally { clearTimeout(timeout); }
}

afterEach(async () => {
  // Child objects, not discovered/borrowed PIDs, are the only signal targets.
  for (const child of children.splice(0)) {
    if (!child.exited) child.process.kill('SIGKILL');
    await bounded(child.exit);
  }
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) {
    expect(root.startsWith(join(await realpath(tmpdir()), 'aigora-node-store-test-'))).toBe(true);
    await rm(root, { recursive: true, force: true });
  }
});

describe('Node durable purchase store', () => {
  // A last-writer-wins UPDATE would overwrite revision2 with stale revision1.
  it('rejects stale explicit CAS without changing the committed record', async () => {
    const { store } = await fixture();
    expect(await store.compareAndSwap(ownerA, 'purchase-1', null, record())).toBe(1);
    const first = await store.read(ownerA, 'purchase-1');
    expect(await store.compareAndSwap(ownerA, 'purchase-1', first.version, record('purchase-1', { state: 'quoted' }))).toBe(2);
    await expect(store.compareAndSwap(ownerA, 'purchase-1', first.version, record('purchase-1', { state: 'draft' }))).rejects.toMatchObject({ code: 'storage_conflict' });
    expect(await store.read(ownerA, 'purchase-1')).toEqual({ version: 2, value: record('purchase-1', { state: 'quoted' }) });
  });

  // Deleting version history would let an old revision1 overwrite a new object.
  it('preserves monotonic tombstone revisions across remove and recreation', async () => {
    const { store } = await fixture();
    expect(await store.compareAndSwap(ownerA, 'purchase-1', null, record())).toBe(1);
    expect(await store.remove(ownerA, 'purchase-1', 1)).toBe(2);
    expect(await store.read(ownerA, 'purchase-1')).toBeNull();
    expect(await store.compareAndSwap(ownerA, 'purchase-1', null, record())).toBe(3);
    await expect(store.remove(ownerA, 'purchase-1', 1)).rejects.toMatchObject({ code: 'storage_conflict' });
    expect((await store.read(ownerA, 'purchase-1')).version).toBe(3);
  });

  // A map keyed only by purchase ID would leak or overwrite another owner.
  it('isolates identical purchase and intent IDs by owner namespace', async () => {
    const { store } = await fixture();
    await store.compareAndSwap(ownerA, 'purchase-1', null, record());
    expect(await store.read(ownerB, 'purchase-1')).toBeNull();
    await store.compareAndSwap(ownerB, 'purchase-1', null, record('purchase-1', { ownerKey: ownerB, state: 'delivered' }));
    expect((await store.read(ownerA, 'purchase-1')).value.state).toBe('draft');
    expect((await store.read(ownerB, 'purchase-1')).value.state).toBe('delivered');
    const digest = 'a'.repeat(64);
    await store.compareAndSwapIntent(ownerA, digest, null, { purchaseId: 'purchase-1', generation: 0 });
    expect(await store.readIntent(ownerB, digest)).toBeNull();
    await expect(store.compareAndSwapIntent(ownerA, digest, null, { purchaseId: 'purchase-2', generation: 0 })).rejects.toMatchObject({ code: 'storage_conflict' });
  });

  // An in-memory store or write-before-commit implementation loses this state.
  it('reads committed records and intent revision after close and reopen', async () => {
    const { store, create, directory } = await fixture();
    await store.compareAndSwap(ownerA, 'purchase-1', null, record('purchase-1', { state: 'sending' }));
    await store.compareAndSwapIntent(ownerA, 'b'.repeat(64), null, { purchaseId: 'purchase-1', signingStarted: true });
    await store.close();
    const restarted = await create({ directory });
    stores.push(restarted);
    expect(await restarted.read(ownerA, 'purchase-1')).toEqual({ version: 1, value: record('purchase-1', { state: 'sending' }) });
    expect(await restarted.readIntent(ownerA, 'b'.repeat(64))).toEqual({ version: 1, value: { purchaseId: 'purchase-1', signingStarted: true } });
  });

  // A shared last-read-version cache would allow either stale object to save.
  it('tracks each engine object revision independently and rejects cloned overwrite', async () => {
    const { store } = await fixture();
    await store.storage.put(record());
    const first = await store.storage.get(ownerA, 'purchase-1');
    const stale = await store.storage.get(ownerA, 'purchase-1');
    first.state = 'quoted';
    await store.storage.put(first);
    stale.state = 'draft';
    await expect(store.storage.put(stale)).rejects.toMatchObject({ code: 'storage_conflict' });
    await expect(store.storage.put({ ...first, state: 'delivered' })).rejects.toMatchObject({ code: 'storage_conflict' });
    expect(await store.storage.get(ownerA, 'purchase-1')).toEqual(record('purchase-1', { state: 'quoted' }));
    expect(Object.keys(first)).not.toContain('version');
  });

  // prepare() legitimately creates a new quoted object from its old read.
  it('accepts an explicit prior object for replacement and rejects stale prior objects', async () => {
    const { store } = await fixture();
    await store.storage.put(record());
    const previous = await store.storage.get(ownerA, 'purchase-1');
    const stalePrevious = await store.storage.get(ownerA, 'purchase-1');
    const replacement = record('purchase-1', { state: 'quoted' });
    await store.storage.put(replacement, { previous });
    replacement.state = 'sending';
    await store.storage.put(replacement);
    await expect(store.storage.put(record('purchase-1', { state: 'draft' }), { previous: stalePrevious })).rejects.toMatchObject({ code: 'storage_conflict' });
    expect((await store.read(ownerA, 'purchase-1')).version).toBe(3);
  });

  // Freshly reading during remove would delete a newer object without authority.
  it('engine removal requires the known read revision and refuses a stale deletion', async () => {
    const { store, create, directory } = await fixture();
    await store.storage.put(record());
    const second = await create({ directory });
    stores.push(second);
    await expect(second.storage.remove(ownerA, 'purchase-1')).rejects.toMatchObject({ code: 'storage_conflict' });
    const stale = await second.storage.get(ownerA, 'purchase-1');
    const current = await store.storage.get(ownerA, 'purchase-1');
    current.state = 'sending';
    await store.storage.put(current);
    await expect(second.storage.remove(ownerA, 'purchase-1', { previous: stale })).rejects.toMatchObject({ code: 'storage_conflict' });
    expect((await store.storage.get(ownerA, 'purchase-1')).state).toBe('sending');
    await store.storage.remove(ownerA, 'purchase-1', { previous: current });
    expect(await store.storage.get(ownerA, 'purchase-1')).toBeNull();
  });

  // Two digest rows pointing at one purchase would defeat canonical lock order.
  it('keeps the reverse intent purchase index unique within each owner', async () => {
    const { store } = await fixture();
    await store.compareAndSwapIntent(ownerA, 'a'.repeat(64), null, { purchaseId: 'purchase-1' });
    await expect(store.compareAndSwapIntent(ownerA, 'b'.repeat(64), null, { purchaseId: 'purchase-1' })).rejects.toMatchObject({ code: 'storage_conflict' });
    await store.compareAndSwapIntent(ownerB, 'b'.repeat(64), null, { purchaseId: 'purchase-1' });
    expect((await store.readIntent(ownerB, 'b'.repeat(64))).version).toBe(1);
    await expect(store.compareAndSwapIntent(ownerA, 'c'.repeat(64), null, { generation: 0 })).rejects.toMatchObject({ code: 'storage_value_invalid' });
  });

  // Normal retention must not orphan an indexed uncertain payment.
  it('refuses retention of unresolved or conflicting indexed records', async () => {
    const { store } = await fixture();
    const value = record('purchase-1', { state: 'paid_pending', payment: 'unknown', payload: { opaque: 'synthetic' } });
    await store.storage.put(value);
    await store.compareAndSwapIntent(ownerA, 'c'.repeat(64), null, { purchaseId: 'purchase-1', generation: 0 });
    const previous = await store.storage.get(ownerA, 'purchase-1');
    await expect(store.storage.remove(ownerA, 'purchase-1', { previous })).rejects.toMatchObject({ code: 'storage_retention_blocked' });
    expect((await store.read(ownerA, 'purchase-1')).version).toBe(1);
    expect((await store.readIntent(ownerA, 'c'.repeat(64))).version).toBe(1);
    previous.resolvedAt = 123;
    previous.conflict = { code: 'payment_conflict' };
    await store.storage.put(previous);
    await expect(store.storage.remove(ownerA, 'purchase-1', { previous })).rejects.toMatchObject({ code: 'storage_retention_blocked' });
  });

  it('retains an expired unsigned record while its indexed wallet-signing outcome is still unknown', async () => {
    const { store } = await fixture();
    const value = record('purchase-1', { state: 'expired', payment: 'closed_unpaid', resolvedAt: 123, recoveryKey: 'synthetic-recovery' });
    await store.storage.put(value);
    await store.compareAndSwapIntent(ownerA, 'e'.repeat(64), null, { purchaseId: 'purchase-1', generation: 0,
      signingStarted: { nonce: `0x${'a'.repeat(64)}`, validBefore: '123' } });
    const previous = await store.storage.get(ownerA, 'purchase-1');
    await expect(store.storage.remove(ownerA, 'purchase-1', { previous })).rejects.toMatchObject({ code: 'storage_retention_blocked' });
    expect((await store.read(ownerA, 'purchase-1')).value.recoveryKey).toBe('synthetic-recovery');
    expect((await store.readIntent(ownerA, 'e'.repeat(64))).value).not.toHaveProperty('retainedOutcome');
  });

  // Terminal intent evidence must survive removal without retaining private data.
  it('atomically retains a finite terminal outcome on the intent before retiring a record', async () => {
    const { store, create, directory } = await fixture();
    const value = record('purchase-1', { state: 'delivered', payment: 'paid', resolvedAt: 123, payload: { private: 'authorization' }, result: { secret: 'provider body' }, signature: 'synthetic signature' });
    await store.storage.put(value);
    await store.compareAndSwapIntent(ownerA, 'd'.repeat(64), null, { purchaseId: 'purchase-1', generation: 0 });
    const previous = await store.storage.get(ownerA, 'purchase-1');
    await store.storage.remove(ownerA, 'purchase-1', { previous });
    expect(await store.read(ownerA, 'purchase-1')).toBeNull();
    expect(await store.readIntent(ownerA, 'd'.repeat(64))).toEqual({ version: 2, value: {
      purchaseId: 'purchase-1', generation: 0,
      retainedOutcome: { state: 'delivered', payment: 'paid', resolvedAt: 123, hasAuthorization: true },
    } });
    await store.close();
    const restarted = await create({ directory });
    stores.push(restarted);
    expect(await restarted.read(ownerA, 'purchase-1')).toBeNull();
    expect((await restarted.readIntent(ownerA, 'd'.repeat(64))).value.retainedOutcome).toEqual({ state: 'delivered', payment: 'paid', resolvedAt: 123, hasAuthorization: true });
    expect(await restarted.compareAndSwap(ownerA, 'purchase-1', null, record())).toBe(3);
  });

  it('rolls back record retirement when the intent write is refused', async () => {
    const { store, directory } = await fixture();
    await store.storage.put(record('purchase-1', { state: 'delivered', payment: 'finalized', resolvedAt: 123 }));
    await store.compareAndSwapIntent(ownerA, 'e'.repeat(64), null, { purchaseId: 'purchase-1', generation: 0 });
    const previous = await store.storage.get(ownerA, 'purchase-1');
    // Fault injection uses the owned SQLite fixture, not a production test hook.
    const fault = new DatabaseSync(join(directory, 'data.sqlite'));
    fault.exec("CREATE TRIGGER refuse_test_retirement BEFORE UPDATE ON intents BEGIN SELECT RAISE(ABORT, 'synthetic_write_refusal'); END");
    fault.close();
    await expect(store.storage.remove(ownerA, 'purchase-1', { previous })).rejects.toMatchObject({ code: 'storage_unavailable' });
    expect((await store.read(ownerA, 'purchase-1')).version).toBe(1);
    expect(await store.readIntent(ownerA, 'e'.repeat(64))).toEqual({ version: 1, value: { purchaseId: 'purchase-1', generation: 0 } });
  });

  // Following a symlink could read or overwrite another workspace's database.
  it('refuses a symlinked store directory before touching its target', async () => {
    const { create, root } = await fixture();
    const target = join(root, 'target');
    await mkdir(target, { mode: 0o700 });
    await symlink(target, join(root, 'alias'));
    await expect(create({ directory: join(root, 'alias') })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
    expect(await readdir(target)).toEqual([]);
  });

  it('refuses a symlinked data file without changing the target bytes', async () => {
    const { create, root } = await fixture();
    const directory = join(root, 'other-store');
    await mkdir(directory, { mode: 0o700 });
    const target = join(root, 'untouched');
    await writeFile(target, 'untouched', { mode: 0o600 });
    await symlink(target, join(directory, 'data.sqlite'));
    await expect(create({ directory })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
    expect(await readFile(target, 'utf8')).toBe('untouched');
  });

  // Silently chmod-ing hostile paths is weaker than refusing unexpected access.
  it('rejects permissive existing store and data permissions', async () => {
    const { create, directory, store } = await fixture();
    await store.close();
    await chmod(directory, 0o755);
    await expect(create({ directory })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
    await chmod(directory, 0o700);
    await chmod(join(directory, 'data.sqlite'), 0o644);
    await expect(create({ directory })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
  });

  it('creates private regular databases and directories including named lock files', async () => {
    const { store, directory } = await fixture();
    await store.compareAndSwap(ownerA, 'purchase-1', null, record());
    await store.locks.request(purchaseLock('private'), { mode: 'exclusive' }, async () => {
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      for (const entry of await listing(directory)) expect(entry.mode).toBe(entry.directory ? 0o700 : 0o600);
    });
  });

  // JSON coercion must not silently persist NaN as null or discard undefined.
  it('rejects non-finite, cyclic and oversized values before committing a row', async () => {
    const { store } = await fixture();
    const cyclic = {}; cyclic.self = cyclic;
    for (const value of [{ amount: NaN }, { amount: Infinity }, { value: undefined }, cyclic, { body: 'x'.repeat(5 * 1024 * 1024) }]) {
      await expect(store.compareAndSwap(ownerA, 'purchase-1', null, value)).rejects.toMatchObject({ code: 'storage_value_invalid' });
      expect(await store.read(ownerA, 'purchase-1')).toBeNull();
    }
  });

  it('refuses sparse arrays with ignored properties rather than changing their JSON meaning', async () => {
    const { store } = await fixture();
    const array = new Array(1);
    Object.defineProperty(array, 'extra', { value: 'would be discarded', enumerable: true });
    await expect(store.compareAndSwap(ownerA, 'purchase-1', null, { array })).rejects.toMatchObject({ code: 'storage_value_invalid' });
    expect(await store.read(ownerA, 'purchase-1')).toBeNull();
  });

  // Model-controlled inputs cannot allocate an unbounded permanent set of files.
  it('bounds varied intent and purchase locks to fixed namespace stripe pools without admissions', async () => {
    const { store, directory } = await fixture();
    for (let n = 0; n < 192; n++) {
      await store.locks.request(intentLock(`input-${n}`), { mode: 'exclusive' }, async () => {});
      await store.locks.request(purchaseLock(`purchase-${n}`), { mode: 'exclusive' }, async () => {});
    }
    const before = await listing(directory);
    const lockFiles = before.filter((entry) => entry.path.endsWith('.sqlite') && entry.path.includes('/locks/'));
    expect(lockFiles.length).toBeGreaterThan(0);
    expect(lockFiles.length).toBeLessThanOrEqual(128);
    expect(lockFiles.every((entry) => /\/(intent|purchase)-[0-9]{2}\.sqlite$/.test(entry.path))).toBe(true);
    for (let n = 192; n < 384; n++) await store.locks.request(intentLock(`input-${n}`), { mode: 'exclusive' }, async () => {});
    const after = await listing(directory);
    expect(after.filter((entry) => entry.path.endsWith('.sqlite') && entry.path.includes('/locks/')).length).toBeLessThanOrEqual(128);
    for (const entry of lockFiles) expect(after.find((item) => item.path === entry.path)?.ino).toBe(entry.ino);
    const inspect = new DatabaseSync(join(directory, 'data.sqlite'), { readOnly: true });
    try { expect(inspect.prepare("SELECT name FROM sqlite_schema WHERE name='lock_admissions'").get()).toBeUndefined(); }
    finally { inspect.close(); }
    await expect(store.locks.request('unrecognized:lock', { mode: 'exclusive' }, async () => {})).rejects.toMatchObject({ code: 'lock_unavailable' });
  }, 15000);

  it('keeps colliding intent and purchase stripes independent for canonical nested acquisition', async () => {
    const { store } = await fixture();
    const intent = intentLock('nested');
    const purchase = matchingLock(purchaseLock, stripe(intent));
    expect(stripe(intent)).toBe(stripe(purchase));
    await store.locks.request(intent, { mode: 'exclusive' }, async () => {
      expect(await store.locks.request(purchase, { mode: 'exclusive' }, async () => 'nested')).toBe('nested');
    });
  });

  // A nonempty unmarked WAL file belongs to an unknown application. Reject it
  // before journal-mode configuration can rewrite bytes, even when private.
  it('refuses an unmarked foreign WAL database without changing any existing bytes or files', async () => {
    const { create, root } = await fixture();
    const directory = join(root, 'foreign-unmarked');
    await mkdir(directory, { mode: 0o700 });
    const path = join(directory, 'data.sqlite');
    await writeFile(path, '', { mode: 0o600 });
    const foreign = new DatabaseSync(path);
    try {
      expect(foreign.prepare('PRAGMA journal_mode=WAL').get().journal_mode).toBe('wal');
      foreign.exec("CREATE TABLE foreign_records(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO foreign_records(value) VALUES('synthetic unrelated data');");
      expect(foreign.prepare('PRAGMA application_id').get().application_id).toBe(0);
      expect(foreign.prepare('PRAGMA user_version').get().user_version).toBe(0);
      foreign.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { foreign.close(); }
    const before = await readFile(path);
    const filesBefore = await listing(directory);
    await expect(create({ directory })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
    expect(await readFile(path)).toEqual(before);
    expect(await listing(directory)).toEqual(filesBefore);
  });

  it('refuses the incompatible per-name lock protocol without changing existing database or files', async () => {
    const { create, root } = await fixture();
    const directory = join(root, 'legacy-protocol');
    await mkdir(directory, { mode: 0o700 });
    await mkdir(join(directory, 'locks'), { mode: 0o700 });
    const path = join(directory, 'data.sqlite');
    await writeFile(path, '', { mode: 0o600 });
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE records(owner_key TEXT,id TEXT,version INTEGER,json TEXT);
      INSERT INTO records VALUES('synthetic-owner','old-purchase',7,'{"state":"prepared"}');
      PRAGMA application_id=1095190866; PRAGMA user_version=1;`);
    legacy.close();
    await writeFile(join(directory, 'locks', 'old-name.sqlite'), 'historical lock bytes', { mode: 0o600 });
    const before = await readFile(path);
    const filesBefore = await listing(directory);
    let opened;
    let error;
    try { opened = await create({ directory }); } catch (caught) { error = caught; }
    if (opened) stores.push(opened);
    expect(error).toMatchObject({ code: 'storage_path_unsafe' });
    expect(await readFile(path)).toEqual(before);
    expect(await listing(directory)).toEqual(filesBefore);
  });

  // These simulated filesystem observations exercise the Linux durability gate;
  // the actual integration filesystem remains this host's private APFS tempdir.
  it('rejects Linux tmpfs and overlay observations rather than advertising volatile recovery as durable', async () => {
    const { create, root } = await fixture();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const actual = fs.statfsSync;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      for (const [n, type] of [0x01021994, 0x794c7630].entries()) {
        const mock = vi.spyOn(fs, 'statfsSync').mockImplementation((path, options) => Object.assign(actual(path, options), { type }));
        syncBuiltinESMExports();
        let opened;
        let error;
        try { opened = await create({ directory: join(root, `volatile-${n}`) }); } catch (caught) { error = caught; }
        if (opened) stores.push(opened);
        mock.mockRestore(); syncBuiltinESMExports();
        expect(error).toMatchObject({ code: 'storage_path_unsafe' });
      }
    } finally {
      vi.restoreAllMocks(); syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('supports win32 private local NTFS/ReFS volumes and rejects UNC paths, missing SystemRoot, symlinks, and failing volume/ACL probes', async () => {
    const { create, root } = await fixture();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const prevSystemRoot = process.env.SystemRoot;
    const prevSystemRootUpper = process.env.SYSTEMROOT;
    const mockPs = (ok = true) => {
      const calls = [];
      const spy = vi.spyOn(childProcess, 'execFile').mockImplementation((file, args, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        const options = typeof opts === 'function' ? {} : opts;
        let stdinText = '';
        const stdin = {
          end(chunk = '') {
            stdinText += String(chunk);
            const decodedPaths = stdinText.trim().split('\n').filter(Boolean).map((line) => Buffer.from(line, 'base64').toString('utf8'));
            calls.push({ file, args, options, stdin: stdinText, decodedPaths });
            queueMicrotask(() => {
              if (ok) callback?.(null, 'OK\n', '');
              else callback?.(Object.assign(new Error('exit 4'), { code: 4 }), '', '');
            });
          },
        };
        return /** @type {any} */ ({ stdin });
      });
      syncBuiltinESMExports();
      return { calls, spy };
    };
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      // Missing or non-drive SystemRoot fails closed without spawning bare powershell.exe.
      delete process.env.SystemRoot;
      delete process.env.SYSTEMROOT;
      const noRootPs = mockPs(true);
      await expect(create({ directory: join(root, 'win32-no-sysroot') })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
      expect(noRootPs.calls).toEqual([]);
      process.env.SystemRoot = 'relative\\Windows';
      await expect(create({ directory: join(root, 'win32-rel-sysroot') })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
      process.env.SystemRoot = 'C:\\Windows\\..\\Evil';
      await expect(create({ directory: join(root, 'win32-trav-sysroot') })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
      process.env.SystemRoot = 'C:\\Windows/../../Evil';
      await expect(create({ directory: join(root, 'win32-trav2-sysroot') })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
      expect(noRootPs.calls).toEqual([]);
      noRootPs.spy.mockRestore(); syncBuiltinESMExports();

      process.env.SystemRoot = 'C:\\Windows';
      // UNC / network / extended device paths are rejected before touching the filesystem or spawning PowerShell.
      const uncPs = mockPs(true);
      for (const bad of ['\\\\server\\share\\store', '//server/share/store', '\\\\?\\C:\\store']) {
        await expect(create({ directory: bad })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
      }
      expect(uncPs.calls).toEqual([]);
      uncPs.spy.mockRestore(); syncBuiltinESMExports();

      // Failing PowerShell drive/ACL/reparse check fails closed before creating the directory.
      const failPs = mockPs(false);
      const blockedDir = join(root, 'win32-blocked');
      await expect(create({ directory: blockedDir })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
      expect(failPs.calls.length).toBeGreaterThan(0);
      await expect(lstat(blockedDir)).rejects.toMatchObject({ code: 'ENOENT' });
      failPs.spy.mockRestore(); syncBuiltinESMExports();

      // Passing PowerShell drive/ACL check uses pinned SystemRoot exe, Base64 UTF-8 (Turkish/non-ASCII safe),
      // $ErrorActionPreference='Stop', windowsHide:true, and covers existing lock files & sidecars on reopen.
      const okPs = mockPs(true);
      const winDir = join(root, 'Çağrı-Özgür-store');
      const winStore = await create({ directory: winDir, lockTimeoutMs: 150 });
      try {
        expect(await winStore.compareAndSwap(ownerA, 'purchase-win', null, record('purchase-win'))).toBe(1);
        expect(await winStore.locks.request(purchaseLock('win'), { mode: 'exclusive' }, async () => 'locked')).toBe('locked');
        expect(okPs.calls.every((c) => c.file === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')).toBe(true);
        expect(okPs.calls.every((c) => c.options?.windowsHide === true)).toBe(true);
        expect(okPs.calls.every((c) => c.args.some((a) => String(a).includes("$ErrorActionPreference = 'Stop'")))).toBe(true);
        // Ancestor ReparsePoint walk up to volume root must be present in PowerShell guard script.
        expect(okPs.calls.every((c) => c.args.some((a) => String(a).includes('[System.IO.Path]::GetDirectoryName($cur)')
          && String(a).includes('ReparsePoint')))).toBe(true);
        expect(okPs.calls.some((c) => c.decodedPaths.includes(winDir))).toBe(true);
      } finally {
        await winStore.close();
      }
      // Case-insensitive realpathSync comparison on win32 accepts ASCII case-folded paths while still rejecting symlinks.
      const realRealpath = fs.realpathSync;
      const caseSpy = vi.spyOn(fs, 'realpathSync').mockImplementation((p, opts) => {
        const res = String(realRealpath(p, opts));
        return res.replace(/[a-z]/g, (c) => c.toUpperCase());
      });
      syncBuiltinESMExports();
      const caseStore = await create({ directory: winDir, lockTimeoutMs: 150 });
      try {
        expect((await caseStore.read(ownerA, 'purchase-win')).value).toEqual(record('purchase-win'));
      } finally {
        await caseStore.close();
        caseSpy.mockRestore(); syncBuiltinESMExports();
      }

      // Direct node entry exports assertHttpsUrl, isPrivateIp, makePinnedLookup, and assertWin32LocalPrivatePathsSync.
      const directNode = await import('../src/directNode.js');
      expect(directNode.assertHttpsUrl).toBeTypeOf('function');
      expect(directNode.isPrivateIp).toBeTypeOf('function');
      expect(directNode.makePinnedLookup).toBeTypeOf('function');
      expect(directNode.assertWin32LocalPrivatePathsSync).toBeTypeOf('function');
      expect(directNode.assertLocalFilesystemSync).toBeTypeOf('function');

      expect(() => directNode.assertLocalFilesystemSync(root, 'win32')).not.toThrow();
      const actualStatfs = fs.statfsSync;
      const okLinux = vi.spyOn(fs, 'statfsSync').mockImplementation((p, o) => Object.assign(actualStatfs(p, o), { type: 0xef53 }));
      syncBuiltinESMExports();
      try {
        expect(() => directNode.assertLocalFilesystemSync(root, 'linux')).not.toThrow();
      } finally { okLinux.mockRestore(); syncBuiltinESMExports(); }
      const darwinDfOk = 'Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 965595304 20286368 424989472 5% /\n';
      const darwinCalls = [];
      const mockDf = vi.fn((bin, args, opts) => {
        darwinCalls.push({ bin, args, env: opts?.env });
        return darwinDfOk;
      });
      expect(() => directNode.assertLocalFilesystemSync(root, 'darwin', { execFileSync: /** @type {any} */ (mockDf) })).not.toThrow();
      expect(darwinCalls).toEqual([{
        bin: '/bin/df',
        args: ['-T', 'apfs,hfs', '--', root],
        env: { PATH: '/bin:/usr/bin', LC_ALL: 'C' },
      }]);
      expect(() => directNode.assertLocalFilesystemSync(root, 'darwin', {
        execFileSync: /** @type {any} */ (() => 'Filesystem 512-blocks Used Available Capacity Mounted on\n'),
      })).toThrow('storage_path_unsafe');
      expect(() => directNode.assertLocalFilesystemSync(root, 'darwin', {
        execFileSync: /** @type {any} */ (() => { throw new Error('df failed'); }),
      })).toThrow('storage_path_unsafe');
      const badFs = vi.spyOn(fs, 'statfsSync').mockImplementation((p, o) => Object.assign(actualStatfs(p, o), { type: 0x794c7630 }));
      syncBuiltinESMExports();
      try {
        expect(() => directNode.assertLocalFilesystemSync(root, 'linux')).toThrow('storage_path_unsafe');
      } finally { badFs.mockRestore(); syncBuiltinESMExports(); }

      const syncSpy = vi.spyOn(childProcess, 'execFileSync').mockImplementation(() => 'OK\n');
      syncBuiltinESMExports();
      expect(() => directNode.assertWin32LocalPrivatePathsSync([winDir], { SystemRoot: 'C:\\Windows' })).not.toThrow();
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(() => directNode.assertWin32LocalPrivatePathsSync([winDir], { SystemRoot: 'C:\\Windows\\..\\Evil' }))
        .toThrow('storage_path_unsafe');
      syncSpy.mockImplementationOnce(() => 'BAD\n');
      expect(() => directNode.assertWin32LocalPrivatePathsSync([winDir], { SystemRoot: 'C:\\Windows' }))
        .toThrow('storage_path_unsafe');
      syncSpy.mockRestore(); syncBuiltinESMExports();
      // Create a data sidecar and confirm normal reopen verifies parent, directory, data.sqlite, sidecar, locks dir, and lock db in 1 batch.
      const journalPath = join(winDir, 'data.sqlite-journal');
      await writeFile(journalPath, '', { mode: 0o600 });
      const beforeReopen = okPs.calls.length;
      const reopened = await create({ directory: winDir, lockTimeoutMs: 150 });
      try {
        expect(okPs.calls.length - beforeReopen).toBe(1);
        const batchPaths = okPs.calls.at(-1).decodedPaths;
        expect(batchPaths).toContain(winDir);
        expect(batchPaths).toContain(journalPath);
        expect(batchPaths.some((p) => p.includes('/locks/') && p.endsWith('.sqlite'))).toBe(true);
        expect((await reopened.read(ownerA, 'purchase-win')).value).toEqual(record('purchase-win'));
      } finally {
        await reopened.close();
      }

      // Symlinked store directory is still refused on win32 before mutating target.
      const target = join(root, 'win32-target');
      await mkdir(target, { mode: 0o700 });
      await symlink(target, join(root, 'win32-link'));
      await expect(create({ directory: join(root, 'win32-link') })).rejects.toMatchObject({ code: 'storage_path_unsafe' });
      expect(await readdir(target)).toEqual([]);
      okPs.spy.mockRestore(); syncBuiltinESMExports();
    } finally {
      vi.restoreAllMocks(); syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', platform);
      if (prevSystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = prevSystemRoot;
      if (prevSystemRootUpper === undefined) delete process.env.SYSTEMROOT; else process.env.SYSTEMROOT = prevSystemRootUpper;
    }
  });

  it('serializes same-process owners while unrelated work can persist state', async () => {
    const { store, create, directory } = await fixture();
    const secondStore = await create({ directory });
    stores.push(secondStore);
    const events = [];
    /** @type {() => void} */ let release = () => { throw new Error('Fixture holder was not entered'); };
    /** @type {() => void} */ let entered = () => { throw new Error('Fixture entry promise was not created'); };
    const entry = new Promise((resolve) => { entered = () => resolve(undefined); });
    const first = store.locks.request(purchaseLock('one'), { mode: 'exclusive' }, async () => {
      events.push('first'); entered();
      await new Promise((resolve) => { release = () => resolve(undefined); });
    });
    await entry;
    const second = secondStore.locks.request(purchaseLock('one'), { mode: 'exclusive' }, async () => { events.push('second'); });
    await secondStore.locks.request(matchingLock(purchaseLock, stripe(purchaseLock('one')), false), { mode: 'exclusive' }, async () => {
      await secondStore.compareAndSwap(ownerA, 'purchase-1', null, record());
      events.push('unrelated');
    });
    expect(events).toEqual(['first', 'unrelated']);
    release();
    await Promise.all([first, second]);
    expect(events).toEqual(['first', 'unrelated', 'second']);
  });

  it('releases a named lock when the protected callback rejects', async () => {
    const { store } = await fixture();
    await expect(store.locks.request(purchaseLock('one'), { mode: 'exclusive' }, async () => { throw new Error('synthetic_work_failure'); })).rejects.toThrow('synthetic_work_failure');
    expect(await store.locks.request(purchaseLock('one'), { mode: 'exclusive' }, async () => 'next')).toBe('next');
  });

  // A synthetic signature has already been returned; ordinary unrelated SQLite
  // contention must wait asynchronously and persist it once before send is allowed.
  it('retries a real-process data write collision and commits the post-sign payload exactly once', async () => {
    const { root, directory, store } = await fixture();
    await store.storage.put(record());
    const payloadRecord = await store.storage.get(ownerA, 'purchase-1');
    const blocker = await startChild(directory, root);
    const writer = send(blocker, 'dataLock', { exclusive: false });
    await waitMessage(blocker, writer, 'dataLocked');
    payloadRecord.payload = { signature: 'synthetic-valid-signature' };
    payloadRecord.state = 'pending_authorization';
    const pending = store.storage.put(payloadRecord).then(() => ({ event: 'committed' }), (error) => ({ event: 'rejected', code: error.code }));
    const first = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve({ event: 'still-waiting' }), 60))]);
    const released = send(blocker, 'dataRelease');
    await waitMessage(blocker, released, 'dataReleased');
    expect(first).toEqual({ event: 'still-waiting' });
    expect(await pending).toEqual({ event: 'committed' });
    expect(await store.read(ownerA, 'purchase-1')).toEqual({ version: 2, value: payloadRecord });
    // The successful CAS is remembered only after its durable commit.
    payloadRecord.state = 'sending';
    await store.storage.put(payloadRecord);
    expect((await store.read(ownerA, 'purchase-1')).version).toBe(3);
  });

  it('waits for a real reader at COMMIT without replaying or losing the post-sign save', async () => {
    const { root, directory, store } = await fixture();
    await store.storage.put(record());
    const previous = await store.storage.get(ownerA, 'purchase-1');
    const blocker = await startChild(directory, root);
    const held = send(blocker, 'dataLock', { shared: true });
    await waitMessage(blocker, held, 'dataLocked');
    previous.payload = { signature: 'synthetic-valid-signature' };
    const pending = store.storage.put(previous).then(() => ({ event: 'committed' }), (error) => ({ event: 'rejected', code: error.code }));
    const first = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve({ event: 'still-waiting' }), 60))]);
    // This queued read must not execute inside the writer's uncommitted transaction.
    const queuedRead = store.read(ownerA, 'purchase-1');
    const released = send(blocker, 'dataRelease');
    await waitMessage(blocker, released, 'dataReleased');
    expect(first).toEqual({ event: 'still-waiting' });
    expect(await pending).toEqual({ event: 'committed' });
    expect(await queuedRead).toEqual({ version: 2, value: previous });
  });

  it('retries real-process EXCLUSIVE read contention without blocking the event loop', async () => {
    const { root, directory, store } = await fixture();
    await store.storage.put(record());
    const blocker = await startChild(directory, root);
    const held = send(blocker, 'dataLock', { exclusive: true });
    await waitMessage(blocker, held, 'dataLocked');
    const pending = store.read(ownerA, 'purchase-1').then((value) => ({ event: 'read', value }), (error) => ({ event: 'rejected', code: error.code }));
    const first = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve({ event: 'still-waiting' }), 60))]);
    const released = send(blocker, 'dataRelease');
    await waitMessage(blocker, released, 'dataReleased');
    expect(first).toEqual({ event: 'still-waiting' });
    expect(await pending).toEqual({ event: 'read', value: { version: 1, value: record() } });
  });

  it('bounds a persistent data BUSY and leaves the old revision and subsequent connection usable', async () => {
    const { root, directory, store } = await fixture();
    await store.storage.put(record());
    const previous = await store.storage.get(ownerA, 'purchase-1');
    const blocker = await startChild(directory, root);
    const held = send(blocker, 'dataLock', { exclusive: false });
    await waitMessage(blocker, held, 'dataLocked');
    const started = performance.now();
    const result = await store.storage.put({ ...previous, state: 'sending' }, { previous }).then(() => null, (error) => error.code);
    const elapsed = performance.now() - started;
    const released = send(blocker, 'dataRelease');
    await waitMessage(blocker, released, 'dataReleased');
    expect(result).toBe('storage_busy');
    expect(elapsed).toBeGreaterThanOrEqual(2000);
    expect(elapsed).toBeLessThan(5000);
    expect((await store.read(ownerA, 'purchase-1')).version).toBe(1);
    previous.state = 'quoted';
    await store.storage.put(previous);
    expect((await store.read(ownerA, 'purchase-1')).version).toBe(2);
  }, 8000);

  // Process-local mutexes, leased lockfiles, and a long transaction on data.sqlite
  // each break a different assertion in this real-process integration case.
  it('uses OS exclusion, permits durable write while held, and releases on owner death without unlink', async () => {
    const { root, directory } = await fixture();
    const holder = await startChild(directory, root);
    const contender = await startChild(directory, root);
    const held = send(holder, 'lock', { name: purchaseLock('one'), hold: true });
    await waitMessage(holder, held, 'acquired');
    const busy = send(contender, 'lock', { name: purchaseLock('one'), hold: false });
    expect(await waitMessage(contender, busy, 'rejected')).toMatchObject({ code: 'lock_unavailable' });
    const unrelated = send(contender, 'lock', { name: matchingLock(purchaseLock, stripe(purchaseLock('one')), false), hold: true });
    await waitMessage(contender, unrelated, 'acquired');
    const inserted = send(holder, 'insert', { ownerKey: ownerA, purchaseId: 'purchase-1', value: record('purchase-1', { state: 'pending_authorization' }) });
    expect(await waitMessage(holder, inserted, 'inserted')).toMatchObject({ version: 1 });
    const read = send(contender, 'read', { ownerKey: ownerA, purchaseId: 'purchase-1' });
    expect(await waitMessage(contender, read, 'read')).toMatchObject({ record: { version: 1, value: record('purchase-1', { state: 'pending_authorization' }) } });
    const before = await listing(directory);
    expect(holder.exited).toBe(false);
    holder.process.kill('SIGKILL');
    expect(await bounded(holder.exit)).toEqual({ code: null, signal: 'SIGKILL' });
    const afterDeath = send(contender, 'lock', { name: purchaseLock('one'), hold: false });
    await waitMessage(contender, afterDeath, 'acquired');
    await waitMessage(contender, afterDeath, 'completed');
    const after = await listing(directory);
    for (const original of before.filter((entry) => entry.path.endsWith('.sqlite'))) {
      expect(after.find((entry) => entry.path === original.path)?.ino).toBe(original.ino);
    }
    const release = send(contender, 'release', { name: matchingLock(purchaseLock, stripe(purchaseLock('one')), false) });
    await waitMessage(contender, release, 'released');
    await waitMessage(contender, unrelated, 'completed');
    const close = send(contender, 'close');
    await waitMessage(contender, close, 'closed');
    expect(await bounded(contender.exit)).toEqual({ code: 0, signal: null });
  }, 15000);

  it('prechecks Linux local filesystems (ext4/xfs/btrfs/zfs/f2fs/bcachefs) on deepest existing ancestor and rejects tmpfs/overlayfs/NFS/FUSE/symlinks', async () => {
    const directNode = await import('../src/directNode.js');
    expect(directNode.assertLinuxLocalPrivatePathSync).toBeTypeOf('function');
    expect(directNode.LINUX_LOCAL_FS_TYPES).toEqual([0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0xca451a4e]);

    const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-node-store-test-linux-fs-'));
    roots.push(root);
    const nested = join(root, 'not-yet-created', '.aigora', 'pay');

    // Accepts ext4, xfs, btrfs, zfs, f2fs, bcachefs via statfs DI on deepest existing ancestor.
    for (const fsType of [0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0xca451a4e]) {
      const ancestor = directNode.assertLinuxLocalPrivatePathSync(nested, {
        statfs: () => /** @type {any} */ ({ type: fsType }),
      });
      expect(ancestor).toBe(root);
    }

    // Rejects tmpfs (0x01021994), overlayfs (0x794c7630), NFS (0x6969), FUSE (0x65735546), SMB2 (0xfe534d42), CIFS (0xff534d42).
    for (const badType of [0x01021994, 0x794c7630, 0x6969, 0x65735546, 0xfe534d42, 0xff534d42, 0]) {
      expect(() => directNode.assertLinuxLocalPrivatePathSync(nested, {
        statfs: () => /** @type {any} */ ({ type: badType }),
      })).toThrow('storage_path_unsafe');
    }

    // Rejects symlinks (both at deepest existing ancestor and in higher ancestor components).
    const realSub = join(root, 'real-sub');
    await mkdir(realSub, { mode: 0o700 });
    const linkSub = join(root, 'link-sub');
    await symlink(realSub, linkSub);
    expect(() => directNode.assertLinuxLocalPrivatePathSync(join(linkSub, '.aigora', 'pay'), {
      statfs: () => /** @type {any} */ ({ type: 0xef53 }),
    })).toThrow('storage_path_unsafe');
    const nestedUnderReal = join(realSub, 'child');
    await mkdir(nestedUnderReal, { mode: 0o700 });
    expect(() => directNode.assertLinuxLocalPrivatePathSync(join(linkSub, 'child', '.aigora', 'pay'), {
      statfs: () => /** @type {any} */ ({ type: 0xef53 }),
    })).toThrow('storage_path_unsafe');

    // Rejects file as ancestor, relative paths, .. traversal, control chars, and statfs failures.
    const fileAncestor = join(root, 'plain-file');
    await writeFile(fileAncestor, 'x', { mode: 0o600 });
    expect(() => directNode.assertLinuxLocalPrivatePathSync(join(fileAncestor, '.aigora', 'pay'), {
      statfs: () => /** @type {any} */ ({ type: 0xef53 }),
    })).toThrow('storage_path_unsafe');
    expect(() => directNode.assertLinuxLocalPrivatePathSync('relative/.aigora/pay')).toThrow('storage_path_unsafe');
    expect(() => directNode.assertLinuxLocalPrivatePathSync(`${root}/../other/.aigora/pay`)).toThrow('storage_path_unsafe');
    expect(() => directNode.assertLinuxLocalPrivatePathSync(`${root}\n/.aigora/pay`)).toThrow('storage_path_unsafe');
    expect(() => directNode.assertLinuxLocalPrivatePathSync(nested, {
      statfs: () => { throw new Error('EACCES'); },
    })).toThrow('storage_path_unsafe');
  });

  it('allows Fedora Silverblue/Atomic symlinked home root (/home -> /var/home) while rejecting symlinks inside ~/.aigora/**', async () => {
    const directNode = await import('../src/directNode.js');
    const create = await factory();
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-node-store-test-silverblue-'));
    roots.push(root);
    const varHome = join(root, 'var', 'home');
    const realAlice = join(varHome, 'alice');
    await mkdir(realAlice, { recursive: true, mode: 0o700 });
    const symHome = join(root, 'home');
    await symlink(varHome, symHome);
    const homeDir = join(symHome, 'alice');

    // 1. Precheck canonicalizes /home -> /var/home above homeDir and accepts ~/.aigora/pay.
    const payPath = join(homeDir, '.aigora', 'pay');
    expect(directNode.assertLinuxLocalPrivatePathSync(payPath, {
      homeDir,
      statfs: () => /** @type {any} */ ({ type: 0xef53 }),
    })).toBe(realAlice);

    // 2. createNodeDirectStore works cleanly under canonicalized homeDir.
    await mkdir(join(realAlice, '.aigora', 'pay'), { recursive: true, mode: 0o700 });
    const store = await create({ directory: join(payPath, 'store'), homeDir });
    stores.push(store);
    await store.compareAndSwap(ownerA, 'silverblue-1', null, record('silverblue-1'));
    expect((await store.read(ownerA, 'silverblue-1')).value).toEqual(record('silverblue-1'));

    // 3. A symlink INSIDE ~/.aigora/** is STILL strictly rejected.
    const evilTarget = join(root, 'evil');
    await mkdir(evilTarget, { mode: 0o700 });
    await symlink(evilTarget, join(realAlice, '.aigora', 'evil-link'));
    expect(() => directNode.assertLinuxLocalPrivatePathSync(join(homeDir, '.aigora', 'evil-link', 'pay'), {
      homeDir,
      statfs: () => /** @type {any} */ ({ type: 0xef53 }),
    })).toThrow('storage_path_unsafe');
  });

  it('recovers from an interrupted first-time init leaving app===0, schema===0 with a hot rollback journal, while failing closed on cold/short journals and foreign or sqlitecache tables', async () => {
    const create = await factory();
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-node-store-test-hot-journal-'));
    await chmod(root, 0o700);
    roots.push(root);

    const makeHotJournal = (initialDbPages = 0) => {
      const buf = Buffer.alloc(512, 0);
      Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(buf, 0);
      buf.writeUInt32BE(0, 8);              // pageCount = 0
      buf.writeUInt32BE(initialDbPages, 16); // initialDbPages
      buf.writeUInt32BE(512, 20);           // sectorSize
      buf.writeUInt32BE(4096, 24);          // pageSize
      return buf;
    };

    // 1. Non-zero SQLite header with app=0, schema=0 and NO journal fails closed.
    const noJournalDir = join(root, 'no-journal');
    await mkdir(noJournalDir, { mode: 0o700 });
    const foreignDb = new DatabaseSync(join(noJournalDir, 'data.sqlite'));
    foreignDb.exec('CREATE TABLE t(x INT); DROP TABLE t;');
    foreignDb.close();
    await chmod(join(noJournalDir, 'data.sqlite'), 0o600);
    await expect(create({ directory: noJournalDir })).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    // 2. Cold (zeroed) 512-byte -journal and short (< 512 B) magic -journal both fail closed.
    const coldDir = join(root, 'cold-journal');
    await mkdir(coldDir, { mode: 0o700 });
    const coldDb = new DatabaseSync(join(coldDir, 'data.sqlite'));
    coldDb.exec('CREATE TABLE t(x INT); DROP TABLE t;');
    coldDb.close();
    await chmod(join(coldDir, 'data.sqlite'), 0o600);
    await writeFile(join(coldDir, 'data.sqlite-journal'), Buffer.alloc(512, 0), { mode: 0o600 });
    await expect(create({ directory: coldDir })).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    const shortDir = join(root, 'short-journal');
    await mkdir(shortDir, { mode: 0o700 });
    const shortDb = new DatabaseSync(join(shortDir, 'data.sqlite'));
    shortDb.exec('CREATE TABLE t(x INT); DROP TABLE t;');
    shortDb.close();
    await chmod(join(shortDir, 'data.sqlite'), 0o600);
    await writeFile(join(shortDir, 'data.sqlite-journal'), makeHotJournal().subarray(0, 64), { mode: 0o600 });
    await expect(create({ directory: shortDir })).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    // 3. Same app=0, schema=0 empty SQLite file WITH a valid hot rollback journal (magic + >= 512 B) recovers cleanly.
    const hotDir = join(root, 'hot-journal');
    await mkdir(hotDir, { mode: 0o700 });
    const emptyDb = new DatabaseSync(join(hotDir, 'data.sqlite'));
    emptyDb.exec('CREATE TABLE t(x INT); DROP TABLE t;');
    emptyDb.close();
    await chmod(join(hotDir, 'data.sqlite'), 0o600);
    await writeFile(join(hotDir, 'data.sqlite-journal'), makeHotJournal(), { mode: 0o600 });
    const recovered = await create({ directory: hotDir });
    stores.push(recovered);
    await recovered.compareAndSwap(ownerA, 'recovered-1', null, record('recovered-1'));
    expect((await recovered.read(ownerA, 'recovered-1')).value).toEqual(record('recovered-1'));

    // 4. Even WITH a valid hot rollback journal, foreign tables (including `sqlitecache` testing ESCAPE '\') fail closed.
    for (const [label, tableName] of [['other_app', 'other_app'], ['sqlitecache', 'sqlitecache']]) {
      const foreignTableDir = join(root, `foreign-table-${label}`);
      await mkdir(foreignTableDir, { mode: 0o700 });
      const foreignTableDb = new DatabaseSync(join(foreignTableDir, 'data.sqlite'));
      foreignTableDb.exec(`CREATE TABLE ${tableName}(x INT);`);
      foreignTableDb.close();
      await chmod(join(foreignTableDir, 'data.sqlite'), 0o600);
      await writeFile(join(foreignTableDir, 'data.sqlite-journal'), makeHotJournal(2), { mode: 0o600 });
      await expect(create({ directory: foreignTableDir }), label).rejects.toMatchObject({ code: 'storage_path_unsafe' });
    }
  });

  it('exposes directNodeFsPolicy without SQLite and tolerates child.stdin EPIPE during win32 PowerShell probe', async () => {
    const fsPolicy = await import('../src/directNodeFsPolicy.js');
    expect(fsPolicy.win32SystemBin('WindowsPowerShell\\v1.0\\powershell.exe', { SystemRoot: 'C:\\Windows' }))
      .toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(fsPolicy.win32SystemBin('cmd.exe', { SystemRoot: 'C:\\Windows\\..\\Evil' })).toBeNull();

    const { EventEmitter } = await import('node:events');
    const spy = vi.spyOn(childProcess, 'execFile').mockImplementation((_file, _args, _opts, cb) => {
      const callback = typeof _opts === 'function' ? _opts : cb;
      const stdin = new EventEmitter();
      /** @type {any} */ (stdin).end = () => {
        stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        queueMicrotask(() => callback?.(Object.assign(new Error('exit 1'), { code: 1 }), '', ''));
      };
      return /** @type {any} */ ({ stdin });
    });
    syncBuiltinESMExports();
    const prevSystemRoot = process.env.SystemRoot;
    try {
      process.env.SystemRoot = 'C:\\Windows';
      await expect(fsPolicy.assertWin32LocalPrivatePaths(['C:\\Users\\alice\\.aigora'])).rejects.toMatchObject({ code: 'storage_path_unsafe' });
    } finally {
      spy.mockRestore(); syncBuiltinESMExports();
      if (prevSystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = prevSystemRoot;
    }
  });

  it('allows bounded metadata overhead above 1 MiB for purchase records while capping intents at 1 MiB', async () => {
    const { store } = await fixture();
    const nearOneMibResult = { markdown: 'x'.repeat(1024 * 1024 - 512) };
    const largePurchase = {
      ...record('near-1mib'),
      state: 'delivered',
      payment: 'finalized',
      metadata: 'm'.repeat(8192),
      result: nearOneMibResult,
    };
    expect(Buffer.byteLength(JSON.stringify(largePurchase), 'utf8')).toBeGreaterThan(1024 * 1024);
    await store.storage.put(largePurchase);
    const loaded = await store.storage.get(ownerA, 'near-1mib');
    expect(loaded.result.markdown.length).toBe(nearOneMibResult.markdown.length);

    // Intents remain strictly capped at 1 MiB, and purchase records above 1 MiB + 128 KiB still fail closed.
    await expect(store.compareAndSwapIntent(ownerA, 'oversized-intent', null, {
      purchaseId: 'p1',
      pad: 'z'.repeat(1024 * 1024),
    })).rejects.toMatchObject({ code: 'storage_value_invalid' });
    await expect(store.storage.put({
      ...record('too-large-purchase'),
      result: { markdown: 'x'.repeat(1024 * 1024 + 140 * 1024) },
    })).rejects.toMatchObject({ code: 'storage_value_invalid' });
  });
});
