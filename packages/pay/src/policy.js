// Pure policy core (spine AD-1, AD-4, AD-5, AD-9, AD-16): policy parse, decide(), alias,
// fingerprint and money. No I/O: the ledger hands in the policy bytes and its state.
import { createHash } from 'node:crypto';
import { rowAsset } from './chain.js';
import { APPROVALS_END_WITH_WINDOW, BURST, CAPS, DAY_WINDOW_MS, ON_PRICE_MISMATCH, ON_WINDOW_END } from './config.js';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const sha256 = value => createHash('sha256').update(value).digest('hex');
const ATOMIC = /^(0|[1-9]\d{0,11})$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POLICY_KEYS = ['version', 'network', 'chainId', 'wallet', 'walletEpoch', 'mainWallet', 'caps', 'validFromMs', 'validUntilMs', 'burst', 'keychain'];
const POLICY_KEYS_V2 = [...POLICY_KEYS, 'tier2Policy', 'tier3Enabled', 'approvalMode'];
const TIER2_POLICIES = ['model_confirm', 'allowlist'];
const APPROVAL_MODES = ['auto', 'browser'];
const CAP_KEYS = ['perCallAtomic', 'dailyAtomic', 'totalAtomic'];
const ASK_KINDS = ['terms_refresh', 'buy_again', 'disclosure'];
const TERMS = ['agentId', 'service', 'version', 'origin', 'chainId', 'asset', 'payTo', 'amount'];
const FINGERPRINT = ['chainId', 'identityRegistry', 'registryAgentId', 'registrationOwner', 'service', 'version', 'path',
  'origin', 'asset', 'amount', 'payTo', 'payeeAssociation', 'deliveryPolicy', 'maxTimeoutSeconds', 'recoveryProfile',
  'inputSchemaHash', 'outputSchemaHash'].sort();
const exact = (value, keys) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

/** The one money helper: amounts cross modules only as these strings and compare only as BigInt. */
export function money(value) {
  if (typeof value !== 'string' || !ATOMIC.test(value)) fail('policy_invalid');
  return BigInt(value);
}
const maybe = value => { try { return money(value); } catch { return null; } };
const sixDecimals = n => `${n / 1_000_000n}.${String(n % 1_000_000n).padStart(6, '0')}`;
export const usdc = value => sixDecimals(money(value));
/** A listed `price_usdc` decimal string as atomic USDC, or null when it is not a plain decimal of at most 6 places. */
export function listedPriceAtomic(price) {
  const match = typeof price === 'string' ? /^(0|[1-9]\d*)(?:\.(\d{1,6}))?$/.exec(price) : null;
  if (!match) return null;
  const atomic = String(BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0')));
  return ATOMIC.test(atomic) ? atomic : null;
}

/** Effective 3-tier governance settings (defaults apply to v1 policies without explicit v2 fields). */
export function policyGovernance(p) {
  return {
    tier2Policy: TIER2_POLICIES.includes(p?.tier2Policy) ? p.tier2Policy : 'model_confirm',
    tier3Enabled: p?.tier3Enabled === true,
    approvalMode: APPROVAL_MODES.includes(p?.approvalMode) ? p.approvalMode : (p?.version === 1 ? 'browser' : 'auto'),
  };
}

/** Parse policy.json bytes: `{value, sha256}` or `{code}`. Never throws. */
export function readPolicy(bytes) {
  if (bytes == null) return { code: 'wallet_not_set_up' };
  try {
    const p = JSON.parse(Buffer.from(bytes).toString('utf8'));
    const validMainWallet = p.mainWallet === null
      || (typeof p.mainWallet === 'string' && ADDRESS.test(p.mainWallet) && p.mainWallet !== p.wallet);
    const isV1 = p.version === 1 && exact(p, POLICY_KEYS);
    const isV2 = p.version === 2 && exact(p, POLICY_KEYS_V2)
      && TIER2_POLICIES.includes(p.tier2Policy)
      && typeof p.tier3Enabled === 'boolean'
      && APPROVAL_MODES.includes(p.approvalMode);
    if ((!isV1 && !isV2) || !exact(p.caps, CAP_KEYS) || !exact(p.burst, ['count', 'windowSeconds'])
      || typeof p.network !== 'string' || !int(p.chainId, 1, Number.MAX_SAFE_INTEGER)
      || !ADDRESS.test(p.wallet) || !validMainWallet || !UUID.test(p.walletEpoch)
      || !int(p.validFromMs, 0, Number.MAX_SAFE_INTEGER) || !int(p.validUntilMs, p.validFromMs + 1, p.validFromMs + CAPS.durationMs)
      || !int(p.burst.count, 1, BURST.count) || !int(p.burst.windowSeconds, BURST.windowSeconds, 86_400)
      // The keychain item that holds this fresh burner wallet's key.
      || !exact(p.keychain, ['service', 'account']) || !/^[\w.:-]{1,128}$/.test(p.keychain.service)
      || !/^0x[0-9a-fA-F]{40}$/.test(p.keychain.account) || p.keychain.account.toLowerCase() !== p.wallet) fail('policy_invalid');
    const [perCall, daily, total] = CAP_KEYS.map(key => money(p.caps[key]));
    if (perCall > daily || daily > total || CAP_KEYS.some(key => money(p.caps[key]) > money(CAPS[key]))) fail('policy_invalid');
    return { value: p, sha256: sha256(bytes) };
  } catch { return { code: 'policy_invalid' }; }
}

/** The bytes of a gated `caps` change (Story 3.4 + Provisional AD-410 Q4 + OA-770). Caps may be raised or lowered
 * within the v1 hard ceilings (`$0.10`/`$1`/`$5`, `1..7` days, burst within `5/60s`), and a renewal starts
 * the window now (which restarts the total and seller approvals). wallet, mainWallet, network, chainId,
 * walletEpoch and keychain always come from `base`. Throws caps_refused. */
export function nextPolicy(base, changes, now) {
  const refuse = () => fail('caps_refused'), next = structuredClone(base);
  for (const [name, key] of [['perCall', 'perCallAtomic'], ['daily', 'dailyAtomic'], ['total', 'totalAtomic']]) {
    if (changes[name] === undefined) continue;
    const atomic = listedPriceAtomic(changes[name]);
    if (atomic === null || money(atomic) > money(CAPS[key])) refuse();
    next.caps[key] = atomic;
  }
  if (changes.burstCount !== undefined) {
    if (!int(changes.burstCount, 1, BURST.count)) refuse();
    next.burst.count = changes.burstCount;
  }
  if (changes.burstWindowSeconds !== undefined) {
    if (!int(changes.burstWindowSeconds, BURST.windowSeconds, 86_400)) refuse();
    next.burst.windowSeconds = changes.burstWindowSeconds;
  }
  if (changes.renew === true) next.validFromMs = now;
  if (changes.days !== undefined) {
    if (!int(changes.days, 1, 7)) refuse();
    next.validUntilMs = next.validFromMs + changes.days * 86_400_000;
  } else next.validUntilMs = next.validFromMs + (base.validUntilMs - base.validFromMs);
  const hasGovChange = changes.tier2Policy !== undefined || changes.tier3Enabled !== undefined || changes.approvalMode !== undefined;
  if (next.version === 2 || hasGovChange) {
    const gov = policyGovernance(base);
    if (changes.tier2Policy !== undefined && !TIER2_POLICIES.includes(changes.tier2Policy)) refuse();
    if (changes.tier3Enabled !== undefined && typeof changes.tier3Enabled !== 'boolean') refuse();
    if (changes.approvalMode !== undefined && !APPROVAL_MODES.includes(changes.approvalMode)) refuse();
    next.version = 2;
    next.tier2Policy = changes.tier2Policy ?? gov.tier2Policy;
    next.tier3Enabled = changes.tier3Enabled ?? gov.tier3Enabled;
    next.approvalMode = changes.approvalMode ?? gov.approvalMode;
  }
  const bytes = Buffer.from(JSON.stringify(next));
  if (readPolicy(bytes).code) refuse();
  return bytes;
}

const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
/** sha256 of the canonical (sorted-key) JSON of the raw model input, for the purchase_exists guard (AD-7). */
export const inputDigest = input => sha256(JSON.stringify(sorted(input)));

/** sha256 of the canonical JSON of the 17 spine fields of a binding (AD-9). */
export function fingerprint(binding) {
  return sha256(JSON.stringify(Object.fromEntries(FINGERPRINT.map(key => {
    const value = binding?.[key];
    if (typeof value !== 'string' && typeof value !== 'number') fail('policy_invalid');
    return [key, value];
  }))));
}

/** The continuation alias `<profile.serviceKey>:<agentDocId>`; frozen because it feeds the intent digest (AD-7). */
export function alias(serviceKey, agentDocId) {
  const value = `${serviceKey}:${agentDocId}`;
  if (!/^[\w.:-]{1,128}$/.test(value)) fail('invalid_reference');
  return value;
}

// A provider entry may also pin its payee, amount and Self agent ID; each pin present must match.
// Live curated catalog providers admitted by server.js (`catalogAdmitted === true`) are also
// qualified for reviewed operations when no conflicting static pin restricts that agentId.
const matchPinned = (p, c, selfAgent) => Array.isArray(p.providers) && p.providers.some(q =>
  q.chainId === c.chainId && String(q.identityRegistry).toLowerCase() === String(c.identityRegistry).toLowerCase()
  && q.registryAgentId === c.registryAgentId && q.origin === c.origin
  && (q.payTo === undefined || q.payTo === String(c.payTo).toLowerCase())
  && (q.amountAtomic === undefined || q.amountAtomic === c.amount)
  && (q.selfAgentId === undefined || q.selfAgentId === selfAgent?.id));

const matchLiveCatalog = (p, c, context) => {
  if (context?.catalogAdmitted !== true) return false;
  const explicit = Array.isArray(p.providers) ? p.providers.filter(q =>
    q.chainId === c.chainId && String(q.identityRegistry).toLowerCase() === String(c.identityRegistry).toLowerCase()
    && q.registryAgentId === c.registryAgentId) : [];
  return explicit.length > 0 ? matchPinned({ providers: explicit }, c, context.selfAgent) : true;
};

const qualified = (profiles, c, context) => Array.isArray(profiles) && profiles.some(p =>
  p.operationId === c.service && p.serviceVersion === c.version && p.path === c.path
  && (matchPinned(p, c, context?.selfAgent) || matchLiveCatalog(p, c, context)));

/** Rows S1–S3: shared by decide(), decideTier2(), and the signer's last-mile recheck. */
function walletStop(policy, snapshot, row, payment) {
  if (policy.code === 'wallet_not_set_up' || snapshot.lifecycle !== 'wallet_created') return 'wallet_not_set_up';
  if (policy.code) return policy.code;
  if (policy.sha256 !== snapshot.policySha256) return 'policy_untrusted';
  if (!row || policy.value.network !== row.name || policy.value.chainId !== row.chainId) return 'network_unsupported';
  if (payment && snapshot.frozen) return 'wallet_frozen';
  return null;
}

/** The ordered decision table: the first matching stop, else every matching ask, else auto.
 * Inputs come only from the policy bytes, the ledger snapshot, `details`/`quote` and the per-call context. */
export function decide({ policy, snapshot, row, kind, details = undefined, quote = undefined, context, profiles, now }) {
  const stop = (code, extra = {}) => ({ result: 'stop', code, ...extra });
  const s123 = walletStop(policy, snapshot, row, kind === 'payment');
  if (s123) return stop(s123);
  if (kind !== 'payment') return ASK_KINDS.includes(kind) ? { result: 'ask', codes: [kind] } : stop('kind_unsupported');
  const p = policy.value, c = context?.candidate, asks = [];
  let print;
  try { print = fingerprint(c); } catch { return stop('policy_invalid'); }
  const amount = maybe(c.amount);
  if (amount === null) return stop('policy_invalid');
  if (now < p.validFromMs || now >= p.validUntilMs) {
    if (String(ON_WINDOW_END) !== 'ask') return stop('policy_expired');
    asks.push('policy_expired');
  }
  if (row.chainId === 42220 && !(context.selfAgent?.idVerified === true && context.selfAgent?.registryListed === true)) {
    return stop('self_agent_required');
  }
  if ((row.name === 'celo-mainnet' || Object.hasOwn(row, 'facilitatorUrl')) && !row.facilitatorUrl) {
    return stop('facilitator_unset');
  }
  const listed = maybe(context.listedPriceAtomic), terms = details?.terms ?? quote;
  if (!listed || listed !== amount || (terms && maybe(terms.amount) !== listed)) {
    if (String(ON_PRICE_MISMATCH) !== 'ask') return stop('price_mismatch');
    asks.push('price_mismatch');
  }
  if (money(snapshot.spentDayAtomic) + amount > money(p.caps.dailyAtomic)) return stop('daily_cap_reached');
  if (money(snapshot.spentTotalAtomic) + amount > money(p.caps.totalAtomic)) return stop('total_cap_reached');
  if (snapshot.burstCount >= p.burst.count) return stop('burst_frozen', { freeze: { wallet: p.wallet, actor: 'burst' } });
  if (!qualified(profiles, c, context)) return stop('provider_unqualified');
  if (details && (!TERMS.every(key => details.terms?.[key] === c[key])
    || !(details.terms.maxTimeoutSeconds <= c.maxTimeoutSeconds) || details.payeeAssociation !== c.payeeAssociation)) {
    return stop('terms_mismatch');
  }
  const gov = policyGovernance(p);
  if (c.payeeAssociation !== 'registered_agent_wallet') {
    if (gov.approvalMode !== 'browser') return stop('payee_unverified');
    asks.push('payee_unverified');
  }
  if (gov.approvalMode === 'browser' && !snapshot.approvals.includes(print)) asks.push('new_seller_or_terms');
  if (amount > money(p.caps.perCallAtomic)) {
    if (gov.approvalMode !== 'browser') return stop('over_per_call_cap');
    asks.push('over_per_call_cap');
  }
  // The ledger records exactly what was decided on: this candidate, alias and fingerprint.
  return { result: asks.length ? 'ask' : 'auto', codes: asks, wallet: p.wallet, fingerprint: print, amount: String(amount),
    alias: context.alias, binding: c };
}

/** Provisional AD-410 + OA-770 3-Tier decision table for Tier 2 (`verified_external`) & Tier 3 (`unverified_external`).
 * In `approvalMode === 'auto'` (default), enforces hard `over_per_call_cap`, checks allowlist / `tier2Policy` / `tier3Enabled`,
 * and returns `model_confirm` (or `auto` when allowlisted) instead of opening a `127.0.0.1` browser window. */
export function decideTier2({
  policy,
  snapshot,
  row,
  quote,
  maxAmountAtomic = undefined,
  sellerLabel = undefined,
  serviceLabel = undefined,
  expectedPayee = undefined,
  payeeAssociation = undefined,
  trustTier = 'unverified_external',
  allowlisted = false,
  allowUnverified = false,
  now,
}) {
  const stop = (code, extra = {}) => ({ result: 'stop', code, ...extra });
  const s123 = walletStop(policy, snapshot, row, true);
  if (s123) return stop(s123);
  const p = policy.value;
  const gov = policyGovernance(p);
  const asks = [];
  if (now < p.validFromMs || now >= p.validUntilMs) {
    if (String(ON_WINDOW_END) !== 'ask') return stop('policy_expired');
    asks.push('policy_expired');
  }
  if (payeeAssociation === 'payee_not_set') return stop('payee_not_set');
  if (!quote || typeof quote !== 'object') return stop('challenge_invalid');
  if (quote.chainId !== row.chainId) return stop('network_mismatch');
  const quoteAsset = rowAsset(row, quote.asset);
  if (!quoteAsset) return stop('unsupported_network');
  const payTo = typeof quote.payTo === 'string' ? quote.payTo.toLowerCase() : '';
  if (!ADDRESS.test(payTo) || payTo === ZERO_ADDRESS) return stop('challenge_invalid');
  if (expectedPayee !== undefined) {
    const expected = typeof expectedPayee === 'string' ? expectedPayee.toLowerCase() : '';
    if (!ADDRESS.test(expected) || expected === ZERO_ADDRESS) return stop('payee_not_set');
    if (payTo !== expected) return stop('payee_mismatch');
  }
  if (payTo === p.wallet) return stop('self_purchase');
  const amount = maybe(String(quote.amount ?? ''));
  if (amount === null || amount <= 0n) return stop('challenge_invalid');
  const upto = quote.requirement?.scheme === 'upto';
  if (upto && quoteAsset.symbol !== 'USDC') return stop('unsupported_network');
  if (upto && (quote.protocolVersion !== 2 || row.chainId !== 42220 || maxAmountAtomic === undefined)) return stop('upto_limit_required');
  if (maxAmountAtomic !== undefined) {
    const ceiling = maybe(String(maxAmountAtomic));
    if (ceiling === null || ceiling <= 0n) return stop('invalid_input');
    if (amount > ceiling) return stop('price_exceeds_max');
  }
  if (money(snapshot.spentDayAtomic) + amount > money(p.caps.dailyAtomic)) return stop('daily_cap_reached');
  if (money(snapshot.spentTotalAtomic) + amount > money(p.caps.totalAtomic)) return stop('total_cap_reached');
  if (snapshot.burstCount >= p.burst.count) return stop('burst_frozen', { freeze: { wallet: p.wallet, actor: 'burst' } });
  let parsedUrl;
  try { parsedUrl = new URL(String(quote.resourceUrl)); } catch { return stop('unsafe_target'); }
  const resolvedPayeeAssociation = expectedPayee !== undefined
    ? (payeeAssociation === 'registered_owner' ? 'registered_owner' : 'registered_agent_wallet')
    : 'unverified_direct_url';
  const binding = {
    tier: 'standard_x402',
    agentId: sellerLabel || parsedUrl.origin,
    service: serviceLabel || parsedUrl.pathname || '/',
    version: `x402-v${quote.protocolVersion}`,
    origin: parsedUrl.origin,
    path: parsedUrl.pathname || '/',
    resourceUrl: parsedUrl.href,
    chainId: quote.chainId,
    asset: String(quote.asset),
    payTo,
    payeeAssociation: resolvedPayeeAssociation,
    amount: String(amount),
    ...(upto ? { scheme: 'upto' } : {}),
    maxTimeoutSeconds: quote.maxTimeoutSeconds,
    protocolVersion: quote.protocolVersion,
  };
  const print = sha256(JSON.stringify(sorted({
    tier: 'standard_x402',
    ...(upto ? { scheme: 'upto' } : {}),
    chainId: binding.chainId,
    asset: binding.asset.toLowerCase(),
    payTo: binding.payTo,
    payeeAssociation: binding.payeeAssociation,
    amount: binding.amount,
    resourceUrl: binding.resourceUrl,
    protocolVersion: binding.protocolVersion,
  })));
  if (gov.approvalMode === 'browser') {
    asks.push('standard_x402');
    if (amount > money(p.caps.perCallAtomic)) asks.push('over_per_call_cap');
    return {
      result: 'ask',
      codes: asks,
      wallet: p.wallet,
      fingerprint: print,
      amount: String(amount),
      alias: 'standard_x402',
      binding,
    };
  }
  if (amount > money(p.caps.perCallAtomic)) return stop('over_per_call_cap');
  if (trustTier === 'verified_external') {
    if (allowlisted === true || snapshot.allowlisted === true) {
      return {
        result: 'auto',
        decidedBy: 'allowlist',
        codes: [],
        wallet: p.wallet,
        fingerprint: print,
        amount: String(amount),
        alias: 'standard_x402',
        binding,
      };
    }
    if (gov.tier2Policy === 'allowlist') return stop('tier2_allowlist_required');
    return {
      result: 'model_confirm',
      codes: ['verified_external'],
      wallet: p.wallet,
      fingerprint: print,
      amount: String(amount),
      alias: 'standard_x402',
      binding,
    };
  }
  if (!gov.tier3Enabled) return stop('tier3_disabled');
  if (allowUnverified !== true) return stop('unverified_opt_in_required');
  return {
    result: 'model_confirm',
    codes: ['unverified_external'],
    wallet: p.wallet,
    fingerprint: print,
    amount: String(amount),
    alias: 'standard_x402',
    binding,
  };
}

/** Ledger callback for Tier 2/3 standard x402 evaluation inside a single ledger transaction. */
export const evaluateTier2 = input => ({ policyBytes, snapshot, now }) => {
  const policy = readPolicy(policyBytes);
  return decideTier2({ ...input, policy, now, snapshot: snapshot(query(policy.value, { serviceKey: input.serviceKey }, now)) });
};

const query = (p, context, now) => ({
  wallet: p?.wallet ?? '', chainId: p?.chainId ?? 0, seller: context?.candidate?.agentId ?? '', alias: context?.alias ?? '',
  serviceKey: context?.serviceKey ?? '',
  daySinceMs: now - DAY_WINDOW_MS, totalSinceMs: p?.validFromMs ?? now,
  burstSinceMs: now - (p?.burst.windowSeconds ?? 0) * 1000,
  approvalsSinceMs: APPROVALS_END_WITH_WINDOW ? p?.validFromMs ?? now : 0,
});

/** Ledger callback: decide on the bytes and state the ledger reads inside its own transaction.
 * @param {{row:object,kind:string,context:object,profiles:object[],details?:object,quote?:object}} input */
export const evaluate = input => ({ policyBytes, snapshot, now }) => {
  const policy = readPolicy(policyBytes);
  return decide({ ...input, policy, now, snapshot: snapshot(query(policy.value, input.context, now)) });
};

/** Ledger callback for status (Story 2.2): S1–S2 on the policy's own row, then the readable facts. */
export const walletView = rows => ({ policyBytes, snapshot, now }) => {
  const policy = readPolicy(policyBytes), state = snapshot(query(policy.value, undefined, now));
  const code = walletStop(policy, state, rows[policy.value?.network], false);
  if (code) return { code };
  const p = policy.value;
  const gov = policyGovernance(p);
  return { address: p.wallet, network: p.network,
    caps: { perCall: usdc(p.caps.perCallAtomic), daily: usdc(p.caps.dailyAtomic), total: usdc(p.caps.totalAtomic) },
    spentLast24h: usdc(state.spentDayAtomic), spentSinceStart: usdc(state.spentTotalAtomic), frozen: state.frozen,
    approvalMode: gov.approvalMode, tier2Policy: gov.tier2Policy, tier3Enabled: gov.tier3Enabled,
    validFrom: new Date(p.validFromMs).toISOString(), validUntil: new Date(p.validUntilMs).toISOString() };
};
/** Add the on-chain balance (an atomic decimal string, or null when unreadable); warn above the 5 USDC ceiling. */
export function withBalance(view, balanceAtomic) {
  const balance = typeof balanceAtomic === 'string' && /^\d{1,78}$/.test(balanceAtomic) ? BigInt(balanceAtomic) : null;
  if (balance === null) return { ...view, balance: 'unavailable' };
  return { ...view, balance: sixDecimals(balance), ...(balance > money(CAPS.totalAtomic) ? { warning: 'balance_above_5_usdc' } : {}) };
}

/** Ledger callback for markSigned / markAttested: S1–S3 again at the last mile on the policy's own row;
 * a freeze always wins, and signing additionally requires the active policy validity window. */
export const recheck = (rows, { requireActiveWindow = true } = {}) => ({ policyBytes, snapshot, now }) => {
  const policy = readPolicy(policyBytes);
  const code = walletStop(policy, snapshot(query(policy.value, undefined, now)), rows[policy.value?.network], true);
  if (code) return { result: 'stop', code };
  if (requireActiveWindow && (now < policy.value.validFromMs || now >= policy.value.validUntilMs)) {
    return { result: 'stop', code: 'policy_expired' };
  }
  return { result: 'auto', wallet: policy.value.wallet, chainId: policy.value.chainId, policySha256: policy.sha256 };
};
