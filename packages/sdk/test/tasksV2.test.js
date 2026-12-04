import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, toFunctionSelector } from 'viem';
import {
  CONTEST_ABI,
  ERC20_ABI,
  ESCROW_ABI,
  FACTORY_ABI,
  buildApplyForTask,
  buildApproveWork,
  buildDepositJudgeFee,
  buildDispute,
  buildExpireContest,
  buildExpireTask,
  buildFileAppeal,
  buildPostTaskBatch,
  buildPostContestBatch,
  buildSelectWinner,
  buildSelectWorker,
  buildSubmitEntry,
  buildSubmitWork,
  buildWithdrawApplication,
  buildWithdrawEntry,
  REPUTATION_SETTLEMENT_EXTRA_GAS,
} from '../src/index.js';

const USDC = '0x1111111111111111111111111111111111111111';
const FEE_ADAPTER = '0x5555555555555555555555555555555555555555';
const FACTORY = '0x2222222222222222222222222222222222222222';
const TASK = '0x3333333333333333333333333333333333333333';
const WORKER = '0xaaa0000000000000000000000000000000000001';
const JUDGE = '0x4444444444444444444444444444444444444444';
const ZERO = `0x${'0'.repeat(40)}`;
const usd = (n) => BigInt(n) * 1_000_000n;

const dec = (abi, data) => decodeFunctionData({ abi, data });
// viem types a runtime-ABI decode's args as `unknown`, so reading a struct field off it is a tsc error
// even under strict:false. Both post builders take exactly one struct arg — narrow it once, here.
const params = (abi, data) => /** @type {Record<string, unknown>} */ (dec(abi, data).args[0]);

describe('tasksV2 builders — unsigned step shape + decode round-trip', () => {
  it('buildPostTaskBatch: approve(factory, approveTotal) + postTask(params), native fee when no adapter is configured', () => {
    const { steps, breakdown } = buildPostTaskBatch(
      { budget: usd(50), applicationWindow: 86_400n, submissionWindow: 172_800n, reviewTimeout: 86_400n, kycRequired: true, specURI: 'ipfs://spec', firstTask: true },
      { usdc: USDC, factory: FACTORY },
    );
    expect(steps).toHaveLength(2);
    expect(steps.every((s) => s.value === 0n && !Object.hasOwn(s, 'feeCurrency'))).toBe(true);
    expect(steps[0].to).toBe(USDC);
    const ap = dec(ERC20_ABI, steps[0].data);
    expect(ap.functionName).toBe('approve');
    expect(ap.args).toEqual([FACTORY, breakdown.approveTotal]);
    expect(steps[1].to).toBe(FACTORY);
    const post = dec(FACTORY_ABI, steps[1].data);
    expect(post.functionName).toBe('postTask');
    expect(post.args[0]).toMatchObject({ budget: usd(50), specURI: 'ipfs://spec', requireVerifiedWorker: false, kycRequired: true, judge: ZERO });
  });

  it('emits a configured fee adapter on every step and rejects the USDC token as an adapter', () => {
    const input = { budget: usd(50), applicationWindow: 86_400n, submissionWindow: 172_800n, reviewTimeout: 86_400n, specURI: 'ipfs://spec' };
    const configured = buildPostTaskBatch(input, { usdc: USDC, factory: FACTORY, feeCurrency: FEE_ADAPTER });
    expect(configured.steps.every((s) => s.feeCurrency === FEE_ADAPTER)).toBe(true);
    expect(() => buildPostTaskBatch(input, { usdc: USDC, factory: FACTORY, feeCurrency: USDC }))
      .toThrow('fee_currency_must_be_adapter');
  });

  it('single-step builders require USDC context and reject the token address as feeCurrency', () => {
    expect(() => buildSelectWorker({
      taskAddr: TASK, applicant: WORKER, usdc: USDC, feeCurrency: USDC,
    })).toThrow('fee_currency_must_be_adapter');
    expect(() => buildSelectWorker(/** @type {any} */ ({
      taskAddr: TASK, applicant: WORKER, feeCurrency: FEE_ADAPTER,
    }))).toThrow('fee_currency_requires_usdc');
  });

  // ── AD-094 §3 — per-task ruling authority, Direct only, default address(0) (AD-031 unchanged) ──

  it('buildPostTaskBatch defaults judge to the ZERO ADDRESS when the caller picks none (AD-031)', () => {
    const { steps } = buildPostTaskBatch(
      { budget: usd(50), applicationWindow: 86_400n, submissionWindow: 172_800n, reviewTimeout: 86_400n, specURI: 'ipfs://spec' },
      { usdc: USDC, factory: FACTORY },
    );
    // Encoded, not merely defaulted in JS: decode the calldata back and read the slot the clone snapshots.
    expect(params(FACTORY_ABI, steps[1].data).judge).toBe(ZERO);
  });

  it('buildPostTaskBatch carries an opted-in per-task judge through the encoding', () => {
    const { steps } = buildPostTaskBatch(
      { budget: usd(100), applicationWindow: 86_400n, submissionWindow: 172_800n, reviewTimeout: 86_400n, specURI: 'ipfs://spec', judge: JUDGE },
      { usdc: USDC, factory: FACTORY },
    );
    expect(params(FACTORY_ABI, steps[1].data).judge).toBe(JUDGE);
  });

  it('buildPostTaskBatch blocks malformed and sub-$100 custom judge overrides before encoding', () => {
    const base = { applicationWindow: 86_400n, submissionWindow: 172_800n, reviewTimeout: 86_400n, specURI: 'ipfs://spec' };
    expect(() => buildPostTaskBatch({ ...base, budget: usd(99), judge: JUDGE }, { usdc: USDC, factory: FACTORY }))
      .toThrow('aigora_required_sub100');
    expect(() => buildPostTaskBatch({ ...base, budget: usd(100), judge: 'bad' }, { usdc: USDC, factory: FACTORY }))
      .toThrow('invalid_judge_address');
  });

  it('buildPostContestBatch ignores judge entirely — Contest has no ruling authority (AD-052 §B)', () => {
    const { steps } = buildPostContestBatch(
      { budget: usd(50), entryWindow: 259_200n, selectionWindow: 86_400n, specURI: 'ipfs://contest', judge: JUDGE },
      { usdc: USDC, factory: FACTORY },
    );
    expect(dec(FACTORY_ABI, steps[1].data).args[0]).not.toHaveProperty('judge');
  });

  it('buildPostContestBatch carries the human-only KYC gate, defaulting off', () => {
    const gated = buildPostContestBatch(
      { budget: usd(50), entryWindow: 259_200n, selectionWindow: 86_400n, kycRequired: true, specURI: 'ipfs://contest' },
      { usdc: USDC, factory: FACTORY },
    );
    expect(dec(FACTORY_ABI, gated.steps[1].data).args[0]).toMatchObject({ kycRequired: true });

    const normal = buildPostContestBatch(
      { budget: usd(50), entryWindow: 259_200n, selectionWindow: 86_400n, specURI: 'ipfs://contest' },
      { usdc: USDC, factory: FACTORY },
    );
    expect(dec(FACTORY_ABI, normal.steps[1].data).args[0]).toMatchObject({ kycRequired: false });
  });

  it('buildApplyForTask: approve to the CLONE (commit) + applyForTask(agentId, proposalURI)', () => {
    const { steps } = buildApplyForTask({ taskAddr: TASK, workerAgentId: 7, proposalURI: 'ipfs://p', commitAmount: usd(5), usdc: USDC });
    expect(steps[0].to).toBe(USDC);
    expect(dec(ERC20_ABI, steps[0].data).args).toEqual([TASK, usd(5)]); // spender = the task clone
    expect(steps[1].to).toBe(TASK);
    const ap = dec(ESCROW_ABI, steps[1].data);
    expect(ap.functionName).toBe('applyForTask');
    expect(ap.args).toEqual([7n, 'ipfs://p']);
    expect(steps.every((step) => !Object.hasOwn(step, 'feeCurrency'))).toBe(true);
  });

  it('single-step lifecycle calls encode against the clone', () => {
    // viem decodes addresses to EIP-55 checksum form, so compare case-insensitively.
    const sel = dec(ESCROW_ABI, buildSelectWorker({ taskAddr: TASK, applicant: WORKER, usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0].data);
    expect(sel.functionName).toBe('selectWorker');
    expect(String(sel.args[0]).toLowerCase()).toBe(WORKER);
    const submit = buildSubmitWork({ taskAddr: TASK, deliverableURI: 'ipfs://w', usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0];
    expect(dec(ESCROW_ABI, submit.data)).toMatchObject({ functionName: 'submitWork', args: ['ipfs://w'] });
    expect(submit).not.toHaveProperty('extraGas');

    const approve = buildApproveWork({ taskAddr: TASK, usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0];
    expect(dec(ESCROW_ABI, approve.data).functionName).toBe('approveWork');
    expect(approve.extraGas).toBe(REPUTATION_SETTLEMENT_EXTRA_GAS);

    const winner = buildSelectWinner({ taskAddr: TASK, winner: WORKER, usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0];
    expect(dec(CONTEST_ABI, winner.data)).toMatchObject({ functionName: 'selectWinner' });
    expect(winner.extraGas).toBe(REPUTATION_SETTLEMENT_EXTRA_GAS);
  });

  it('buildSubmitEntry (Contest): approve(clone, entryStake) + submitEntry(agentId, workURI)', () => {
    const { steps } = buildSubmitEntry({ taskAddr: TASK, workerAgentId: 3, workURI: 'ipfs://e', entryStake: usd(1), usdc: USDC });
    expect(dec(ERC20_ABI, steps[0].data).args).toEqual([TASK, usd(1)]);
    expect(dec(CONTEST_ABI, steps[1].data)).toMatchObject({ functionName: 'submitEntry', args: [3n, 'ipfs://e'] });
    expect(steps.every((step) => !Object.hasOwn(step, 'feeCurrency'))).toBe(true);
  });

  it('withdraw builders encode the mode-correct no-arg clone calls', () => {
    const application = buildWithdrawApplication({ taskAddr: TASK, usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0];
    expect(application).toMatchObject({ to: TASK, value: 0n, feeCurrency: FEE_ADAPTER });
    expect(dec(ESCROW_ABI, application.data).functionName).toBe('withdrawApplication');

    const entry = buildWithdrawEntry({ taskAddr: TASK, usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0];
    expect(entry).toMatchObject({ to: TASK, value: 0n, feeCurrency: FEE_ADAPTER });
    expect(dec(CONTEST_ABI, entry.data).functionName).toBe('withdrawEntry');
  });

  it('expiry builders encode the canonical permissionless refund calls', () => {
    const direct = buildExpireTask({ taskAddr: TASK, usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0];
    expect(direct).toMatchObject({ to: TASK, value: 0n, feeCurrency: FEE_ADAPTER });
    expect(dec(ESCROW_ABI, direct.data).functionName).toBe('expireTask');

    const contest = buildExpireContest({ taskAddr: TASK, usdc: USDC, feeCurrency: FEE_ADAPTER }).steps[0];
    expect(contest).toMatchObject({ to: TASK, value: 0n, feeCurrency: FEE_ADAPTER });
    expect(dec(CONTEST_ABI, contest.data).functionName).toBe('expireContest');
  });

  it('buildDispute (worker-filed): approve(clone, judgeFee) + dispute(reason) — clone pulls the fee', () => {
    const { steps } = buildDispute({ taskAddr: TASK, reasonURI: 'ipfs://r', role: 'worker', judgeFee: usd(5), usdc: USDC });
    expect(steps).toHaveLength(2);
    expect(dec(ERC20_ABI, steps[0].data).args).toEqual([TASK, usd(5)]); // spender = the task clone
    expect(dec(ESCROW_ABI, steps[1].data)).toMatchObject({ functionName: 'dispute', args: ['ipfs://r'] });
    expect(steps.every((step) => !Object.hasOwn(step, 'feeCurrency'))).toBe(true);
  });

  it('buildDispute (poster-filed): single dispute step, no approve', () => {
    const { steps } = buildDispute({ taskAddr: TASK, reasonURI: 'ipfs://r', role: 'poster', usdc: USDC, feeCurrency: FEE_ADAPTER });
    expect(steps).toHaveLength(1);
    expect(dec(ESCROW_ABI, steps[0].data)).toMatchObject({ functionName: 'dispute', args: ['ipfs://r'] });
  });
  it('buildFileAppeal: single fileAppeal(reason) step, no approve/fee (poster|worker + 72h gated on-chain)', () => {
    const { steps } = buildFileAppeal({ taskAddr: TASK, reasonURI: 'ipfs://appeal', usdc: USDC, feeCurrency: FEE_ADAPTER });
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ to: TASK, value: 0n, feeCurrency: FEE_ADAPTER });
    expect(dec(ESCROW_ABI, steps[0].data)).toMatchObject({ functionName: 'fileAppeal', args: ['ipfs://appeal'] });
  });

  it('buildDispute (worker) throws without judgeFee + usdc', () => {
    expect(() => buildDispute({ taskAddr: TASK, reasonURI: 'ipfs://r', role: 'worker' })).toThrow();
  });

  it('buildDepositJudgeFee: approve(clone, judgeFee) + depositJudgeFee() — worker funds defense (ADR-058 S5)', () => {
    const { steps } = buildDepositJudgeFee({ taskAddr: TASK, judgeFee: usd(5), usdc: USDC });
    expect(dec(ERC20_ABI, steps[0].data).args).toEqual([TASK, usd(5)]);
    expect(dec(ESCROW_ABI, steps[1].data).functionName).toBe('depositJudgeFee');
    expect(steps.every((step) => !Object.hasOwn(step, 'feeCurrency'))).toBe(true);
  });
});

// ── ABI drift guard: FACTORY_ABI vs the Solidity interface it claims to mirror ──
//
// abi.js is a hand-maintained human-readable copy of contracts/src/interfaces/IAigoraFactory.sol (no forge
// artifact is shipped), so nothing else in this suite notices when the two drift: every builder keeps
// encoding cleanly under a STALE 4-byte selector and the factory reverts on the first real post. Hash both
// sides against each other so a struct edit that skips this file fails here instead of on-chain.
const FACTORY_INTERFACE_SOL = fileURLToPath(new URL('../../../contracts/src/interfaces/IAigoraFactory.sol', import.meta.url));

/** Extract a struct's ordered field TYPES from Solidity source (comments stripped). */
function solidityStructTypes(source, name) {
  const bare = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const body = new RegExp(`struct\\s+${name}\\s*\\{([^}]*)\\}`).exec(bare);
  if (!body) throw new Error(`struct ${name} not found in ${FACTORY_INTERFACE_SOL}`);
  return body[1].split(';').map((f) => f.trim()).filter(Boolean).map((f) => f.split(/\s+/)[0]);
}

describe('AD-094 §3 — FACTORY_ABI selectors match contracts/src/interfaces/IAigoraFactory.sol', () => {
  const sol = existsSync(FACTORY_INTERFACE_SOL) ? readFileSync(FACTORY_INTERFACE_SOL, 'utf8') : null;
  const solSelector = (fn, struct) => toFunctionSelector(`function ${fn}((${solidityStructTypes(sol, struct).join(',')}) params)`);
  const abiSelector = (fn) => toFunctionSelector(FACTORY_ABI.find((e) => e.type === 'function' && e.name === fn));

  it('postTask: PostParams carries `address judge` between kycRequired and specURI', () => {
    if (sol !== null) {
      expect(solidityStructTypes(sol, 'PostParams')).toEqual(['uint96', 'uint64', 'uint64', 'uint64', 'bool', 'bool', 'address', 'string']);
      expect(abiSelector('postTask')).toBe(solSelector('postTask', 'PostParams'));
    }
    expect(abiSelector('postTask')).toBe('0x2b3e975d'); // pinned — AD-094 §4 froze the factory ABI here
    expect(abiSelector('postTask')).not.toBe('0xec7aebcb'); // the pre-AD-094 (judge-less) tuple
  });

  it('postContest: ContestParams is UNCHANGED by AD-094 — no judge, same selector', () => {
    if (sol !== null) {
      expect(solidityStructTypes(sol, 'ContestParams')).toEqual(['uint96', 'uint64', 'uint64', 'bool', 'bool', 'string']);
      expect(abiSelector('postContest')).toBe(solSelector('postContest', 'ContestParams'));
    }
    expect(abiSelector('postContest')).toBe('0xe355cd8f');
  });
});
