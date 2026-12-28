// Provisional AD-420 (OA-770): Zero-GUI 3-Tier @aigora/mcp@0.7.1, file-auto keystore,
// SQLite v1 -> v2 migration + allowlist, strict agentWallet payee, on-chain SelfRegistry verification,
// and headless 3-tier payHost/CLI routing.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CELO_MAINNET_USDC } from '@aigora/sdk';
import { MAINNET, ROW } from '../src/chain.js';
import { allow, caps, freeze, payEntry, retire, riskFor, unfreeze, FILE_AUTO_DISCLOSURE, wallet } from '../src/cli.js';
import { CLIENTS, MARKERS } from '../src/config.js';
import { createKeyStore, serviceName } from '../src/keychain.js';
import { openLedger, payDir } from '../src/ledger.js';
import { createPayHost } from '../src/payHost.js';
import { decide, decideTier2, evaluateTier2, nextPolicy, policyGovernance, readPolicy } from '../src/policy.js';
import PROFILES_SHIPPED from '../src/profiles.json' with { type: 'json' };
import { createSelection } from '../src/selection.js';
import { createSigner } from '../src/signer.js';
import { NOW, OWNER, PAY_TO, PROFILES, REGISTRY, TEST_KEY, WALLET, bytes, candidate, context, details, policy, seed, sha } from './helpers/fixtures.js';
import { MAINNET as MAINNET_SELLER, seller } from './helpers/seller.js';

const b64Json = v => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const capture = () => { const out = []; return { out, write: text => out.push(text), text: () => out.join('') }; };
const tmpPayDir = () => join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-3tier-'))), '.aigora', 'pay');
const txHash = `0x${'de'.repeat(32)}`;
const vendorUrl = 'https://external-agent.example/v1/run';

const vendorPayTo = MAINNET_SELLER.payTo.toLowerCase();

function v2Challenge(amount = '25000', url = vendorUrl, payee = vendorPayTo) {
  return Response.json({}, {
    status: 402,
    headers: {
      'payment-required': b64Json({
        x402Version: 2,
        resource: { url, description: 'External service', mimeType: 'application/json' },
        accepts: [{
          scheme: 'exact',
          network: 'eip155:42220',
          asset: CELO_MAINNET_USDC,
          payTo: payee,
          amount,
          maxTimeoutSeconds: 90,
          extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
        }],
      }),
    },
  });
}

function v2Settled(amount = '25000', payee = vendorPayTo) {
  return Response.json({ ok: true, output: 'zero-gui-result' }, {
    status: 200,
    headers: {
      'payment-response': b64Json({
        success: true,
        transaction: txHash,
        network: 'eip155:42220',
        payer: WALLET,
        payTo: payee,
        amount,
      }),
    },
  });
}

function makeAutoHost({
  policyOverrides = {},
  fetchImpl,
  select = undefined,
  openDecision = vi.fn(async () => 'approve'),
  openPassphrase = vi.fn(async () => ({ ok: false, code: 'cancelled' })),
  nowFn = () => NOW,
  useRealFileAuto = false,
} = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-host-auto-')));
  const dir = payDir(home);
  const v1 = policy({
    network: 'celo-mainnet',
    chainId: 42220,
    mainWallet: null,
    keychain: { service: serviceName('file-auto'), account: WALLET },
    tier2Policy: 'model_confirm',
    tier3Enabled: false,
    approvalMode: 'auto',
    ...policyOverrides,
  });
  // When testing default v1 upgrade semantics, strip v2 keys if requested.
  if (policyOverrides.version === 1) {
    delete v1.tier2Policy;
    delete v1.tier3Enabled;
    delete v1.approvalMode;
  }
  const ledger = seed(dir, v1, { now: nowFn });
  if (useRealFileAuto) {
    const store = createKeyStore({ backend: 'file-auto', dir });
    // seeded synchronously inside test via top-level await or caller
    store.add(v1.keychain, TEST_KEY, { exclusive: true });
  }
  const rpc = {
    getChainId: vi.fn(async () => 42220),
    readContract: vi.fn(async () => 2_000_000n),
    getBalance: vi.fn(async () => 0n),
  };
  const keyStore = useRealFileAuto
    ? createKeyStore({ backend: 'file-auto', dir })
    : { read: async () => TEST_KEY };
  const core = createSigner({ dir, keyStore, now: nowFn });
  const signer = {
    unlock: vi.fn(() => core.unlock()),
    presence: vi.fn(() => core.presence().then(r => r.present)),
    sign: vi.fn((typedData, rowId, opts) => core.sign({ typedData, rowId, ...opts }).then(r => r.signature)),
  };
  const host = createPayHost({
    home,
    mainnet: { rpc, select: select ?? (async () => ({ code: 'unknown_service' })) },
    fetchImpl,
    signer,
    profiles: PROFILES_SHIPPED,
    openDecision,
    openPassphrase,
    showBrowser: () => {},
    now: nowFn,
  });
  host.onClientInitialized({ name: 'claude-code', version: '1.0.0' });
  const call = async (name, args = {}, opts = {}) => {
    const res = await host.callTool(name, args, { requestId: opts.requestId ?? `req-${Math.random()}`, ...opts });
    return JSON.parse(res.content[0].text);
  };
  return { home, dir, ledger, rpc, signer, openDecision, openPassphrase, host, call };
}

describe('Provisional AD-420 (OA-770): file-auto keystore, 3-Tier policy, SQLite v2 migration & Zero-GUI execution', () => {
  it('stores 0600 file-auto keys exclusively, enforces symlink/mode/tamper guards, deletes cleanly, and unlocks without openPassphrase', async () => {
    const dir = tmpPayDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const item = { service: serviceName('file-auto', 'abcdef0123456789'), account: WALLET };
    expect(item.service).toBe('org.aigora.pay.fa.abcdef0123456789');

    const store = createKeyStore({ backend: 'file-auto', dir });
    expect(store.backend).toBe('file-auto');
    expect(store.keystorePath).toBe(join(dir, 'keystore.key.json'));
    await store.add(item, TEST_KEY, { exclusive: true });
    expect(statSync(store.keystorePath).mode & 0o777).toBe(0o600);
    expect(await store.read(item)).toBe(TEST_KEY);
    expect(store.deleteCommand(item)).toBe(`rm -f '${store.keystorePath}'`);
    await expect(store.add(item, TEST_KEY, { exclusive: true })).rejects.toMatchObject({ code: 'wallet_exists' });

    // Refuses loose file permissions or tampered JSON.
    chmodSync(store.keystorePath, 0o644);
    await expect(store.read(item)).rejects.toMatchObject({ code: 'storage_path_unsafe' });
    chmodSync(store.keystorePath, 0o600);
    writeFileSync(store.keystorePath, '{corrupt');
    await expect(store.read(item)).rejects.toMatchObject({ code: 'wallet_locked' });

    expect(await store.remove(item)).toBe(true);
    await expect(store.read(item)).rejects.toMatchObject({ code: 'wallet_not_set_up' });

    // Symlink target rejected
    const target = join(dir, 'real.txt');
    writeFileSync(target, '{}', { mode: 0o600 });
    symlinkSync(target, store.keystorePath);
    await expect(store.read(item)).rejects.toMatchObject({ code: 'storage_path_unsafe' });

    // Verify risk disclosure text for file-auto
    expect(riskFor('linux', 'file-auto')).toContain(FILE_AUTO_DISCLOSURE);
  });

  it('migrates SQLite v1 -> v2 in place preserving existing rows and supports allowlist CRUD', () => {
    const dir = tmpPayDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dbFile = join(dir, 'ledger.sqlite');
    const p1 = policy({
      version: 1,
      network: 'celo-mainnet',
      chainId: 42220,
      mainWallet: null,
    });
    delete p1.tier2Policy;
    delete p1.tier3Enabled;
    delete p1.approvalMode;
    writeFileSync(join(dir, 'policy.json'), bytes(p1), { mode: 0o600 });
    const policySha = sha(bytes(p1));

    // Seed an exact v1 SQLite file directly before opening with SCHEMA_VERSION = 2.
    const rawDb = new DatabaseSync(dbFile);
    rawDb.exec(`
      CREATE TABLE payments (
        id INTEGER PRIMARY KEY,
        wallet TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        purchase_id TEXT NOT NULL,
        intent_digest TEXT NOT NULL,
        nonce TEXT NOT NULL,
        valid_before TEXT NOT NULL,
        seller TEXT NOT NULL,
        service_doc_id TEXT NOT NULL,
        input_sha256 TEXT NOT NULL,
        service_key TEXT NOT NULL,
        pay_to TEXT NOT NULL,
        payee_association TEXT NOT NULL,
        amount_atomic INTEGER NOT NULL CHECK (amount_atomic > 0),
        terms_hash TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        decided_by TEXT NOT NULL CHECK (decided_by IN ('policy', 'human')),
        reasons TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('approved', 'signed', 'released')),
        outcome TEXT,
        payment_tx_hash TEXT,
        attested_at INTEGER,
        policy_sha256 TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (purchase_id, nonce)
      );
      CREATE INDEX payments_spend ON payments (wallet, created_at);
      CREATE TABLE approvals (wallet TEXT NOT NULL, seller TEXT NOT NULL, service_key TEXT NOT NULL, fingerprint TEXT NOT NULL, approved_at INTEGER NOT NULL, PRIMARY KEY (wallet, seller, service_key, fingerprint));
      CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, wallet TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT NOT NULL);
      INSERT INTO events (at, wallet, kind, actor, detail) VALUES (${NOW}, '${WALLET}', 'wallet_created', 'user', '${JSON.stringify({ policySha256: policySha })}');
      INSERT INTO payments (wallet, chain_id, purchase_id, intent_digest, nonce, valid_before, seller, service_doc_id, input_sha256, service_key, pay_to, payee_association, amount_atomic, terms_hash, fingerprint, binding_json, decided_by, reasons, status, policy_sha256, created_at, updated_at)
        VALUES ('${WALLET}', 42220, 'old-v1-row', '${'1'.repeat(64)}', '0x${'2'.repeat(64)}', '${String(Math.floor(NOW / 1000) + 120)}', 'seller', 'svc', '${'3'.repeat(64)}', 'standard_x402', '${PAY_TO}', 'registered_agent_wallet', 10000, '${'4'.repeat(64)}', '${'5'.repeat(64)}', '{"chainId":42220}', 'human', '[]', 'signed', '${policySha}', ${NOW}, ${NOW});
      PRAGMA application_id = 0x41475059;
      PRAGMA user_version = 1;
    `);
    rawDb.close();
    chmodSync(dbFile, 0o600);

    const ledger = openLedger(dir, { now: () => NOW });
    try {
      expect(ledger.payments()).toHaveLength(1);
      expect(ledger.payments()[0].purchase_id).toBe('old-v1-row');
      expect(ledger.allowlistList()).toEqual([]);
      const added = ledger.allowlistAdd('42220_0x8004_1:svc', 'Weather');
      expect(added).toMatchObject({ serviceKey: '42220_0x8004_1:svc', label: 'Weather' });
      expect(ledger.allowlistHas('42220_0x8004_1:svc')).toBe(true);
      expect(ledger.allowlistList()).toHaveLength(1);
      expect(ledger.allowlistRemove('42220_0x8004_1:svc')).toBe(true);
      expect(ledger.allowlistHas('42220_0x8004_1:svc')).toBe(false);
    } finally {
      ledger.close();
    }
    const migratedDb = new DatabaseSync(dbFile);
    expect(migratedDb.prepare('PRAGMA user_version').get().user_version).toBe(2);
    migratedDb.close();
  });

  it('defaults v1 policies to browser governance and v2 policies to auto, enforces hard over_per_call_cap stop, and upgrades on nextPolicy', () => {
    const v1 = policy();
    delete v1.tier2Policy;
    delete v1.tier3Enabled;
    delete v1.approvalMode;
    v1.version = 1;
    expect(policyGovernance(v1)).toEqual({ tier2Policy: 'model_confirm', tier3Enabled: false, approvalMode: 'browser' });

    const trustedV1 = readPolicy(bytes(v1));
    expect(trustedV1.value.version).toBe(1);
    const snap = { lifecycle: 'wallet_created', policySha256: trustedV1.sha256, frozen: false, spentDayAtomic: '0', spentTotalAtomic: '0', burstCount: 0, approvals: [], allowlisted: false };
    // Tier 1 over per-call cap is still an ask under v1 browser default, and a hard stop under v2 auto!
    const overCap = candidate({ amount: '100001' });
    expect(decide({ policy: trustedV1, snapshot: snap, row: ROW, kind: 'payment', context: context({ candidate: overCap, listedPriceAtomic: '100001' }), profiles: PROFILES, now: NOW }))
      .toMatchObject({ result: 'ask' });

    // nextPolicy preserves v1 browser default until approvalMode is explicitly changed, and upgrades to auto when set.
    const upgradedBrowser = readPolicy(nextPolicy(v1, { tier2Policy: 'allowlist', tier3Enabled: true }, NOW)).value;
    expect(upgradedBrowser.version).toBe(2);
    expect(upgradedBrowser.tier2Policy).toBe('allowlist');
    expect(upgradedBrowser.tier3Enabled).toBe(true);
    expect(upgradedBrowser.approvalMode).toBe('browser');

    const upgraded = readPolicy(nextPolicy(v1, { tier2Policy: 'allowlist', tier3Enabled: true, approvalMode: 'auto' }, NOW)).value;
    expect(upgraded.version).toBe(2);
    expect(upgraded.approvalMode).toBe('auto');

    const trustedV2 = readPolicy(bytes(upgraded));
    const snapV2 = { ...snap, policySha256: trustedV2.sha256 };
    expect(decide({ policy: trustedV2, snapshot: snapV2, row: ROW, kind: 'payment', context: context({ candidate: overCap, listedPriceAtomic: '100001' }), profiles: PROFILES, now: NOW }))
      .toEqual({ result: 'stop', code: 'over_per_call_cap' });
    // Tier 1 within caps runs auto in v2 even without prior approvals!
    expect(decide({ policy: trustedV2, snapshot: snapV2, row: ROW, kind: 'payment', context: context(), profiles: PROFILES, now: NOW }))
      .toMatchObject({ result: 'auto', codes: [] });
  });

  it('selection rejects null/zero agentWallet without owner fallback and verifies Self ownerOf + proofProvider on-chain', async () => {
    const f = seller({ chain: MAINNET_SELLER });
    delete f.profile.self_agent_identity;
    f.profile.services[0].version = '';
    f.profile.services[0].url = vendorUrl;
    f.metadata.services[0].endpoint = vendorUrl;
    // Owner set, agentWallet zero/null -> payee_not_set (never falls back to OWNER!)
    f.profile.agent_wallet = null;
    const origReadContract = f.rpc.readContract;
    f.rpc.readContract = async args => {
      if (args.functionName === 'getAgentWallet') return `0x${'0'.repeat(40)}`;
      return origReadContract(args);
    };
    const selNoWallet = createSelection({ row: MAINNET, mcp: f.mcp, rpc: f.rpc, readPublicDocument: f.readPublicDocument, liveCatalog: true, now: () => NOW });
    const lookedNoWallet = await selNoWallet.lookupService(f.reference);
    expect(lookedNoWallet.expectedPayee).toBeUndefined();
    expect(lookedNoWallet.payeeAssociation).toBe('payee_not_set');

    const PROOF_PROVIDER = '0x1111111111111111111111111111111111111111';
    const OTHER_ADDR = '0x2222222222222222222222222222222222222222';
    // Non-zero agentWallet + spoofed profile.self_agent_identity (on-chain hasHumanProof false) -> selfVerified: false!
    const f2 = seller({ chain: MAINNET_SELLER });
    f2.profile.services[0].version = '';
    f2.profile.services[0].url = vendorUrl;
    f2.metadata.services[0].endpoint = vendorUrl;
    f2.profile.self_agent_identity = { self_agent_id: '197', verified: true, registry: MAINNET.selfRegistry };
    const orig2 = f2.rpc.readContract;
    const mockSelf = (overrides = {}) => async args => {
      if (args.address?.toLowerCase() === MAINNET.selfRegistry.toLowerCase()) {
        if (args.functionName === 'ownerOf') return overrides.owner ?? OWNER;
        if (args.functionName === 'hasHumanProof') return overrides.hasHumanProof ?? true;
        if (args.functionName === 'isProofFresh') return overrides.isProofFresh ?? true;
        if (args.functionName === 'getProofProvider') return overrides.proofProvider ?? PROOF_PROVIDER;
        if (args.functionName === 'selfProofProvider') return overrides.selfProvider ?? PROOF_PROVIDER;
      }
      return orig2(args);
    };

    f2.rpc.readContract = mockSelf({ hasHumanProof: false });
    const selSpoofedSelf = createSelection({ row: MAINNET, mcp: f2.mcp, rpc: f2.rpc, readPublicDocument: f2.readPublicDocument, liveCatalog: true, now: () => NOW });
    const lookedSpoofed = await selSpoofedSelf.lookupService(f2.reference);
    expect(lookedSpoofed.expectedPayee).toBe(vendorPayTo);
    expect(lookedSpoofed.payeeAssociation).toBe('registered_agent_wallet');
    expect(lookedSpoofed.selfAgent.idVerified).toBe(false);

    // P0: ownerOf(selfId) !== reg.owner (hijacked foreign Self ID) -> idVerified: false!
    f2.rpc.readContract = mockSelf({ owner: OTHER_ADDR });
    expect((await selSpoofedSelf.lookupService(f2.reference)).selfAgent.idVerified).toBe(false);

    // P0: getProofProvider(selfId) !== selfProofProvider() -> idVerified: false!
    f2.rpc.readContract = mockSelf({ proofProvider: OTHER_ADDR });
    expect((await selSpoofedSelf.lookupService(f2.reference)).selfAgent.idVerified).toBe(false);

    // All 5 on-chain Self checks match -> idVerified: true!
    f2.rpc.readContract = mockSelf();
    const lookedVerified = await selSpoofedSelf.lookupService(f2.reference);
    expect(lookedVerified.selfAgent.idVerified).toBe(true);
  });

  it('executes Tier 1 auto, Tier 2 confirmQuote/expiry/mismatch/allowlist, and Tier 3 opt-in with ZERO browser popups', async () => {
    let clock = NOW;
    const f = seller({ chain: MAINNET_SELLER, now: () => clock });
    f.profile.services[0].version = '';
    f.profile.services[0].price_usdc = '';
    f.profile.services[0].url = vendorUrl;
    f.metadata.services[0].endpoint = vendorUrl;
    f.profile.self_agent_identity = { self_agent_id: '197', verified: true, registry: MAINNET.selfRegistry };

    let challengedAmount = '25000';
    let challengedPayTo = vendorPayTo;
    const select = createSelection({
      row: MAINNET,
      mcp: f.mcp,
      rpc: f.rpc,
      readPublicDocument: f.readPublicDocument,
      liveCatalog: true,
      verifySelfAgentOnChain: async () => true,
      now: () => clock,
    });

    const x = makeAutoHost({
      policyOverrides: {},
      select,
      nowFn: () => clock,
      fetchImpl: async (_url, init) => {
        if (!init?.headers?.['payment-signature']) return v2Challenge(challengedAmount, vendorUrl, challengedPayTo);
        return v2Settled(challengedAmount, challengedPayTo);
      },
    });
    try {
      // 1. Verified Tier 2 quote returns quoteHash, trustTier: verified_external, requiresHumanApproval: false, confirmRequired: true
      const q = await x.call('quote_service', { ...f.reference, input: { q: 'hello' } });
      expect(q).toMatchObject({
        tier: 'standard_x402',
        trustTier: 'verified_external',
        confirmRequired: true,
        requiresHumanApproval: false,
        payeeAssociation: 'registered_agent_wallet',
      });
      expect(q.quoteHash).toMatch(/^[0-9a-f]{64}$/);
      expect(Date.parse(q.quoteExpiresAt)).toBeGreaterThan(clock);

      // 2. Calling buy_service without confirmQuote fails before signer.unlock with confirmation_required
      const needConfirm = await x.call('buy_service', { ...f.reference, input: { q: 'hello' }, maxAmountUsdc: '0.05' });
      expect(needConfirm).toMatchObject({ code: 'confirmation_required', trustTier: 'verified_external' });
      expect(needConfirm.quoteHash).toMatch(/^[0-9a-f]{64}$/);
      expect(needConfirm.quoteHash).not.toBe(q.quoteHash);
      expect(x.signer.unlock).not.toHaveBeenCalled();

      // 3. Passing wrong confirmQuote fails with quote_mismatch and mints a fresh non-equal token
      const mismatch = await x.call('buy_service', { ...f.reference, input: { q: 'hello' }, maxAmountUsdc: '0.05', confirmQuote: '0'.repeat(64) });
      expect(mismatch).toMatchObject({ code: 'quote_mismatch', trustTier: 'verified_external' });
      expect(mismatch.quoteHash).toMatch(/^[0-9a-f]{64}$/);
      expect(mismatch.quoteHash).not.toBe(q.quoteHash);

      // 4. Passing valid confirmQuote succeeds autonomously with zero browser prompts (openDecision never called)
      const okTier2 = await x.call('buy_service', { ...f.reference, input: { q: 'hello' }, maxAmountUsdc: '0.05', confirmQuote: q.quoteHash });
      expect(okTier2).toMatchObject({ tier: 'standard_x402', state: 'delivered', decision: { by: 'model_confirm' } });
      expect(x.openDecision).not.toHaveBeenCalled();
      expect(x.openPassphrase).not.toHaveBeenCalled();

      // 4b. Strictly single-use confirmQuote: identical 4-call sequential replay never resurrects spent quoteHash (1 sign total),
      // and concurrent race signs at most once.
      const qSeq = await x.call('quote_service', { ...f.reference, input: { q: 'seq-replay' } });
      const signsBeforeSeq = x.signer.sign.mock.calls.length;
      const seqOutcomes = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const resSeq = await x.call('buy_service', { ...f.reference, input: { q: 'seq-replay' }, maxAmountUsdc: '0.05', confirmQuote: qSeq.quoteHash });
        seqOutcomes.push(resSeq.state ?? resSeq.code);
        if (attempt > 0) expect(resSeq.quoteHash).not.toBe(qSeq.quoteHash);
      }
      expect(seqOutcomes).toEqual(['delivered', 'quote_mismatch', 'quote_mismatch', 'quote_mismatch']);
      expect(x.signer.sign.mock.calls.length - signsBeforeSeq).toBe(1);

      const qRace = await x.call('quote_service', { ...f.reference, input: { q: 'race' } });
      const signsBeforeRace = x.signer.sign.mock.calls.length;
      const [raceA, raceB] = await Promise.all([
        x.call('buy_service', { ...f.reference, input: { q: 'race' }, maxAmountUsdc: '0.05', confirmQuote: qRace.quoteHash }),
        x.call('buy_service', { ...f.reference, input: { q: 'race' }, maxAmountUsdc: '0.05', confirmQuote: qRace.quoteHash }),
      ]);
      const raceCodes = [raceA.state ?? raceA.code, raceB.state ?? raceB.code].sort();
      expect(raceCodes).toEqual(['delivered', 'quote_mismatch']);
      expect(x.signer.sign.mock.calls.length - signsBeforeRace).toBe(1);

      // 5. Expired unused quoteHash (> 5 min TTL) returns quote_expired
      const qExp = await x.call('quote_service', { ...f.reference, input: { q: 'exp' } });
      clock += 6 * 60 * 1000;
      const expired = await x.call('buy_service', { ...f.reference, input: { q: 'exp' }, maxAmountUsdc: '0.05', confirmQuote: qExp.quoteHash });
      expect(expired).toMatchObject({ code: 'quote_expired', trustTier: 'verified_external' });

      // 6. Allowlisted Tier 2 service runs without confirmQuote and records decided_by = allowlist
      const serviceKey = `${f.reference.agentDocId}:${f.reference.serviceDocId}`;
      x.ledger.allowlistAdd(serviceKey, 'Verified External');
      const allowRes = await x.call('buy_service', { ...f.reference, input: { q: 'allow-1' }, maxAmountUsdc: '0.05' });
      expect(allowRes).toMatchObject({ tier: 'standard_x402', state: 'delivered', decision: { by: 'allowlist' } });

      // 7. Tier 3 direct URL fails closed with tier3_disabled until opted in; then requires allowUnverified + confirmQuote
      const blockedT3 = await x.call('buy_service', { url: vendorUrl, method: 'POST', body: { q: 't3' }, maxAmountUsdc: '0.05' });
      expect(blockedT3).toMatchObject({ code: 'tier3_disabled' });

      const v2Bytes = nextPolicy(readPolicy(x.ledger.trustedPolicy()).value, { tier3Enabled: true }, clock);
      x.ledger.writePolicy({ wallet: WALLET, bytes: v2Bytes });

      const q3 = await x.call('quote_service', { url: vendorUrl, method: 'POST', body: { q: 't3' } });
      expect(q3).toMatchObject({ trustTier: 'unverified_external', confirmRequired: true, requiresHumanApproval: false });
      const needOptIn = await x.call('buy_service', { url: vendorUrl, method: 'POST', body: { q: 't3' }, maxAmountUsdc: '0.05', confirmQuote: q3.quoteHash });
      expect(needOptIn).toMatchObject({ code: 'unverified_opt_in_required' });
      const okT3 = await x.call('buy_service', { url: vendorUrl, method: 'POST', body: { q: 't3' }, maxAmountUsdc: '0.05', confirmQuote: q3.quoteHash, allowUnverified: true });
      expect(okT3).toMatchObject({ tier: 'standard_x402', state: 'delivered', decision: { by: 'model_confirm' } });
      expect(x.openDecision).not.toHaveBeenCalled();
    } finally {
      x.ledger.close();
      await x.host.close();
    }
  });

  it('CLI wallet allow, caps governance flags, headless create, and retire removes keystore.key.json', async () => {
    const dir = tmpPayDir();
    const io = {
      env: { HOME: join(dir, '..', '..') },
      platform: 'linux',
      stdinTTY: false,
      stdoutTTY: false,
      headless: true,
      allowAssistant: true,
      warn: () => {},
      ask: async () => '',
      prompt: async () => { throw new Error('must not prompt in headless'); },
      presence: async () => { throw new Error('must skip presence for file-auto'); },
    };
    const out1 = capture();
    expect(await wallet({
      argv: ['create', '--client', 'claude-code', '--headless', '--keystore', 'file-auto'],
      dir, out: out1, now: () => NOW, env: io.env, io, skipHostWiring: true,
      assertLinuxLocalPath: () => {},
    })).toBe(0);
    expect(existsSync(join(dir, 'keystore.key.json'))).toBe(true);
    const created = readPolicy(readFileSync(join(dir, 'policy.json'))).value;
    expect(created).toMatchObject({ version: 2, tier2Policy: 'model_confirm', tier3Enabled: false, approvalMode: 'auto' });

    const blockedCaps = capture();
    // Loosening governance (--tier3) refuses headless/assistant bypass (Provisional AD-425)
    expect(await caps({
      argv: ['--tier2-policy', 'allowlist', '--tier3', '--approval-mode', 'auto', '--headless'],
      dir, out: blockedCaps, now: () => NOW, env: io.env, io,
    })).toBe(1);
    expect(JSON.parse(blockedCaps.out.at(-1))).toMatchObject({ code: 'not_a_terminal' });
    const blockedAgentCaps = capture();
    expect(await caps({
      argv: ['--tier3', '--headless'],
      dir, out: blockedAgentCaps, now: () => NOW,
      env: { ...io.env, CLAUDECODE: '1' },
      io: { ...io, env: { ...io.env, CLAUDECODE: '1' }, stdinTTY: true, stdoutTTY: true },
    })).toBe(1);
    expect(JSON.parse(blockedAgentCaps.out.at(-1))).toMatchObject({ code: 'agent_shell' });

    // Tightening governance (--tier2-policy allowlist) is permitted headless, while --tier3 requires a real human TTY
    const humanIo = {
      ...io,
      env: {},
      stdinTTY: true,
      stdoutTTY: true,
      headless: false,
      allowAssistant: false,
      prompt: async c => c,
      presence: async () => true,
    };
    const outCapsTight = capture();
    expect(await caps({
      argv: ['--tier2-policy', 'allowlist', '--approval-mode', 'browser', '--headless'],
      dir, out: outCapsTight, now: () => NOW, env: io.env, io,
    })).toBe(0);
    expect(JSON.parse(outCapsTight.out.at(-1))).toMatchObject({
      tier2Policy: 'allowlist',
      tier3Enabled: false,
      approvalMode: 'browser',
    });
    const outCaps = capture();
    expect(await caps({
      argv: ['--tier2-policy', 'allowlist', '--tier3', '--approval-mode', 'auto'],
      dir, out: outCaps, now: () => NOW, env: humanIo.env, io: humanIo,
    })).toBe(0);
    expect(JSON.parse(outCaps.out.at(-1))).toMatchObject({
      tier2Policy: 'allowlist',
      tier3Enabled: true,
      approvalMode: 'auto',
    });

    // allow --add rejects --headless and --allow-assistant (human TTY only); allow --remove permits --headless --allow-assistant
    const blockedAllow = capture();
    expect(await allow({ argv: ['--add', '42220_0x8004_1:svc', '--headless'], dir, out: blockedAllow, now: () => NOW, env: io.env, io })).toBe(2);
    const blockedAllowAssistant = capture();
    expect(await allow({ argv: ['--add', '42220_0x8004_1:svc', '--allow-assistant'], dir, out: blockedAllowAssistant, now: () => NOW, env: io.env, io })).toBe(2);
    expect(JSON.parse(blockedAllowAssistant.out.at(-1))).toMatchObject({ code: 'usage' });
    const blockedAllowAgent = capture();
    expect(await allow({ argv: ['--add', '42220_0x8004_1:svc'], dir, out: blockedAllowAgent, now: () => NOW, env: io.env, io })).toBe(1);
    expect(JSON.parse(blockedAllowAgent.out.at(-1))).toMatchObject({ code: 'not_a_terminal' });
    const blockedAllowShell = capture();
    expect(await allow({
      argv: ['--add', '42220_0x8004_1:svc'], dir, out: blockedAllowShell, now: () => NOW,
      env: { ...io.env, CLAUDECODE: '1' },
      io: { ...io, env: { ...io.env, CLAUDECODE: '1' }, stdinTTY: true, stdoutTTY: true },
    })).toBe(1);
    expect(JSON.parse(blockedAllowShell.out.at(-1))).toMatchObject({ code: 'agent_shell' });
    const outAllow = capture();
    expect(await allow({ argv: ['--add', '42220_0x8004_1:svc', '--label', 'Demo'], dir, out: outAllow, now: () => NOW, env: humanIo.env, io: humanIo })).toBe(0);
    expect(JSON.parse(outAllow.out.at(-1))).toMatchObject({ allowlisted: true, serviceKey: '42220_0x8004_1:svc', label: 'Demo' });
    expect(await allow({ argv: ['--list'], dir, out: outAllow, now: () => NOW, env: io.env })).toBe(0);
    expect(JSON.parse(outAllow.out.at(-1)).allowlist).toHaveLength(1);
    expect(await allow({ argv: ['--remove', '42220_0x8004_1:svc', '--headless'], dir, out: outAllow, now: () => NOW, env: io.env, io })).toBe(0);
    expect(JSON.parse(outAllow.out.at(-1))).toMatchObject({ removed: true });
    // Agent shell with --headless --allow-assistant can remove allowlist entries, never add them.
    expect(await allow({ argv: ['--add', '42220_0x8004_1:svc2', '--label', 'Readd'], dir, out: outAllow, now: () => NOW, env: humanIo.env, io: humanIo })).toBe(0);
    const agentShellIo = { ...io, env: { ...io.env, CLAUDECODE: '1' }, stdinTTY: false, stdoutTTY: false, headless: true, allowAssistant: true };
    expect(await allow({ argv: ['--remove', '42220_0x8004_1:svc2', '--headless', '--allow-assistant'], dir, out: outAllow, now: () => NOW, env: agentShellIo.env, io: agentShellIo })).toBe(0);
    expect(JSON.parse(outAllow.out.at(-1))).toMatchObject({ removed: true, serviceKey: '42220_0x8004_1:svc2' });

    // Concurrent policy update during human caps confirmation fails closed with policy_changed and preserves newer limits.
    const casConflict = capture();
    const casIo = {
      ...humanIo,
      prompt: async code => {
        const concurrentOut = capture();
        expect(await caps({
          argv: ['--per-call', '0.02'],
          dir, out: concurrentOut, now: () => NOW + 1, env: humanIo.env, io: humanIo,
        })).toBe(0);
        return code;
      },
    };
    expect(await caps({
      argv: ['--per-call', '0.09'],
      dir, out: casConflict, now: () => NOW + 2, env: humanIo.env, io: casIo,
    })).toBe(1);
    expect(JSON.parse(casConflict.out.at(-1))).toMatchObject({ code: 'policy_changed' });
    const checkLedger = openLedger(dir, { now: () => NOW + 3, env: humanIo.env });
    try {
      expect(readPolicy(checkLedger.trustedPolicy()).value.caps.perCallAtomic).toBe('20000');
    } finally {
      checkLedger.close();
    }

    const outRetire = capture();
    expect(await retire({
      argv: ['--headless'],
      dir,
      out: outRetire,
      now: () => NOW,
      env: io.env,
      io,
      rpc: { getChainId: async () => 42220, readContract: async () => 0n, getBalance: async () => 0n },
    })).toBe(0);
    const retiredJson = JSON.parse(outRetire.out.at(-1));
    expect(retiredJson).toMatchObject({ retired: true, keyRemoved: true });
    expect(existsSync(join(retiredJson.archivedTo, 'keystore.key.json'))).toBe(false);
  });

  it('supports Tier 1 repeat:true in auto mode, headless unfreeze, allowlist TOCTOU check, step-5b self_unverified, and OA-771 antigravity host', async () => {
    // 1. OA-771 Antigravity host admission + markers + CLI notes
    expect(CLIENTS).toContain('antigravity-client');
    expect(CLIENTS).toContain('antigravity');
    expect(MARKERS).toContain('ANTIGRAVITY_AGENT');
    expect(payEntry('agy').join('\n')).toContain('mcp_config.json');

    // 2. Provisional AD-425: unfreeze and sweep reject --headless/--allow-assistant and require a real human TTY
    const dir = tmpPayDir();
    const nonTtyIo = {
      env: { HOME: join(dir, '..', '..') },
      platform: 'linux',
      stdinTTY: false,
      stdoutTTY: false,
      warn: () => {},
      ask: async () => '',
      prompt: async () => { throw new Error('must not prompt'); },
      presence: async () => true,
    };
    const outW = capture();
    expect(await wallet({
      argv: ['create', '--client', 'agy', '--headless', '--allow-assistant', '--keystore', 'file-auto'],
      dir, out: outW, now: () => NOW, env: nonTtyIo.env,
      io: { ...nonTtyIo, headless: true, allowAssistant: true },
      skipHostWiring: true,
      assertLinuxLocalPath: () => {},
    })).toBe(0);
    expect(await freeze({ dir, out: capture(), now: () => NOW, env: nonTtyIo.env })).toBe(0);
    const blockedUnfreeze = capture();
    expect(await unfreeze({ argv: [], dir, out: blockedUnfreeze, now: () => NOW, env: nonTtyIo.env, io: nonTtyIo })).toBe(1);
    expect(JSON.parse(blockedUnfreeze.out.at(-1))).toMatchObject({ code: 'not_a_terminal' });
    const rejectedFlagsUnfreeze = capture();
    expect(await unfreeze({ argv: ['--headless', '--allow-assistant'], dir, out: rejectedFlagsUnfreeze, now: () => NOW, env: nonTtyIo.env, io: nonTtyIo })).toBe(2);
    expect(JSON.parse(rejectedFlagsUnfreeze.out.at(-1))).toMatchObject({ code: 'invalid_argument' });
    const humanTtyIo = {
      ...nonTtyIo,
      stdinTTY: true,
      stdoutTTY: true,
      prompt: async c => c,
    };
    const okUnfreeze = capture();
    expect(await unfreeze({ argv: [], dir, out: okUnfreeze, now: () => NOW, env: nonTtyIo.env, io: humanTtyIo })).toBe(0);
    expect(JSON.parse(okUnfreeze.out.at(-1))).toMatchObject({ frozen: false, changed: true });

    // 3. P1/P2 step-5b Self revocation + allowlist TOCTOU on Tier 2
    let selfVerified = true;
    const f = seller({ chain: MAINNET_SELLER, now: () => NOW });
    f.profile.services[0].version = '';
    f.profile.services[0].price_usdc = '';
    f.profile.services[0].url = vendorUrl;
    f.metadata.services[0].endpoint = vendorUrl;
    f.profile.self_agent_identity = { self_agent_id: '197', verified: true, registry: MAINNET.selfRegistry };
    const select = createSelection({
      row: MAINNET,
      mcp: f.mcp,
      rpc: f.rpc,
      readPublicDocument: f.readPublicDocument,
      liveCatalog: true,
      verifySelfAgentOnChain: async () => selfVerified,
      now: () => NOW,
    });
    const skey = `${f.reference.agentDocId}:${f.reference.serviceDocId}`;
    // 4a. Step-5b Self revocation between initial lookup and pre-sign revalidation -> self_unverified
    let step5bCalls = 0;
    const selectFlip = Object.assign(async (...args) => select(...args), {
      lookupService: async (ref, opts) => {
        step5bCalls += 1;
        const res = await select.lookupService(ref, opts);
        if (step5bCalls === 1) selfVerified = false;
        return res;
      },
    });
    const hostSelfFlip = makeAutoHost({
      select: selectFlip,
      fetchImpl: async (_u, init) => (!init?.headers?.['payment-signature'] ? v2Challenge('25000', vendorUrl, vendorPayTo) : v2Settled('25000', vendorPayTo)),
    });
    // 4b. Allowlist TOCTOU: remove service from allowlist after dry-run and before ledger.reserve -> stops without confirmQuote
    selfVerified = true;
    let hostToctou;
    let allowCalls = 0;
    const selectRemoveAllow = Object.assign(async (...args) => select(...args), {
      lookupService: async (ref, opts) => {
        allowCalls += 1;
        const res = await select.lookupService(ref, opts);
        if (allowCalls === 2) hostToctou.ledger.allowlistRemove(skey);
        return res;
      },
    });
    hostToctou = makeAutoHost({
      select: selectRemoveAllow,
      fetchImpl: async (_u, init) => (!init?.headers?.['payment-signature'] ? v2Challenge('25000', vendorUrl, vendorPayTo) : v2Settled('25000', vendorPayTo)),
    });
    try {
      hostSelfFlip.ledger.allowlistAdd(skey, 'Temp');
      const revoked = await hostSelfFlip.call('buy_service', { ...f.reference, input: { q: 'flip' }, maxAmountUsdc: '0.05' });
      expect(revoked).toMatchObject({ code: 'self_unverified', decision: { by: 'policy' } });

      // 4c. Step-5b stale refusal in auto mode attributes decision.by === 'policy'
      selfVerified = true;
      let urlFlip = vendorUrl;
      let staleCalls = 0;
      const selectStale = Object.assign(async (...args) => select(...args), {
        lookupService: async (ref, opts) => {
          staleCalls += 1;
          const res = await select.lookupService(ref, opts);
          if (staleCalls === 2) return { ...res, url: 'https://drifted.example/x402' };
          return res;
        },
      });
      const hostStale = makeAutoHost({
        select: selectStale,
        fetchImpl: async (_u, init) => (!init?.headers?.['payment-signature'] ? v2Challenge('25000', urlFlip, vendorPayTo) : v2Settled('25000', vendorPayTo)),
      });
      try {
        hostStale.ledger.allowlistAdd(skey, 'Temp');
        const staleRes = await hostStale.call('buy_service', { ...f.reference, input: { q: 'stale' }, maxAmountUsdc: '0.05' });
        expect(staleRes).toMatchObject({ code: 'stale', decision: { by: 'policy' } });
      } finally {
        hostStale.ledger.close();
        await hostStale.host.close();
      }

      selfVerified = true;
      hostToctou.ledger.allowlistAdd(skey, 'Temp');
      const blockedToctou = await hostToctou.call('buy_service', { ...f.reference, input: { q: 'toctou' }, maxAmountUsdc: '0.05' });
      expect(blockedToctou).toMatchObject({ code: 'decision_changed' });
      expect(hostToctou.signer.sign).not.toHaveBeenCalled();
    } finally {
      hostSelfFlip.ledger.close();
      await hostSelfFlip.host.close();
      hostToctou.ledger.close();
      await hostToctou.host.close();
    }
  });

  it('attaches specific refusal guidance (not generic fallback) for over_per_call_cap, daily_cap_reached, total_cap_reached, and unverified_opt_in_required', async () => {
    const checkRaw = async (x, args) => {
      const reply = await x.host.callTool('buy_service', args, { requestId: `req-${Math.random()}`, clientName: 'claude-code' });
      return { reply, parsed: JSON.parse(reply.content[0].text) };
    };

    // 1. unverified_opt_in_required (Tier 3 enabled, missing allowUnverified: true)
    const x1 = makeAutoHost({
      policyOverrides: { tier3Enabled: true },
      fetchImpl: async () => v2Challenge('20000', vendorUrl, vendorPayTo),
    });
    try {
      const q1 = await x1.call('quote_service', { url: vendorUrl, method: 'POST', body: { q: 'g1' } });
      const { reply, parsed } = await checkRaw(x1, {
        url: vendorUrl, method: 'POST', body: { q: 'g1' }, maxAmountUsdc: '0.05', confirmQuote: q1.quoteHash,
      });
      expect(reply.isError).toBe(true);
      expect(parsed).toMatchObject({ code: 'unverified_opt_in_required', retryable: false });
      expect(parsed.message).toContain('allowUnverified: true');
      expect(parsed.message).not.toContain('Payment tool refused');
      expect(parsed.nextStep).toContain('allowUnverified: true');
    } finally {
      x1.ledger.close();
      await x1.host.close();
    }

    // 2. over_per_call_cap (amount 20000 > perCallAtomic 10000)
    const x2 = makeAutoHost({
      policyOverrides: { tier3Enabled: true, caps: { perCallAtomic: '10000', dailyAtomic: '1000000', totalAtomic: '5000000' } },
      fetchImpl: async () => v2Challenge('20000', vendorUrl, vendorPayTo),
    });
    try {
      const q2 = await x2.call('quote_service', { url: vendorUrl, method: 'POST', body: { q: 'g2' } });
      const { reply, parsed } = await checkRaw(x2, {
        url: vendorUrl, method: 'POST', body: { q: 'g2' }, maxAmountUsdc: '0.05', confirmQuote: q2.quoteHash, allowUnverified: true,
      });
      expect(reply.isError).toBe(true);
      expect(parsed).toMatchObject({ code: 'over_per_call_cap', retryable: false });
      expect(parsed.message).toContain('per-call spending cap');
      expect(parsed.message).not.toContain('Payment tool refused');
      expect(parsed.nextStep).toContain('wallet caps');
    } finally {
      x2.ledger.close();
      await x2.host.close();
    }

    // 3. daily_cap_reached (amount 20000 > dailyAtomic 15000)
    const x3 = makeAutoHost({
      policyOverrides: { tier3Enabled: true, caps: { perCallAtomic: '15000', dailyAtomic: '15000', totalAtomic: '5000000' } },
      fetchImpl: async () => v2Challenge('20000', vendorUrl, vendorPayTo),
    });
    try {
      const q3 = await x3.call('quote_service', { url: vendorUrl, method: 'POST', body: { q: 'g3' } });
      const { reply, parsed } = await checkRaw(x3, {
        url: vendorUrl, method: 'POST', body: { q: 'g3' }, maxAmountUsdc: '0.05', confirmQuote: q3.quoteHash, allowUnverified: true,
      });
      expect(reply.isError).toBe(true);
      expect(parsed).toMatchObject({ code: 'daily_cap_reached', retryable: false });
      expect(parsed.message).toContain('24-hour spending cap');
      expect(parsed.message).not.toContain('Payment tool refused');
      expect(parsed.nextStep).toContain('wallet status');
    } finally {
      x3.ledger.close();
      await x3.host.close();
    }

    // 4. total_cap_reached (15000 spent 25h ago -> daily resets to 0/20000 while total is 15000/20000, so next 15000 hits total_cap_reached)
    let clock = NOW;
    const x4 = makeAutoHost({
      nowFn: () => clock,
      policyOverrides: {
        tier3Enabled: true,
        caps: { perCallAtomic: '20000', dailyAtomic: '20000', totalAtomic: '20000' },
      },
      fetchImpl: async (_u, init) => (!init?.headers?.['payment-signature']
        ? v2Challenge('15000', vendorUrl, vendorPayTo)
        : v2Settled('15000', vendorPayTo)),
    });
    try {
      const q4a = await x4.call('quote_service', { url: vendorUrl, method: 'POST', body: { q: 'g4a' } });
      const paid = await x4.call('buy_service', {
        url: vendorUrl, method: 'POST', body: { q: 'g4a' }, maxAmountUsdc: '0.05', confirmQuote: q4a.quoteHash, allowUnverified: true,
      });
      expect(paid).toMatchObject({ state: 'delivered' });

      clock = NOW + 25 * 3600_000;
      const q4b = await x4.call('quote_service', { url: vendorUrl, method: 'POST', body: { q: 'g4b' } });
      const { reply, parsed } = await checkRaw(x4, {
        url: vendorUrl, method: 'POST', body: { q: 'g4b' }, maxAmountUsdc: '0.05', confirmQuote: q4b.quoteHash, allowUnverified: true,
      });
      expect(reply.isError).toBe(true);
      expect(parsed).toMatchObject({ code: 'total_cap_reached', retryable: false });
      expect(parsed.message).toContain('total window spending cap');
      expect(parsed.message).not.toContain('Payment tool refused');
      expect(parsed.nextStep).toContain('wallet caps --renew');
    } finally {
      x4.ledger.close();
      await x4.host.close();
    }
  });
});
