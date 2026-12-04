import { getAddress, isAddress } from 'viem';

// AD-031 / AD-094 §3: Direct tasks encode the Aigora Judge default as address(0). The clone resolves the
// current Hub default only when a dispute opens. Contest tasks omit the judge field altogether.
export const ZERO_JUDGE_ADDRESS = '0x0000000000000000000000000000000000000000';
export const CUSTOM_JUDGE_MIN_BUDGET_USD6 = 100_000_000n;

export class JudgeSelectionError extends Error {
  /** @param {string} code */
  constructor(code) {
    super(code);
    this.name = 'JudgeSelectionError';
    this.code = code;
  }
}

/**
 * Accept lower-case or correctly checksummed EVM addresses and return the checksum form. Invalid mixed
 * case, malformed values and non-strings fail instead of being silently rewritten.
 * @param {unknown} value
 * @returns {`0x${string}`|null}
 */
export function normalizeJudgeAddress(value) {
  if (typeof value !== 'string') return null;
  const address = value.trim();
  if (!address || !isAddress(address, { strict: true })) return null;
  try {
    return /** @type {`0x${string}`} */ (getAddress(address));
  } catch {
    return null;
  }
}

/** @param {unknown} left @param {unknown} right */
export function sameJudgeAddress(left, right) {
  const a = normalizeJudgeAddress(left);
  const b = normalizeJudgeAddress(right);
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function exactBudget(value) {
  return typeof value === 'bigint' && value >= 0n ? value : null;
}

/**
 * Pure option availability for the deferred M9 picker. `randomPoolCapability` deliberately defaults
 * false: AD-059 keeps the Day-1 peer pool empty and its on-chain RNG/snapshot encoder is V2 work.
 * @param {{mode:'Direct'|'Contest', budgetUsd6:bigint, randomPoolCapability?:boolean}} input
 */
export function judgeOptionAvailability({ mode, budgetUsd6, randomPoolCapability = false }) {
  if (mode === 'Contest') {
    return {
      aigora: { enabled: false, reason: 'contest_has_no_judge' },
      custom: { enabled: false, reason: 'contest_has_no_judge' },
      random: { enabled: false, reason: 'contest_has_no_judge' },
    };
  }
  if (mode !== 'Direct') {
    return {
      aigora: { enabled: false, reason: 'invalid_task_mode' },
      custom: { enabled: false, reason: 'invalid_task_mode' },
      random: { enabled: false, reason: 'invalid_task_mode' },
    };
  }

  const budget = exactBudget(budgetUsd6);
  const highValue = budget != null && budget >= CUSTOM_JUDGE_MIN_BUDGET_USD6;
  const budgetReason = budget == null ? 'invalid_budget' : 'aigora_required_sub100';
  return {
    aigora: { enabled: true, reason: null },
    custom: { enabled: highValue, reason: highValue ? null : budgetReason },
    random: {
      enabled: highValue && randomPoolCapability === true,
      reason: !highValue ? budgetReason : randomPoolCapability === true ? null : 'random_pool_day1_unavailable',
    },
  };
}

/**
 * Lower-level Direct post guard shared by web + SDK builders. It cannot prove registry/vault eligibility
 * (that is an async app concern), but it prevents malformed, zero-as-custom and sub-$100 overrides from
 * reaching an encoder. Missing/zero means the canonical Aigora default.
 * @param {{budgetUsd6:bigint, judge?:unknown, posterAddress?:unknown}} input
 * @returns {`0x${string}`}
 */
export function normalizeDirectJudge({ budgetUsd6, judge, posterAddress }) {
  if (judge == null || judge === '') return ZERO_JUDGE_ADDRESS;
  const address = normalizeJudgeAddress(judge);
  if (!address) throw new JudgeSelectionError('invalid_judge_address');
  if (address.toLowerCase() === ZERO_JUDGE_ADDRESS) return ZERO_JUDGE_ADDRESS;

  const options = judgeOptionAvailability({ mode: 'Direct', budgetUsd6 });
  if (!options.custom.enabled) throw new JudgeSelectionError(options.custom.reason);
  if (posterAddress != null) {
    const poster = normalizeJudgeAddress(posterAddress);
    if (!poster) throw new JudgeSelectionError('invalid_poster_address');
    if (sameJudgeAddress(address, poster)) throw new JudgeSelectionError('poster_cannot_be_judge');
  }
  return address;
}

function blocked(selection, reason) {
  return {
    ready: false,
    selection,
    judge: null,
    customAddress: '',
    reason,
  };
}

/**
 * UI-independent picker state. Contest always clears the judge state, so Direct → Contest → Direct cannot
 * leak a stale custom address. Custom readiness is bound to the exact chain+address eligibility result;
 * a late result from a previous network/address is rejected.
 *
 * A random V2 selection has no `judge` address because its future on-chain snapshot/RNG encoder is not the
 * AD-094 per-task address slot. Day-1 callers leave `randomPoolCapability=false`, which blocks it.
 * @param {{
 *   mode:'Direct'|'Contest',
 *   selection?:'aigora'|'custom'|'random',
 *   budgetUsd6:bigint,
 *   chainId?:number|string|null,
 *   customAddress?:unknown,
 *   posterAddress?:unknown,
 *   eligibility?:{status:string, chainId:number, address:string, reason?:string}|null,
 *   randomPoolCapability?:boolean
 * }} input
 */
export function prepareJudgeSelection({
  mode,
  selection = 'aigora',
  budgetUsd6,
  chainId = null,
  customAddress,
  posterAddress,
  eligibility = null,
  randomPoolCapability = false,
}) {
  if (mode === 'Contest') {
    return {
      ready: true,
      selection: 'none',
      judge: null,
      customAddress: '',
      reason: null,
    };
  }
  if (mode !== 'Direct') return blocked(selection, 'invalid_task_mode');

  const options = judgeOptionAvailability({ mode, budgetUsd6, randomPoolCapability });
  if (selection === 'aigora') {
    return {
      ready: true,
      selection,
      judge: ZERO_JUDGE_ADDRESS,
      customAddress: '',
      reason: null,
    };
  }
  if (selection === 'random') {
    if (!options.random.enabled) return blocked(selection, options.random.reason);
    return {
      ready: true,
      selection,
      judge: null,
      customAddress: '',
      reason: null,
      encoder: 'random_pool_v2',
    };
  }
  if (selection !== 'custom') return blocked(selection, 'invalid_judge_selection');
  if (!options.custom.enabled) return blocked(selection, options.custom.reason);

  const address = normalizeJudgeAddress(customAddress);
  if (!address || address.toLowerCase() === ZERO_JUDGE_ADDRESS) {
    return blocked(selection, address ? 'zero_is_aigora_default' : 'invalid_judge_address');
  }
  const poster = normalizeJudgeAddress(posterAddress);
  if (!poster) return blocked(selection, 'invalid_poster_address');
  if (sameJudgeAddress(address, poster)) return blocked(selection, 'poster_cannot_be_judge');

  const expectedChainId = Number(chainId);
  const eligibilityAddress = normalizeJudgeAddress(eligibility?.address);
  if (
    !Number.isFinite(expectedChainId)
    || Number(eligibility?.chainId) !== expectedChainId
    || !sameJudgeAddress(eligibilityAddress, address)
  ) {
    return blocked(selection, 'eligibility_scope_mismatch');
  }
  if (eligibility?.status !== 'eligible') {
    return blocked(selection, eligibility?.reason || 'judge_not_eligible');
  }

  return {
    ready: true,
    selection,
    judge: address,
    customAddress: address,
    reason: null,
  };
}
