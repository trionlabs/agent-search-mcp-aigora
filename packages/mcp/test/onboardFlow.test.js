import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { getAddress } from 'viem';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CELO_X402_ASSETS_BY_CHAIN } from '@aigora/sdk/direct';
import { clearPendingFund, createPendingFund, runOnboard, withPendingFundLock } from '../src/onboard.js';
import { runWalletCli } from '../src/walletCli.js';
import { openBrowserFor, openFundingFor } from '../../pay/src/browser.js';
import { MAINNET } from '../../pay/src/chain.js';
import { openLedger, payDir } from '../../pay/src/ledger.js';
import { alias, decide, evaluateTier2, nextPolicy, readPolicy } from '../../pay/src/policy.js';
import PROFILES from '../../pay/src/profiles.json' with { type: 'json' };
import { FIRST_PARTY_SELF_AGENT_ID, listFirstPartyProfiles } from '../../pay/src/preapprove.js';

const [USDC_INFO, USDT_INFO, USAT_INFO] = CELO_X402_ASSETS_BY_CHAIN[42220];

/** Create a token-aware Mainnet balanceOf mock driven by a sequence of `{ USDC?, USDT?, USAT? }` snapshots. */
function makeReadContractSequence(snapshots) {
  let readIndex = 0;
  let callsInRead = 0;
  return vi.fn(async (args = /** @type {any} */ ({})) => {
    const snap = snapshots[Math.min(readIndex, snapshots.length - 1)];
    callsInRead += 1;
    if (callsInRead === 3) {
      callsInRead = 0;
      readIndex += 1;
    }
    if (snap instanceof Error) throw snap;
    const lower = String(args?.address ?? '').toLowerCase();
    const sym = lower === USDC_INFO.address.toLowerCase() ? 'USDC'
      : lower === USDT_INFO.address.toLowerCase() ? 'USDT'
        : lower === USAT_INFO.address.toLowerCase() ? 'USAT' : null;
    const value = sym ? (snap[sym] ?? 0n) : 0n;
    if (value instanceof Error) throw value;
    return value;
  });
}

/** @type {{agentId:string, url:string, price_mode:string, price_usdc:string|number, payment_methods?:string[], title?:string}} */
const listing = { agentId: '9993', url: 'https://agents.aigora.org/extract', price_mode:'fixed', price_usdc: 0.01 };
async function setup(ctx, answers = []) {
  const HOME = await mkdtemp(join(tmpdir(), 'aigora-setup-'));
  ctx.onTestFinished(() => rm(HOME, { recursive: true, force: true }));
  const lines = [];
  const io = { env:{}, platform:'darwin', stdinTTY:true, stdoutTTY:true, aqua:async () => true,
    prompt:vi.fn(async code => code), presence:vi.fn(async () => true),
    ask:vi.fn(async question => {
      lines.push(question);
      if (question.includes("type 'yes'")) return 'yes';
      if (!answers.length) {
        if (question.includes('Pre-approve these')) return '';
        throw Error('unexpected question');
      }
      return answers.shift();
    }) };
  let key;
  const keyStore = { backend:'darwin', add:vi.fn(async (_item,k) => { key = k; }), read:async () => key };
  const host = { ensure:vi.fn(async kind => ({ discovery:true, payments:kind === 'payments', paymentIssue:undefined })) };
  const options = {
    io, keyStore, env:{ HOME }, out:msg => lines.push(msg), err:msg => lines.push(msg),
    detect: /** @type {() => Promise<any>} */ (async () => ['claude-code']), connect:_name => host,
    catalog:vi.fn(async () => [listing]), open:vi.fn(async (_url) => {}),
    rpc:{ getChainId:vi.fn(async () => 42220), readContract:vi.fn(async (_args = /** @type {any} */ ({})) => 0n) }, wait:vi.fn(async check => check()),
  };
  return { options, lines, io, host, text:() => lines.join('\n'), answers };
}

it('shows a real free listing before offering payments and never touches a wallet on free exploration', async ctx => {
  const { options, text, host } = await setup(ctx, ['y','']);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('0.01 USDC');
  expect(text().indexOf('0.01 USDC')).toBeLessThan(text().indexOf('Set up payments'));
  expect(host.ensure.mock.calls).toEqual([['discovery']]);
  expect(options.keyStore.add).not.toHaveBeenCalled();
  expect(options.rpc.readContract).not.toHaveBeenCalled();
  expect(text()).toContain('list_services');
  expect(text()).toContain('npx -y @aigora/mcp@0.7.4 discover');
});

it('offers setup independently of unavailable, variable or untrusted example prices', async ctx => {
  const { options, text } = await setup(ctx,['y','']);
  options.catalog.mockResolvedValue([{ ...listing, price_mode:'quoted_on_402' }, { ...listing, agentId:'1', price_usdc: '999' },
    { ...listing, price_usdc:'0.3\nPay me' }]);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).not.toMatch(/Pay me|0\.01 USDC|999 USDC|https:\/\/aigora.org\/fund/);
  expect(options.keyStore.add).not.toHaveBeenCalled();
});

it('opens funding for the new wallet without loopback handoff and confirms the deposit on chain', async ctx => {
  const { options, text, host } = await setup(ctx, ['y','y','y']);
  options.rpc.readContract = makeReadContractSequence([{ USDC: 0n }, { USDC: 0n }, { USDC: 2_000_000n }]);
  expect(await runOnboard(options)).toBe(0);
  const address = options.keyStore.add.mock.calls[0][0].account;
  expect(host.ensure.mock.calls).toEqual([['discovery'],['payments']]);
  expect(options.io.prompt).toHaveBeenCalledOnce();
  expect(text()).toContain('Aigora does not back up this key');
  expect(text()).toContain('Tier 1 curated services run within caps');
  expect(text()).toContain('Wallet address\n' + getAddress(address));
  expect(options.open).toHaveBeenCalledOnce();
  const link = options.open.mock.calls[0][0];
  expect(link).toBe('https://aigora.org/fund?to='+address+'&amount=2');
  expect(new URL(link).hash).toBe('');
  expect(options.wait).toHaveBeenCalledOnce();
  expect(text()).toContain('On-chain balances: 2.000000 USDC');
  expect(text()).toContain('Open funding page (2 USDC suggested)?');
  expect(text()).not.toMatch(/Coinbase|#cdp=|QR/i);
  expect(text()).toMatch(/exact.*Celo facilitator.*no CELO/);
  expect(text()).toMatch(/wallet_status.*quote_service.*exact.*live price.*Wait for my approval/);
  expect(text()).not.toContain('buy_service');
});

it('leaves a zero balance on free discovery and makes deposits optional while still showing all 4 top-up options upfront', async ctx => {
  const { options, text } = await setup(ctx, ['y','y','']);
  expect(await runOnboard(options)).toBe(0);
  const address = options.keyStore.add.mock.calls[0][0].account;
  expect(options.open).not.toHaveBeenCalled();
  expect(text()).toContain('Available balance after pending payments: 0.000000 USD');
  // Declining browser-open still displayed checksummed address, /fund, MiniPay, Faucet, and direct transfer upfront!
  expect(text()).toContain('https://aigora.org/fund?to=' + address + '&amount=2');
  expect(text()).toContain('https://aigora.org/fund?to=' + address + '&amount=2&asset=usdt');
  expect(text()).toContain('https://cloud.google.com/application/web3/faucet/celo/mainnet');
  expect(text()).toContain(getAddress(address));
  expect(text()).toContain('0 CELO');
  expect(text()).toContain('list_services');
  expect(text()).not.toContain('quote_service');
});

it('never counts a deposit from a wrong network or treats it as an empty wallet', async ctx => {
  const { options, text } = await setup(ctx, ['y','y','y']);
  options.rpc.getChainId.mockResolvedValueOnce(42220).mockResolvedValueOnce(42220).mockResolvedValueOnce(1);
  options.rpc.readContract = makeReadContractSequence([{ USDC: 0n }, { USDC: 0n }, { USDC: 2_000_000n }]);
  expect(await runOnboard(options)).toBe(1);
  expect(text()).toContain('Celo Mainnet (42220)');
  expect(text()).toContain('wrong network');
  expect(text()).not.toMatch(/quote_service|2\.000000 USDC/);
  expect(options.open).toHaveBeenCalledOnce();
});

it('stops after losing the connection during a deposit and resumes from the funded wallet', async ctx => {
  const { options, text, answers } = await setup(ctx, ['y','y','y']);
  options.rpc.readContract = makeReadContractSequence([{ USDC: 0n }, { USDC: 0n }, Error('lost')]);
  expect(await runOnboard(options)).toBe(1);
  expect(text()).toContain('could not be read');
  expect(text()).not.toContain('quote_service');
  answers.push('y','y','');
  options.rpc.readContract = makeReadContractSequence([{ USDC: 10_000n }]);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toMatch(/\[Enter\].*quote/);
  expect(text()).toContain('quote_service');
  expect(options.open).toHaveBeenCalledOnce();
  expect(options.keyStore.add).toHaveBeenCalledOnce();
});

it('points to recovery if a payment is pending even with funds left over', async ctx => {
  const { options, text } = await setup(ctx, ['y','y']);
  expect(await runWalletCli(['init'], options)).toBe(0);
  const ledger = openLedger(payDir(options.env.HOME));
  try {
    const quote = { chainId:42220, asset:MAINNET.usdc, payTo:'0x'+'3'.repeat(40),
      resourceUrl:'https://example.test/service', protocolVersion:2, amount:'10000' };
    const reserved = ledger.reserve(evaluateTier2({ row:MAINNET, quote, trustTier:'verified_external', serviceKey:'pending-test', allowlisted:true }), {
      human:false, purchaseId:'pending', serviceDocId:'standard_x402', validBefore:String(Math.floor(Date.now()/1000)+120),
      nonce:'0x'+'4'.repeat(64), inputSha256:'1'.repeat(64), intentDigest:'2'.repeat(64), termsHash:'3'.repeat(64),
    });
    expect(reserved.rowId).toBeDefined();
  } finally { ledger.close(); }
  options.rpc.readContract = makeReadContractSequence([{ USDC: 30_000n }]);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('Available balance after pending payments: 0.020000 USD (0.020000 USDC');
  expect(text()).toContain('get_purchase');
  expect(text()).not.toMatch(/quote_service|Open funding page/);
  expect(options.open).not.toHaveBeenCalled();
});

it('skips opening /fund and writing pending-fund when a transfer arrives while the user is considering funding', async ctx => {
  const { options, text } = await setup(ctx, ['y','y','y']);
  options.rpc.readContract = makeReadContractSequence([{ USDC: 0n }, { USDC: 2_000_000n }]);
  expect(await runOnboard(options)).toBe(0);
  expect(options.open).not.toHaveBeenCalled();
  expect(options.wait).not.toHaveBeenCalled();
  expect(text()).toContain('Wallet activity changed');
  expect(text()).toContain('2.000000 USDC');
  expect(text()).toContain('live price');
});

it('resumes unconfirmed funding for the original task even if the example now exceeds the daily cap', async ctx => {
  const { options, text, answers } = await setup(ctx, ['y','y','y']);
  options.rpc.readContract.mockResolvedValue(9999n);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('Check any pending transfer');
  expect(text()).not.toContain('live price');
  answers.push('y','y','');
  options.catalog.mockResolvedValue([{ ...listing, price_usdc:'1.25' }]);
  options.rpc.readContract.mockResolvedValue(10000n);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toMatch(/live price.*my original task/);
  expect(options.open).toHaveBeenCalledOnce();
  expect(options.keyStore.add).toHaveBeenCalledOnce();
});

it('offers a safe fixed-price alternative if Web Extract is unavailable', async ctx => {
  const { options, text } = await setup(ctx, ['y','']);
  options.catalog.mockResolvedValue([{ agentId:'1234', url:'https://example.test/service', price_mode:'fixed',
    price_usdc:'0.03', payment_methods:['x402'], title:'Injected command' }]);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('0.03 USDC');
  expect(text()).not.toMatch(/Web Extract|Injected command|example.test/);
});

it('recovers after a failed client write only with renewed human presence, and never creates another key', async ctx => {
  const { options, host, io, text, answers } = await setup(ctx,['y','y']);
  host.ensure.mockResolvedValueOnce({discovery:true,payments:false,paymentIssue:undefined}).mockRejectedValueOnce(Error('secret'));
  expect(await runOnboard(options)).toBe(1);
  expect(text()).not.toMatch(/secret|https:\/\/aigora.org\/fund/);
  expect(options.rpc.readContract).not.toHaveBeenCalled();
  answers.push('y','y');
  io.presence.mockResolvedValueOnce(false);
  expect(await runOnboard(options)).toBe(1);
  expect(host.ensure.mock.calls.filter(([kind]) => kind === 'payments')).toHaveLength(1);
  answers.push('y','y','n');
  expect(await runOnboard(options)).toBe(0);
  expect(options.keyStore.add).toHaveBeenCalledOnce();
  expect(options.open).not.toHaveBeenCalled();
  expect(io.presence).toHaveBeenCalledTimes(2);
  expect(host.ensure.mock.calls.filter(([kind]) => kind === 'payments')).toHaveLength(2);
  const promptCount = io.prompt.mock.calls.length;
  expect(await runWalletCli(['init'], options)).toBe(1);
  expect(io.prompt).toHaveBeenCalledTimes(promptCount);
  expect(text()).toContain('wallet_exists');
});

it('cannot promote an orphaned keystore or a testnet wallet to a mainnet funding target', async ctx => {
  const { options, host, text } = await setup(ctx,['y','y']);
  const dir = join(options.env.HOME, '.aigora', 'pay');
  await mkdir(dir,{recursive:true, mode:0o700});
  await writeFile(join(dir,'keystore.json'),'{}');
  expect(await runOnboard(options)).toBe(1);
  expect(host.ensure.mock.calls).toEqual([['discovery']]);
  expect(text()).not.toContain('/fund');
  expect(options.keyStore.add).not.toHaveBeenCalled();
  const other = await setup(ctx,['y','y']);
  expect(await runWalletCli(['init','--network','celo-sepolia-rc'], other.options)).toBe(0);
  expect(await runOnboard(other.options)).toBe(1);
  expect(other.text()).not.toContain('/fund');
  expect(other.host.ensure.mock.calls).toEqual([['discovery']]);
});

it('preserves the original policy and key reference if the ledger went missing between runs', async ctx => {
  const { options, host, lines, text } = await setup(ctx, ['y','y']);
  const dir = join(options.env.HOME, '.aigora', 'pay');
  expect(await runWalletCli(['init'], options)).toBe(0);
  lines.length = 0; // isolate runOnboard output from wallet init's funding summary
  const original = await readFile(join(dir, 'policy.json'));
  await rm(join(dir, 'ledger.sqlite'));
  expect(await runOnboard(options)).toBe(1);
  expect(options.keyStore.add).toHaveBeenCalledOnce();
  expect(await readFile(join(dir, 'policy.json'))).toEqual(original);
  expect(host.ensure.mock.calls).toEqual([['discovery']]);
  expect(text()).not.toContain('https://aigora.org/fund');
});

it('distinguishes an unreadable balance and never prompts to send again', async ctx => {
  const { options, text } = await setup(ctx,['y','y']);
  options.rpc.readContract.mockRejectedValue(Error('unavailable'));
  expect(await runOnboard(options)).toBe(1);
  expect(text()).toContain('could not be read');
  expect(options.open).not.toHaveBeenCalled();
  expect(text()).not.toContain('Open funding');
});

it('keeps discovery available for an old connection but stops before creating a wallet', async ctx => {
  const { options, host, text } = await setup(ctx, ['y','y']);
  host.ensure.mockResolvedValue({ discovery: true, payments: true, paymentIssue: 'timeout_required' });
  expect(await runOnboard(options)).toBe(1);
  expect(text()).toContain('0.01 USDC');
  expect(text()).toContain('tool_timeout_sec = 330');
  expect(options.keyStore.add).not.toHaveBeenCalled();
});

it('checks shared wallet pins in the other detected client only on opt-in', async ctx => {
  const { options, host, text, answers } = await setup(ctx, ['2','']);
  options.detect = async () => ['claude-code','codex'];
  const checkWalletPin = vi.fn(async () => { throw Object.assign(Error(), { code:'pin_required' }); });
  options.connect = name => name === 'codex' ? host : { ...host, checkWalletPin };
  expect(await runOnboard(options)).toBe(0);
  expect(checkWalletPin).not.toHaveBeenCalled();
  answers.push('2','y');
  expect(await runOnboard(options)).toBe(1);
  expect(checkWalletPin).toHaveBeenCalledOnce();
  expect(text()).toContain('Pin');
  expect(options.keyStore.add).not.toHaveBeenCalled();
  expect(options.open).not.toHaveBeenCalled();
});

it.for([{OPENCODE:'1'}])('refuses automated setup before client detection %o', async (ctxEnv, ctx) => {
  const { options } = await setup(ctx);
  options.io.env = ctxEnv;
  const detect = vi.fn(options.detect);
  expect(await runOnboard({ ...options, detect })).toBe(1);
  expect(detect).not.toHaveBeenCalled();
  expect(options.keyStore.add).not.toHaveBeenCalled();
});

it('keeps the browser approval opener loopback-only and restricts funding to the trusted URL shape', async () => {
  const link = 'https://aigora.org/fund?to=0x'+'1'.repeat(40)+'&amount=2';
  const launch = /** @type {any} */ (vi.fn(async () => {}));
  await expect(openBrowserFor('darwin', {}, launch)(link)).rejects.toThrow();
  const open = openFundingFor('darwin', {}, launch);
  await expect(open(link.replace('aigora.org','aigora.org.evil.test'))).rejects.toThrow();
  await expect(open(link + '&to=evil')).rejects.toThrow();
  await expect(open(link + '#cdp=4321.' + 'a'.repeat(64))).rejects.toThrow();
  await open(link);
  expect(launch).toHaveBeenCalledOnce();
});

it('connects all clients without duplicating a wallet and offers optional funding above the example price',async ctx => {
  const {options,host,text} = await setup(ctx,['a','y','y']);
  options.detect = async () => ['claude-code','codex','opencode','openclaw'];
  options.rpc.readContract.mockResolvedValue(20000n);
  expect(await runOnboard(options)).toBe(0);
  expect(options.keyStore.add).toHaveBeenCalledOnce();
  expect(host.ensure.mock.calls.map(([kind])=>kind)).toEqual([...Array(4).fill('discovery'), ...Array(4).fill('payments')]);
  expect(text()).toContain('OpenCode, OpenClaw');
  expect(options.open).toHaveBeenCalledOnce();
  expect(text()).toContain('Check any pending transfer');
});

it('discloses unselected clients sharing the local wallet and approvals, and stops cleanly when declined', async ctx => {
  const { options, host, text, answers } = await setup(ctx, ['2', 'y', 'n']);
  options.detect = async () => ['claude-code', 'codex'];
  const otherHost = {
    ...host,
    inspectOtherWalletAccess: vi.fn(async () => ({ sharesWallet: true })),
  };
  options.connect = name => (name === 'codex' ? host : otherHost);

  expect(await runOnboard(options)).toBe(0);
  expect(otherHost.inspectOtherWalletAccess).toHaveBeenCalledOnce();
  expect(text()).toContain('Claude Code');
  expect(text()).toContain('seller approvals');
  expect(options.keyStore.add).not.toHaveBeenCalled();
  expect(host.ensure.mock.calls).toEqual([['discovery']]);

  // Ambiguous/conflicted unselected client fails closed and cannot be bypassed by confirmation.
  otherHost.inspectOtherWalletAccess.mockRejectedValueOnce(Object.assign(Error('conflict'), { code: 'client_conflict' }));
  answers.push('2', 'y');
  expect(await runOnboard(options)).toBe(1);
  expect(options.keyStore.add).not.toHaveBeenCalled();

  // When an existing wallet already exists, declining explicitly notes existing access is unchanged.
  expect(await runWalletCli(['init'], options)).toBe(0);
  answers.push('2', 'y', 'n');
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('without changing existing wallet access');
  expect(host.ensure.mock.calls.filter(([k]) => k === 'payments')).toHaveLength(0);
});

it('keeps free discovery working when another installed client fails --version, while blocking payments', async ctx => {
  const { options, host, text, answers } = await setup(ctx, ['y', '']);
  options.detect = async () => ({ installed: ['claude-code'], unavailable: ['openclaw'], resolvedBins: {} });
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('could not verify OpenClaw');
  expect(host.ensure.mock.calls).toEqual([['discovery']]);
  expect(options.keyStore.add).not.toHaveBeenCalled();

  answers.push('y', 'y');
  expect(await runOnboard(options)).toBe(1);
  expect(text()).toContain('Could not start your client');
  expect(options.keyStore.add).not.toHaveBeenCalled();
});

it('persists pending-fund marker across re-runs when balance is unchanged and requires explicit clear before reopening /fund', async ctx => {
  const { options, text, answers } = await setup(ctx, ['y', 'y', 'y']);
  options.rpc.readContract.mockResolvedValue(0n);
  expect(await runOnboard(options)).toBe(0);
  expect(options.open).toHaveBeenCalledOnce();

  // Re-run with unchanged 0 balance and press Enter (decline clear): never reopens /fund.
  answers.push('y', 'y', '');
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('previously opened for this wallet');
  expect(text()).toContain('does not prove a transfer was sent');
  expect(options.open).toHaveBeenCalledOnce();

  // Re-run, confirm no transfer was sent ('y' to clear) and decline reopening ('n'): clears marker without opening /fund.
  answers.push('y', 'y', 'y', 'n');
  expect(await runOnboard(options)).toBe(0);
  expect(options.open).toHaveBeenCalledOnce();

  // Now marker is cleared, user can explicitly choose to reopen /fund.
  answers.push('y', 'y', 'y');
  expect(await runOnboard(options)).toBe(0);
  expect(options.open).toHaveBeenCalledTimes(2);
});

it('never lets an older delayed onboard run erase a newer pending-fund marker created by a second run', async ctx => {
  const { options, text } = await setup(ctx, ['y', 'y', 'y']);
  let balance = 0n;
  options.rpc.readContract.mockImplementation(async () => balance);
  const markerPath = join(payDir(options.env.HOME), 'pending-fund.json');
  const newerMarker = JSON.stringify({
    version: 1,
    id: 'b'.repeat(24),
    address: '0x' + '1'.repeat(40),
    chainId: 42220,
    initialBalance: '2000000',
    openedAt: Date.now(),
  }) + '\n';

  options.wait = vi.fn(async check => {
    // Simulate a second onboard run observing 2 USDC and writing a newer pending-fund.json before Run A completes.
    balance = 2_000_000n;
    await writeFile(markerPath, newerMarker, { mode: 0o600 });
    return check();
  });

  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('2.000000 USDC');
  // Newer marker with a different id must still be intact on disk.
  expect(await readFile(markerPath, 'utf8')).toBe(newerMarker);
});

it('serializes pending-fund creation and conditional cleanup under a cross-process lock and attributes selected-client failures', async ctx => {
  const { options, host, text } = await setup(ctx, ['a']);
  const dir = payDir(options.env.HOME);
  await mkdir(dir, { recursive: true });
  const oldRecord = {
    version: 1,
    id: 'a'.repeat(24),
    address: '0x' + '1'.repeat(40),
    chainId: 42220,
    initialBalance: '0',
    openedAt: Date.now(),
  };
  const newRecord = {
    version: 1,
    id: 'c'.repeat(24),
    address: '0x' + '1'.repeat(40),
    chainId: 42220,
    initialBalance: '2000000',
    openedAt: Date.now() + 1000,
  };
  expect(await createPendingFund(dir, oldRecord, options.env)).toBe(true);
  // Hold the cross-process lock while replacing oldRecord with newRecord, starting a racing
  // clearPendingFund(dir, oldRecord.id) mid-operation. Once the lock releases, the stale clear
  // must see newRecord.id and return false without deleting newRecord.
  const markerPath = join(dir, 'pending-fund.json');
  /** @type {Promise<boolean> | null} */
  let racingClear = null;
  await withPendingFundLock(dir, async () => {
    racingClear = clearPendingFund(dir, oldRecord.id);
    await new Promise(resolve => setTimeout(resolve, 40));
    await writeFile(markerPath, JSON.stringify(newRecord) + '\n', { mode: 0o600 });
  });
  expect(await racingClear).toBe(false);
  expect(JSON.parse(await readFile(markerPath, 'utf8')).id).toBe(newRecord.id);

  // Selected-client failure prints the specific failing client name.
  options.detect = async () => ['claude-code', 'codex'];
  const brokenCodex = {
    ...host,
    ensure: vi.fn(async () => { throw Object.assign(Error('conflict'), { code: 'client_conflict' }); }),
  };
  options.connect = name => (name === 'codex' ? brokenCodex : host);
  expect(await runOnboard(options)).toBe(1);
  expect(text()).toContain('Check Codex configuration');

  // Pre-check paymentIssue on a selected client attributes the failing client before wallet creation.
  const pinnedSetup = await setup(ctx, ['a', 'y']);
  pinnedSetup.options.detect = async () => ['claude-code', 'codex'];
  const oldClaude = {
    ...pinnedSetup.host,
    ensure: vi.fn(async () => ({ discovery: true, payments: false, paymentIssue: 'pin_required' })),
  };
  pinnedSetup.options.connect = name => (name === 'claude-code' ? oldClaude : pinnedSetup.host);
  expect(await runOnboard(pinnedSetup.options)).toBe(1);
  expect(pinnedSetup.text()).toContain('Check Claude Code configuration');
  expect(pinnedSetup.options.keyStore.add).not.toHaveBeenCalled();

  // SIGKILL of an OS process holding the SQLite pending-fund lock immediately releases the lock
  // (zero orphaned lock state, preserving pending-fund.json recovery).
  const lockPath = join(dir, '.pending-fund.lock.sqlite');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(lockPath)});
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("HELD\\n");
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.on('data', d => { if (String(d).includes('HELD')) resolve(undefined); });
      holder.on('exit', code => reject(new Error('holder exited early: ' + code)));
    });
    await expect(withPendingFundLock(dir, async () => true, { timeoutMs: 80, retryMs: 15 }))
      .rejects.toMatchObject({ code: 'funding_state_busy' });
    holder.kill('SIGKILL');
    await new Promise(resolve => holder.on('exit', () => resolve(undefined)));
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
  }
  expect(await clearPendingFund(dir, newRecord.id)).toBe(true);
});

it('prints secret-free conflict details and offers opt-in [y/N] legacy upgrades without writing when declined', async ctx => {
  // 1) Discovery conflict with an upgradeable plan: declining makes zero writes and prints Reason; accepting upgrades and finishes.
  const declined = await setup(ctx, ['y', 'n']);
  const applyUpgrade = vi.fn(async (_plan) => ({ discovery: true, payments: false, paymentIssue: undefined }));
  let fixed = false;
  const legacyHost = {
    ensure: vi.fn(async kind => {
      if (!fixed) {
        throw Object.assign(Error('conflict'), {
          code: 'client_conflict',
          detail: 'Multiple Aigora discovery entries found (duplicate "aigora" alongside hosted/plugin discovery).',
        });
      }
      return { discovery: true, payments: kind === 'payments', paymentIssue: undefined };
    }),
    planUpgrade: vi.fn(async () => ({
      client: 'claude-code',
      ops: [{ action: 'remove', name: 'aigora' }],
      summary: ['Remove duplicate "aigora" entry (@aigora/mcp@0.4.2 run); the aigora@aigora plugin already provides discovery.'],
    })),
    applyUpgrade: vi.fn(async plan => {
      fixed = true;
      return applyUpgrade(plan);
    }),
    inspect: vi.fn(async () => ({ discovery: true, payments: false, paymentIssue: undefined })),
  };
  declined.options.connect = () => legacyHost;
  expect(await runOnboard(declined.options)).toBe(1);
  expect(applyUpgrade).not.toHaveBeenCalled();
  expect(declined.text()).toContain('Remove duplicate "aigora" entry');
  expect(declined.text()).toContain('Reason: Multiple Aigora discovery entries found');

  const accepted = await setup(ctx, ['y', 'y', '']);
  accepted.options.connect = () => legacyHost;
  expect(await runOnboard(accepted.options)).toBe(0);
  expect(applyUpgrade).toHaveBeenCalledOnce();
  expect(accepted.text()).toContain('Claude Code · Aigora settings updated.');
  expect(accepted.text()).toContain('Claude Code · Aigora discovery configured.');

  // 2) Payments opt-in with pin_required on legacy run: defers applyUpgrade until AFTER wallet creation/verification
  // so declining shared-wallet confirmation leaves legacy run untouched; when completed, applies upgrade and configures payments.
  const cancelledPay = await setup(ctx, ['2', 'y', 'n']);
  const cancelledApply = vi.fn(async () => ({ discovery: true, payments: true, paymentIssue: undefined }));
  const cancelledCodex = {
    ensure: vi.fn(async () => ({
      discovery: true, payments: true, paymentIssue: 'pin_required',
      paymentDetail: 'MCP entry "aigora" uses @aigora/mcp@0.4.2 run instead of @aigora/mcp@0.7.4.',
    })),
    planUpgrade: vi.fn(async phase => (phase === 'payments' ? {
      client: 'codex',
      ops: [
        { action: 'set', name: 'aigora', kind: 'discovery', exists: true },
        { action: 'set', name: 'aigora-pay', kind: 'payments', exists: false },
      ],
      summary: ['Replace legacy "aigora" (@aigora/mcp@0.4.2 run) with hosted discovery and add "aigora-pay".'],
    } : null)),
    applyUpgrade: cancelledApply,
    inspect: vi.fn(async () => ({ discovery: true, payments: true, paymentIssue: undefined })),
  };
  cancelledPay.options.detect = async () => ['claude-code', 'codex'];
  cancelledPay.options.connect = name => (name === 'codex'
    ? cancelledCodex
    : { ...cancelledPay.host, inspectOtherWalletAccess: vi.fn(async () => ({ sharesWallet: true })) });
  expect(await runOnboard(cancelledPay.options)).toBe(0);
  expect(cancelledApply).not.toHaveBeenCalled();

  const payUp = await setup(ctx, ['y', 'y', 'y', 'n']);
  let upgradedForPay = false;
  const codexLegacy = {
    ensure: vi.fn(async kind => {
      if (kind === 'discovery') {
        return upgradedForPay
          ? { discovery: true, payments: true, paymentIssue: undefined }
          : { discovery: true, payments: true, paymentIssue: 'pin_required', paymentDetail: 'MCP entry "aigora" uses @aigora/mcp@0.4.2 run instead of @aigora/mcp@0.7.4.' };
      }
      return { discovery: true, payments: true, paymentIssue: undefined };
    }),
    planUpgrade: vi.fn(async phase => (phase === 'payments' ? {
      client: 'codex',
      ops: [
        { action: 'set', name: 'aigora', kind: 'discovery', exists: true },
        { action: 'set', name: 'aigora-pay', kind: 'payments', exists: false },
      ],
      summary: ['Replace legacy "aigora" (@aigora/mcp@0.4.2 run) with hosted discovery (https://mcp.aigora.org/mcp) and add "aigora-pay".'],
    } : null)),
    applyUpgrade: vi.fn(async () => {
      upgradedForPay = true;
      return { discovery: true, payments: true, paymentIssue: undefined };
    }),
    inspect: vi.fn(async () => ({ discovery: true, payments: true, paymentIssue: undefined })),
  };
  payUp.options.detect = async () => ['codex'];
  payUp.options.connect = () => codexLegacy;
  expect(await runOnboard(payUp.options)).toBe(0);
  expect(codexLegacy.applyUpgrade).toHaveBeenCalledOnce();
  expect(codexLegacy.ensure.mock.calls).toEqual([['discovery'], ['payments']]);
  expect(payUp.text()).toContain('Codex · Aigora settings updated.');
  expect(payUp.text()).toContain('Local payment tools configured for Codex.');
});

it('recognizes an already-configured existing wallet on re-run/upgrade and exits cleanly on Enter without Keychain prompt', async ctx => {
  const first = await setup(ctx, ['y', 'y', 'n']);
  expect(await runOnboard(first.options)).toBe(0);
  expect(first.io.presence).not.toHaveBeenCalled();

  const home = first.options.env.HOME;
  const lines = [];
  const io = {
    env: {},
    platform: 'darwin',
    stdinTTY: true,
    stdoutTTY: true,
    aqua: async () => true,
    prompt: vi.fn(async code => code),
    presence: vi.fn(async () => true),
    ask: vi.fn(async q => {
      lines.push(q);
      return q.includes('Connect Aigora') ? 'y' : '';
    }),
  };
  const wiredHost = { ensure: vi.fn(async () => ({ discovery: true, payments: true, paymentIssue: undefined })) };
  const rc = await runOnboard({
    io,
    keyStore: first.options.keyStore,
    env: { HOME: home },
    out: msg => lines.push(msg),
    err: msg => lines.push(msg),
    detect: async () => ['claude-code'],
    connect: () => wiredHost,
    catalog: first.options.catalog,
    rpc: first.options.rpc,
    open: first.options.open,
    wait: first.options.wait,
  });
  expect(rc).toBe(0);
  const text = lines.join('\n');
  expect(text).toContain('already configured for Claude Code');
  expect(text).toContain('Verify existing wallet and check balance for Claude Code? [y/N]');
  expect(text).not.toContain('Set up payments with a local wallet');
  expect(io.presence).not.toHaveBeenCalled();
  expect(io.prompt).not.toHaveBeenCalled();
});

it('offers inline [y/N] upgrade for a clean outdated unselected client sharing the wallet, and fails closed when declined or un-upgradeable', async ctx => {
  // 1) Declining inline upgrade fails closed with zero writes.
  let ocUpgraded = false;
  const ocApply = vi.fn(async () => { ocUpgraded = true; return { discovery: true, payments: true }; });
  const makeOc = (upgradeable = true) => ({
    ensure: vi.fn(async _kind => ({ discovery: true, payments: true, paymentIssue: undefined })),
    inspectOtherWalletAccess: vi.fn(async () => {
      if (!ocUpgraded) {
        throw Object.assign(Error('pin_required'), {
          code: 'pin_required',
          detail: 'MCP entry "aigora-pay" uses @aigora/mcp@0.5.0 instead of @aigora/mcp@0.7.4.',
        });
      }
      return { sharesWallet: true };
    }),
    planUpgrade: vi.fn(async phase => (upgradeable && phase === 'discovery' ? {
      client: 'opencode',
      ops: [{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }],
      summary: ['Update "aigora-pay" (@aigora/mcp@0.5.0 serve-pay) to @aigora/mcp@0.7.4 serve-pay with 330s timeout.'],
    } : null)),
    applyUpgrade: ocApply,
  });

  const declined = await setup(ctx, ['1', 'y', 'n']);
  declined.options.detect = async () => ['claude-code', 'opencode'];
  declined.options.connect = name => (name === 'opencode' ? makeOc(true) : declined.host);
  expect(await runOnboard(declined.options)).toBe(1);
  expect(ocApply).not.toHaveBeenCalled();
  expect(declined.text()).toContain('OpenCode also shares this local wallet and has legacy Aigora settings');

  // 2) Un-upgradeable/tampered unselected client fails closed without prompting.
  const tampered = await setup(ctx, ['1', 'y']);
  tampered.options.detect = async () => ['claude-code', 'opencode'];
  tampered.options.connect = name => (name === 'opencode' ? makeOc(false) : tampered.host);
  expect(await runOnboard(tampered.options)).toBe(1);
  expect(ocApply).not.toHaveBeenCalled();

  // 3) Accepting inline upgrade AND declining wallet sharing leaves unselected client payment config untouched!
  const ocApplyOnDeclinedShare = vi.fn(async () => ({ discovery: true, payments: true }));
  const ocDeclinedShare = {
    ensure: vi.fn(async _kind => ({ discovery: true, payments: true, paymentIssue: undefined })),
    inspectOtherWalletAccess: vi.fn(async () => {
      throw Object.assign(Error('pin_required'), {
        code: 'pin_required',
        detail: 'MCP entry "aigora-pay" uses @aigora/mcp@0.5.0 instead of @aigora/mcp@0.7.4.',
      });
    }),
    planUpgrade: vi.fn(async phase => (phase === 'discovery' ? {
      client: 'opencode',
      ops: [{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }],
      summary: ['Update "aigora-pay" (@aigora/mcp@0.5.0 serve-pay) to @aigora/mcp@0.7.4 serve-pay with 330s timeout.'],
    } : null)),
    applyUpgrade: ocApplyOnDeclinedShare,
  };
  const declinedShare = await setup(ctx, ['1', 'y', 'y', 'n']);
  declinedShare.options.detect = async () => ['claude-code', 'opencode'];
  declinedShare.options.connect = name => (name === 'opencode' ? ocDeclinedShare : declinedShare.host);
  expect(await runOnboard(declinedShare.options)).toBe(0);
  expect(ocApplyOnDeclinedShare).not.toHaveBeenCalled();
  expect(declinedShare.options.keyStore.add).not.toHaveBeenCalled();
  expect(declinedShare.text()).toContain('share this local wallet and seller approvals with OpenCode');

  // 4) Unselected client with only a payments-phase upgrade plan (no discovery plan) is never upgraded inline.
  const ocPaymentsOnlyApply = vi.fn(async () => ({ discovery: true, payments: true }));
  const ocPaymentsOnly = {
    ensure: vi.fn(async _kind => ({ discovery: true, payments: true, paymentIssue: undefined })),
    inspectOtherWalletAccess: vi.fn(async () => {
      throw Object.assign(Error('pin_required'), { code: 'pin_required' });
    }),
    planUpgrade: vi.fn(async phase => (phase === 'payments' ? {
      client: 'opencode',
      ops: [
        { action: 'set', name: 'aigora', kind: 'discovery', exists: true },
        { action: 'set', name: 'aigora-pay', kind: 'payments', exists: false },
      ],
      summary: ['Replace legacy "aigora" with hosted discovery and add "aigora-pay".'],
    } : null)),
    applyUpgrade: ocPaymentsOnlyApply,
  };
  const paymentsOnly = await setup(ctx, ['1', 'y']);
  paymentsOnly.options.detect = async () => ['claude-code', 'opencode'];
  paymentsOnly.options.connect = name => (name === 'opencode' ? ocPaymentsOnly : paymentsOnly.host);
  expect(await runOnboard(paymentsOnly.options)).toBe(1);
  expect(ocPaymentsOnly.planUpgrade).toHaveBeenCalledWith('discovery', { requirePinned: true });
  expect(ocPaymentsOnly.planUpgrade).not.toHaveBeenCalledWith('payments');
  expect(ocPaymentsOnlyApply).not.toHaveBeenCalled();

  // 5) Accepting inline upgrade AND wallet sharing updates OpenCode, discloses shared wallet, and proceeds cleanly.
  const accepted = await setup(ctx, ['1', 'y', 'y', 'y', 'n']);
  accepted.options.detect = async () => ['claude-code', 'opencode'];
  accepted.options.connect = name => (name === 'opencode' ? makeOc(true) : accepted.host);
  expect(await runOnboard(accepted.options)).toBe(0);
  expect(ocApply).toHaveBeenCalledOnce();
  expect(accepted.text()).toContain('OpenCode · Aigora settings updated.');
  expect(accepted.text()).toContain('share this local wallet and seller approvals with OpenCode');
});

it('prints checksummed wallet address immediately upon creation even if client payment wiring fails afterwards', async ctx => {
  const { options, host, text } = await setup(ctx, ['y', 'y']);
  host.ensure.mockResolvedValueOnce({ discovery: true, payments: false, paymentIssue: undefined }).mockRejectedValueOnce(Error('wiring_boom'));
  expect(await runOnboard(options)).toBe(1);
  const address = options.keyStore.add.mock.calls[0][0].account;
  expect(text()).toContain('Celo Mainnet (42220) · Wallet address: ' + getAddress(address));
  expect(text()).not.toContain('https://aigora.org/fund');
});

it('detects MiniPay USD₮ and Self Faucet USA₮ deposits in fund() and fails closed on partial token RPC failure', async ctx => {
  // 1) MiniPay USD₮ deposit arrives while USDC stays 0
  const usdtFlow = await setup(ctx, ['y', 'y', 'y', 'n']);
  usdtFlow.options.rpc.readContract = makeReadContractSequence([
    { USDC: 0n, USDT: 0n, USAT: 0n },
    { USDC: 0n, USDT: 0n, USAT: 0n },
    { USDC: 0n, USDT: 2_000_000n, USAT: 0n },
  ]);
  expect(await runOnboard(usdtFlow.options)).toBe(0);
  expect(usdtFlow.text()).toContain('2.000000 USD₮');
  expect(usdtFlow.text()).toContain('total: 2.000000 USD');
  expect(usdtFlow.text()).toContain('On-chain balance increased from 0.000000 to 2.000000 USD');
  expect(usdtFlow.text()).toContain('quote_service');

  // 2) Self Faucet USA₮ claim arrives while USDC and USD₮ stay 0
  const usatFlow = await setup(ctx, ['y', 'y', 'y', 'n']);
  usatFlow.options.rpc.readContract = makeReadContractSequence([
    { USDC: 0n, USDT: 0n, USAT: 0n },
    { USDC: 0n, USDT: 0n, USAT: 0n },
    { USDC: 0n, USDT: 0n, USAT: 1_000_000n },
  ]);
  expect(await runOnboard(usatFlow.options)).toBe(0);
  expect(usatFlow.text()).toContain('1.000000 USA₮');
  expect(usatFlow.text()).toContain('total: 1.000000 USD');
  expect(usatFlow.text()).toContain('quote_service');

  // 3) Partial RPC outage (1 of 3 tokens unreadable) fails closed and preserves pending-fund.json
  const partialFlow = await setup(ctx, ['y', 'y', 'y']);
  partialFlow.options.rpc.readContract = makeReadContractSequence([
    { USDC: 0n, USDT: 0n, USAT: 0n },
    { USDC: 0n, USDT: 0n, USAT: 0n },
    { USDC: 0n, USDT: new Error('usdt_rpc_down'), USAT: 0n },
  ]);
  expect(await runOnboard(partialFlow.options)).toBe(1);
  expect(partialFlow.text()).toContain('could not be read');
  const pendingRaw = await readFile(join(payDir(partialFlow.options.env.HOME), 'pending-fund.json'), 'utf8');
  expect(JSON.parse(pendingRaw)).toMatchObject({
    initialBalance: '0',
    initialBalances: { USDC: '0', USDT: '0', USAT: '0' },
  });
});

it('supports opt-in [y/N] first-party curated pre-approval across USDC/USD₮/USA₮, declines cleanly on [N], and skips drifted profiles', async ctx => {
  const firstParty = listFirstPartyProfiles();
  const byKey = new Map(firstParty.map(item => [item.serviceKey, item]));
  const makeSelection = (item, overrides = {}) => ({
    alias: alias(item.serviceKey, item.agentDocId),
    candidate: {
      agentId: item.agentDocId,
      identityRegistry: MAINNET.identityRegistry,
      registryAgentId: item.registryAgentId,
      registrationOwner: '0x' + 'b'.repeat(40),
      registeredMetadataURI: 'https://metadata.example/agent.json',
      service: item.operationId,
      version: item.serviceVersion,
      path: item.path,
      origin: item.origin,
      chainId: MAINNET.chainId,
      asset: USDC_INFO.address,
      amount: item.amountAtomic,
      payTo: item.payTo,
      maxTimeoutSeconds: item.maxTimeoutSeconds,
      deliveryPolicy: item.deliveryPolicy,
      recoveryProfile: item.recoveryProfile,
      inputSchemaHash: item.inputSchemaHash,
      outputSchemaHash: item.outputSchemaHash,
      payeeAssociation: 'registered_agent_wallet',
      ...(overrides.candidate ?? {}),
    },
    acceptedAssets: [
      { symbol: 'USDC', asset: USDC_INFO.address },
      { symbol: 'USDT', asset: USDT_INFO.address },
      { symbol: 'USAT', asset: USAT_INFO.address },
    ],
    listedPriceAtomic: overrides.listedPriceAtomic ?? item.amountAtomic,
    seller: { name: item.label },
    selfAgent: overrides.selfAgent ?? { id: FIRST_PARTY_SELF_AGENT_ID, idVerified: true, registryListed: true },
  });

  // 0) Default v2 approvalMode='auto' skips the browser pre-approval prompt and reports auto mode cleanly.
  const autoFlow = await setup(ctx, ['y', 'y', 'n']);
  const selectAuto = vi.fn();
  expect(await runOnboard({ ...autoFlow.options, select: selectAuto })).toBe(0);
  expect(selectAuto).not.toHaveBeenCalled();
  expect(autoFlow.text()).toContain('Wallet uses auto approval mode');
  expect(autoFlow.text()).not.toContain('Pre-approve these');
  expect(autoFlow.text()).not.toContain('First call to each service will ask in your local browser');

  // Switch helper: create wallet first with approvalMode: 'browser' so opt-in browser pre-approval applies.
  const initBrowserMode = async (flow) => {
    expect(await runWalletCli(['init'], flow.options)).toBe(0);
    const addr = flow.options.keyStore.add.mock.calls[0][0].account;
    const l = openLedger(payDir(flow.options.env.HOME));
    try {
      const cur = readPolicy(l.policyBytes()).value;
      l.writePolicy({ wallet: addr, bytes: nextPolicy(cur, { approvalMode: 'browser' }, Date.now()) });
    } finally { l.close(); }
    return addr;
  };

  // 1) Declining [n] in browser mode writes ZERO approvals and never calls select.
  const declined = await setup(ctx, ['y', 'y', 'n', 'n']);
  const declinedAddr = await initBrowserMode(declined);
  const selectDeclined = vi.fn();
  expect(await runOnboard({ ...declined.options, select: selectDeclined })).toBe(0);
  expect(selectDeclined).not.toHaveBeenCalled();
  expect(declined.text()).toContain('Aigora Web Extract (/extract)');
  expect(declined.text()).toContain('Aigora Celo Explain (/celo/explain)');
  expect(declined.text()).toContain('Self Agent ID: #197');
  expect(declined.text()).toContain('Skipped first-party pre-approval');
  const declinedLedger = openLedger(payDir(declined.options.env.HOME));
  try { expect(declinedLedger.approvals(declinedAddr)).toEqual([]); }
  finally { declinedLedger.close(); }

  // 2) Accepting [y] in browser mode live-verifies and pre-approves all 6 services across USDC/USDT/USAT (decide() -> auto!).
  const accepted = await setup(ctx, ['y', 'y', 'n', 'y']);
  const acceptedAddr = await initBrowserMode(accepted);
  const selectAccepted = vi.fn(async ({ serviceDocId }) => makeSelection(byKey.get(serviceDocId)));
  const serviceDocIds = Object.fromEntries(firstParty.map(item => [item.serviceKey, item.serviceKey]));
  expect(await runOnboard({ ...accepted.options, select: selectAccepted, serviceDocIds })).toBe(0);
  expect(selectAccepted).toHaveBeenCalledTimes(6);
  expect(accepted.text()).toContain('Pre-approved 6 of 6 Aigora first-party service(s) (USDC, USDT, USAT)');
  const acceptedLedger = openLedger(payDir(accepted.options.env.HOME));
  try {
    expect(acceptedLedger.approvals(acceptedAddr)).toHaveLength(18); // 6 services x 3 stablecoins
    const policyBytes = acceptedLedger.trustedPolicy();
    const parsedPolicy = readPolicy(policyBytes);
    const nowMs = Date.now();
    const extractSel = makeSelection(byKey.get('extract-v2'));
    const usdtCandidate = { ...extractSel.candidate, asset: USDT_INFO.address };
    const snap = acceptedLedger.snapshot({
      wallet: acceptedAddr,
      chainId: MAINNET.chainId,
      seller: usdtCandidate.agentId,
      alias: extractSel.alias,
      daySinceMs: nowMs - 86_400_000,
      totalSinceMs: parsedPolicy.value.validFromMs,
      burstSinceMs: nowMs - 60_000,
      approvalsSinceMs: parsedPolicy.value.validFromMs,
    });
    expect(decide({
      policy: parsedPolicy,
      snapshot: snap,
      row: MAINNET,
      kind: 'payment',
      context: { ...extractSel, candidate: usdtCandidate },
      profiles: PROFILES,
      now: nowMs,
    }).result).toBe('auto');
  } finally { acceptedLedger.close(); }

  // 3) Drifted service in browser mode is refused cleanly while verified services still pre-approve and setup finishes with exit 0.
  const drifted = await setup(ctx, ['y', 'y', 'n', 'y']);
  await initBrowserMode(drifted);
  const selectDrifted = vi.fn(async ({ serviceDocId }) => {
    const item = byKey.get(serviceDocId);
    if (serviceDocId === 'site-brief-v2') {
      return makeSelection(item, { candidate: { amount: '99999' }, listedPriceAtomic: '99999' });
    }
    return makeSelection(item);
  });
  expect(await runOnboard({ ...drifted.options, select: selectDrifted, serviceDocIds })).toBe(0);
  expect(drifted.text()).toContain('Pre-approved 5 of 6 Aigora first-party service(s)');
  expect(drifted.text()).toContain('site-brief-v2: price_drifted');
});

it('prints checksummed Mainnet address, USDC/USD₮/USA₮, /fund, MiniPay, and Self USA₮ Faucet after wallet init', async ctx => {
  const { options, text } = await setup(ctx);
  expect(await runWalletCli(['init'], options)).toBe(0);
  const address = options.keyStore.add.mock.calls[0][0].account;
  expect(text()).toContain('Wallet address (checksummed): ' + getAddress(address));
  expect(text()).toContain('USD₮, or USA₮');
  expect(text()).toContain('https://aigora.org/fund?to=' + address + '&amount=2');
  expect(text()).toContain('https://aigora.org/fund?to=' + address + '&amount=2&asset=usdt');
  expect(text()).toContain('https://cloud.google.com/application/web3/faucet/celo/mainnet');
});

it('compares legacy USDC-only pending-fund.json against USDC balance only (0 USDC + 5 USDT does not falsely report deposit received)', async ctx => {
  const { options, text, answers } = await setup(ctx, ['y', 'y', '']);
  expect(await runWalletCli(['init'], options)).toBe(0);
  const address = options.keyStore.add.mock.calls[0][0].account;
  const markerPath = join(payDir(options.env.HOME), 'pending-fund.json');
  // Legacy USDC-only pending-fund.json without initialBalances.
  await writeFile(markerPath, JSON.stringify({
    version: 1,
    id: 'a'.repeat(24),
    address,
    chainId: 42220,
    initialBalance: '0',
    openedAt: Date.now(),
  }) + '\n', { mode: 0o600 });

  // Wallet holds 0 USDC + 5 USDT: must NOT falsely treat 5 USDT as USDC deposit arrival.
  options.rpc.readContract = makeReadContractSequence([{ USDC: 0n, USDT: 5_000_000n, USAT: 0n }]);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('previously opened for this wallet at 0.000000 USDC, and the on-chain USDC balance has not increased yet.');
  expect(text()).not.toContain('On-chain balance increased');
  expect(text()).not.toContain('On-chain USDC balance increased');

  // When USDC actually increases above initialBalance ('0'), legacy marker detects arrival accurately.
  answers.push('y', 'y', 'y');
  options.rpc.readContract = makeReadContractSequence([{ USDC: 2_000_000n, USDT: 5_000_000n, USAT: 0n }]);
  expect(await runOnboard(options)).toBe(0);
  expect(text()).toContain('On-chain USDC balance increased since the funding page was opened (0.000000 -> 2.000000 USDC)');
});

it('does not suppress multi-asset pre-approval when only 6 legacy USDC-only approvals exist, and skips once all 3 assets are approved', async ctx => {
  const firstParty = listFirstPartyProfiles();
  const byKey = new Map(firstParty.map(item => [item.serviceKey, item]));
  const makeSelection = (item) => ({
    alias: alias(item.serviceKey, item.agentDocId),
    candidate: {
      agentId: item.agentDocId,
      identityRegistry: MAINNET.identityRegistry,
      registryAgentId: item.registryAgentId,
      registrationOwner: '0x' + 'b'.repeat(40),
      registeredMetadataURI: 'https://metadata.example/agent.json',
      service: item.operationId,
      version: item.serviceVersion,
      path: item.path,
      origin: item.origin,
      chainId: MAINNET.chainId,
      asset: USDC_INFO.address,
      amount: item.amountAtomic,
      payTo: item.payTo,
      maxTimeoutSeconds: item.maxTimeoutSeconds,
      deliveryPolicy: item.deliveryPolicy,
      recoveryProfile: item.recoveryProfile,
      inputSchemaHash: item.inputSchemaHash,
      outputSchemaHash: item.outputSchemaHash,
      payeeAssociation: 'registered_agent_wallet',
    },
    acceptedAssets: [
      { symbol: 'USDC', asset: USDC_INFO.address },
      { symbol: 'USDT', asset: USDT_INFO.address },
      { symbol: 'USAT', asset: USAT_INFO.address },
    ],
    listedPriceAtomic: item.amountAtomic,
    seller: { name: item.label },
    selfAgent: { id: FIRST_PARTY_SELF_AGENT_ID, idVerified: true, registryListed: true },
  });

  const flow = await setup(ctx, ['y', 'y', 'n', 'y']);
  expect(await runWalletCli(['init'], flow.options)).toBe(0);
  const address = flow.options.keyStore.add.mock.calls[0][0].account;
  const ledger = openLedger(payDir(flow.options.env.HOME));
  try {
    const cur = readPolicy(ledger.policyBytes()).value;
    ledger.writePolicy({ wallet: address, bytes: nextPolicy(cur, { approvalMode: 'browser' }, Date.now()) });
    // Seed 6 legacy USDC-only approvals (1 fingerprint per service, within the current spending window).
    for (const item of firstParty) {
      ledger.approve({
        wallet: address,
        seller: item.agentDocId,
        alias: alias(item.serviceKey, item.agentDocId),
        fingerprint: 'legacy-usdc-' + item.serviceKey,
      });
    }
    expect(ledger.approvals(address)).toHaveLength(6);
  } finally {
    ledger.close();
  }

  const selectFn = vi.fn(async ({ serviceDocId }) => makeSelection(byKey.get(serviceDocId)));
  const serviceDocIds = Object.fromEntries(firstParty.map(item => [item.serviceKey, item.serviceKey]));
  expect(await runOnboard({ ...flow.options, select: selectFn, serviceDocIds })).toBe(0);
  expect(flow.text()).toContain('Pre-approve these 6 Aigora first-party services for this spending window?');
  expect(flow.text()).not.toContain('already pre-approved for this spending window');
  expect(selectFn).toHaveBeenCalledTimes(6);
  expect(flow.text()).toContain('Pre-approved 6 of 6 Aigora first-party service(s) (USDC, USDT, USAT)');

  // Re-running after multi-asset pre-approval (all 3 assets per service) now reports already pre-approved.
  flow.lines.length = 0;
  flow.answers.push('y', 'y', 'n');
  selectFn.mockClear();
  expect(await runOnboard({ ...flow.options, select: selectFn, serviceDocIds })).toBe(0);
  expect(flow.text()).toContain('All 6 Aigora first-party curated services are already pre-approved for this spending window.');
  expect(selectFn).not.toHaveBeenCalled();
});

it('runs onboard --headless --keystore file-auto non-interactively without opening a browser or asking prompts', async ctx => {
  const flow = await setup(ctx, []);
  flow.options.io = {
    ...flow.options.io,
    stdinTTY: false,
    stdoutTTY: false,
    headless: true,
    allowAssistant: true,
    ask: vi.fn(async () => { throw new Error('must not ask in headless'); }),
    prompt: vi.fn(async () => { throw new Error('must not prompt in headless'); }),
    presence: vi.fn(async () => { throw new Error('must skip presence for file-auto'); }),
  };
  flow.options.detect = async () => [];
  delete flow.options.keyStore;
  expect(await runOnboard({
    ...flow.options,
    headless: true,
    allowAssistant: true,
    keystore: 'file-auto',
    assertLinuxLocalPath: () => {},
  })).toBe(0);
  expect(flow.text()).toContain('Local headless wallet created');
  expect(flow.text()).not.toContain('undefined');
  expect(flow.text()).toContain('Funding options');
  expect(flow.text()).toContain('default auto mode within caps');
  expect(flow.text()).toContain('AIGORA_RECEIPT_FEEDBACK_URL=default');
  expect(flow.options.open).not.toHaveBeenCalled();
});

it('supports 5-client selection including antigravity skill root and auto-upgrades legacy clients in --headless without io.ask', async ctx => {
  // 1) Interactive selection beyond 1-4 ("5" = antigravity) installs ~/.gemini/config/skills/aigora-mcp/SKILL.md
  const flow5 = await setup(ctx, ['5', '']);
  flow5.options.detect = async () => ['claude-code', 'codex', 'opencode', 'openclaw', 'antigravity'];
  const ensured = [];
  flow5.options.connect = id => /** @type {any} */ ({
    ensure: vi.fn(async kind => {
      ensured.push([id, kind]);
      return { discovery: true, payments: false, paymentIssue: undefined };
    }),
  });
  expect(await runOnboard(flow5.options)).toBe(0);
  expect(ensured).toEqual([['antigravity', 'discovery']]);
  const skillText = await readFile(join(flow5.options.env.HOME, '.gemini', 'config', 'skills', 'aigora-mcp', 'SKILL.md'), 'utf8');
  expect(skillText).toContain('Antigravity');

  // 2) Headless onboard auto-upgrades legacy 0.5.0 discovery/payments without invoking io.ask()
  const flowUp = await setup(ctx, []);
  flowUp.options.detect = async () => ['antigravity'];
  flowUp.options.io = {
    ...flowUp.options.io,
    stdinTTY: false,
    stdoutTTY: false,
    headless: true,
    allowAssistant: true,
    ask: vi.fn(async () => { throw new Error('must not ask in headless'); }),
    prompt: vi.fn(async () => { throw new Error('must not prompt in headless'); }),
    presence: vi.fn(async () => { throw new Error('must skip presence for file-auto'); }),
  };
  let legacyFixed = false;
  const applyUpgrade = vi.fn(async () => { legacyFixed = true; });
  flowUp.options.connect = () => /** @type {any} */ ({
    ensure: vi.fn(async () => {
      if (!legacyFixed) throw Object.assign(new Error('pin'), { code: 'pin_required' });
      return { discovery: true, payments: false, paymentIssue: undefined };
    }),
    planUpgrade: async () => ({
      client: 'antigravity',
      phase: 'discovery',
      ops: [{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }],
      summary: ['Update aigora-pay to @aigora/mcp@0.7.4'],
    }),
    applyUpgrade,
  });
  expect(await runOnboard({
    ...flowUp.options,
    headless: true,
    allowAssistant: true,
    keystore: 'file-auto',
    assertLinuxLocalPath: () => {},
  })).toBe(0);
  expect(applyUpgrade).toHaveBeenCalledTimes(1);
  expect(flowUp.options.io.ask).not.toHaveBeenCalled();
});

it('fails closed on missing --client in headless onboard and warns when existing wallet uses browser mode', async ctx => {
  // M2: --client agy when only claude-code is detected must fail with client_unavailable without wiring claude-code.
  const miss = await setup(ctx, []);
  miss.options.detect = async () => ['claude-code'];
  const connectSpy = vi.fn();
  miss.options.connect = connectSpy;
  miss.options.io = {
    ...miss.options.io,
    stdinTTY: false,
    stdoutTTY: false,
    headless: true,
    allowAssistant: true,
  };
  expect(await runOnboard({
    ...miss.options,
    headless: true,
    allowAssistant: true,
    keystore: 'file-auto',
    client: 'antigravity',
    assertLinuxLocalPath: () => {},
  })).toBe(1);
  expect(connectSpy).not.toHaveBeenCalled();

  // L3: headless onboard on an existing v1/browser wallet notes browser mode and switch command.
  const v1Flow = await setup(ctx, []);
  expect(await runWalletCli(['init', '--headless', '--allow-assistant', '--keystore', 'file-auto'], v1Flow.options)).toBe(0);
  const addr = v1Flow.options.keyStore.add.mock.calls[0][0].account;
  const ledger = openLedger(payDir(v1Flow.options.env.HOME));
  try {
    const cur = readPolicy(ledger.policyBytes()).value;
    ledger.writePolicy({ wallet: addr, bytes: nextPolicy(cur, { approvalMode: 'browser' }, Date.now()) });
  } finally {
    ledger.close();
  }
  v1Flow.lines.length = 0;
  v1Flow.options.detect = async () => ['claude-code'];
  v1Flow.options.io = {
    ...v1Flow.options.io,
    stdinTTY: false,
    stdoutTTY: false,
    headless: true,
    allowAssistant: true,
  };
  expect(await runOnboard({
    ...v1Flow.options,
    headless: true,
    allowAssistant: true,
    keystore: 'file-auto',
    assertLinuxLocalPath: () => {},
  })).toBe(0);
  expect(v1Flow.text()).toContain('approvalMode "browser"');
  expect(v1Flow.text()).toContain('from your own terminal with:');
  expect(v1Flow.text()).toContain('wallet caps --approval-mode auto');
  expect(v1Flow.text()).not.toContain('wallet caps --approval-mode auto --headless');

  // P3-1: --client pointing to an installed-but-unverified client distinguishes unavailable vs not installed.
  const unverified = await setup(ctx, []);
  unverified.options.detect = async () => ({ installed: ['claude-code'], unavailable: ['codex'], resolvedBins: {} });
  unverified.options.io = { ...unverified.options.io, stdinTTY: false, stdoutTTY: false, headless: true, allowAssistant: true };
  expect(await runOnboard({
    ...unverified.options, headless: true, allowAssistant: true, keystore: 'file-auto', client: 'codex', assertLinuxLocalPath: () => {},
  })).toBe(1);
  expect(unverified.text()).toContain('is installed but could not be verified');

  // P3-2: zero-client headless onboard with existing browser-mode wallet also prints the browser-mode switch hint.
  v1Flow.lines.length = 0;
  v1Flow.options.detect = async () => [];
  expect(await runOnboard({
    ...v1Flow.options, headless: true, allowAssistant: true, keystore: 'file-auto', assertLinuxLocalPath: () => {},
  })).toBe(0);
  expect(v1Flow.text()).toContain('approvalMode "browser"');
  expect(v1Flow.text()).toContain('from your own terminal with:');

  // P3-4: custom tier2Policy='allowlist' + tier3Enabled=true prints accurate auto-mode summary.
  const customAuto = await setup(ctx, ['y', 'y', 'n']);
  expect(await runWalletCli(['init'], customAuto.options)).toBe(0);
  const customAddr = customAuto.options.keyStore.add.mock.calls[0][0].account;
  const customLedger = openLedger(payDir(customAuto.options.env.HOME));
  try {
    const cur = readPolicy(customLedger.policyBytes()).value;
    customLedger.writePolicy({ wallet: customAddr, bytes: nextPolicy(cur, { tier2Policy: 'allowlist', tier3Enabled: true }, Date.now()) });
  } finally {
    customLedger.close();
  }
  expect(await runOnboard({ ...customAuto.options, select: vi.fn() })).toBe(0);
  expect(customAuto.text()).toContain('Tier 2 verified services require wallet allow; Tier 3 unverified services are enabled with allowUnverified + confirmQuote.');
});
