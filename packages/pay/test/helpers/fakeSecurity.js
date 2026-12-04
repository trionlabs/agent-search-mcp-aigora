// A fake /usr/bin/security for tests: never the real keychain. It keeps items in a JSON file beside
// itself and logs every call's argv and stdin, so tests can prove a secret never travels in argv.
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)), dbPath = join(here, 'db.json'), logPath = join(here, 'calls.json');
const db = JSON.parse(readFileSync(dbPath, 'utf8'));
const args = process.argv.slice(2);
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const log = existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : [];
log.push({ args, stdin });
writeFileSync(logPath, JSON.stringify(log));
const save = () => writeFileSync(dbPath, JSON.stringify(db));
const opt = (list, flag) => list[list.indexOf(flag) + 1];
const tokens = line => [...line.matchAll(/"([^"]*)"|(\\S+)/g)].map(m => m[1] ?? m[2]);
if (db.mode === 'hang') await new Promise(() => {});
if (args[0] === '-i') {
  if (typeof db.addsLeft === 'number') { if (db.addsLeft <= 0) process.exit(1); db.addsLeft -= 1; save(); }
  for (const line of stdin.split('\\n').filter(Boolean)) {
    const t = tokens(line);
    if (t[0] !== 'add-generic-password') process.exit(1);
    db.items[opt(t, '-s') + '|' + opt(t, '-a')] = { password: opt(t, '-w'), label: opt(t, '-l'), trusted: opt(t, '-T'), keychain: t.at(-1) };
  }
  save(); process.exit(db.addThenFail ? 1 : 0);
}
const key = opt(args, '-s') + '|' + opt(args, '-a');
if (args[0] === 'find-generic-password') {
  if (db.mode === 'deny') { process.stderr.write('User canceled the operation.'); process.exit(128); }
  if (!db.items[key]) { process.stderr.write('The specified item could not be found in the keychain.'); process.exit(44); }
  process.stdout.write(db.items[key].password + '\\n'); process.exit(0);
}
if (args[0] === 'delete-generic-password') {
  if (!db.items[key]) process.exit(44);
  delete db.items[key]; save(); process.exit(0);
}
process.exit(1);
`;

export function fakeSecurity() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fake-security-')));
  const bin = join(dir, 'security.mjs'), dbPath = join(dir, 'db.json');
  writeFileSync(bin, `#!${process.execPath}\n${SCRIPT}`);
  chmodSync(bin, 0o755);
  writeFileSync(dbPath, JSON.stringify({ items: {}, mode: 'ok' }));
  const db = () => JSON.parse(readFileSync(dbPath, 'utf8'));
  const put = value => writeFileSync(dbPath, JSON.stringify(value));
  return {
    bin, keychain: join(dir, 'login.keychain-db'),
    items: () => db().items,
    calls: () => existsSync(join(dir, 'calls.json')) ? JSON.parse(readFileSync(join(dir, 'calls.json'), 'utf8')) : [],
    mode(mode) { put({ ...db(), mode }); },
    /** Let only `count` more `security -i` adds succeed. */
    addsLeft(count) { put({ ...db(), addsLeft: count }); },
    /** Store the item, then report failure: an insert whose outcome the caller cannot trust. */
    addThenFail() { put({ ...db(), addThenFail: true }); },
    /** An item as another program left it; by default it trusts /usr/bin/security, so reads would not prompt. */
    seed(service, account, password, trusted = '/usr/bin/security') { const value = db(); value.items[`${service}|${account}`] = { password, trusted }; put(value); },
  };
}
