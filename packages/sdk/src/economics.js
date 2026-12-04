// Canonical Aigora bounty money-math — a JS port of contracts/src/lib/AigoraEconomics.sol (the on-chain
// source of truth). MUST stay byte-identical in VALUES to services/mcp/src/intents/economics.js (the
// server tx-intent path) — both are cross-checked against contracts/test/lib/AigoraEconomics.t.sol golden
// values (see test/economics.test.js, which pins the canon table). ALL amounts are USDC base units
// (6 decimals) as BigInt, so integer division matches Solidity EXACTLY and the values feed viem uint256/
// uint96 encoding without float rounding. This is the CLIENT-side home (M8 form + M7 preview); the contract
// is the ultimate arbiter (a wrong amount reverts), and these tests guard against drift from the canon.

export const USDC = 1_000_000n; // $1 in 6-decimal base units
export const BPS_DENOMINATOR = 10_000n;
export const COMMIT_BPS = 1_000n; // 10%
export const COMMIT_FLOOR = 1_000_000n; // $1
export const COMMIT_CAP = 100_000_000n; // $100
export const PLATFORM_FEE_BPS = 500n; // 5%
// AD-062 release-canonical client rate. This is deliberately NOT caller-configurable per task:
// Operations must publish a coordinated client release carrying a new global before changing the Hub.
export const AIGORA_JUDGE_FEE_BPS = 1_000n;
export const FIRST_TASK_FEE = 1_000_000n; // $1 non-refundable (AD-053)
export const MIN_BUDGET = 10_000_000n; // $10 floor
export const SUB_HUNDRED_CAP = 99_000_000n; // $99 unverified ceiling
export const MAX_BUDGET_VERIFIED = 1_000_000_000n; // $1000
export const QUINTILES = [0n, 2_500n, 5_000n, 7_500n, 10_000n];

/** 10% of budget clamped to [$1, $100] — the symmetric poster/worker commit (AD-047). */
export function commit(budget) {
  const c = (budget * COMMIT_BPS) / BPS_DENOMINATOR;
  if (c < COMMIT_FLOOR) return COMMIT_FLOOR;
  if (c > COMMIT_CAP) return COMMIT_CAP;
  return c;
}

/** 5% platform fee on the budget (AD-052) — the only fee that ever reaches the treasury. */
export function platformFee(budget) {
  return (budget * PLATFORM_FEE_BPS) / BPS_DENOMINATOR;
}

/** Judge fee at the given bps (default 1000 = 10%). @param {bigint} budget @param {bigint} bps */
export function judgeFee(budget, bps) {
  return (budget * bps) / BPS_DENOMINATOR;
}

/** True iff bps ∈ {0, 2500, 5000, 7500, 10000} — the quintile ruling domain (AD-040 / AD-052). */
export function isQuintile(bps) {
  return QUINTILES.includes(bps);
}

/** Budget bounds for a poster tier (AD-052/053): ≥ $10; ≤ $99 unverified / ≤ $1000 verified. */
export function budgetBounds(verified) {
  return { min: MIN_BUDGET, max: verified ? MAX_BUDGET_VERIFIED : SUB_HUNDRED_CAP };
}

/** In-range for the poster tier. */
export function isBudgetInRange(budget, verified) {
  const { min, max } = budgetBounds(verified);
  return budget >= min && budget <= max;
}

/**
 * Direct-mode cost breakdown, mirroring AigoraFactory.postTask funding (escrow → clone + firstTaskFee →
 * treasury under one approve).
 * @param {{ budget: bigint, firstTask?: boolean }} p
 */
export function directBreakdown(p) {
  const budget = p.budget;
  const c = commit(budget);
  const pf = platformFee(budget);
  const jf = judgeFee(budget, AIGORA_JUDGE_FEE_BPS);
  const ftf = p.firstTask ? FIRST_TASK_FEE : 0n;
  const escrow = budget + c + pf + jf;
  return { mode: 'Direct', budget, commit: c, platformFee: pf, judgeFee: jf, firstTaskFee: ftf, escrow, treasury: ftf, approveTotal: escrow + ftf };
}

/**
 * Contest-mode cost breakdown, mirroring AigoraFactory.postContest (no commit, no judge fee — AD-052 §B).
 * @param {{ budget: bigint, firstTask?: boolean }} p
 */
export function contestBreakdown(p) {
  const budget = p.budget;
  const pf = platformFee(budget);
  const ftf = p.firstTask ? FIRST_TASK_FEE : 0n;
  const escrow = budget + pf;
  return { mode: 'Contest', budget, platformFee: pf, firstTaskFee: ftf, entryStake: USDC, escrow, treasury: ftf, approveTotal: escrow + ftf };
}

/** Parse a decimal USD STRING ("30", "30.5", "30.00", up to 6 dp) to USDC base units — integer math, no
 * float. Returns null on a malformed / negative / over-6dp string. */
export function parseUsd(str) {
  const m = String(str).trim().match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) return null;
  const whole = BigInt(m[1]);
  const frac = (m[2] ?? '').padEnd(6, '0');
  return whole * USDC + BigInt(frac);
}

/** Format a USDC base-unit BigInt as a "12.34" string (6 → 2 dp display, truncated). */
export function toUsd(v) {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / USDC;
  const cents = ((a % USDC) * 100n) / USDC;
  return `${neg ? '-' : ''}${whole}.${cents.toString().padStart(2, '0')}`;
}
