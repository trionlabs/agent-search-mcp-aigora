// Story 4.3 (US-M6-LW-013): the signer process. The key store is MOCKED; it returns the SDK tests'
// synthetic key. No real keychain, network or wallet is used.
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { recoverTypedDataAddress } from 'viem';
import { createExactEvmPaymentPayload } from '@aigora/sdk';
import { createKeyStore, serviceName } from '../src/keychain.js';
import { createSigner, runSigner } from '../src/signer.js';
import { signerClient } from '../src/signerClient.js';
import { ROW } from '../src/chain.js';
import { evaluate } from '../src/policy.js';
import { NOW, PAY_TO, PROFILES, TEST_KEY, USDC, WALLET, bytes, candidate, context, details, policy, record, seed } from './helpers/fixtures.js';
import { fakeSecurity } from './helpers/fakeSecurity.js';
import { challenge } from '../../sdk/test/helpers/direct.fixtures.js';

const pkg = fileURLToPath(new URL('..', import.meta.url));
const NONCE = details().nonce;
const typed = (overrides = {}, message = {}) => ({
  domain: { name: 'USDC', version: '2', chainId: 11142220, verifyingContract: USDC },
  types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' }] },
  primaryType: 'TransferWithAuthorization',
  message: { from: WALLET, to: PAY_TO, value: 50000n, validAfter: 0n, validBefore: BigInt(Math.floor(NOW / 1000) + 120), nonce: NONCE, ...message },
  ...overrides });
function setup({ key = TEST_KEY, human = true, now = () => NOW, policyObj = policy() } = {}) {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-signer-'))), '.aigora', 'pay');
  const ledger = seed(dir, policyObj, { now });
  const keyStore = { read: vi.fn(async () => key) };
  const reserve = (nonce = NONCE, purchaseId = 'purchase-1', validBefore = details().validBefore) => ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(),
    profiles: PROFILES, details: details() }), record({ human, nonce, purchaseId, validBefore })).rowId;
  return { dir, ledger, keyStore, reserve, signer: createSigner({ dir, keyStore, now }) };
}

describe('unlock and presence', () => {
  it('unlocks once per (wallet, walletEpoch), only for the policy wallet', async () => {
    const x = setup();
    await x.signer.unlock(); await x.signer.unlock();
    expect(x.keyStore.read).toHaveBeenCalledTimes(1);
    expect(x.keyStore.read).toHaveBeenCalledWith({ service: 'org.aigora.pay', account: WALLET });
    const other = setup({ key: `0x${'22'.repeat(32)}` });
    await expect(other.signer.unlock()).rejects.toThrow('wallet_locked');
  });
  it('turns a denied or failing key read into wallet_locked, retryable later', async () => {
    const x = setup();
    x.keyStore.read.mockRejectedValueOnce(new Error(`denied ${TEST_KEY}`));
    await expect(x.signer.unlock()).rejects.toThrow('wallet_locked');
    await x.signer.unlock();
    expect(x.keyStore.read).toHaveBeenCalledTimes(2);
  });
  it('drops the cached key when the epoch changes or policy.json is gone', async () => {
    const x = setup(), rowId = x.reserve();
    await x.signer.unlock();
    x.ledger.writePolicy({ wallet: WALLET, bytes: bytes(policy({ walletEpoch: '7f1c2b8e-0d4a-4c5e-9a7b-3e2f1d0c9b8a' })) });
    await expect(x.signer.sign({ typedData: typed(), rowId })).rejects.toThrow('wallet_locked');
    await x.signer.unlock();
    expect(x.keyStore.read).toHaveBeenCalledTimes(2);
  });
  it('checks presence with a fresh key read every time; a denial is no', async () => {
    const x = setup();
    expect(await x.signer.presence()).toEqual({ present: true });
    expect(await x.signer.presence()).toEqual({ present: true });
    x.keyStore.read.mockRejectedValueOnce(new Error('user cancelled'));
    expect(await x.signer.presence()).toEqual({ present: false });
    expect(x.keyStore.read).toHaveBeenCalledTimes(3);
  });
});

describe('real non-stub createSigner unlock via createKeyStore (B3)', () => {
  it('unlocks and signs through a real darwin createKeyStore backed by fake security', async () => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-signer-darwin-'))), '.aigora', 'pay');
    const item = { service: serviceName('darwin'), account: WALLET };
    const ledger = seed(dir, policy({ mainWallet: null, keychain: item }), { now: () => NOW });
    const fake = fakeSecurity();
    const store = createKeyStore({ bin: fake.bin, keychain: fake.keychain });
    await store.add(item, TEST_KEY);
    const signer = createSigner({ dir, keyStore: store, now: () => NOW });
    await signer.unlock();
    const rowId = ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }),
      record({ human: true })).rowId;
    const { signature } = await signer.sign({ typedData: typed(), rowId });
    expect((await recoverTypedDataAddress({ ...typed(), signature })).toLowerCase()).toBe(WALLET);
    signer.close();
  });

  it('unlocks through a real linux secret-tool createKeyStore even with empty env (env drift)', async () => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-signer-st-'))), '.aigora', 'pay');
    const item = { service: serviceName('secret-tool'), account: WALLET };
    seed(dir, policy({ mainWallet: null, keychain: item }), { now: () => NOW }).close();
    const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-st-bin-')));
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
    const creator = createKeyStore({ platform: 'linux', env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus' }, dir, secretToolBin: bin, hasCommand: () => true });
    await creator.add(item, TEST_KEY);
    // Signer gets headless env ({}) — item.service (.st.) resolves deterministically to secret-tool.
    const store = createKeyStore({ platform: 'linux', env: {}, dir, secretToolBin: bin, hasCommand: () => false });
    const signer = createSigner({ dir, keyStore: store, now: () => NOW });
    await expect(signer.unlock()).resolves.toEqual({});
    expect(await signer.presence()).toEqual({ present: true });
    signer.close();
  });

  it('locks a file keystore without a passphrase and unlocks, checks presence, and signs with the right passphrase without leaking secrets', async () => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-signer-file-'))), '.aigora', 'pay');
    const item = { service: serviceName('file'), account: WALLET };
    const pass = 'correct horse battery staple';
    const ledger = seed(dir, policy({ mainWallet: null, keychain: item }), { now: () => NOW });
    const writer = createKeyStore({ backend: 'file', dir, askPassphrase: async () => pass });
    await writer.add(item, TEST_KEY, { exclusive: true });
    const store = createKeyStore({ platform: 'linux', env: {}, dir });
    const signer = createSigner({ dir, keyStore: store, now: () => NOW });
    // Missing or wrong passphrase fails closed.
    await expect(signer.unlock()).rejects.toMatchObject({ code: 'wallet_locked' });
    await expect(signer.unlock({ passphrase: 'wrong horse battery staple' })).rejects.toMatchObject({ code: 'wallet_locked' });
    expect(await signer.presence()).toEqual({ present: false });
    expect(await signer.presence({ passphrase: 'wrong horse battery staple' })).toEqual({ present: false });
    // Valid passphrase unlocks, passes presence, and signs over the line-JSON protocol without echoing the passphrase.
    const input = new PassThrough(), output = new PassThrough(), rawReplies = [];
    output.on('data', chunk => rawReplies.push(String(chunk)));
    const done = runSigner(signer, input, output);
    const rowId = ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }),
      record({ human: true })).rowId;
    input.write(`${JSON.stringify({ id: 1, op: 'unlock', passphrase: pass })}\n`);
    await vi.waitFor(() => expect(rawReplies.join('').split('\n').filter(Boolean)).toHaveLength(1));
    input.write(`${JSON.stringify({ id: 2, op: 'presence', passphrase: pass })}\n`);
    await vi.waitFor(() => expect(rawReplies.join('').split('\n').filter(Boolean)).toHaveLength(2));
    input.write(`${JSON.stringify({ id: 3, op: 'sign', typedData: typed(), rowId }, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}\n`);
    await vi.waitFor(() => expect(rawReplies.join('').split('\n').filter(Boolean)).toHaveLength(3));
    input.end();
    await done;
    const joined = rawReplies.join('');
    expect(joined).not.toContain(pass);
    expect(joined).not.toContain(TEST_KEY.slice(2));
    const parsed = joined.split('\n').filter(Boolean).map(l => JSON.parse(l)).sort((a, b) => a.id - b.id);
    expect(parsed[0]).toEqual({ id: 1, ok: true });
    expect(parsed[1]).toEqual({ id: 2, ok: true, present: true });
    expect((await recoverTypedDataAddress({ ...typed(), signature: parsed[2].signature })).toLowerCase()).toBe(WALLET);
    ledger.close();
  }, 15_000);
});

describe('sign', () => {
  it('signs a real x402 TransferWithAuthorization (BigInt value) for its approved row, once', async () => {
    const x = setup();
    let captured;
    const required = challenge({ ...candidate(), payTo: PAY_TO });
    await createExactEvmPaymentPayload({ paymentRequired: required, requirement: required.accepts[0],
      signer: { address: WALLET, signTypedData: async data => { captured = data; return `0x${'0'.repeat(130)}`; } } });
    expect(typeof captured.message.value).toBe('bigint');
    const rowId = x.reserve(captured.message.nonce, 'purchase-1', String(captured.message.validBefore));
    await x.signer.unlock();
    const { signature } = await x.signer.sign({ typedData: captured, rowId });
    expect((await recoverTypedDataAddress({ ...captured, signature })).toLowerCase()).toBe(WALLET);
    expect(x.ledger.payments()[0].status).toBe('signed');
    expect(x.ledger.approvals(WALLET)).toHaveLength(1);
    await expect(x.signer.sign({ typedData: captured, rowId })).rejects.toThrow('reservation_mismatch');
  });
  it.each([
    ['another chain', { domain: { name: 'USDC', version: '2', chainId: 42220, verifyingContract: USDC } }],
    ['another asset', { domain: { name: 'USDC', version: '2', chainId: 11142220, verifyingContract: `0x${'d'.repeat(40)}` } }],
    ['another domain name', { domain: { name: 'USD Coin', version: '2', chainId: 11142220, verifyingContract: USDC } }],
    ['an extra domain field', { domain: { name: 'USDC', version: '2', chainId: 11142220, verifyingContract: USDC, salt: `0x${'1'.repeat(64)}` } }],
    ['a permit', { primaryType: 'Permit' }],
    ['an extra type', { types: { ...typed().types, Mail: [{ name: 'to', type: 'address' }] } }],
    ['a changed type', { types: { TransferWithAuthorization: typed().types.TransferWithAuthorization.slice(1) } }],
    ['another from', {}, { from: `0x${'e'.repeat(40)}` }],
    ['a bad nonce', {}, { nonce: '0x1234' }],
    ['a non-integer value', {}, { value: 'lots' }],
    ['validAfter equal to validBefore', {}, { validAfter: BigInt(Math.floor(NOW / 1000) + 120), validBefore: BigInt(Math.floor(NOW / 1000) + 120) }],
    ['validAfter greater than validBefore', {}, { validAfter: BigInt(Math.floor(NOW / 1000) + 121), validBefore: BigInt(Math.floor(NOW / 1000) + 120) }],
  ])('refuses %s before reading or touching anything', async (_, overrides, message) => {
    const x = setup(), rowId = x.reserve();
    await x.signer.unlock();
    await expect(x.signer.sign({ typedData: typed(overrides, message), rowId })).rejects.toThrow('typed_data_refused');
    expect(x.ledger.payments()[0].status).toBe('approved');
    expect(x.keyStore.read).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['to', { to: `0x${'e'.repeat(40)}` }],
    ['value', { value: 50001n }],
    ['nonce', { nonce: `0x${'8'.repeat(64)}` }],
    ['validBefore extended past reservation', { validBefore: BigInt(Math.floor(NOW / 1000) + 121) }],
  ])(
    'refuses a %s that does not match the reservation', async (_, message) => {
      const x = setup(), rowId = x.reserve();
      await x.signer.unlock();
      await expect(x.signer.sign({ typedData: typed({}, message), rowId })).rejects.toThrow('reservation_mismatch');
      expect(x.ledger.payments()[0].status).toBe('approved');
    });
  it('lets a freeze during signing win: the purchase is blocked, not signed', async () => {
    const x = setup(), rowId = x.reserve();
    await x.signer.unlock();
    x.ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
    await expect(x.signer.sign({ typedData: typed(), rowId })).rejects.toThrow('wallet_frozen');
    expect(x.ledger.payments()[0].status).toBe('approved');
  });
  it('propagates policy_changed and policy_expired across signer IPC when policy changes or expires before sign', async () => {
    let clock = NOW;
    const x = setup({ now: () => clock });
    const rowId = x.reserve();
    await x.signer.unlock();
    // Policy validity window expiry refuses sign with policy_expired.
    clock = policy().validUntilMs;
    await expect(x.signer.sign({ typedData: typed(), rowId })).rejects.toThrow('policy_expired');
    // Returning within window and changing policy refuses sign with policy_changed over runSigner IPC too.
    clock = NOW;
    x.ledger.writePolicy({
      wallet: WALLET,
      bytes: bytes(policy({ caps: { perCallAtomic: '10000', dailyAtomic: '100000', totalAtomic: '1000000' } })),
    });
    const input = new PassThrough(), output = new PassThrough(), replies = [];
    output.on('data', chunk => replies.push(...String(chunk).split('\n').filter(Boolean).map(line => JSON.parse(line))));
    const done = runSigner(x.signer, input, output);
    input.write(`${JSON.stringify({ id: 1, op: 'sign', rowId, typedData: typed({}, { value: '50000', validAfter: '0', validBefore: String(Math.floor(NOW / 1000) + 120) }) })}\n`);
    input.end();
    await done;
    expect(replies).toEqual([{ id: 1, ok: false, code: 'policy_changed', preSignRefused: true }]);
    expect(x.ledger.payments()[0].status).toBe('approved');
  });
  it('refuses to sign while locked', async () => {
    const x = setup(), rowId = x.reserve();
    await expect(x.signer.sign({ typedData: typed(), rowId })).rejects.toThrow('wallet_locked');
  });
});

describe('the line-JSON process boundary', () => {
  const lines = async (signer, requests) => {
    const input = new PassThrough(), output = new PassThrough(), replies = [];
    output.on('data', chunk => replies.push(...String(chunk).split('\n').filter(Boolean).map(line => JSON.parse(line))));
    const done = runSigner(signer, input, output);
    for (const request of requests) input.write(`${typeof request === 'string' ? request : JSON.stringify(request)}\n`);
    await vi.waitFor(() => expect(replies).toHaveLength(requests.length));
    input.end(); await done;
    return replies.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  };
  it('answers exactly unlock, presence and sign, with codes only, never key material', async () => {
    const x = setup();
    x.keyStore.read.mockRejectedValueOnce(new Error(`denied ${TEST_KEY}`));
    const replies = await lines(x.signer, [{ id: 1, op: 'unlock' }, { id: 2, op: 'export' }, 'not json', { id: 3, op: 'presence' }]);
    expect(replies).toEqual([{ id: null, ok: false, code: 'signer_error' }, { id: 1, ok: false, code: 'wallet_locked' },
      { id: 2, ok: false, code: 'op_unsupported' }, { id: 3, ok: true, present: true }]);
    expect(JSON.stringify(replies)).not.toContain(TEST_KEY.slice(2));
  });
  it('drains in-flight async signer ops sequentially before closing when stdin reaches EOF immediately', async () => {
    const x = setup();
    let releaseKey = () => {};
    x.keyStore.read.mockImplementationOnce(() => new Promise(resolve => { releaseKey = () => resolve(TEST_KEY); }));
    const closeSpy = vi.spyOn(x.signer, 'close');
    const input = new PassThrough(), output = new PassThrough(), replies = [];
    output.on('data', chunk => replies.push(...String(chunk).split('\n').filter(Boolean).map(line => JSON.parse(line))));
    const done = runSigner(x.signer, input, output);
    input.write(`${JSON.stringify({ id: 1, op: 'unlock' })}\n`);
    input.write(`${JSON.stringify({ id: 2, op: 'presence' })}\n`);
    // Close stdin immediately before the first async unlock resolves.
    input.end();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(closeSpy).not.toHaveBeenCalled();
    releaseKey();
    await done;
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(replies).toEqual([{ id: 1, ok: true }, { id: 2, ok: true, present: true }]);
  });
  it('signs through a real child process for the server-side client', async () => {
    const x = setup(), rowId = x.reserve();
    const client = signerClient([process.execPath, fileURLToPath(new URL('./helpers/signerChild.mjs', import.meta.url)), x.dir]);
    try {
      await client.unlock();
      const signature = await client.sign(typed(), rowId);
      expect((await recoverTypedDataAddress({ ...typed(), signature })).toLowerCase()).toBe(WALLET);
      await expect(client.sign(typed(), rowId)).rejects.toThrow('reservation_mismatch');
    } finally { client.close(); }
  }, 15_000);
  it('runs the shipped signer, which answers wallet_not_set_up before any keychain read when there is no wallet', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-empty-')));
    const client = signerClient([process.execPath, '--disable-sigusr1', join(pkg, 'bin', 'aigora-pay.js'), 'signer'],
      { env: { ...process.env, NODE_OPTIONS: '', HOME: home } });
    try { await expect(client.unlock()).rejects.toThrow('wallet_not_set_up'); } finally { client.close(); }
  });
  it('refuses to start the signer with an inspector flag', async () => {
    const failure = await promisify(execFile)(process.execPath, ['--disable-sigusr1', '--inspect-port=0', join(pkg, 'bin', 'aigora-pay.js'), 'signer'],
      { env: { ...process.env, NODE_OPTIONS: '' }, timeout: 10_000 }).then(() => null, error => error);
    expect(failure?.code).toBe(1);
    expect(failure.stderr).toContain('runtime_unsafe');
  });
  it('keeps the signer off the network and off MCP', () => {
    const seen = new Set(), visit = file => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, spec] of readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
        expect(spec, file).not.toMatch(/^(node:(http|https|net|dgram|tls)|@modelcontextprotocol)/);
        if (spec.startsWith('.')) visit(resolve(dirname(file), spec));
      }
    };
    visit(join(pkg, 'src', 'signer.js'));
    expect([...seen].map(file => file.split('/').pop())).not.toContain('server.js');
  });

  it('Must-Fix #3 & Tier 2: surfaces policy_invalid on corrupt policy.json, wallet_not_set_up on closed wallet, and skips approvals when recordApproval=false', async () => {
    const x1 = setup();
    await x1.signer.unlock();
    writeFileSync(join(x1.dir, 'policy.json'), '{not-valid-json', { mode: 0o600 });
    await expect(x1.signer.unlock()).rejects.toMatchObject({ code: 'policy_invalid' });
    await expect(x1.signer.sign({ typedData: typed(), rowId: 1 })).rejects.toMatchObject({ code: 'policy_invalid', preSignRefused: true });

    const x2 = setup();
    await x2.signer.unlock();
    x2.ledger.addEvent({ wallet: WALLET, kind: 'closed' });
    await expect(x2.signer.unlock()).rejects.toMatchObject({ code: 'wallet_not_set_up' });

    const x3 = setup({ human: true }), rowId = x3.reserve();
    await x3.signer.unlock();
    const { signature } = await x3.signer.sign({ typedData: typed(), rowId, recordApproval: false });
    expect((await recoverTypedDataAddress({ ...typed(), signature })).toLowerCase()).toBe(WALLET);
    expect(x3.ledger.payments()[0].status).toBe('signed');
    expect(x3.ledger.approvals(WALLET)).toEqual([]);
  });

  it('Provisional AD-418: enforces per-asset EIP-712 domain tuples and rejects cross-asset reservation mismatch', async () => {
    const USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e';
    const USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C';
    const x = setup({ policyObj: policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null }) });
    await x.signer.unlock();
    const base = typed();
    // 1. Cross-mixed domain (USDT contract claiming USDC v2) is refused with typed_data_refused.
    await expect(x.signer.sign({
      typedData: { ...base, domain: { name: 'USDC', version: '2', chainId: 42220, verifyingContract: USDT } },
      rowId: 1,
    })).rejects.toMatchObject({ code: 'typed_data_refused', preSignRefused: true });

    // 2. Valid USDT Tether USD v1 typedData against a USDC reservation is refused with reservation_mismatch.
    const usdcRow = x.ledger.reserve(
      ({ snapshot: _s, now: _n }) => ({
        result: 'ask', codes: ['standard_x402'], wallet: WALLET, fingerprint: 'f'.repeat(64),
        amount: '50000', alias: 'standard_x402',
        binding: { chainId: 42220, asset: USDC, payTo: base.message.to, payeeAssociation: 'unverified_direct_url', agentId: 'https://seller.example', service: '/run', amount: '50000' },
      }),
      { human: true, purchaseId: 'p-usdc', intentDigest: '1'.repeat(64), nonce: base.message.nonce, validBefore: base.message.validBefore, serviceDocId: 'standard_x402', inputSha256: '2'.repeat(64), termsHash: '3'.repeat(64) },
    ).rowId;
    await expect(x.signer.sign({
      typedData: { ...base, domain: { name: 'Tether USD', version: '1', chainId: 42220, verifyingContract: USDT } },
      rowId: usdcRow,
      recordApproval: false,
    })).rejects.toMatchObject({ code: 'reservation_mismatch', preSignRefused: true });

    // 3. Valid USDT Tether USD v1 typedData against a USDT reservation succeeds and recovers WALLET.
    const usdtRow = x.ledger.reserve(
      ({ snapshot: _s, now: _n }) => ({
        result: 'ask', codes: ['standard_x402'], wallet: WALLET, fingerprint: 'e'.repeat(64),
        amount: '50000', alias: 'standard_x402',
        binding: { chainId: 42220, asset: USDT, payTo: base.message.to, payeeAssociation: 'unverified_direct_url', agentId: 'https://seller.example', service: '/run', amount: '50000' },
      }),
      { human: true, purchaseId: 'p-usdt', intentDigest: '4'.repeat(64), nonce: base.message.nonce, validBefore: base.message.validBefore, serviceDocId: 'standard_x402', inputSha256: '5'.repeat(64), termsHash: '6'.repeat(64) },
    ).rowId;
    const usdtTyped = { ...base, domain: { name: 'Tether USD', version: '1', chainId: 42220, verifyingContract: USDT } };
    const { signature } = await x.signer.sign({ typedData: usdtTyped, rowId: usdtRow, recordApproval: false });
    expect((await recoverTypedDataAddress({ ...usdtTyped, signature })).toLowerCase()).toBe(WALLET);
  });
});
