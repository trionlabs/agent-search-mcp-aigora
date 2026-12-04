import { encodeFunctionData } from 'viem';
import { CONTEST_ABI, ERC20_ABI, ESCROW_ABI, FACTORY_ABI } from './abi.js';
import { contestBreakdown, directBreakdown } from './economics.js';
import { normalizeDirectJudge } from './judgeSelection.js';

// UNSIGNED tx-builders for the tasksV2 bounty lifecycle (AD-017 / AD-052). Each returns serializable
// `steps` ({ to, data, value, feeCurrency?, extraGas? }) the wallet signs + broadcasts — the SDK never
// holds a key.
// Step shape matches services/mcp/src/intents/buildBatch.js so the M8 UI's signer treats MCP create-intents
// and SDK lifecycle calls identically. `feeCurrency` is emitted only for an explicitly configured CIP-64
// fee adapter; native/sponsored paths omit it (AD-018/AD-106/AD-115).

/** @typedef {{ to:`0x${string}`, data:`0x${string}`, value:bigint, feeCurrency?:`0x${string}`, extraGas?:bigint }} TxStep */

// Best-effort settlement feedback can make a successful outer transaction look sufficiently funded to
// RPC estimators even when the inner ERC-8004 call runs out of gas. Live RC tracing proved this additive
// limit preserves the feedback side effect; unused gas is not charged.
export const REPUTATION_SETTLEMENT_EXTRA_GAS = 100_000n;

const step = (to, data, feeCurrency, extraGas) => ({
  to,
  data,
  value: 0n,
  ...(feeCurrency == null ? {} : { feeCurrency }),
  ...(extraGas == null ? {} : { extraGas }),
});
const feeAdapter = (feeCurrency, usdc) => {
  if (feeCurrency == null) return undefined;
  if (!usdc) throw new Error('fee_currency_requires_usdc');
  if (feeCurrency.toLowerCase() === usdc.toLowerCase()) {
    throw new Error('fee_currency_must_be_adapter');
  }
  return feeCurrency;
};
const approveStep = (usdc, spender, amount, feeCurrency) =>
  step(usdc, encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, amount] }), feeCurrency);
const escrowCall = (taskAddr, fn, args, feeCurrency, extraGas) =>
  step(taskAddr, encodeFunctionData({ abi: ESCROW_ABI, functionName: fn, args }), feeCurrency, extraGas);
const contestCall = (taskAddr, fn, args, feeCurrency, extraGas) =>
  step(taskAddr, encodeFunctionData({ abi: CONTEST_ABI, functionName: fn, args }), feeCurrency, extraGas);

// ── poster: create (mirrors services/mcp buildBatch — the SDK alternative to the MCP create-intent) ──

/** Direct: [USDC.approve(factory, escrow+firstTaskFee), AigoraFactory.postTask(params)]. */
export function buildPostTaskBatch(p, addr) {
  const breakdown = directBreakdown({ budget: p.budget, firstTask: p.firstTask });
  const fee = feeAdapter(addr.feeCurrency, addr.usdc);
  const judge = normalizeDirectJudge({
    budgetUsd6: p.budget,
    judge: p.judge,
    posterAddress: p.posterAddress,
  });
  const post = encodeFunctionData({
    abi: FACTORY_ABI,
    functionName: 'postTask',
    args: [{ budget: p.budget, applicationWindow: p.applicationWindow, submissionWindow: p.submissionWindow, reviewTimeout: p.reviewTimeout, requireVerifiedWorker: p.requireVerifiedWorker ?? false, kycRequired: p.kycRequired ?? false, judge, specURI: p.specURI }],
  });
  return { steps: [approveStep(addr.usdc, addr.factory, breakdown.approveTotal, fee), step(addr.factory, post, fee)], breakdown };
}

/** Contest: [USDC.approve(factory, budget+platformFee+firstTaskFee), AigoraFactory.postContest(params)]. */
export function buildPostContestBatch(p, addr) {
  const breakdown = contestBreakdown({ budget: p.budget, firstTask: p.firstTask });
  const fee = feeAdapter(addr.feeCurrency, addr.usdc);
  const post = encodeFunctionData({
    abi: FACTORY_ABI,
    functionName: 'postContest',
    args: [{ budget: p.budget, entryWindow: p.entryWindow, selectionWindow: p.selectionWindow, requireVerifiedWorker: p.requireVerifiedWorker ?? false, kycRequired: p.kycRequired ?? false, specURI: p.specURI }],
  });
  return { steps: [approveStep(addr.usdc, addr.factory, breakdown.approveTotal, fee), step(addr.factory, post, fee)], breakdown };
}

// ── Direct lifecycle (worker + poster) ──

/** Worker applies: [USDC.approve(taskClone, commitAmount), applyForTask(agentId, proposalURI)]. The 10%
 * commit is pulled by the clone, so the spender is the TASK CLONE (not the factory).
 * @param {{ taskAddr:`0x${string}`, workerAgentId:bigint|number, proposalURI:string, commitAmount:bigint, usdc:`0x${string}`, feeCurrency?:`0x${string}` }} p */
export function buildApplyForTask({ taskAddr, workerAgentId, proposalURI, commitAmount, usdc, feeCurrency }) {
  const fee = feeAdapter(feeCurrency, usdc);
  return { steps: [approveStep(usdc, taskAddr, commitAmount, fee), escrowCall(taskAddr, 'applyForTask', [BigInt(workerAgentId), proposalURI], fee)] };
}

/** Poster selects a worker. */
export function buildSelectWorker({ taskAddr, applicant, usdc, feeCurrency }) {
  return { steps: [escrowCall(taskAddr, 'selectWorker', [applicant], feeAdapter(feeCurrency, usdc))] };
}

/** Worker submits the deliverable. */
export function buildSubmitWork({ taskAddr, deliverableURI, usdc, feeCurrency }) {
  return { steps: [escrowCall(taskAddr, 'submitWork', [deliverableURI], feeAdapter(feeCurrency, usdc))] };
}

/** Poster approves submitted work → full budget released to the worker. */
export function buildApproveWork({ taskAddr, usdc, feeCurrency }) {
  return {
    steps: [
      escrowCall(taskAddr, 'approveWork', [], feeAdapter(feeCurrency, usdc), REPUTATION_SETTLEMENT_EXTRA_GAS),
    ],
  };
}

/** Poster requests a revision (≤2, AD-036). */
export function buildRequestRevision({ taskAddr, feedbackURI, usdc, feeCurrency }) {
  return { steps: [escrowCall(taskAddr, 'requestRevision', [feedbackURI], feeAdapter(feeCurrency, usdc))] };
}

/** Applicant withdraws a pending application (reclaims the commit). */
export function buildWithdrawApplication({ taskAddr, usdc, feeCurrency }) {
  return { steps: [escrowCall(taskAddr, 'withdrawApplication', [], feeAdapter(feeCurrency, usdc))] };
}

/** Application window elapsed without a selection: permissionless full refund. The product surfaces this
 * to the poster manually; the keeper deliberately does not crank expireTask (AD-007/AD-060). */
export function buildExpireTask({ taskAddr, usdc, feeCurrency }) {
  return { steps: [escrowCall(taskAddr, 'expireTask', [], feeAdapter(feeCurrency, usdc))] };
}

/** Poster or worker files a dispute on submitted work. The clone pulls the filer's 10% judge fee inside
 * `dispute()` (EscrowBountyImpl ADR-058), so a worker-filer needs [approve(clone, judgeFee), dispute];
 * the poster's fee is already escrowed → single step. `usdc` + `judgeFee` REQUIRED for `role:'worker'`.
 * @param {{ taskAddr:`0x${string}`, reasonURI:string, role?:'worker'|'poster', judgeFee?:bigint, usdc?:`0x${string}`, feeCurrency?:`0x${string}` }} p */
export function buildDispute({ taskAddr, reasonURI, role, judgeFee, usdc, feeCurrency }) {
  const fee = feeAdapter(feeCurrency, usdc);
  const steps = [];
  if (role === 'worker') {
    if (judgeFee == null || !usdc) throw new Error('worker-filed dispute needs judgeFee + usdc for the approve step');
    steps.push(approveStep(usdc, taskAddr, judgeFee, fee));
  }
  steps.push(escrowCall(taskAddr, 'dispute', [reasonURI], fee));
  return { steps };
}

/** Sub-$100 appeal of a proposed ruling (EscrowBountyImpl.fileAppeal). Poster or worker only, within the
 * 72h ruling window — BOTH enforced on-chain, so this is a single bare call with no fee/approve leg.
 * @param {{ taskAddr:`0x${string}`, reasonURI:string, feeCurrency?:`0x${string}`, usdc?:`0x${string}` }} p */
export function buildFileAppeal({ taskAddr, reasonURI, feeCurrency, usdc }) {
  const fee = feeAdapter(feeCurrency, usdc);
  return { steps: [escrowCall(taskAddr, 'fileAppeal', [reasonURI], fee)] };
}

/** Worker matches the poster's pre-funded judge fee within 24h of a POSTER-filed dispute (ADR-058 S5):
 * [approve(clone, judgeFee), depositJudgeFee()].
 * @param {{ taskAddr:`0x${string}`, judgeFee:bigint, usdc:`0x${string}`, feeCurrency?:`0x${string}` }} p */
export function buildDepositJudgeFee({ taskAddr, judgeFee, usdc, feeCurrency }) {
  if (judgeFee == null || !usdc) throw new Error('depositJudgeFee needs judgeFee + usdc for the approve step');
  const fee = feeAdapter(feeCurrency, usdc);
  return { steps: [approveStep(usdc, taskAddr, judgeFee, fee), escrowCall(taskAddr, 'depositJudgeFee', [], fee)] };
}

// ── Contest lifecycle ──

/** Entrant submits a full entry: [USDC.approve(taskClone, entryStake), submitEntry(agentId, workURI)].
 * @param {{ taskAddr:`0x${string}`, workerAgentId:bigint|number, workURI:string, entryStake:bigint, usdc:`0x${string}`, feeCurrency?:`0x${string}` }} p */
export function buildSubmitEntry({ taskAddr, workerAgentId, workURI, entryStake, usdc, feeCurrency }) {
  const fee = feeAdapter(feeCurrency, usdc);
  return { steps: [approveStep(usdc, taskAddr, entryStake, fee), contestCall(taskAddr, 'submitEntry', [BigInt(workerAgentId), workURI], fee)] };
}

/** Entrant withdraws a pending Contest entry and reclaims the flat $1 stake. */
export function buildWithdrawEntry({ taskAddr, usdc, feeCurrency }) {
  return { steps: [contestCall(taskAddr, 'withdrawEntry', [], feeAdapter(feeCurrency, usdc))] };
}

/** Poster early-closes the entry window. */
export function buildCloseEntries({ taskAddr, usdc, feeCurrency }) {
  return { steps: [contestCall(taskAddr, 'closeEntries', [], feeAdapter(feeCurrency, usdc))] };
}

/** Poster picks the winning entry → full budget to the winner. */
export function buildSelectWinner({ taskAddr, winner, usdc, feeCurrency }) {
  return {
    steps: [
      contestCall(taskAddr, 'selectWinner', [winner], feeAdapter(feeCurrency, usdc), REPUTATION_SETTLEMENT_EXTRA_GAS),
    ],
  };
}

/** Selection window elapsed without a winner: permissionless poster + entrant refund. */
export function buildExpireContest({ taskAddr, usdc, feeCurrency }) {
  return { steps: [contestCall(taskAddr, 'expireContest', [], feeAdapter(feeCurrency, usdc))] };
}
