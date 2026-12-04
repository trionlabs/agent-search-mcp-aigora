import { describe, expect, it } from 'vitest';
import {
  CUSTOM_JUDGE_MIN_BUDGET_USD6,
  JudgeSelectionError,
  ZERO_JUDGE_ADDRESS,
  judgeOptionAvailability,
  normalizeDirectJudge,
  normalizeJudgeAddress,
  prepareJudgeSelection,
  sameJudgeAddress,
} from '../src/judgeSelection.js';

const CHAIN_ID = 42220;
const JUDGE_LOWER = '0xde709f2102306220921060314715629080e2fb77';
const JUDGE = '0xde709f2102306220921060314715629080e2fb77';
const POSTER = '0x27b1fdb04752bbc536007a920d24acb045561c26';
const OTHER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const usd = (value) => BigInt(value) * 1_000_000n;
const eligible = (address = JUDGE, chainId = CHAIN_ID) => ({
  status: 'eligible',
  chainId,
  address,
});

describe('judge address normalization', () => {
  it('accepts lower-case and correct checksum forms, returning the checksum form', () => {
    expect(normalizeJudgeAddress(JUDGE_LOWER)).toBe(JUDGE);
    expect(normalizeJudgeAddress(`  ${OTHER}  `)).toBe(OTHER);
    expect(sameJudgeAddress(JUDGE.toUpperCase(), JUDGE)).toBe(false);
    expect(sameJudgeAddress(JUDGE_LOWER, JUDGE)).toBe(true);
  });

  it('rejects malformed and incorrectly checksummed mixed-case addresses', () => {
    expect(normalizeJudgeAddress('not-an-address')).toBeNull();
    expect(normalizeJudgeAddress('0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')).toBeNull();
    expect(normalizeJudgeAddress(null)).toBeNull();
  });
});

describe('judge option availability', () => {
  it('keeps Aigora structural in Direct and gates custom at the exact $100 boundary', () => {
    expect(judgeOptionAvailability({ mode: 'Direct', budgetUsd6: usd(99) })).toMatchObject({
      aigora: { enabled: true },
      custom: { enabled: false, reason: 'aigora_required_sub100' },
    });
    expect(judgeOptionAvailability({ mode: 'Direct', budgetUsd6: CUSTOM_JUDGE_MIN_BUDGET_USD6 })).toMatchObject({
      custom: { enabled: true, reason: null },
    });
  });

  it('separates the Day-1 disabled peer pool from the future V2 capability', () => {
    expect(judgeOptionAvailability({ mode: 'Direct', budgetUsd6: usd(100) }).random)
      .toEqual({ enabled: false, reason: 'random_pool_day1_unavailable' });
    expect(judgeOptionAvailability({ mode: 'Direct', budgetUsd6: usd(100), randomPoolCapability: true }).random)
      .toEqual({ enabled: true, reason: null });
  });

  it('exposes no judge option for Contest', () => {
    expect(judgeOptionAvailability({ mode: 'Contest', budgetUsd6: usd(100) })).toEqual({
      aigora: { enabled: false, reason: 'contest_has_no_judge' },
      custom: { enabled: false, reason: 'contest_has_no_judge' },
      random: { enabled: false, reason: 'contest_has_no_judge' },
    });
  });
});

describe('normalizeDirectJudge', () => {
  it('encodes missing or explicit zero as the Aigora default', () => {
    expect(normalizeDirectJudge({ budgetUsd6: usd(50) })).toBe(ZERO_JUDGE_ADDRESS);
    expect(normalizeDirectJudge({ budgetUsd6: usd(50), judge: ZERO_JUDGE_ADDRESS })).toBe(ZERO_JUDGE_ADDRESS);
  });

  it('normalizes a valid $100+ custom judge and rejects forbidden inputs', () => {
    expect(normalizeDirectJudge({ budgetUsd6: usd(100), judge: JUDGE_LOWER })).toBe(JUDGE);
    expect(() => normalizeDirectJudge({ budgetUsd6: usd(99), judge: JUDGE }))
      .toThrow(expect.objectContaining({ code: 'aigora_required_sub100' }));
    expect(() => normalizeDirectJudge({ budgetUsd6: usd(100), judge: 'bad' }))
      .toThrow(expect.objectContaining({ code: 'invalid_judge_address' }));
    expect(() => normalizeDirectJudge({ budgetUsd6: usd(100), judge: POSTER, posterAddress: POSTER }))
      .toThrow(expect.objectContaining({ code: 'poster_cannot_be_judge' }));
    expect(JudgeSelectionError.prototype).toBeInstanceOf(Error);
  });
});

describe('prepareJudgeSelection', () => {
  it('prepares the Direct Aigora default as address(0)', () => {
    expect(prepareJudgeSelection({
      mode: 'Direct',
      selection: 'aigora',
      budgetUsd6: usd(25),
      chainId: CHAIN_ID,
    })).toEqual({
      ready: true,
      selection: 'aigora',
      judge: ZERO_JUDGE_ADDRESS,
      customAddress: '',
      reason: null,
    });
  });

  it('prepares only an exact-chain, exact-address eligible custom judge', () => {
    expect(prepareJudgeSelection({
      mode: 'Direct',
      selection: 'custom',
      budgetUsd6: usd(100),
      chainId: CHAIN_ID,
      customAddress: JUDGE_LOWER,
      posterAddress: POSTER,
      eligibility: eligible(),
    })).toEqual({
      ready: true,
      selection: 'custom',
      judge: JUDGE,
      customAddress: JUDGE,
      reason: null,
    });

    for (const stale of [eligible(OTHER), eligible(JUDGE, 11142220)]) {
      expect(prepareJudgeSelection({
        mode: 'Direct',
        selection: 'custom',
        budgetUsd6: usd(100),
        chainId: CHAIN_ID,
        customAddress: JUDGE,
        posterAddress: POSTER,
        eligibility: stale,
      })).toMatchObject({ ready: false, reason: 'eligibility_scope_mismatch' });
    }
  });

  it.each([
    ['invalid address', { customAddress: 'bad', posterAddress: POSTER, eligibility: eligible() }, 'invalid_judge_address'],
    ['zero address', { customAddress: ZERO_JUDGE_ADDRESS, posterAddress: POSTER, eligibility: eligible() }, 'zero_is_aigora_default'],
    ['poster self-judge', { customAddress: POSTER, posterAddress: POSTER, eligibility: eligible(POSTER) }, 'poster_cannot_be_judge'],
    ['sub-$100', { customAddress: JUDGE, posterAddress: POSTER, eligibility: eligible(), budgetUsd6: usd(99) }, 'aigora_required_sub100'],
    ['vault/registry ineligible', { customAddress: JUDGE, posterAddress: POSTER, eligibility: { ...eligible(), status: 'ineligible', reason: 'vault_ineligible' } }, 'vault_ineligible'],
  ])('blocks %s', (_label, override, reason) => {
    expect(prepareJudgeSelection({
      mode: 'Direct',
      selection: 'custom',
      budgetUsd6: usd(100),
      chainId: CHAIN_ID,
      ...override,
    })).toMatchObject({ ready: false, judge: null, customAddress: '', reason });
  });

  it('clears a stale custom address on Contest and does not revive it on a new Direct default', () => {
    const contest = prepareJudgeSelection({
      mode: 'Contest',
      selection: 'custom',
      budgetUsd6: usd(100),
      chainId: CHAIN_ID,
      customAddress: JUDGE,
      posterAddress: POSTER,
      eligibility: eligible(),
    });
    expect(contest).toEqual({
      ready: true,
      selection: 'none',
      judge: null,
      customAddress: '',
      reason: null,
    });
    expect(prepareJudgeSelection({
      mode: 'Direct',
      budgetUsd6: usd(100),
      chainId: CHAIN_ID,
      customAddress: contest.customAddress,
      posterAddress: POSTER,
    })).toMatchObject({ ready: true, selection: 'aigora', judge: ZERO_JUDGE_ADDRESS, customAddress: '' });
  });

  it('blocks random on Day 1 and marks the future V2 encoder explicitly when capability exists', () => {
    expect(prepareJudgeSelection({
      mode: 'Direct',
      selection: 'random',
      budgetUsd6: usd(100),
    })).toMatchObject({ ready: false, reason: 'random_pool_day1_unavailable' });
    expect(prepareJudgeSelection({
      mode: 'Direct',
      selection: 'random',
      budgetUsd6: usd(100),
      randomPoolCapability: true,
    })).toMatchObject({ ready: true, selection: 'random', judge: null, encoder: 'random_pool_v2' });
  });
});
