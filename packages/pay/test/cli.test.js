// The human CLI: host table (1.2, 1.3), status (2.2), freeze and the AD-10 gate (3.3), caps (3.4), wallet create (2.1).
import childProcess from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { FILE_AUTO_DISCLOSURE, NON_DARWIN_DISCLOSURE, R5, RISK, allow, askSecret, caps, freeze, gate, log, payEntry, payEntryArgv, retire, riskFor, status, sweep, terminalEnvGate, unfreeze, wallet } from '../src/cli.js';
import { openLedger } from '../src/ledger.js';
import { fakeSecurity } from './helpers/fakeSecurity.js';
import { createKeyStore, serviceName } from '../src/keychain.js';
import { getAddress, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { fromErc8021Suffix } from '@aigora/sdk/direct';
import { MAINNET, ROW, ROWS, SWEEP_SEND_TIMEOUT_MS, publicClient, sweepToken, sweepUsdc } from '../src/chain.js';
import { evaluate, readPolicy, recheck } from '../src/policy.js';
import { AGENT_DOC_ID, ALIAS, NOW, PROFILES, TEST_KEY, WALLET, bytes, context, details, policy, record, seed } from './helpers/fixtures.js';

const bin = fileURLToPath(new URL('../bin/aigora-pay.js', import.meta.url));

describe('Stories 1.2 and 1.3: pinned pay entries the human runs', () => {
  it('maps claude-code to its own user-scope stdio mcp add, pinned to this checkout', () => {
    expect(payEntry('claude-code')).toEqual([`claude mcp add --transport stdio --scope user aigora-pay -- node --disable-sigusr1 ${bin} serve`]);
  });
  it('maps codex to its mcp add plus the tool_timeout_sec line for the human to add under the existing section', () => {
    expect(payEntry('codex')).toEqual([`codex mcp add aigora-pay -- node --disable-sigusr1 ${bin} serve`,
      'Add `tool_timeout_sec = 330` under the existing `[mcp_servers.aigora-pay]` section in ~/.codex/config.toml yourself.']);
  });
  it('maps openclaw to its ~/.openclaw/openclaw.json entry with null argv', () => {
    expect(payEntryArgv('openclaw')).toBeNull();
    const lines = payEntry('openclaw');
    expect(lines[0]).toContain('~/.openclaw/openclaw.json');
    expect(JSON.parse(lines[1])).toEqual({ 'aigora-pay': { command: 'node', args: ['--disable-sigusr1', bin, 'serve'] } });
  });
  it('quotes a checkout path that needs it', () => {
    expect(payEntry('codex', "/Users/a b/it's/bin/aigora-pay.js")[0]).toBe(`codex mcp add aigora-pay -- node --disable-sigusr1 '/Users/a b/it'\\''s/bin/aigora-pay.js' serve`);
  });
  it('never floats, and writes no permission or approval rule', () => {
    for (const line of [...payEntry('claude-code'), ...payEntry('codex'), ...payEntry('openclaw')]) {
      expect(line).not.toMatch(/@latest|npx|--approval|approval_mode|allowedTools|mcp__|permission/);
    }
  });
  it.each(['claude-desktop', 'claude.ai', 'cursor', '', undefined])('refuses %j with a plain reason naming supported hosts and read-only clients', client => {
    expect(() => payEntry(client)).toThrow(/^host_unsupported: .*opencode, claude-code, codex, openclaw, or antigravity.*read\/intent-only/);
  });
});

const payDir = () => join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-cli-'))), '.aigora', 'pay');
const capture = () => { const out = []; return { out, write: text => out.push(text), text: () => out.join('') }; };
const rpc = (balance = 1_500_000n, celo = 0n) => ({
  getChainId: async () => ROW.chainId,
  readContract: async () => balance,
  getBalance: async () => celo,
});

describe('Story 2.2: aigora-pay status', () => {
  it('shows the wallet_status fields plus the approved sellers, and no secret', async () => {
    const dir = payDir(), ledger = seed(dir, policy(), { now: () => NOW });
    const { rowId } = ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }), record({ human: true }));
    ledger.markSigned({ rowId, nonce: details().nonce, payTo: context().candidate.payTo, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: details().validBefore }, recheck(ROWS));
    const stdout = capture();
    expect(await status({ dir, rpc: rpc(), out: stdout, now: () => NOW })).toBe(0);
    const shown = JSON.parse(stdout.text());
    expect(shown).toMatchObject({ address: WALLET, balance: '1.500000', spentLast24h: '0.050000',
      approvedSellers: [{ seller: AGENT_DOC_ID, service: ALIAS, approvedAt: new Date(NOW).toISOString() }] });
    expect(stdout.text()).not.toMatch(/fingerprint|nonce|binding|0x9{64}|policy\.json|ledger\.sqlite/);
  });
  it('says wallet_not_set_up and creates nothing without a wallet', async () => {
    const dir = payDir(), stdout = capture();
    expect(await status({ dir, rpc: rpc(), out: stdout, now: () => NOW })).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual({ code: 'wallet_not_set_up' });
    expect(readdirSync(join(dir, '..', '..'))).toEqual([]);
  });
  it('supports read-only status for legacy celo-mainnet-trial ledgers via LEGACY_ROWS', async () => {
    const dir = payDir();
    seed(dir, policy({ network: 'celo-mainnet-trial', chainId: 42220, mainWallet: null }), { now: () => NOW }).close();
    const stdout = capture();
    expect(await status({ dir, rpc: { ...rpc(2_500_000n), getChainId: async () => MAINNET.chainId }, out: stdout, now: () => NOW })).toBe(0);
    expect(JSON.parse(stdout.text())).toMatchObject({ address: WALLET, network: 'celo-mainnet-trial', balance: '2.500000' });
  });
});

/** A human at a real Mac terminal: every gate check passes unless a test flips one. */
const human = (overrides = {}) => ({ env: { HOME: '/Users/me', TERM: 'xterm' }, platform: 'darwin', stdinTTY: true, stdoutTTY: true,
  aqua: async () => true, prompt: async code => code, presence: async () => true, ...overrides });
const json = stdout => stdout.out.map(line => JSON.parse(line));

describe('the AD-10 gate', () => {
  it('passes a human at a local darwin, linux, or win32 terminal', async () => {
    for (const platform of ['darwin', 'linux', 'win32']) {
      expect(await gate(human({ platform }), WALLET)).toBeNull();
    }
  });
  it.each([
    ['an unsupported OS', { platform: 'freebsd' }, 'platform_unsupported'],
    ['a piped stdin', { stdinTTY: false }, 'not_a_terminal'],
    ['a piped stdout', { stdoutTTY: false }, 'not_a_terminal'],
    ['Claude Code', { env: { CLAUDECODE: '1' } }, 'agent_shell'],
    ['a Claude Code child', { env: { CLAUDE_CODE_ENTRYPOINT: 'cli' } }, 'agent_shell'],
    ['Codex', { env: { CODEX_THREAD_ID: 't' } }, 'agent_shell'],
    ['OpenClaw', { env: { OPENCLAW_SHELL: 'exec' } }, 'agent_shell'],
    ['CI', { env: { CI: 'true' } }, 'agent_shell'],
    ['Docker env marker', { env: { DOCKER_CONTAINER: '1' } }, 'agent_shell'],
    ['ephemeral overlayfs container', { env: { container: 'docker' }, fsType: async () => 'overlayfs' }, 'sandbox_environment'],
    ['ephemeral tmpfs sandbox', { env: { SANDBOX: '1' }, fsType: async () => 'tmpfs' }, 'sandbox_environment'],
    ['ephemeral container marker file', { isSandbox: async () => true, fsType: async () => 'overlay' }, 'sandbox_environment'],
    ['a wrong code', { prompt: async () => 'nope' }, 'code_mismatch'],
    ['a denied OS read', { presence: async () => false }, 'presence_denied'],
    ['a failing OS read', { presence: async () => { throw new Error('wallet_locked'); } }, 'presence_denied'],
  ])('refuses %s', async (_, overrides, code) => {
    expect(await gate(human(overrides), WALLET)).toBe(code);
  });
  it('allows SSH sessions, headless no-GUI sessions, and persistent containers (OA-770)', async () => {
    expect(await gate(human({ env: { SSH_CONNECTION: '1.2.3.4 1 5.6.7.8 22', SSH_TTY: '/dev/ttys001' } }), WALLET)).toBeNull();
    expect(await gate(human({ aqua: async () => false }), WALLET)).toBeNull();
    expect(await gate(human({ isSandbox: async () => true, fsType: async () => 'ext4' }), WALLET)).toBeNull();
    expect(await terminalEnvGate(human({ stdinTTY: false, stdoutTTY: false }), { headless: true })).toBeNull();
    expect(await terminalEnvGate(human({ env: { CLAUDECODE: '1' }, stdinTTY: false, stdoutTTY: false }), { headless: true, allowAssistant: true })).toBeNull();
  });
  it('asks for a fresh random code each time', async () => {
    const codes = [];
    await gate(human({ prompt: async code => { codes.push(code); return code; } }), WALLET);
    await gate(human({ prompt: async code => { codes.push(code); return code; } }), WALLET);
    expect(codes[0]).toMatch(/^[a-z0-9]{6,}$/);
    expect(codes[0]).not.toBe(codes[1]);
  });
});

describe('Story 3.3: freeze now, unfreeze only myself', () => {
  const pay = ledger => ledger.check(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }));
  it('freezes without a gate, stops every payment and any human approval, and is idempotent', async () => {
    const dir = payDir(), ledger = seed(dir, policy(), { now: () => NOW }), stdout = capture();
    expect(await freeze({ dir, out: stdout })).toBe(0);
    expect(await freeze({ dir, out: stdout })).toBe(0);
    expect(json(stdout)).toEqual([{ frozen: true, changed: true }, { frozen: true, changed: false }]);
    expect(ledger.events().filter(e => e.kind === 'freeze')).toMatchObject([{ actor: 'user', wallet: WALLET }]);
    expect(pay(ledger)).toEqual({ result: 'stop', code: 'wallet_frozen' });
    expect(ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }),
      record({ human: true })).decision).toEqual({ result: 'stop', code: 'wallet_frozen' });
  });
  it('unfreezes only through the gate; a refused gate changes nothing', async () => {
    const dir = payDir(), ledger = seed(dir, policy(), { now: () => NOW }), stdout = capture();
    await freeze({ dir, out: capture() });
    expect(await unfreeze({ dir, out: stdout, io: human({ env: { CLAUDECODE: '1' } }) })).toBe(1);
    expect(json(stdout)).toEqual([{ code: 'agent_shell' }]);
    expect(pay(ledger)).toMatchObject({ code: 'wallet_frozen' });
    expect(await unfreeze({ dir, out: stdout, io: human() })).toBe(0);
    expect(await unfreeze({ dir, out: stdout, io: human() })).toBe(0);
    expect(json(stdout).slice(1)).toEqual([{ frozen: false, changed: true }, { frozen: false, changed: false }]);
    expect(pay(ledger)).toMatchObject({ result: 'ask' });
  });
  it('lifts a burst freeze only with the gated unfreeze', async () => {
    const dir = payDir(), ledger = seed(dir, policy(), { now: () => NOW });
    ledger.addEvent({ wallet: WALLET, kind: 'freeze', actor: 'burst' });
    expect(pay(ledger)).toMatchObject({ code: 'wallet_frozen' });
    expect(await unfreeze({ dir, out: capture(), io: human({ stdinTTY: false }) })).toBe(1);
    expect(pay(ledger)).toMatchObject({ code: 'wallet_frozen' });
    expect(await unfreeze({ dir, out: capture(), io: human() })).toBe(0);
    expect(pay(ledger)).toMatchObject({ result: 'ask' });
  });
  it('says wallet_not_set_up without a wallet, and creates nothing', async () => {
    const dir = payDir(), stdout = capture();
    expect(await freeze({ dir, out: stdout })).toBe(1);
    expect(await unfreeze({ dir, out: stdout, io: human() })).toBe(1);
    expect(json(stdout)).toEqual([{ code: 'wallet_not_set_up' }, { code: 'wallet_not_set_up' }]);
    expect(readdirSync(join(dir, '..', '..'))).toEqual([]);
  });
});

describe('Story 3.4: caps and renewal by my own command', () => {
  const pay = ledger => ledger.check(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }));
  const current = dir => readPolicy(readFileSync(join(dir, 'policy.json'))).value;
  let clock = NOW;
  const setup = () => { clock = NOW; const dir = payDir(); return { dir, ledger: seed(dir, policy(), { now: () => clock }) }; };
  const run = (dir, argv, io = human()) => { const stdout = capture(); return caps({ argv, dir, out: stdout, now: () => clock, io }).then(code => [code, json(stdout)]); };

  it('lowers caps through the gate: policy.json and its event land together, and payments use them', async () => {
    const { dir, ledger } = setup();
    const [code, [shown]] = await run(dir, ['--per-call', '0.04', '--daily', '0.04', '--total', '1']);
    expect(code).toBe(0);
    expect(shown).toMatchObject({ caps: { perCall: '0.040000', daily: '0.040000', total: '1.000000' } });
    expect(current(dir).caps).toEqual({ perCallAtomic: '40000', dailyAtomic: '40000', totalAtomic: '1000000' });
    expect(ledger.events().at(-1)).toMatchObject({ kind: 'policy_changed', actor: 'user' });
    expect(pay(ledger)).toEqual({ result: 'stop', code: 'daily_cap_reached' });
  });
  it('allows raising caps back up to v1 ceiling (AD-410 Q4) while refusing above ceiling, broken order, or looser burst', async () => {
    const { dir } = setup();
    await run(dir, ['--per-call', '0.05']);
    // Provisional AD-410 Q4: raising back up to ceiling ($0.10) is allowed.
    expect((await run(dir, ['--per-call', '0.06']))[0]).toBe(0);
    expect(current(dir).caps.perCallAtomic).toBe('60000');
    expect((await run(dir, ['--per-call', '0.10']))[0]).toBe(0);
    expect(current(dir).caps.perCallAtomic).toBe('100000');
    await run(dir, ['--per-call', '0.05']);
    for (const argv of [['--per-call', '0.2'], ['--daily', '0.01'], ['--burst-count', '6'], ['--days', '8']]) {
      const before = readFileSync(join(dir, 'policy.json'));
      expect(await run(dir, argv), argv.join(' ')).toEqual([1, [{ code: 'caps_refused' }]]);
      expect(readFileSync(join(dir, 'policy.json'))).toEqual(before);
    }
  });
  it('has no flag for wallet, mainWallet, network or walletEpoch', async () => {
    const { dir } = setup();
    for (const flag of ['--wallet', '--main-wallet', '--network', '--wallet-epoch']) {
      expect(await run(dir, [flag, `0x${'9'.repeat(40)}`])).toEqual([2, [{ code: 'usage' }]]);
    }
    expect(current(dir)).toEqual(policy());
  });
  it('changes nothing when the gate refuses', async () => {
    const { dir, ledger } = setup();
    const events = ledger.events().length;
    expect(await run(dir, ['--per-call', '0.01'], human({ env: { CODEX_THREAD_ID: 't' } }))).toEqual([1, [{ code: 'agent_shell' }]]);
    expect(current(dir)).toEqual(policy());
    expect(ledger.events()).toHaveLength(events);
  });
  it('renews: the window starts now, the total restarts and seller approvals start fresh; nothing renews by itself', async () => {
    const { dir, ledger } = setup();
    const { rowId } = ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }), record({ human: true }));
    ledger.markSigned({ rowId, nonce: details().nonce, payTo: context().candidate.payTo, amount: '50000', chainId: 11142220, validAfter: '0', validBefore: details().validBefore }, recheck(ROWS));
    clock = NOW + 60_000;
    expect(pay(ledger)).toMatchObject({ result: 'auto' });
    clock = policy().validUntilMs;
    expect(pay(ledger)).toEqual({ result: 'stop', code: 'policy_expired' });
    expect(await run(dir, ['--renew', '--days', '2'])).toMatchObject([0, [{ validFrom: new Date(clock).toISOString() }]]);
    expect(current(dir)).toMatchObject({ validFromMs: clock, validUntilMs: clock + 2 * 86_400_000 });
    expect(pay(ledger)).toMatchObject({ result: 'ask', codes: ['new_seller_or_terms'] });
    expect(ledger.snapshot({ wallet: WALLET, totalSinceMs: clock, daySinceMs: clock - 86_400_000, burstSinceMs: clock,
      approvalsSinceMs: clock, seller: AGENT_DOC_ID, alias: ALIAS }).spentTotalAtomic).toBe('0');
  });
  it('restores trust after a hand edit from the trusted copy, never from the edited file', async () => {
    const { dir, ledger } = setup();
    writeFileSync(join(dir, 'policy.json'), bytes(policy({ mainWallet: `0x${'9'.repeat(40)}`, caps: { perCallAtomic: '1', dailyAtomic: '1', totalAtomic: '1' } })));
    expect(pay(ledger)).toEqual({ result: 'stop', code: 'policy_untrusted' });
    expect((await run(dir, ['--per-call', '0.09']))[0]).toBe(0);
    expect(current(dir)).toEqual(policy({ caps: { perCallAtomic: '90000', dailyAtomic: '1000000', totalAtomic: '5000000' } }));
    expect(pay(ledger)).toMatchObject({ result: 'ask' });
  });
});

describe('Story 2.1: wallet create from my own terminal (mainWallet: null, use-existing retired)', () => {
  const OURS = /^org\.aigora\.pay\.[0-9a-f]{16}$/;
  const last = x => JSON.parse(x.stdout.out.at(-1));
  function setup({ answers = ['yes'], io = {}, keyStore = undefined } = {}) {
    const dir = payDir(), fake = fakeSecurity(), store = keyStore === undefined ? createKeyStore({ bin: fake.bin, keychain: fake.keychain }) : keyStore;
    const hosts = [], stdout = capture(), queue = [...answers];
    const run = (argv, extra = {}) => wallet({ argv, dir, out: stdout, now: () => NOW, keyStore: store,
      runHost: async command => { hosts.push(command); if (extra.hostFails) throw new Error('claude: not found'); },
      io: human({ ask: async () => queue.shift() ?? '', ...io }) });
    return { dir, fake, store, hosts, stdout, run };
  }
  const hex64 = /[0-9a-f]{64}/i;

  it('prints honest English OA-453 R5, no-backup, and non-darwin disclosures without Keychain contradictions (P1)', () => {
    expect(R5).toContain('2–5 USDC');
    expect(R5).toContain('5 USDC spending cap');
    expect(R5).toContain('balance itself is not limited');
    expect(R5).not.toContain('current spending allowance');
    expect(R5).toContain('no automatic top-up or renewal');
    expect(R5).toContain('no absolute loss limit is guaranteed');
    expect(R5).toContain('not a hard security wall');
    expect(R5).toContain('non-custodial');
    expect(RISK.startsWith(R5)).toBe(true);
    expect(RISK).toContain('Aigora does not back up this key.');
    expect(RISK).toContain('Never click "Always Allow"');
    expect(RISK).not.toMatch(/İzin Ver|Dürüst|anahtarı/);
    expect(riskFor('darwin', 'darwin')).toBe(RISK);
    for (const [plat, back] of [['linux', 'secret-tool'], ['linux', 'file'], ['win32', 'dpapi']]) {
      const shown = riskFor(plat, back);
      expect(shown).toContain(R5);
      expect(shown).toContain('Aigora does not back up this key.');
      expect(shown).toContain(NON_DARWIN_DISCLOSURE);
      expect(shown).toContain('entire actual balance');
      expect(shown).not.toContain('Always Allow');
      expect(shown).not.toMatch(/İzin Ver|Dürüst|anahtarı/);
    }
  });
  it('makes the key in memory with mainWallet: null, asks in English, accepts yes/YES/evet/EVET, and uses a single now() timestamp', async () => {
    const x = setup();
    const asked = [];
    let tick = NOW;
    expect(await wallet({ argv: ['create', '--client', 'claude-code'], dir: x.dir, out: x.stdout, now: () => tick++, keyStore: x.store,
      runHost: async command => { x.hosts.push(command); },
      io: human({ ask: async q => { asked.push(q); return 'yes'; } }) })).toBe(0);
    expect(asked).toEqual(["I have read this; type 'yes' to continue: "]);
    expect(x.stdout.text()).not.toMatch(/Ana cüzdan|mainWallet|main wallet/i);
    const ledger = openLedger(x.dir, { now: () => NOW });
    const created = readPolicy(readFileSync(join(x.dir, 'policy.json'))).value;
    expect(created).toMatchObject({ version: 2, network: 'celo-mainnet', chainId: 42220, mainWallet: null,
      tier2Policy: 'model_confirm', tier3Enabled: false, approvalMode: 'auto',
      caps: { perCallAtomic: '100000', dailyAtomic: '1000000', totalAtomic: '5000000' },
      burst: { count: 5, windowSeconds: 60 }, keychain: { service: expect.stringMatching(OURS), account: created.wallet } });
    // Single now() call guarantees validUntilMs - validFromMs === CAPS.durationMs even with a ticking clock.
    expect(created.validUntilMs - created.validFromMs).toBe(7 * 86_400_000);
    const service = created.keychain.service;
    expect(ledger.currentWallet()).toBe(created.wallet);
    expect(ledger.trustedPolicy()).toEqual(readFileSync(join(x.dir, 'policy.json')));
    const [add, readBack] = x.fake.calls();
    expect(add.args).toEqual(['-i']);
    expect(add.stdin).toBe(`add-generic-password -s ${service} -a ${created.wallet} -l "Aigora pay wallet" -T "" -w ${add.stdin.match(/-w (0x[0-9a-f]{64})/)[1]} "${x.fake.keychain}"\n`);
    expect(readBack.args).toEqual(['find-generic-password', '-s', service, '-a', created.wallet, '-w', x.fake.keychain]);
    const key = x.fake.items()[`${service}|${created.wallet}`].password;
    expect(privateKeyToAccount(key).address.toLowerCase()).toBe(created.wallet);
    for (const call of x.fake.calls()) expect(call.args.join(' ')).not.toMatch(hex64);
    const printed = x.stdout.text();
    expect(printed).toContain(R5);
    expect(printed).toContain('Default caps: 0.100000 USDC/call, 1.000000 USDC/24h, 5.000000 USDC total over 7 days (burst freeze after 5 payments in 60s).');
    expect(printed).toContain(created.wallet);
    expect(printed).not.toContain(key.slice(2));
    expect(readFileSync(join(x.dir, 'ledger.sqlite')).toString('latin1')).not.toContain(key.slice(2));
    expect(x.hosts).toEqual([['claude', 'mcp', 'add', '--transport', 'stdio', '--scope', 'user', 'aigora-pay', '--', 'node',
      '--disable-sigusr1', fileURLToPath(new URL('../bin/aigora-pay.js', import.meta.url)), 'serve']]);
    expect(readFileSync(join(x.dir, 'policy.json'), 'utf8')).not.toMatch(hex64);

    // Also silently accepts 'evet', 'YES', ' EVET ' (case-insensitive), supports --client openclaw,
    // and supports explicit --network celo-sepolia-rc testnet opt-in.
    for (const reply of [' YES ', 'evet', 'EVET']) {
      const y = setup({ answers: [reply] });
      expect(await y.run(['create', '--client', 'openclaw'])).toBe(0);
      expect(y.hosts).toEqual([]);
      expect(y.stdout.text()).toContain('~/.openclaw/openclaw.json');
    }
    const sep = setup({ answers: ['yes'] });
    expect(await sep.run(['create', '--client', 'claude-code', '--network', 'celo-sepolia-rc'])).toBe(0);
    expect(readPolicy(readFileSync(join(sep.dir, 'policy.json'))).value).toMatchObject({
      network: 'celo-sepolia-rc', chainId: 11142220, mainWallet: null,
    });
  });
  it('creates a bounded <= 5 USDC celo-mainnet burner on linux with secret-tool and encodes .st. in item.service', async () => {
    const dir = payDir(), stdout = capture();
    const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-cli-st-')));
    const bin = join(binDir, 'secret-tool');
    const dbPath = join(binDir, 'db.json');
    writeFileSync(bin, `#!${process.execPath}
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      const db = existsSync(${JSON.stringify(dbPath)}) ? JSON.parse(readFileSync(${JSON.stringify(dbPath)}, 'utf8')) : {};
      let stdin = ''; for await (const c of process.stdin) stdin += c;
      const args = process.argv.slice(2);
      if (args[0] === 'store') { db[args[args.indexOf('service') + 1] + '|' + args[args.indexOf('account') + 1]] = stdin.trim(); writeFileSync(${JSON.stringify(dbPath)}, JSON.stringify(db)); process.exit(0); }
      if (args[0] === 'lookup') { const v = db[args[args.indexOf('service') + 1] + '|' + args[args.indexOf('account') + 1]]; if (!v) process.exit(1); process.stdout.write(v); process.exit(0); }
      process.exit(2);
    `);
    chmodSync(bin, 0o755);
    const store = createKeyStore({
      platform: 'linux',
      env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus' },
      dir, secretToolBin: bin, hasCommand: () => true,
    });
    const code = await wallet({
      argv: ['create', '--client', 'claude-code', '--network', 'celo-mainnet'],
      dir, out: stdout, now: () => NOW, keyStore: store, runHost: async () => {},
      assertLinuxLocalPath: () => {},
      io: human({ platform: 'linux', ask: async () => 'evet' }),
    });
    expect(code).toBe(0);
    const created = readPolicy(readFileSync(join(dir, 'policy.json'))).value;
    expect(created).toMatchObject({ network: 'celo-mainnet', chainId: 42220, mainWallet: null,
      caps: { perCallAtomic: '100000', dailyAtomic: '1000000', totalAtomic: '5000000' } });
    expect(created.keychain.service).toMatch(/^org\.aigora\.pay\.st\.[0-9a-f]{16}$/);
    expect(stdout.text()).toContain(NON_DARWIN_DISCLOSURE);
    expect(stdout.text()).not.toContain('Always Allow');
  });

  it('prechecks Linux local filesystem BEFORE prompting or generating a key (matching win32)', async () => {
    const badLinuxDir = payDir(), badLinuxOut = capture();
    let prompted = false;
    const code = await wallet({
      argv: ['create', '--client', 'claude-code', '--network', 'celo-mainnet', '--keystore', 'file'],
      dir: badLinuxDir,
      out: badLinuxOut,
      now: () => NOW,
      env: { DISPLAY: ':0' },
      runHost: async () => {},
      assertLinuxLocalPath: () => { throw Object.assign(new Error('storage_path_unsafe'), { code: 'storage_path_unsafe' }); },
      io: human({
        platform: 'linux',
        env: { DISPLAY: ':0' },
        prompt: async c => { prompted = true; return c; },
        ask: async () => 'yes',
        askSecret: async () => 'correct horse battery staple',
      }),
    });
    expect(code).toBe(1);
    expect(JSON.parse(badLinuxOut.out.at(-1))).toEqual({ code: 'storage_path_unsafe' });
    expect(prompted).toBe(false);
    expect(readdirSync(join(badLinuxDir, '..', '..'))).toEqual([]);
  });

  it('creates 0600 AES-256-GCM file keystores (explicit --keystore file and linux auto-fallback) with masked passphrase checks and creates win32 DPAPI wallets', async () => {
    const pass = 'correct horse battery staple';
    // Missing askSecret fails before prompt gate.
    const noSecretDir = payDir(), noSecretOut = capture();
    let prompted = false;
    expect(await wallet({
      argv: ['create', '--client', 'claude-code', '--keystore', 'file'],
      dir: noSecretDir, out: noSecretOut, now: () => NOW, env: { DISPLAY: ':0' }, runHost: async () => {},
      io: human({ platform: 'linux', env: { DISPLAY: ':0' }, prompt: async c => { prompted = true; return c; }, ask: async () => 'evet' }),
    })).toBe(1);
    expect(JSON.parse(noSecretOut.out.at(-1))).toEqual({ code: 'not_a_terminal' });
    expect(prompted).toBe(false);
    expect(readdirSync(join(noSecretDir, '..', '..'))).toEqual([]);

    // Short passphrase -> passphrase_invalid; mismatched confirmation -> passphrase_mismatch.
    for (const [label, secrets, expected] of [
      ['short passphrase', ['too-short'], 'passphrase_invalid'],
      ['mismatched confirmation', [pass, 'different horse battery staple'], 'passphrase_mismatch'],
    ]) {
      const badDir = payDir(), badOut = capture();
      let idx = 0;
      const code = await wallet({
        argv: ['create', '--client', 'claude-code', '--keystore', 'file'],
        dir: badDir, out: badOut, now: () => NOW, env: { DISPLAY: ':0' }, runHost: async () => {},
        assertLinuxLocalPath: () => {},
        io: human({ platform: 'linux', env: { DISPLAY: ':0' }, ask: async () => 'evet', askSecret: async () => secrets[idx++] }),
      });
      expect(code, label).toBe(1);
      expect(JSON.parse(badOut.out.at(-1)), label).toEqual({ code: expected });
      expect(readdirSync(join(badDir, '..', '..')), label).toEqual([]);
    }

    // Valid linux auto-fallback (no D-Bus/secret-tool) creates 0600 file-auto keystore, and explicit --keystore file uses AES-256-GCM.
    const autoDir = payDir(), autoOut = capture();
    const fileEnv = { DISPLAY: ':0' };
    const autoCode = await wallet({
      argv: ['create', '--client', 'claude-code', '--network', 'celo-mainnet'],
      dir: autoDir, out: autoOut, now: () => NOW, env: fileEnv, runHost: async () => {},
      assertLinuxLocalPath: () => {},
      io: human({ platform: 'linux', env: fileEnv, ask: async () => 'evet' }),
    });
    expect(autoCode).toBe(0);
    const createdAuto = readPolicy(readFileSync(join(autoDir, 'policy.json'))).value;
    expect(createdAuto.keychain.service).toMatch(/^org\.aigora\.pay\.fa\.[0-9a-f]{16}$/);
    expect(existsSync(join(autoDir, 'keystore.key.json'))).toBe(true);
    expect(autoOut.text()).toContain(FILE_AUTO_DISCLOSURE);
    expect(autoOut.text()).not.toContain('Always Allow');

    const fileDir = payDir(), fileOut = capture();
    const fileCode = await wallet({
      argv: ['create', '--client', 'claude-code', '--network', 'celo-mainnet', '--keystore', 'file'],
      dir: fileDir, out: fileOut, now: () => NOW, env: fileEnv, runHost: async () => {},
      assertLinuxLocalPath: () => {},
      io: human({ platform: 'linux', env: fileEnv, ask: async () => 'evet', askSecret: async () => pass }),
    });
    expect(fileCode).toBe(0);
    const createdFile = readPolicy(readFileSync(join(fileDir, 'policy.json'))).value;
    expect(createdFile.keychain.service).toMatch(/^org\.aigora\.pay\.file\.[0-9a-f]{16}$/);
    expect(existsSync(join(fileDir, 'keystore.json'))).toBe(true);
    expect(fileOut.text()).toContain(NON_DARWIN_DISCLOSURE);
    expect(fileOut.text()).not.toContain('Always Allow');
    const fileStore = createKeyStore({ platform: 'linux', env: fileEnv, dir: fileDir, askPassphrase: async () => pass });
    expect(privateKeyToAccount(await fileStore.read(createdFile.keychain)).address.toLowerCase()).toBe(createdFile.wallet);

    // win32 wallet create pre-verifies local NTFS/ReFS storage BEFORE prompting or generating a key.
    const badWinDir = payDir(), badWinOut = capture();
    let badWinPrompted = false;
    expect(await wallet({
      argv: ['create', '--client', 'codex', '--network', 'celo-mainnet'],
      dir: badWinDir, out: badWinOut, now: () => NOW, env: {}, runHost: async () => {},
      io: human({ platform: 'win32', env: {}, prompt: async c => { badWinPrompted = true; return c; }, ask: async () => 'evet', askSecret: async () => pass }),
    })).toBe(1);
    expect(JSON.parse(badWinOut.out.at(-1))).toEqual({ code: 'storage_path_unsafe' });
    expect(badWinPrompted).toBe(false);
    expect(readdirSync(join(badWinDir, '..', '..'))).toEqual([]);

    // win32 DPAPI wallet creation succeeds once Windows storage verification passes.
    const winDir = payDir(), winOut = capture();
    const fakePsDir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-cli-dpapi-')));
    const fakePs = join(fakePsDir, 'powershell.mjs');
    writeFileSync(fakePs, `#!${process.execPath}
      let stdin = ''; for await (const c of process.stdin) stdin += c;
      const [entropy, payload] = stdin.trim().split('\\n');
      const cmd = process.argv.slice(2).join(' ');
      if (cmd.includes('ProtectedData]::Protect')) { process.stdout.write(Buffer.from(entropy + '::' + payload).toString('base64') + '\\n'); process.exit(0); }
      if (cmd.includes('ProtectedData]::Unprotect')) { const raw = Buffer.from(payload, 'base64').toString('utf8'); process.stdout.write(raw.slice((entropy + '::').length) + '\\n'); process.exit(0); }
      process.exit(2);
    `);
    chmodSync(fakePs, 0o755);
    const actualExecFile = childProcess.execFile;
    const psSpy = vi.spyOn(childProcess, 'execFile').mockImplementation((file, args, opts, cb) => {
      if (String(file).includes('WindowsPowerShell')) {
        const callback = typeof opts === 'function' ? opts : cb;
        return /** @type {any} */ ({
          stdin: { end() { queueMicrotask(() => callback?.(null, 'OK\n', '')); } },
        });
      }
      return actualExecFile(file, args, opts, cb);
    });
    syncBuiltinESMExports();
    try {
      const winEnv = { SystemRoot: 'C:\\Windows' };
      const winStore = createKeyStore({ platform: 'win32', env: winEnv, dir: winDir, powershellBin: fakePs, hasCommand: () => true });
      expect(winStore.backend).toBe('dpapi');
      const winCode = await wallet({
        argv: ['create', '--client', 'codex', '--network', 'celo-mainnet'],
        dir: winDir, out: winOut, now: () => NOW, env: winEnv, keyStore: winStore, runHost: async () => {},
        io: human({ platform: 'win32', env: winEnv, ask: async () => 'evet' }),
      });
      expect(winCode).toBe(0);
      const createdWin = readPolicy(readFileSync(join(winDir, 'policy.json'))).value;
      expect(createdWin.keychain.service).toMatch(/^org\.aigora\.pay\.dpapi\.[0-9a-f]{16}$/);
      expect(existsSync(join(winDir, 'keystore.dpapi.json'))).toBe(true);
      expect(winOut.text()).toContain(NON_DARWIN_DISCLOSURE);
    } finally {
      psSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });
  it.each([
    ['an unknown host', { argv: ['create', '--client', 'claude-desktop'] }, /^host_unsupported/],
    ['an unknown network', { argv: ['create', '--client', 'codex', '--network', 'ethereum'] }, 'network_unsupported'],
    ['an agent shell', { io: { env: { CLAUDECODE: '1' } } }, 'agent_shell'],
    ['a piped terminal', { io: { stdinTTY: false } }, 'not_a_terminal'],
    ['an ephemeral sandbox container', { io: { isSandbox: async () => true, fsType: async () => 'overlayfs' } }, 'sandbox_environment'],
    ['a wrong code', { io: { prompt: async () => 'nope' } }, 'code_mismatch'],
    ['no acknowledgment', { answers: ['no'] }, 'not_acknowledged'],
  ])('refuses %s with a plain reason and changes no state', async (_, { argv = ['create', '--client', 'codex'], ...options }, code) => {
    const x = setup(options);
    expect(await x.run(argv)).toBe(1);
    expect(last(x).code).toMatch(code);
    expect(readdirSync(join(x.dir, '..', '..'))).toEqual([]);
    expect(x.fake.calls()).toEqual([]);
    expect(x.hosts).toEqual([]);
  });
  /** Never auto-delete: name the retained item and the one command that removes it. */
  const incomplete = (x, account) => {
    const shown = last(x), [retained] = Object.keys(x.fake.items()).filter(name => name.startsWith('org.aigora.pay.')).map(name => name.split('|')[0]);
    expect(shown).toEqual({ code: 'cleanup_incomplete', retained: { service: retained, account },
      deleteCommand: `security delete-generic-password -s ${retained} -a ${account}` });
    expect(retained).toMatch(OURS);
    expect(x.fake.calls().some(call => call.args[0] === 'delete-generic-password')).toBe(false);
  };
  it('keeps the new item and says how to delete it when the read-back is denied', async () => {
    const x = setup();
    const read = x.store.read;
    x.store.read = async item => { x.fake.mode('deny'); return read(item); };
    expect(await x.run(['create', '--client', 'codex'])).toBe(1);
    x.fake.mode('ok');
    incomplete(x, last(x).retained.account);
    expect(x.hosts).toEqual([]);
    expect(readdirSync(join(x.dir, '..', '..'))).toEqual([]);
  });
  it('keeps the new item and says how to delete it when the ledger write fails', async () => {
    const x = setup();
    const read = x.store.read;
    x.store.read = async item => { const key = await read(item); mkdirSync(x.dir, { recursive: true, mode: 0o755 }); chmodSync(x.dir, 0o755); return key; };
    expect(await x.run(['create', '--client', 'codex'])).toBe(1);
    incomplete(x, last(x).retained.account);
    expect(x.hosts).toEqual([]);
  });
  it('prints keychain_unavailable (not cleanup_incomplete) when keychain.add throws before writing/deriving anything (B4)', async () => {
    const x = setup();
    x.fake.addsLeft(0);
    expect(await x.run(['create', '--client', 'codex'])).toBe(1);
    expect(last(x)).toEqual({ code: 'keychain_unavailable' });
    expect(x.hosts).toEqual([]);
    expect(readdirSync(join(x.dir, '..', '..'))).toEqual([]);
  });

  it('serializes concurrent wallet create calls with an exclusive lockfile and cleans up the lock (B4)', async () => {
    const dir = payDir(), fake = fakeSecurity(), store = createKeyStore({ bin: fake.bin, keychain: fake.keychain });
    let notifyAddEntered, releaseAdd;
    const addEntered = new Promise(r => { notifyAddEntered = r; });
    const addGate = new Promise(r => { releaseAdd = r; });
    const slowStore = {
      ...store,
      async add(item, key, opts) {
        notifyAddEntered();
        await addGate;
        return store.add(item, key, opts);
      },
    };
    const out1 = capture(), out2 = capture();
    const first = wallet({ argv: ['create', '--client', 'claude-code'], dir, out: out1, now: () => NOW, keyStore: slowStore,
      runHost: async () => {}, io: human({ ask: async () => 'evet' }) });
    await addEntered;
    expect(existsSync(join(dir, '.wallet-create.lock'))).toBe(true);
    const second = await wallet({ argv: ['create', '--client', 'claude-code'], dir, out: out2, now: () => NOW, keyStore: store,
      runHost: async () => {}, io: human({ ask: async () => 'evet' }) });
    expect(second).toBe(1);
    expect(JSON.parse(out2.out.at(-1))).toEqual({
      code: 'wallet_create_in_progress',
      lock: join(dir, '.wallet-create.lock'),
      hint: `If no other wallet create is running, remove the stale lock file: ${join(dir, '.wallet-create.lock')}`,
    });
    releaseAdd();
    expect(await first).toBe(0);
    expect(existsSync(join(dir, '.wallet-create.lock'))).toBe(false);
    expect(openLedger(dir).currentWallet()).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('refuses creation over an existing wallet, an orphaned policy or a retained keystore (B4)', async () => {
    const x = setup();
    seed(x.dir, policy(), { now: () => NOW }).close();
    expect(await x.run(['create', '--client', 'codex'])).toBe(1);
    expect(last(x)).toEqual({ code: 'wallet_exists' });
    expect(x.fake.calls()).toEqual([]);

    for (const filename of ['keystore.json', 'keystore.dpapi.json', 'policy.json']) {
      const dir = payDir(), fake = fakeSecurity(), store = createKeyStore({ bin: fake.bin, keychain: fake.keychain });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, filename), '{}', { mode: 0o600 });
      const stdout = capture();
      const code = await wallet({ argv: ['create', '--client', 'claude-code'], dir, out: stdout, now: () => NOW,
        keyStore: store, runHost: async () => {}, io: human({ ask: async () => 'evet' }) });
      expect(code, filename).toBe(1);
      expect(JSON.parse(stdout.out.at(-1)), filename).toEqual({ code: 'wallet_exists' });
      expect(readFileSync(join(dir, filename), 'utf8')).toBe('{}');
      expect(fake.calls(), filename).toEqual([]);
    }
  });

  it('supports skipHostWiring: true without running host command or printing aigora-pay payEntry', async () => {
    const x = setup();
    const code = await wallet({ argv: ['create', '--client', 'codex'], dir: x.dir, out: x.stdout, now: () => NOW,
      keyStore: x.store, runHost: async command => { x.hosts.push(command); }, skipHostWiring: true,
      io: human({ ask: async () => 'evet' }) });
    expect(code).toBe(0);
    expect(x.hosts).toEqual([]);
    expect(x.stdout.text()).not.toContain('mcp_servers.aigora-pay');
    expect(x.stdout.text()).not.toContain('"payEntry"');
  });

  it('refuses legacy celo-mainnet-trial in wallet create with network_unsupported', async () => {
    const x = setup();
    expect(await x.run(['create', '--client', 'codex', '--network', 'celo-mainnet-trial'])).toBe(1);
    expect(last(x)).toEqual({ code: 'network_unsupported' });
  });
  it('keeps the wallet and prints the pinned line when the host command fails; Codex gets its timeout line', async () => {
    const x = setup();
    expect(await x.run(['create', '--client', 'codex'], { hostFails: true })).toBe(0);
    for (const line of payEntry('codex')) expect(x.stdout.text()).toContain(line);
    expect(openLedger(x.dir).currentWallet()).toMatch(/^0x[0-9a-f]{40}$/);
  });
  it('hard-rejects retired wallet use-existing and trial-mainnet, touching nothing', async () => {
    for (const argv of [
      ['use-existing', '--service', 'dev.aigora.test-wallet.extract', '--account', WALLET, '--client', 'codex'],
      ['use-existing'],
      ['trial-mainnet', '--oa', '484'],
    ]) {
      const x = setup();
      expect(await x.run(argv)).toBe(2);
      expect(last(x)).toMatchObject({ code: 'action_retired' });
      expect(x.fake.calls()).toEqual([]);
      expect(x.hosts).toEqual([]);
      expect(readdirSync(join(x.dir, '..', '..'))).toEqual([]);
    }
  });
});

describe('CLI log error handling and askSecret EOF hardening', () => {
  it('log() prints JSON error code and returns exit 1 on unsafe ledger instead of throwing', () => {
    const dir = payDir();
    seed(dir, policy(), { now: () => NOW }).close();
    chmodSync(join(dir, 'ledger.sqlite'), 0o644);
    const out = capture();
    expect(log({ dir, out })).toBe(1);
    expect(JSON.parse(out.out.join(''))).toEqual({ code: 'storage_path_unsafe' });
  });

  it('askSecret() rejects cleanly with not_acknowledged on immediate EOF/close and restores raw mode', async () => {
    const fakeInput = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode: vi.fn(function setRawMode(flag) { this.isRaw = flag; }),
    });
    const errOut = capture();
    const pending = askSecret('Passphrase: ', fakeInput, errOut);
    fakeInput.end();
    await expect(pending).rejects.toMatchObject({ code: 'not_acknowledged' });
    expect(fakeInput.setRawMode).toHaveBeenNthCalledWith(1, true);
    expect(fakeInput.setRawMode).toHaveBeenNthCalledWith(2, false);
    expect(errOut.text()).toBe('Passphrase: \n');
  });

  it('status() exits 1 on storage_path_unsafe/policy_untrusted (while keeping exit 0 on wallet_not_set_up) and includes keychain.service when healthy', async () => {
    const healthyDir = payDir();
    seed(healthyDir, policy(), { now: () => NOW }).close();
    const okOut = capture();
    expect(await status({ dir: healthyDir, rpc: rpc(500_000n), out: okOut, now: () => NOW })).toBe(0);
    const parsedOk = JSON.parse(okOut.out.join(''));
    expect(parsedOk.keychain).toEqual({ service: policy().keychain.service });

    const unsafeOut = capture();
    chmodSync(join(healthyDir, 'ledger.sqlite'), 0o644);
    expect(await status({ dir: healthyDir, rpc: { readContract: async () => 500_000n }, out: unsafeOut, now: () => NOW })).toBe(1);
    expect(JSON.parse(unsafeOut.out.join(''))).toEqual({ code: 'storage_path_unsafe' });

    const untrustedDir = payDir();
    seed(untrustedDir, policy(), { now: () => NOW }).close();
    writeFileSync(join(untrustedDir, 'policy.json'), JSON.stringify({ ...policy(), mainWallet: `0x${'9'.repeat(40)}` }), { mode: 0o600 });
    const untrustedOut = capture();
    expect(await status({ dir: untrustedDir, rpc: { readContract: async () => 500_000n }, out: untrustedOut, now: () => NOW })).toBe(1);
    expect(JSON.parse(untrustedOut.out.join(''))).toEqual({ code: 'policy_untrusted' });
  });

  it('log() prints a TSV header row and the 12th payment_tx_hash column for both unsettled and settled payments', () => {
    const dir = payDir();
    const ledger = seed(dir, policy(), { now: () => NOW });
    const d1 = details();
    const { rowId } = ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: d1 }), record({ human: true }));
    ledger.markSigned({ rowId, nonce: d1.nonce, payTo: d1.terms.payTo, amount: '50000', chainId: ROW.chainId, validAfter: '0', validBefore: d1.validBefore }, recheck(ROWS));
    const txHash = `0x${'de'.repeat(32)}`;
    ledger.setOutcome('purchase-1', 'canonical', txHash);
    const d2 = details(undefined, { purchaseId: 'purchase-2', nonce: `0x${'3'.repeat(64)}` });
    ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: d2 }), record({ purchaseId: 'purchase-2', nonce: d2.nonce, human: true }));
    ledger.close();

    const out = capture();
    expect(log({ dir, out })).toBe(0);
    const lines = out.out.join('').trim().split('\n');
    expect(lines[0].split('\t')).toEqual([
      'kind', 'at', 'seller', 'service', 'amount_usdc', 'payee_association',
      'decided_by', 'reasons', 'purchase_id', 'status', 'outcome', 'payment_tx_hash',
    ]);
    const p1 = lines[1].split('\t');
    const p2 = lines[2].split('\t');
    expect(p1[8]).toBe('purchase-1');
    expect(p1[11]).toBe(txHash);
    expect(p2[8]).toBe('purchase-2');
    expect(p2[11]).toBe('-');
  });

  it('wallet create on Linux includes --keystore file recovery hint when keyring fails with keychain_unavailable', async () => {
    const dir = payDir();
    const out = capture();
    const failingStore = {
      backend: 'secret-tool',
      add: async () => { throw Object.assign(new Error('keychain_unavailable'), { code: 'keychain_unavailable' }); },
    };
    const code = await wallet({
      argv: ['create', '--client', 'claude-code'],
      dir,
      out,
      now: () => NOW,
      keyStore: failingStore,
      runHost: async () => {},
      io: human({ platform: 'linux', ask: async () => 'yes' }),
      assertLinuxLocalFs: () => {},
    });
    expect(code).toBe(1);
    const body = JSON.parse(out.out.at(-1));
    expect(body).toMatchObject({ code: 'keychain_unavailable' });
    expect(body.hint).toContain('--keystore file');
  });
});

describe('Provisional AD-410 Q3: wallet retire & wallet sweep (AD-10 gated, Mainnet CIP-64 USDC feeCurrency)', () => {
  const dest = '0x4444444444444444444444444444444444444444';

  it('wallet retire refuses non-zero balance without --force, enforces AD-10 gate, removes file keystore, records closed event, and archives dir', async () => {
    const dir = payDir();
    const pass = 'correct horse battery staple';
    const fileItem = { service: serviceName('file', '0011223344556677'), account: WALLET };
    seed(dir, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, keychain: fileItem }), { now: () => NOW }).close();
    const fileStore = createKeyStore({ backend: 'file', dir, askPassphrase: async () => pass });
    await fileStore.add(fileItem, TEST_KEY, { passphrase: pass });

    // 1. AD-10 gate refuses agent shell.
    const outAgent = capture();
    expect(await retire({ dir, out: outAgent, now: () => NOW, io: human({ env: { CLAUDECODE: '1' } }), rpc: rpc(0n), keyStore: fileStore })).toBe(1);
    expect(json(outAgent)).toEqual([{ code: 'agent_shell' }]);

    // 2. Non-zero USDC balance refuses without --force BEFORE prompt/presence and leaves dir + keystore intact.
    const blockedPrompt = vi.fn(async code => code);
    const blockedPresence = vi.fn(async () => true);
    const outNonZero = capture();
    expect(await wallet({
      argv: ['retire'], dir, out: outNonZero, now: () => NOW,
      io: human({ prompt: blockedPrompt, presence: blockedPresence }),
      rpc: rpc(250_000n, 0n), keyStore: fileStore,
    })).toBe(1);
    expect(json(outNonZero)[0]).toMatchObject({ code: 'balance_nonzero', balance: '0.250000', usdcBalance: '0.250000', celoBalance: '0' });
    expect(blockedPrompt).not.toHaveBeenCalled();
    expect(blockedPresence).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(dir, 'keystore.json'))).toBe(true);

    // 2b. H1 regression: zero USDC + positive native CELO refuses without --force (honest hint, before prompt/presence) and preserves dir + keystore.json!
    const outCeloOnly = capture();
    expect(await wallet({
      argv: ['retire'], dir, out: outCeloOnly, now: () => NOW,
      io: human({ prompt: blockedPrompt, presence: blockedPresence }),
      rpc: rpc(0n, 250_000_000_000_000_000n), keyStore: fileStore,
    })).toBe(1);
    expect(json(outCeloOnly)[0]).toMatchObject({
      code: 'balance_nonzero',
      balance: '0.000000',
      usdcBalance: '0.000000',
      celoBalance: '0.25',
      celoBalanceWei: '250000000000000000',
    });
    expect(json(outCeloOnly)[0].hint).toContain('cannot transfer directly');
    expect(json(outCeloOnly)[0].hint).toContain('--force');
    expect(blockedPrompt).not.toHaveBeenCalled();
    expect(blockedPresence).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(dir, 'keystore.json'))).toBe(true);

    // 2c. H1 regression: both USDC (even <= 0.01 dust) and native CELO positive refuses without dust flag, states honest CELO hint, and preserves keystore.
    const outBothPos = capture();
    expect(await wallet({ argv: ['retire'], dir, out: outBothPos, now: () => NOW, io: human(), rpc: rpc(5_000n, 1_000_000_000_000_000n), keyStore: fileStore })).toBe(1);
    expect(json(outBothPos)[0]).toMatchObject({
      code: 'balance_nonzero',
      usdcBalance: '0.005000',
      celoBalance: '0.001',
    });
    expect(json(outBothPos)[0].hint).toContain('cannot transfer native CELO directly');
    expect(json(outBothPos)[0]).not.toHaveProperty('dust');
    expect(existsSync(join(dir, 'keystore.json'))).toBe(true);

    // 2d. H1 regression: fail-closed rpc_unavailable BEFORE prompt/presence when native CELO balance read throws, getBalance is absent, USDC read throws,
    //     or raw eth_getBalance returns malformed non-hex payloads (false, "", null, [], "0x", 0) that viem's getBalance would coerce via BigInt().
    const outCeloRpcFail = capture();
    expect(await wallet({
      argv: ['retire'], dir, out: outCeloRpcFail, now: () => NOW,
      io: human({ prompt: blockedPrompt, presence: blockedPresence }), keyStore: fileStore,
      rpc: { readContract: async () => 0n, getBalance: async () => { throw new Error('forno_down'); } },
    })).toBe(1);
    expect(json(outCeloRpcFail)[0]).toMatchObject({
      code: 'rpc_unavailable',
      usdcBalance: '0.000000',
      celoBalance: 'unavailable',
    });
    expect(blockedPrompt).not.toHaveBeenCalled();
    expect(blockedPresence).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(dir, 'keystore.json'))).toBe(true);

    for (const malformed of [false, '', null, [], '0x', 0, '0']) {
      const outMalformed = capture();
      const rawClient = {
        readContract: async () => 0n,
        // Even if viem's getBalance stub would return 0n, nativeBalance MUST validate raw eth_getBalance when client.request exists!
        getBalance: async () => 0n,
        request: async ({ method }) => {
          expect(method).toBe('eth_getBalance');
          return malformed;
        },
      };
      expect(await wallet({
        argv: ['retire'], dir, out: outMalformed, now: () => NOW,
        io: human({ prompt: blockedPrompt, presence: blockedPresence }), keyStore: fileStore,
        rpc: rawClient,
      }), `malformed=${JSON.stringify(malformed)}`).toBe(1);
      expect(json(outMalformed)[0]).toMatchObject({ code: 'rpc_unavailable', usdcBalance: '0.000000', celoBalance: 'unavailable' });
      expect(existsSync(join(dir, 'keystore.json'))).toBe(true);
    }
    expect(blockedPrompt).not.toHaveBeenCalled();
    expect(blockedPresence).not.toHaveBeenCalled();

    // Valid non-zero raw hex from eth_getBalance blocks retire with exact wei conversion.
    const outRawCelo = capture();
    expect(await wallet({
      argv: ['retire'], dir, out: outRawCelo, now: () => NOW, io: human(), keyStore: fileStore,
      rpc: { readContract: async () => 0n, request: async () => '0xde0b6b3a7640000' },
    })).toBe(1);
    expect(json(outRawCelo)[0]).toMatchObject({
      code: 'balance_nonzero',
      usdcBalance: '0.000000',
      celoBalance: '1',
      celoBalanceWei: '1000000000000000000',
    });
    expect(existsSync(join(dir, 'keystore.json'))).toBe(true);

    const outMissingGetBalance = capture();
    expect(await wallet({
      argv: ['retire'], dir, out: outMissingGetBalance, now: () => NOW, io: human(), keyStore: fileStore,
      rpc: { readContract: async () => 0n },
    })).toBe(1);
    expect(json(outMissingGetBalance)[0]).toMatchObject({ code: 'rpc_unavailable', celoBalance: 'unavailable' });
    expect(existsSync(join(dir, 'keystore.json'))).toBe(true);

    const outUsdcRpcFail = capture();
    expect(await wallet({
      argv: ['retire'], dir, out: outUsdcRpcFail, now: () => NOW, io: human(), keyStore: fileStore,
      rpc: { readContract: async () => { throw new Error('forno_down'); }, getBalance: async () => 0n },
    })).toBe(1);
    expect(json(outUsdcRpcFail)[0]).toMatchObject({
      code: 'rpc_unavailable',
      usdcBalance: 'unavailable',
      celoBalance: '0',
    });
    expect(existsSync(join(dir, 'keystore.json'))).toBe(true);

    // 3. Zero USDC AND zero CELO (including canonical raw '0x0' from eth_getBalance) succeeds: records closed event, removes keystore.json, archives to pay-retired-<timestamp>.
    const outOk = capture();
    expect(await wallet({
      argv: ['retire'], dir, out: outOk, now: () => NOW, io: human(),
      rpc: { readContract: async () => 0n, request: async ({ method }) => (method === 'eth_getBalance' ? '0x0' : null) },
      keyStore: fileStore,
    })).toBe(0);
    const retired = json(outOk)[0];
    expect(retired).toMatchObject({ retired: true, wallet: WALLET, forced: false, keyRemoved: true, usdcBalance: '0.000000', celoBalance: '0' });
    expect(retired.archivedTo).toContain('pay-retired-');
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(retired.archivedTo)).toBe(true);
    expect(existsSync(join(retired.archivedTo, 'keystore.json'))).toBe(false);
    const archivedLedger = openLedger(retired.archivedTo, { now: () => NOW });
    try {
      expect(archivedLedger.currentWallet()).toBeNull();
      expect(archivedLedger.events().at(-1)).toMatchObject({ kind: 'closed', actor: 'user', wallet: WALLET });
    } finally { archivedLedger.close(); }

    // 4. --force retires OS keychain wallet even with balance > 0, warns before prompt, preserves keystore, and prints exact OS deleteCommand.
    const dir2 = payDir();
    const darwinItem = { service: serviceName('darwin', '8899aabbccddeeff'), account: WALLET };
    seed(dir2, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, keychain: darwinItem }), { now: () => NOW }).close();
    const darwinStore = createKeyStore({ platform: 'darwin', dir: dir2 });
    const forceOrder = [];
    const forceWarnings = [];
    const outForce = capture();
    expect(await retire({
      argv: ['--force'], dir: dir2, out: outForce, now: () => NOW,
      io: human({
        warn: msg => { forceOrder.push('warn'); forceWarnings.push(msg); },
        prompt: async code => { forceOrder.push('prompt'); return code; },
      }),
      rpc: rpc(1_000_000n, 500_000_000_000_000_000n), keyStore: darwinStore,
    })).toBe(0);
    expect(forceOrder).toEqual(['warn', 'prompt']);
    expect(forceWarnings[0]).toContain('1.000000 USDC');
    expect(forceWarnings[0]).toContain('0.5 CELO');
    const forced = json(outForce)[0];
    expect(forced).toMatchObject({
      retired: true, forced: true, keyRemoved: false, keystorePreserved: true,
      warning: 'balance_nonzero', usdcBalance: '1.000000', celoBalance: '0.5',
    });
    expect(forced.hint).toContain('OS keychain');
    expect(forced.deleteCommand).toBe(`security delete-generic-password -s ${darwinItem.service} -a ${WALLET}`);

    // 4b. --force when RPC is unavailable warns honestly (never claims zero balance!) and preserves file keystore.
    const dirForceRpcFail = payDir();
    const fileItemRpcFail = { service: serviceName('file', '9988776655443322'), account: WALLET };
    seed(dirForceRpcFail, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, keychain: fileItemRpcFail }), { now: () => NOW }).close();
    const fileStoreRpcFail = createKeyStore({ backend: 'file', dir: dirForceRpcFail, askPassphrase: async () => pass });
    await fileStoreRpcFail.add(fileItemRpcFail, TEST_KEY, { passphrase: pass });
    const forceRpcWarnings = [];
    const outForceRpcFail = capture();
    expect(await retire({
      argv: ['--force'], dir: dirForceRpcFail, out: outForceRpcFail, now: () => NOW,
      io: human({ warn: msg => forceRpcWarnings.push(msg) }),
      rpc: { readContract: async () => { throw new Error('offline'); }, getBalance: async () => { throw new Error('offline'); } },
      keyStore: fileStoreRpcFail,
    })).toBe(0);
    expect(forceRpcWarnings[0]).toContain('rpc_unavailable');
    const forcedRpcFail = json(outForceRpcFail)[0];
    expect(forcedRpcFail).toMatchObject({
      retired: true, forced: true, keyRemoved: false, keystorePreserved: true,
      warning: 'balance_unverified', usdcBalance: 'unavailable', celoBalance: 'unavailable',
    });
    expect(existsSync(join(forcedRpcFail.archivedTo, 'keystore.json'))).toBe(true);

    // 5. Stage 3 Round 2/3 Item 2 & 7: dust (<= $0.01) sets dust: true with backend/gas-mode-agnostic hint;
    //    --force preserves file keystore inside archiveDir with keystorePreserved: true, hint, and archive deleteCommand.
    const dir3 = payDir();
    const fileItem3 = { service: serviceName('file', '1122334455667788'), account: WALLET };
    seed(dir3, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, keychain: fileItem3 }), { now: () => NOW }).close();
    const fileStore3 = createKeyStore({ backend: 'file', dir: dir3, askPassphrase: async () => pass });
    await fileStore3.add(fileItem3, TEST_KEY, { passphrase: pass });

    const outDust = capture();
    expect(await retire({ dir: dir3, out: outDust, now: () => NOW, io: human(), rpc: rpc(5_000n), keyStore: fileStore3 })).toBe(1);
    expect(json(outDust)[0]).toMatchObject({ code: 'balance_nonzero', balance: '0.005000', dust: true });
    expect(json(outDust)[0].hint).toBe('Remaining balance is small (<= 0.01 USDC) and may be uneconomical to sweep with USDC-paid gas. Sweep with native CELO gas if funded, or pass --force to archive while keeping your keystore intact.');

    const outForceFile = capture();
    expect(await retire({ argv: ['--force'], dir: dir3, out: outForceFile, now: () => NOW, io: human(), rpc: rpc(5_000n), keyStore: fileStore3 })).toBe(0);
    const forceFile = json(outForceFile)[0];
    expect(forceFile).toMatchObject({ retired: true, forced: true, keyRemoved: false, keystorePreserved: true });
    expect(forceFile.hint).toContain(forceFile.archivedTo);
    expect(existsSync(join(forceFile.archivedTo, 'keystore.json'))).toBe(true);
    expect(forceFile.deleteCommand).toContain(forceFile.archivedTo);
    expect(forceFile.deleteCommand).not.toContain(`${dir3}/`);

    // 6. Archive-first order & interrupted retire recovery: renameSync failure omits deleteCommand and keeps keystore intact; retry finishes archiving via latestClosedWallet().
    const dir4 = payDir();
    const fileItem4 = { service: serviceName('file', 'aabbccddeeff0011'), account: WALLET };
    seed(dir4, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, keychain: fileItem4 }), { now: () => NOW }).close();
    const fileStore4 = createKeyStore({ backend: 'file', dir: dir4, askPassphrase: async () => pass });
    await fileStore4.add(fileItem4, TEST_KEY, { passphrase: pass });

    const outRenameFail = capture();
    expect(await retire({
      dir: dir4, out: outRenameFail, now: () => NOW, io: human(), rpc: rpc(0n), keyStore: fileStore4,
      renameImpl: () => { throw new Error('EACCES'); },
    })).toBe(1);
    expect(json(outRenameFail)[0]).toMatchObject({ code: 'archive_failed', wallet: WALLET, keyRemoved: false });
    expect(json(outRenameFail)[0]).not.toHaveProperty('deleteCommand');
    expect(existsSync(join(dir4, 'keystore.json'))).toBe(true);
    const closedLedger = openLedger(dir4, { now: () => NOW });
    expect(closedLedger.currentWallet()).toBeNull();
    expect(closedLedger.latestClosedWallet()).toBe(WALLET);
    closedLedger.close();

    // Retry succeeds without duplicating closed event and removes keystore from archiveDir after verified zero balance.
    const outRetry = capture();
    expect(await retire({ dir: dir4, out: outRetry, now: () => NOW, io: human(), rpc: rpc(0n), keyStore: fileStore4 })).toBe(0);
    const retried = json(outRetry)[0];
    expect(retried).toMatchObject({ retired: true, wallet: WALLET, forced: false, keyRemoved: true });
    expect(existsSync(dir4)).toBe(false);
    expect(existsSync(join(retried.archivedTo, 'keystore.json'))).toBe(false);
    const retriedLedger = openLedger(retried.archivedTo, { now: () => NOW });
    expect(retriedLedger.events().filter(e => e.kind === 'closed')).toHaveLength(1);
    retriedLedger.close();
  });

  it('wallet sweep supports Mainnet CIP-64 USDC feeCurrency (0x7b tx when 0 CELO), raw eth_estimateGas with 1n probe + >=200k floor, native CELO gas, Sepolia gas precheck, receipt timeout & logSweep resilience', async () => {
    const account = privateKeyToAccount(TEST_KEY);
    const sentTxs = [];
    const estimateCalls = [];
    const sweepTxHash = `0x${'ef'.repeat(32)}`;
    const mainnetZeroCeloRpc = {
      readContract: async () => 2_000_000n,
      getBalance: async () => 0n,
      getTransactionCount: async () => 7,
      request: async ({ method, params }) => {
        if (method === 'eth_gasPrice' && params?.[0] === MAINNET.usdcFeeAdapter) return '0x5d21dba00'; // 25 gwei in 18-dec adapter units
        if (method === 'eth_estimateGas') {
          estimateCalls.push(params[0]);
          return '0x29715'; // 169,749 gas (live Forno CIP-64 realistic figure)
        }
        throw new Error(`unexpected request ${method}`);
      },
      estimateGas: async () => 80_000n,
      sendRawTransaction: async ({ serializedTransaction }) => {
        sentTxs.push(serializedTransaction);
        return sweepTxHash;
      },
      waitForTransactionReceipt: async () => ({ status: 'success' }),
    };

    // 0. publicClient(MAINNET) attaches Celo chain definition for CIP-64 serialization; SWEEP_SEND_TIMEOUT_MS is 15s.
    expect(publicClient(MAINNET).chain?.id).toBe(42220);
    expect(SWEEP_SEND_TIMEOUT_MS).toBe(15_000);

    // 1. Direct sweepUsdc on Mainnet with 0 CELO sends raw eth_estimateGas with feeCurrency + 1n probe amount, enforces >= 265,000 gasLimit, and signs 0x7b tx.
    const cip64Res = await sweepUsdc({ rpc: mainnetZeroCeloRpc, account, to: dest, row: MAINNET });
    expect(cip64Res).toMatchObject({ txHash: sweepTxHash, to: dest, feeMode: 'cip64_usdc', chainId: 42220, network: 'celo-mainnet', status: 'confirmed' });
    expect(estimateCalls).toHaveLength(1);
    expect(estimateCalls[0].feeCurrency).toBe(MAINNET.usdcFeeAdapter);
    expect(estimateCalls[0].to).toBe(MAINNET.usdc);
    // 1n encoded as 32-byte uint256 ends at byte 68 (hex char 138) in 63 zeros + '1', followed by ERC-8021 'aigora' suffix.
    expect(estimateCalls[0].data.slice(0, 138).endsWith(`${'0'.repeat(63)}1`)).toBe(true);
    expect(fromErc8021Suffix(estimateCalls[0].data)).toEqual({ schemaId: 0, codes: ['aigora'] });
    expect(BigInt(cip64Res.gasLimit)).toBeGreaterThanOrEqual(265_000n);
    expect(BigInt(cip64Res.amountAtomic)).toBeGreaterThan(1_900_000n);
    expect(BigInt(cip64Res.amountAtomic)).toBeLessThan(2_000_000n);
    expect(sentTxs[0].startsWith('0x7b')).toBe(true);

    // 1b. When eth_estimateGas and estimateGas both throw, fallback gasEstimate=200_000n yields gasLimit >= 265_000n.
    const fallbackRes = await sweepUsdc({
      rpc: {
        ...mainnetZeroCeloRpc,
        request: async ({ method, params }) => {
          if (method === 'eth_gasPrice' && params?.[0] === MAINNET.usdcFeeAdapter) return '0x5d21dba00';
          throw new Error('estimate failed');
        },
        estimateGas: async () => { throw new Error('estimate failed'); },
      },
      account, to: dest, row: MAINNET,
    });
    expect(BigInt(fallbackRes.gasLimit)).toBeGreaterThanOrEqual(265_000n);

    // 1c. Receipt timeout returns status: 'submitted' (not 'confirmed') while preserving txHash.
    const submittedRes = await sweepUsdc({
      rpc: {
        ...mainnetZeroCeloRpc,
        waitForTransactionReceipt: async () => { throw new Error('timeout'); },
      },
      account, to: dest, row: MAINNET,
    });
    expect(submittedRes).toMatchObject({ txHash: sweepTxHash, status: 'submitted' });

    // 1d. Stage 3 Round 3 Item 6: replacement-hash receipt NEVER marks 'confirmed'; stays 'submitted'.
    const replacedHash = `0x${'11'.repeat(32)}`;
    const replacedRes = await sweepUsdc({
      rpc: {
        ...mainnetZeroCeloRpc,
        waitForTransactionReceipt: async () => ({ status: 'success', transactionHash: replacedHash }),
      },
      account, to: dest, row: MAINNET,
    });
    expect(replacedRes).toMatchObject({ txHash: sweepTxHash, status: 'submitted' });

    // 1e. Stage 3 Round 3 Item 6: broadcast_failed attaches keccak256(signedTx) txHash; sweep_reverted attaches txHash.
    let failedSignedTx;
    await expect(sweepUsdc({
      rpc: {
        ...mainnetZeroCeloRpc,
        sendRawTransaction: async ({ serializedTransaction }) => {
          failedSignedTx = serializedTransaction;
          throw new Error('rpc timeout');
        },
      },
      account, to: dest, row: MAINNET,
    })).rejects.toMatchObject({ code: 'broadcast_failed', txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(keccak256(failedSignedTx).toLowerCase()).toMatch(/^0x[0-9a-f]{64}$/);
    await expect(sweepUsdc({
      rpc: {
        ...mainnetZeroCeloRpc,
        sendRawTransaction: async ({ serializedTransaction }) => {
          failedSignedTx = serializedTransaction;
          throw new Error('rpc timeout');
        },
      },
      account, to: dest, row: MAINNET,
    })).rejects.toMatchObject({ code: 'broadcast_failed', txHash: keccak256(failedSignedTx).toLowerCase() });

    await expect(sweepUsdc({
      rpc: {
        ...mainnetZeroCeloRpc,
        waitForTransactionReceipt: async () => ({ status: 'reverted', transactionHash: sweepTxHash }),
      },
      account, to: dest, row: MAINNET,
    })).rejects.toMatchObject({ code: 'sweep_reverted', txHash: sweepTxHash });

    // 2. Mainnet dust balance below CIP-64 fee reserve fails cleanly with balance_below_gas.
    await expect(sweepUsdc({
      rpc: { ...mainnetZeroCeloRpc, readContract: async () => 5n },
      account, to: dest, row: MAINNET,
    })).rejects.toMatchObject({ code: 'balance_below_gas' });

    // 3. Sepolia with 0 CELO fails cleanly with insufficient_gas.
    await expect(sweepUsdc({
      rpc: { ...mainnetZeroCeloRpc, readContract: async () => 1_000_000n },
      account, to: dest, row: ROW,
    })).rejects.toMatchObject({ code: 'insufficient_gas' });

    // 4. Native CELO funded sweeps 100% of USDC via native_celo.
    const nativeRes = await sweepUsdc({
      rpc: {
        ...mainnetZeroCeloRpc,
        getBalance: async () => 10n ** 18n,
        estimateFeesPerGas: async () => ({ maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }),
      },
      account, to: dest, row: ROW,
    });
    expect(nativeRes).toMatchObject({ amountAtomic: '2000000', feeMode: 'native_celo', chainId: 11142220, status: 'confirmed' });

    // 5. End-to-end CLI `wallet sweep --to <dest>` passes AD-10 gate, logs sweep in ledger & `log()`, warns on in-flight, and handles receipt timeout + logSweep throw.
    const dir = payDir();
    seed(dir, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null }), { now: () => NOW }).close();
    const fakeStore = { backend: 'darwin', read: async () => TEST_KEY };

    const outAgent = capture();
    expect(await sweep({ argv: ['--to', dest], dir, out: outAgent, now: () => NOW, io: human({ env: { CODEX_THREAD_ID: 't' } }), rpc: mainnetZeroCeloRpc, keyStore: fakeStore })).toBe(1);
    expect(json(outAgent)).toEqual([{ code: 'agent_shell' }]);

    const outSelf = capture();
    expect(await sweep({ argv: ['--to', WALLET], dir, out: outSelf, now: () => NOW, io: human(), rpc: mainnetZeroCeloRpc, keyStore: fakeStore })).toBe(1);
    expect(json(outSelf)).toEqual([{ code: 'self_sweep' }]);

    const outOk = capture();
    expect(await wallet({ argv: ['sweep', '--to', dest], dir, out: outOk, now: () => NOW, io: human(), rpc: mainnetZeroCeloRpc, keyStore: fakeStore })).toBe(0);
    expect(json(outOk)[0]).toMatchObject({ swept: true, status: 'confirmed', ledgerLogged: true, wallet: WALLET, to: dest, feeMode: 'cip64_usdc', txHash: sweepTxHash });

    const outLog = capture();
    expect(log({ dir, out: outLog })).toBe(0);
    expect(outLog.text()).toContain(`sweep\t${new Date(NOW).toISOString()}\t${dest}\t`);
    expect(outLog.text()).toContain(sweepTxHash);

    // 5b. Receipt timeout in CLI sweep outputs swept: false, status: 'submitted', txHash, and hint.
    const outSubmitted = capture();
    expect(await sweep({
      argv: ['--to', dest], dir, out: outSubmitted, now: () => NOW, io: human(), keyStore: fakeStore,
      rpc: { ...mainnetZeroCeloRpc, waitForTransactionReceipt: async () => { throw new Error('timeout'); } },
    })).toBe(0);
    expect(json(outSubmitted)[0]).toMatchObject({ swept: false, status: 'submitted', ledgerLogged: true, txHash: sweepTxHash });
    expect(json(outSubmitted)[0].hint).toContain('txHash');

    // 5c. Even if ledger.logSweep throws (e.g. corrupt/invalid sweep amount trigger), txHash is STILL printed with ledgerLogged: false!
    const outLogFail = capture();
    expect(await sweep({
      argv: ['--to', dest], dir, out: outLogFail, now: () => NOW, io: human(), keyStore: fakeStore,
      sweepImpl: async () => ({ txHash: '0xnot-valid-hex-triggers-logSweep-fail', to: dest, amountAtomic: '1000', feeMode: 'cip64_usdc', status: 'confirmed' }),
    })).toBe(0);
    expect(json(outLogFail)[0]).toMatchObject({ swept: true, status: 'confirmed', ledgerLogged: false, txHash: '0xnot-valid-hex-triggers-logSweep-fail' });

    // 5d. Stage 3 Round 3 Item 6: CLI sweep prints txHash + check-on-chain hint on broadcast_failed and sweep_reverted.
    const outBroadcastFail = capture();
    expect(await sweep({
      argv: ['--to', dest], dir, out: outBroadcastFail, now: () => NOW, io: human(), keyStore: fakeStore,
      rpc: { ...mainnetZeroCeloRpc, sendRawTransaction: async () => { throw new Error('network drop'); } },
    })).toBe(1);
    expect(json(outBroadcastFail)[0]).toMatchObject({ code: 'broadcast_failed', txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(json(outBroadcastFail)[0].hint).toContain('txHash');

    const outReverted = capture();
    expect(await sweep({
      argv: ['--to', dest], dir, out: outReverted, now: () => NOW, io: human(), keyStore: fakeStore,
      rpc: { ...mainnetZeroCeloRpc, waitForTransactionReceipt: async () => ({ status: 'reverted', transactionHash: sweepTxHash }) },
    })).toBe(1);
    expect(json(outReverted)[0]).toMatchObject({ code: 'sweep_reverted', txHash: sweepTxHash });
    expect(json(outReverted)[0].hint).toContain('reverted');

    // 5e. Stage 3 Round 3 Item 6: inFlightWarning fires via io.warn BEFORE io.prompt confirmation code and is preserved in JSON output.
    const inflightDir = payDir();
    const inflightLedger = seed(inflightDir, policy({ network: 'celo-sepolia-rc', chainId: ROW.chainId, mainWallet: null }), { now: () => NOW });
    const dInflight = details();
    const { rowId: inflightRowId } = inflightLedger.reserve(
      evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: dInflight }),
      record({ human: true }),
    );
    inflightLedger.markSigned({
      rowId: inflightRowId, nonce: dInflight.nonce, payTo: dInflight.terms.payTo, amount: '50000',
      chainId: ROW.chainId, validAfter: '0', validBefore: dInflight.validBefore,
    }, recheck(ROWS));
    inflightLedger.close();

    const order = [];
    const warnings = [];
    const outInflight = capture();
    expect(await sweep({
      argv: ['--to', dest],
      dir: inflightDir,
      out: outInflight,
      now: () => NOW,
      keyStore: fakeStore,
      io: human({
        warn: msg => { order.push('warn'); warnings.push(msg); },
        prompt: async code => { order.push('prompt'); return code; },
      }),
      sweepImpl: async () => ({ txHash: sweepTxHash, to: dest, amountAtomic: '100000', feeMode: 'native_celo', status: 'confirmed' }),
    })).toBe(0);
    expect(order).toEqual(['warn', 'warn', 'prompt']);
    expect(warnings[0]).toContain('0.050000 USDC');
    expect(warnings[1]).toContain('full USDC balance (minus any USDC fee reserve if paying gas in USDC)');
    expect(warnings[1]).toContain(ROW.label);
    expect(warnings[1]).toContain(String(ROW.chainId));
    expect(warnings[1]).toContain(getAddress(dest));
    expect(json(outInflight)[0].inFlightWarning).toMatchObject({ inFlightAtomic: '50000', inFlightUsdc: '0.050000' });

    // 5f. Strict EIP-55 checksum check on wallet sweep --to (both CLI sweep() and chain sweepUsdc()):
    //     a single flipped-case hex character on a mixed-case address MUST reject with invalid_destination (never silently re-checksum!).
    const validChecksumDest = getAddress('0xabcde12345abcde12345abcde12345abcde12345');
    const badChecksumDest = `${validChecksumDest.slice(0, 2)}${validChecksumDest[2] === validChecksumDest[2].toUpperCase() ? validChecksumDest[2].toLowerCase() : validChecksumDest[2].toUpperCase()}${validChecksumDest.slice(3)}`;
    expect(badChecksumDest.toLowerCase()).toBe(validChecksumDest.toLowerCase());
    expect(badChecksumDest).not.toBe(validChecksumDest);

    const badChecksumPrompt = vi.fn(async code => code);
    const outBadChecksum = capture();
    expect(await sweep({
      argv: ['--to', badChecksumDest],
      dir,
      out: outBadChecksum,
      now: () => NOW,
      keyStore: fakeStore,
      io: human({ prompt: badChecksumPrompt }),
      rpc: mainnetZeroCeloRpc,
    })).toBe(1);
    expect(json(outBadChecksum)).toEqual([{ code: 'invalid_destination' }]);
    expect(badChecksumPrompt).not.toHaveBeenCalled();

    await expect(sweepUsdc({ rpc: mainnetZeroCeloRpc, account, to: badChecksumDest, row: MAINNET }))
      .rejects.toMatchObject({ code: 'invalid_destination' });

    // Valid EIP-55 checksummed mixed-case AND all-lowercase addresses both succeed and echo checksummed recipient, exact amount, and network BEFORE confirmation code prompt.
    const sweepOrder = [];
    const sweepWarnings = [];
    const outSummary = capture();
    expect(await sweep({
      argv: ['--to', validChecksumDest, '--amount', '0.75'],
      dir,
      out: outSummary,
      now: () => NOW,
      keyStore: fakeStore,
      io: human({
        warn: msg => { sweepOrder.push('warn'); sweepWarnings.push(msg); },
        prompt: async code => { sweepOrder.push('prompt'); return code; },
      }),
      sweepImpl: async ({ to, amountAtomic }) => ({ txHash: sweepTxHash, to: to.toLowerCase(), amountAtomic, feeMode: 'cip64_usdc', status: 'confirmed' }),
    })).toBe(0);
    expect(sweepOrder).toEqual(['warn', 'prompt']);
    expect(sweepWarnings[0]).toContain('0.750000 USDC');
    expect(sweepWarnings[0]).toContain('Celo Mainnet');
    expect(sweepWarnings[0]).toContain('42220');
    expect(sweepWarnings[0]).toContain(validChecksumDest);

    const outLowerDest = capture();
    expect(await sweep({
      argv: ['--to', validChecksumDest.toLowerCase(), '--amount', '0.25'],
      dir,
      out: outLowerDest,
      now: () => NOW,
      keyStore: fakeStore,
      io: human(),
      sweepImpl: async ({ to, amountAtomic }) => ({ txHash: sweepTxHash, to: to.toLowerCase(), amountAtomic, feeMode: 'cip64_usdc', status: 'confirmed' }),
    })).toBe(0);
    expect(json(outLowerDest)[0]).toMatchObject({ swept: true, to: validChecksumDest.toLowerCase() });
  });

  it('Provisional AD-418: sweeps USD₮ and USA₮ via their CIP-64 adapters with ERC-8021 aigora suffix and blocks retire on non-zero USD₮/USA₮', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const USAT = '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771';
    const USDT_ADAPTER = '0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72';
    const USAT_ADAPTER = '0x0357EE22278c922e1D36cFe6b899269b161880C4';
    const account = privateKeyToAccount(TEST_KEY);
    const txHash = `0x${'cd'.repeat(32)}`;
    const seen = [];
    const multiRpc = {
      readContract: async ({ address }) => (address.toLowerCase() === USDT.toLowerCase() ? 1_500_000n : address.toLowerCase() === USAT.toLowerCase() ? 2_000_000n : 0n),
      getBalance: async () => 0n,
      getTransactionCount: async () => 3,
      request: async ({ method, params }) => {
        if (method === 'eth_gasPrice') {
          seen.push({ method, adapter: params?.[0] });
          return '0x5d21dba00';
        }
        if (method === 'eth_estimateGas') {
          seen.push({ method, ...params[0] });
          return '0x30000';
        }
        throw new Error(`unexpected ${method}`);
      },
      sendRawTransaction: async () => txHash,
      waitForTransactionReceipt: async () => ({ status: 'success', transactionHash: txHash }),
    };

    const usdtSweep = await sweepToken({ rpc: multiRpc, account, to: dest, row: MAINNET, asset: 'USDT' });
    expect(usdtSweep).toMatchObject({ asset: USDT, assetSymbol: 'USDT', feeMode: 'cip64_usdt', status: 'confirmed' });
    expect(seen[0]).toEqual({ method: 'eth_gasPrice', adapter: USDT_ADAPTER });
    expect(seen[1].to).toBe(USDT);
    expect(seen[1].feeCurrency).toBe(USDT_ADAPTER);
    expect(fromErc8021Suffix(seen[1].data)).toEqual({ schemaId: 0, codes: ['aigora'] });

    const usatSweep = await sweepToken({ rpc: multiRpc, account, to: dest, row: MAINNET, asset: 'USAT' });
    expect(usatSweep).toMatchObject({ asset: USAT, assetSymbol: 'USAT', feeMode: 'cip64_usat', status: 'confirmed' });
    expect(seen[2]).toEqual({ method: 'eth_gasPrice', adapter: USAT_ADAPTER });
    expect(seen[3].to).toBe(USAT);
    expect(seen[3].feeCurrency).toBe(USAT_ADAPTER);
    expect(fromErc8021Suffix(seen[3].data)).toEqual({ schemaId: 0, codes: ['aigora'] });

    // wallet retire refuses when USDC=0 and CELO=0 but USDT>0, naming --asset USDT in the hint.
    const dir = payDir();
    seed(dir, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null }), { now: () => NOW }).close();
    const outRetire = capture();
    const usdtOnlyRpc = {
      readContract: async ({ address }) => (address.toLowerCase() === USDT.toLowerCase() ? 500_000n : 0n),
      getBalance: async () => 0n,
    };
    expect(await retire({ dir, out: outRetire, now: () => NOW, io: human(), rpc: usdtOnlyRpc })).toBe(1);
    expect(json(outRetire)[0]).toMatchObject({
      code: 'balance_nonzero',
      usdcBalance: '0.000000',
      usdtBalance: '0.500000',
      usatBalance: '0.000000',
      celoBalance: '0',
    });
    expect(json(outRetire)[0].hint).toContain('--asset USDT');

    // wallet sweep rejects unsupported_asset (e.g. USDT on Celo Sepolia).
    const sepDir = payDir();
    seed(sepDir, policy({ network: 'celo-sepolia-rc', chainId: 11142220, mainWallet: null }), { now: () => NOW }).close();
    const outBadAsset = capture();
    expect(await sweep({ argv: ['--to', dest, '--asset', 'USDT'], dir: sepDir, out: outBadAsset, now: () => NOW, io: human() })).toBe(1);
    expect(json(outBadAsset)[0]).toEqual({ code: 'unsupported_asset' });

    // wallet retire with multiple positive tokens lists --asset <SYM> sweep hints for each positive non-USDC token.
    const multiRetireDir = payDir();
    const multiItem = { service: serviceName('file', '7766554433221100'), account: WALLET };
    seed(multiRetireDir, policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, keychain: multiItem }), { now: () => NOW }).close();
    const outMultiUsdcUsdt = capture();
    const usdcAndUsdtRpc = {
      readContract: async ({ address }) => {
        const lower = address.toLowerCase();
        if (lower === MAINNET.usdc.toLowerCase()) return 250_000n;
        if (lower === USDT.toLowerCase()) return 500_000n;
        return 0n;
      },
      getBalance: async () => 0n,
    };
    expect(await retire({ dir: multiRetireDir, out: outMultiUsdcUsdt, now: () => NOW, io: human(), rpc: usdcAndUsdtRpc })).toBe(1);
    expect(json(outMultiUsdcUsdt)[0].hint).toContain('wallet sweep --to <0xAddress>');
    expect(json(outMultiUsdcUsdt)[0].hint).toContain('wallet sweep --to <0xAddress> --asset USDT');

    const outMultiUsdtUsat = capture();
    const usdtAndUsatRpc = {
      readContract: async ({ address }) => {
        const lower = address.toLowerCase();
        if (lower === USDT.toLowerCase()) return 500_000n;
        if (lower === USAT.toLowerCase()) return 300_000n;
        return 0n;
      },
      getBalance: async () => 100_000_000_000_000_000n,
    };
    expect(await retire({ dir: multiRetireDir, out: outMultiUsdtUsat, now: () => NOW, io: human(), rpc: usdtAndUsatRpc })).toBe(1);
    expect(json(outMultiUsdtUsat)[0].hint).toContain('wallet sweep --to <0xAddress> --asset USDT');
    expect(json(outMultiUsdtUsat)[0].hint).toContain('wallet sweep --to <0xAddress> --asset USAT');

    // wallet retire --force deletion guidance confirms zero USDC, USD₮, USA₮, and native CELO balances.
    const outForceGuidance = capture();
    expect(await retire({
      argv: ['--force'],
      dir: multiRetireDir,
      out: outForceGuidance,
      now: () => NOW,
      io: human(),
      rpc: usdtAndUsatRpc,
      keyStore: createKeyStore({ backend: 'file', dir: multiRetireDir }),
    })).toBe(0);
    const forceRes = json(outForceGuidance)[0];
    expect(forceRes.keystorePreserved).toBe(true);
    expect(forceRes.hint).toContain('USDC, USD₮, USA₮, and native CELO');
  });
});
