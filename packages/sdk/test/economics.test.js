import { describe, expect, it } from 'vitest';
import {
  AIGORA_JUDGE_FEE_BPS,
  budgetBounds,
  commit,
  contestBreakdown,
  directBreakdown,
  isQuintile,
  parseUsd,
  platformFee,
  toUsd,
} from '../src/index.js';

// Pins the AigoraEconomics canon (contracts/src/lib/AigoraEconomics.sol). These golden values MUST match
// services/mcp/src/intents/economics.js + the Solidity test — drift here means a client tx would revert.

const usd = (n) => BigInt(n) * 1_000_000n;

describe('economics canon', () => {
  it('commit = 10% clamped to [$1, $100]', () => {
    expect(commit(usd(5))).toBe(usd(1)); // 10% of $5 = $0.5 < $1 floor
    expect(commit(usd(50))).toBe(usd(5)); // 10% within band
    expect(commit(usd(2000))).toBe(usd(100)); // 10% of $2000 = $200 > $100 cap
  });

  it('platformFee = 5%', () => {
    expect(platformFee(usd(100))).toBe(usd(5));
  });

  it('directBreakdown sums escrow + firstTaskFee into approveTotal', () => {
    const b = directBreakdown({ budget: usd(50), firstTask: true });
    expect(b).toMatchObject({ mode: 'Direct', budget: usd(50), commit: usd(5), platformFee: 2_500_000n, judgeFee: usd(5), firstTaskFee: usd(1) });
    expect(b.escrow).toBe(usd(50) + usd(5) + 2_500_000n + usd(5)); // budget + commit + platformFee + judgeFee
    expect(b.approveTotal).toBe(b.escrow + usd(1));
  });

  it('pins the AD-062 rate and ignores stale per-task caller data', () => {
    expect(AIGORA_JUDGE_FEE_BPS).toBe(1_000n);
    expect(directBreakdown(
      /** @type {any} */ ({ budget: usd(100), judgeFeeBps: 2_000n }),
    ).judgeFee).toBe(usd(10));
  });

  it('contestBreakdown has no commit/judge fee (AD-052 §B)', () => {
    const b = contestBreakdown({ budget: usd(100), firstTask: false });
    expect(b.escrow).toBe(usd(105)); // budget + 5% platformFee
    expect(b.approveTotal).toBe(usd(105));
    expect(b.entryStake).toBe(usd(1));
  });

  it('budgetBounds: unverified ≤ $99, verified ≤ $1000, floor $10', () => {
    expect(budgetBounds(false)).toEqual({ min: usd(10), max: 99_000_000n });
    expect(budgetBounds(true)).toEqual({ min: usd(10), max: usd(1000) });
  });

  it('parseUsd / toUsd / isQuintile', () => {
    expect(parseUsd('30.00')).toBe(usd(30));
    expect(parseUsd('30.5')).toBe(30_500_000n);
    expect(parseUsd('nope')).toBeNull();
    expect(toUsd(62_500_000n)).toBe('62.50');
    expect(isQuintile(5_000n)).toBe(true);
    expect(isQuintile(5_001n)).toBe(false);
  });
});
