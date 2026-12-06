// Story 3.1 (US-M6-LW-007): one pure, ordered decision table.
import { describe, expect, it, vi } from 'vitest';
import { alias, decide, decideTier2, fingerprint, listedPriceAtomic, money, nextPolicy, readPolicy, usdc } from '../src/policy.js';
import { ROW } from '../src/chain.js';
import { AGENT_DOC_ID, NOW, PROFILES, bytes, candidate, context, details, policy, sha } from './helpers/fixtures.js';

const P = policy();
const trusted = (value = P) => readPolicy(bytes(value));
function snapshot(overrides = {}) {
  return { lifecycle: 'wallet_created', policySha256: sha(bytes(P)), frozen: false, spentDayAtomic: '0',
    spentTotalAtomic: '0', burstCount: 0, approvals: [fingerprint(candidate())], ...overrides };
}
function run(overrides = {}) {
  return decide({ policy: trusted(), snapshot: snapshot(), row: ROW, kind: 'payment', context: context(),
    profiles: PROFILES, now: NOW, ...overrides });
}

describe('decide(): auto only when every row passes', () => {
  it('pays an approved, verified, listed, in-cap seller without asking', () => {
    expect(run()).toEqual({ result: 'auto', codes: [], wallet: P.wallet, fingerprint: fingerprint(candidate()), amount: '50000',
      alias: context().alias, binding: candidate() });
  });
  it('is pure: the same inputs give the same answer, a new snapshot a new one (no cached verdict)', () => {
    expect(run()).toEqual(run());
    expect(run({ snapshot: snapshot({ frozen: true }) })).toMatchObject({ result: 'stop', code: 'wallet_frozen' });
    expect(run()).toMatchObject({ result: 'auto' });
  });
});

describe('stop rows S1–S10', () => {
  it.each([
    ['no policy file', { policy: readPolicy(null) }, 'wallet_not_set_up'],
    ['no create event', { snapshot: snapshot({ lifecycle: null }) }, 'wallet_not_set_up'],
    ['closed wallet', { snapshot: snapshot({ lifecycle: 'closed' }) }, 'wallet_not_set_up'],
    ['invalid policy', { policy: readPolicy(Buffer.from('{')), snapshot: snapshot({ policySha256: sha('{') }) }, 'policy_invalid'],
    ['untrusted hash', { snapshot: snapshot({ policySha256: 'a'.repeat(64) }) }, 'policy_untrusted'],
    ['policy chain', { policy: trusted(policy({ chainId: 42220 })), snapshot: snapshot({ policySha256: sha(bytes(policy({ chainId: 42220 }))) }) }, 'network_unsupported'],
    ['policy network', { policy: trusted(policy({ network: 'celo-mainnet' })), snapshot: snapshot({ policySha256: sha(bytes(policy({ network: 'celo-mainnet' }))) }) }, 'network_unsupported'],
    ['frozen', { snapshot: snapshot({ frozen: true }) }, 'wallet_frozen'],
    ['before the window', { now: P.validFromMs - 1 }, 'policy_expired'],
    ['at the window end', { now: P.validUntilMs }, 'policy_expired'],
    ['daily cap', { snapshot: snapshot({ spentDayAtomic: '950001' }) }, 'daily_cap_reached'],
    ['total cap', { snapshot: snapshot({ spentTotalAtomic: '4950001' }) }, 'total_cap_reached'],
    ['unlisted origin', { context: context({ candidate: candidate({ origin: 'https://copy.example' }) }) }, 'provider_unqualified'],
    ['unlisted agent', { context: context({ candidate: candidate({ registryAgentId: '2' }) }) }, 'provider_unqualified'],
    ['no profile', { profiles: [] }, 'provider_unqualified'],
  ])('%s', (_, overrides, code) => {
    expect(run(overrides)).toEqual({ result: 'stop', code });
  });

  it('S1 and S2 apply to every kind, S3 onward only to payments', () => {
    for (const kind of ['terms_refresh', 'buy_again', 'disclosure']) {
      expect(run({ kind, snapshot: snapshot({ policySha256: 'a'.repeat(64) }) })).toEqual({ result: 'stop', code: 'policy_untrusted' });
      expect(run({ kind, snapshot: snapshot({ frozen: true }) })).toEqual({ result: 'ask', codes: [kind] });
    }
    expect(run({ kind: 'reconcile_unsent' })).toEqual({ result: 'stop', code: 'kind_unsupported' });
  });

  it('S5 needs both the Self Agent ID and the registry entry on a test-only 42220 row', () => {
    const mainnet = policy({ network: 'celo-mainnet-test', chainId: 42220 });
    const base = { row: { name: 'celo-mainnet-test', chainId: 42220 }, policy: trusted(mainnet),
      snapshot: snapshot({ policySha256: sha(bytes(mainnet)) }), profiles: [{ ...PROFILES[0],
        providers: [{ ...PROFILES[0].providers[0], chainId: 42220 }] }] };
    const c = candidate({ chainId: 42220 });
    const approvals = [fingerprint(c)];
    for (const selfAgent of [undefined, { idVerified: true }, { registryListed: true }]) {
      expect(run({ ...base, snapshot: { ...base.snapshot, approvals }, context: context({ candidate: c, selfAgent }) }))
        .toEqual({ result: 'stop', code: 'self_agent_required' });
    }
    expect(run({ ...base, snapshot: { ...base.snapshot, approvals },
      context: context({ candidate: c, selfAgent: { idVerified: true, registryListed: true } }) })).toMatchObject({ result: 'auto' });
  });

  it.each([
    ['null', null], ['empty', ''], ['non-decimal', 'abc'], ['a number', 50000], ['zero', '0'], ['different', '60000'],
  ])('S6 stops on a %s listed atomic price', (_, listedPriceAtomic) => {
    expect(run({ context: context({ listedPriceAtomic }) })).toEqual({ result: 'stop', code: 'price_mismatch' });
  });
  it('S6 stops when the quote differs from the listed price', () => {
    expect(run({ quote: { amount: '60000' } })).toEqual({ result: 'stop', code: 'price_mismatch' });
    expect(run({ quote: { amount: '50000' } })).toMatchObject({ result: 'auto' });
  });

  it('S7 passes exactly at a cap, and 4.9 + 0.2 stops at 5 (BigInt)', () => {
    expect(run({ snapshot: snapshot({ spentDayAtomic: '950000', spentTotalAtomic: '4950000' }) })).toMatchObject({ result: 'auto' });
    const c = candidate({ amount: '200000' });
    expect(run({ context: context({ candidate: c, listedPriceAtomic: '200000' }),
      snapshot: snapshot({ spentTotalAtomic: '4900000', approvals: [fingerprint(c)] }) }))
      .toEqual({ result: 'stop', code: 'total_cap_reached' });
  });

  it('S8 freezes before the burst count + 1', () => {
    expect(run({ snapshot: snapshot({ burstCount: 4 }) })).toMatchObject({ result: 'auto' });
    expect(run({ snapshot: snapshot({ burstCount: 5 }) }))
      .toEqual({ result: 'stop', code: 'burst_frozen', freeze: { wallet: P.wallet, actor: 'burst' } });
  });

  it.each([
    ['agentId', { agentId: `11142220_0x${'e'.repeat(40)}_1` }, 'terms_mismatch'], ['service', { service: 'extract_json' }, 'terms_mismatch'],
    ['version', { version: '2' }, 'terms_mismatch'], ['origin', { origin: 'https://other.example' }, 'terms_mismatch'],
    ['chainId', { chainId: 42220 }, 'terms_mismatch'], ['asset', { asset: `0x${'d'.repeat(40)}` }, 'terms_mismatch'],
    ['payTo', { payTo: `0x${'e'.repeat(40)}` }, 'terms_mismatch'],
    ['amount (S6 comes first)', { amount: '50001' }, 'price_mismatch'],
  ])('S10 stops when details.terms.%s differs from the candidate', (_, change, code) => {
    const d = details();
    expect(run({ details: { ...d, terms: { ...d.terms, ...change } } })).toEqual({ result: 'stop', code });
  });
  it('S10 allows a shorter timeout but not a longer one or a different payee association', () => {
    const d = details();
    expect(run({ details: { ...d, terms: { ...d.terms, maxTimeoutSeconds: 60 } } })).toMatchObject({ result: 'auto' });
    expect(run({ details: { ...d, terms: { ...d.terms, maxTimeoutSeconds: 121 } } })).toEqual({ result: 'stop', code: 'terms_mismatch' });
    expect(run({ details: { ...d, payeeAssociation: 'unverified' } })).toEqual({ result: 'stop', code: 'terms_mismatch' });
  });
});

describe('ask rows A1–A4', () => {
  it('A2 asks for an unverified payee every time, even with an approval for that fingerprint', () => {
    const c = candidate({ payeeAssociation: 'unverified' });
    expect(run({ context: context({ candidate: c }), snapshot: snapshot({ approvals: [fingerprint(c)] }) }))
      .toMatchObject({ result: 'ask', codes: ['payee_unverified'] });
  });
  it('A3 asks for a new seller, and for an owner transfer with the same payTo and amount', () => {
    expect(run({ snapshot: snapshot({ approvals: [] }) })).toMatchObject({ result: 'ask', codes: ['new_seller_or_terms'] });
    const moved = candidate({ registrationOwner: `0x${'f'.repeat(40)}` });
    expect(moved.payTo).toBe(candidate().payTo);
    expect(run({ context: context({ candidate: moved }) })).toMatchObject({ result: 'ask', codes: ['new_seller_or_terms'] });
  });
  it('A4 asks above the per-call cap, and every matching ask is shown together', () => {
    const c = candidate({ amount: '200000', payeeAssociation: 'unverified' });
    expect(run({ context: context({ candidate: c, listedPriceAtomic: '200000' }), snapshot: snapshot({ approvals: [] }) }))
      .toMatchObject({ result: 'ask', codes: ['payee_unverified', 'new_seller_or_terms', 'over_per_call_cap'] });
  });
  it('a stop beats every ask', () => {
    const c = candidate({ amount: '200000', payeeAssociation: 'unverified' });
    expect(run({ context: context({ candidate: c, listedPriceAtomic: '200000' }),
      snapshot: snapshot({ approvals: [], frozen: true }) })).toEqual({ result: 'stop', code: 'wallet_frozen' });
    expect(run({ context: context({ candidate: c, listedPriceAtomic: '200000' }),
      snapshot: snapshot({ approvals: [], spentDayAtomic: '900000' }) })).toEqual({ result: 'stop', code: 'daily_cap_reached' });
  });
  it('earlier stop rows win over later ones', () => {
    expect(run({ snapshot: snapshot({ frozen: true, spentDayAtomic: '1000000', burstCount: 9 }) })).toMatchObject({ code: 'wallet_frozen' });
    expect(run({ snapshot: snapshot({ spentDayAtomic: '1000000', burstCount: 9 }) })).toMatchObject({ code: 'daily_cap_reached' });
    expect(run({ snapshot: snapshot({ burstCount: 9 }), profiles: [] })).toMatchObject({ code: 'burst_frozen' });
  });
});

describe('pending defaults switch between stop and ask in one place', () => {
  it('turns S4 and S6 into asks when config says ask', async () => {
    vi.resetModules();
    vi.doMock('../src/config.js', async original => ({ ...await original(), ON_WINDOW_END: 'ask', ON_PRICE_MISMATCH: 'ask' }));
    const loose = await import('../src/policy.js');
    const out = loose.decide({ policy: loose.readPolicy(bytes(P)), snapshot: snapshot(), row: ROW, kind: 'payment',
      context: context({ listedPriceAtomic: '60000' }), profiles: PROFILES, now: P.validUntilMs });
    expect(out).toMatchObject({ result: 'ask', codes: ['policy_expired', 'price_mismatch'] });
    vi.doUnmock('../src/config.js'); vi.resetModules();
  });
});

describe('fingerprint, alias, money and policy parse', () => {
  it('fingerprints the 17 spine fields of the candidate only', () => {
    const base = fingerprint(candidate());
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint(candidate({ registeredMetadataURI: 'https://other.example/a.json', agentId: 'x' }))).toBe(base);
    for (const field of ['chainId', 'identityRegistry', 'registryAgentId', 'registrationOwner', 'service', 'version', 'path',
      'origin', 'asset', 'amount', 'payTo', 'payeeAssociation', 'deliveryPolicy', 'maxTimeoutSeconds', 'recoveryProfile',
      'inputSchemaHash', 'outputSchemaHash']) {
      const changed = candidate({ [field]: typeof candidate()[field] === 'number' ? 1 : 'changed' });
      expect(fingerprint(changed), field).not.toBe(base);
      const missing = candidate(); delete missing[field];
      expect(() => fingerprint(missing), field).toThrow('policy_invalid');
      expect(run({ context: context({ candidate: missing }) }), field).toEqual({ result: 'stop', code: 'policy_invalid' });
    }
  });

  it('builds the frozen alias format and refuses longer or odd ones', () => {
    expect(alias('extract', AGENT_DOC_ID)).toBe('extract:11142220_0x8004a818bfb912233c491871b3d84c89a494bd9e_1');
    expect(() => alias('x'.repeat(128), AGENT_DOC_ID)).toThrow('invalid_reference');
    expect(() => alias('ext ract', AGENT_DOC_ID)).toThrow('invalid_reference');
  });

  it('keeps money in strict decimal strings and BigInt', () => {
    expect(money('5000000')).toBe(5000000n);
    for (const bad of ['', '01', '-1', '1.5', '1e3', '1000000000000', 1000]) expect(() => money(bad)).toThrow('policy_invalid');
    expect(usdc('100000')).toBe('0.100000');
    expect(usdc('0')).toBe('0.000000');
    expect(usdc('5000000')).toBe('5.000000');
  });

  it.each([
    ['0.05', '50000'], ['1', '1000000'], ['1.000000', '1000000'], ['0', '0'],
    ['0.1234567', null], ['01', null], ['.5', null], [' 0.1', null], ['1e-3', null], ['', null], [null, null], [0.05, null],
    ['1000000', null],
  ])('reads the listed price %j as %j atomic', (price, expected) => {
    expect(listedPriceAtomic(price)).toBe(expected);
  });

  it('accepts a valid policy (including mainWallet: null) and returns the hash of its exact bytes', () => {
    expect(readPolicy(bytes(P))).toEqual({ value: P, sha256: sha(bytes(P)) });
    const nullMain = policy({ mainWallet: null });
    expect(readPolicy(bytes(nullMain))).toEqual({ value: nullMain, sha256: sha(bytes(nullMain)) });
    expect(readPolicy(null)).toEqual({ code: 'wallet_not_set_up' });
  });
  it.each([
    ['an unknown field', policy({ extra: 1 })],
    ['a newer version', policy({ version: 2 })],
    ['an unknown cap', policy({ caps: { ...P.caps, weeklyAtomic: '1' } })],
    ['perCall over daily', policy({ caps: { perCallAtomic: '100000', dailyAtomic: '90000', totalAtomic: '5000000' } })],
    ['daily over total', policy({ caps: { perCallAtomic: '1', dailyAtomic: '1000000', totalAtomic: '900000' } })],
    ['per-call over the ceiling', policy({ caps: { ...P.caps, perCallAtomic: '100001' } })],
    ['daily over the ceiling', policy({ caps: { ...P.caps, dailyAtomic: '1000001' } })],
    ['total over the ceiling', policy({ caps: { ...P.caps, totalAtomic: '5000001' } })],
    ['more than 7 days', policy({ validUntilMs: P.validFromMs + 7 * 86_400_000 + 1 })],
    ['an empty window', policy({ validUntilMs: P.validFromMs })],
    ['a looser burst count', policy({ burst: { count: 6, windowSeconds: 60 } })],
    ['a shorter burst window', policy({ burst: { count: 5, windowSeconds: 59 } })],
    ['a checksummed wallet', policy({ wallet: `0x${'A'.repeat(40)}` })],
    ['main wallet equal to the wallet', policy({ mainWallet: P.wallet })],
    ['empty string main wallet', policy({ mainWallet: '' })],
    ['checksummed main wallet', policy({ mainWallet: `0x${'A'.repeat(40)}` })],
    ['non-string main wallet', policy({ mainWallet: 123 })],
    ['missing mainWallet key', (() => { const p = policy(); delete p.mainWallet; return p; })()],
    ['a bad epoch', policy({ walletEpoch: 'epoch' })],
    ['a float cap', policy({ caps: { ...P.caps, perCallAtomic: 0.1 } })],
    ['no keychain item', (() => { const p = policy(); delete p.keychain; return p; })()],
    ['a keychain item for another account', policy({ keychain: { service: 'org.aigora.pay', account: `0x${'9'.repeat(40)}` } })],
    ['a keychain service with spaces', policy({ keychain: { service: 'org aigora', account: P.wallet } })],
  ])('refuses %s', (_, value) => {
    expect(readPolicy(bytes(value))).toEqual({ code: 'policy_invalid' });
  });
  it('accepts lower caps and a tighter burst', () => {
    expect(readPolicy(bytes(policy({ caps: { perCallAtomic: '0', dailyAtomic: '10', totalAtomic: '10' },
      burst: { count: 1, windowSeconds: 3600 } }))).value).toBeTruthy();
  });
});

describe('Story 3.4 + AD-410 Q4: nextPolicy() adjusts caps/burst within v1 ceilings and renews the window', () => {
  const next = (changes, base = P) => readPolicy(nextPolicy(base, changes, NOW + 1000)).value;
  it('accepts lower caps, raising back up to the v1 ceiling, and keeps everything else', () => {
    const lowered = next({ perCall: '0.05', daily: '0.5', total: '2', burstCount: 3, burstWindowSeconds: 120 });
    expect(lowered)
      .toEqual({ ...P, caps: { perCallAtomic: '50000', dailyAtomic: '500000', totalAtomic: '2000000' }, burst: { count: 3, windowSeconds: 120 } });
    // Provisional AD-410 Q4: caps and burst may be raised back up to the hard v1 ceilings ($0.10 / $1 / $5, 5/60s).
    expect(next({ perCall: '0.1', daily: '1', total: '5', burstCount: 5, burstWindowSeconds: 60 }, lowered))
      .toEqual({ ...P, caps: { perCallAtomic: '100000', dailyAtomic: '1000000', totalAtomic: '5000000' }, burst: { count: 5, windowSeconds: 60 } });
  });
  it.each([
    ['above the per-call ceiling', { perCall: '0.11' }],
    ['above the daily ceiling', { daily: '1.01' }],
    ['above the total ceiling', { total: '5.01' }],
    ['per-call over daily', { daily: '0.05' }],
    ['daily over total', { total: '0.5' }],
    ['more than 6 decimals', { total: '1.0000001' }],
    ['a non-decimal', { daily: 'lots' }],
    ['a looser burst count over ceiling', { burstCount: 6 }],
    ['a shorter burst window under ceiling', { burstWindowSeconds: 59 }],
    ['more than 7 days', { days: 8 }],
    ['zero days', { days: 0 }],
    ['fractional days', { days: 1.5 }],
  ])('refuses %s', (_, changes, base = P) => {
    expect(() => nextPolicy(base, changes, NOW + 1000)).toThrow('caps_refused');
  });
  it('renews: the window starts now and keeps its length, or takes the new one', () => {
    const length = P.validUntilMs - P.validFromMs;
    expect(next({ renew: true })).toMatchObject({ validFromMs: NOW + 1000, validUntilMs: NOW + 1000 + length });
    expect(next({ renew: true, days: 3 })).toMatchObject({ validFromMs: NOW + 1000, validUntilMs: NOW + 1000 + 3 * 86_400_000 });
    expect(next({ days: 2 })).toMatchObject({ validFromMs: P.validFromMs, validUntilMs: P.validFromMs + 2 * 86_400_000 });
  });
  it('never touches wallet, mainWallet, network, chainId or walletEpoch (preserves null mainWallet)', () => {
    const changed = next({ perCall: '0.01', renew: true, wallet: `0x${'9'.repeat(40)}`, mainWallet: `0x${'9'.repeat(40)}`, network: 'x', walletEpoch: 'y', keychain: {} });
    for (const key of ['wallet', 'mainWallet', 'network', 'chainId', 'walletEpoch', 'keychain']) expect(changed[key]).toEqual(P[key]);
    const nullBase = policy({ mainWallet: null });
    const nullChanged = next({ perCall: '0.02', renew: true, mainWallet: `0x${'9'.repeat(40)}` }, nullBase);
    expect(nullChanged.mainWallet).toBeNull();
  });

  it('admits live curated catalog providers when catalogAdmitted is true, while still enforcing static pins for that agentId', () => {
    const live = candidate({ registryAgentId: '99', origin: 'https://live-catalog.example' });
    expect(run({ context: context({ candidate: live, catalogAdmitted: true }),
      snapshot: snapshot({ approvals: [fingerprint(live)] }) })).toMatchObject({ result: 'auto' });
    expect(run({ context: context({ candidate: live, catalogAdmitted: false }),
      snapshot: snapshot({ approvals: [fingerprint(live)] }) })).toEqual({ result: 'stop', code: 'provider_unqualified' });
    expect(run({ context: context({ candidate: live }),
      snapshot: snapshot({ approvals: [fingerprint(live)] }) })).toEqual({ result: 'stop', code: 'provider_unqualified' });

    // Even with catalogAdmitted: true, a statically pinned agentId (registryAgentId '1' in PROFILES) still enforces its static pin.
    const spoofedPinned = candidate({ origin: 'https://spoof.example' });
    expect(run({ context: context({ candidate: spoofedPinned, catalogAdmitted: true }),
      snapshot: snapshot({ approvals: [fingerprint(spoofedPinned)] }) })).toEqual({ result: 'stop', code: 'provider_unqualified' });
  });

  it('decideTier2 always returns ask (never auto), enforces caps/burst/maxAmountAtomic/self_purchase', () => {
    const quote = {
      protocolVersion: 2,
      chainId: ROW.chainId,
      asset: ROW.usdc,
      payTo: `0x${'3'.repeat(40)}`,
      amount: '50000',
      maxTimeoutSeconds: 60,
      resourceUrl: 'https://external.example/v1/ask',
    };
    const out = decideTier2({ policy: trusted(), snapshot: snapshot(), row: ROW, quote, maxAmountAtomic: '100000', now: NOW });
    expect(out).toMatchObject({
      result: 'ask',
      codes: ['standard_x402'],
      amount: '50000',
      alias: 'standard_x402',
      binding: { payeeAssociation: 'unverified_direct_url' },
    });
    expect(decideTier2({
      policy: trusted(),
      snapshot: snapshot(),
      row: ROW,
      quote,
      expectedPayee: quote.payTo,
      payeeAssociation: 'registered_agent_wallet',
      now: NOW,
    })).toMatchObject({
      result: 'ask',
      codes: ['standard_x402'],
      binding: { payeeAssociation: 'registered_agent_wallet' },
    });
    expect(decideTier2({
      policy: trusted(),
      snapshot: snapshot(),
      row: ROW,
      quote,
      expectedPayee: `0x${'4'.repeat(40)}`,
      payeeAssociation: 'registered_agent_wallet',
      now: NOW,
    })).toEqual({ result: 'stop', code: 'payee_mismatch' });
    expect(decideTier2({ policy: trusted(), snapshot: snapshot(), row: ROW, quote: { ...quote, amount: '200000' }, now: NOW }))
      .toMatchObject({ result: 'ask', codes: ['standard_x402', 'over_per_call_cap'] });
    expect(decideTier2({ policy: trusted(), snapshot: snapshot(), row: ROW, quote, maxAmountAtomic: '40000', now: NOW }))
      .toEqual({ result: 'stop', code: 'price_exceeds_max' });
    expect(decideTier2({ policy: trusted(), snapshot: snapshot(), row: ROW, quote: { ...quote, payTo: P.wallet }, now: NOW }))
      .toEqual({ result: 'stop', code: 'self_purchase' });
    expect(decideTier2({ policy: trusted(), snapshot: snapshot({ burstCount: 5 }), row: ROW, quote, now: NOW }))
      .toEqual({ result: 'stop', code: 'burst_frozen', freeze: { wallet: P.wallet, actor: 'burst' } });
  });
});
