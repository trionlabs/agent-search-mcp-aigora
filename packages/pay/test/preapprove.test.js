import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CELO_X402_ASSETS_BY_CHAIN } from '@aigora/sdk/direct';
import { MAINNET, ROW } from '../src/chain.js';
import { payDir } from '../src/ledger.js';
import { alias, decide, fingerprint, nextPolicy, readPolicy } from '../src/policy.js';
import PROFILES from '../src/profiles.json' with { type: 'json' };
import {
  FIRST_PARTY_CHAIN_ID,
  FIRST_PARTY_ORIGIN,
  FIRST_PARTY_PAY_TO,
  FIRST_PARTY_SELF_AGENT_ID,
  areFirstPartyProfilesApproved,
  listFirstPartyProfiles,
  preapproveFirstPartyServices,
} from '../src/preapprove.js';
import { NOW, OWNER, WALLET, bytes, policy, seed } from './helpers/fixtures.js';

const [USDC_INFO, USDT_INFO, USAT_INFO] = CELO_X402_ASSETS_BY_CHAIN[42220];
const MAINNET_POLICY = (overrides = {}) => policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, ...overrides });

const tempDirs = [];
function makeWallet(p = MAINNET_POLICY(), now = () => NOW) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-preapprove-')));
  tempDirs.push(home);
  const ledger = seed(payDir(home), p, { now });
  return { home, ledger, policy: p };
}

function liveSelectionFor(item, overrides = {}) {
  const candidate = {
    agentId: item.agentDocId,
    identityRegistry: MAINNET.identityRegistry,
    registryAgentId: item.registryAgentId,
    registrationOwner: OWNER,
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
  };
  return {
    alias: alias(item.serviceKey, item.agentDocId),
    candidate,
    acceptedAssets: [
      { symbol: 'USDC', asset: USDC_INFO.address },
      { symbol: 'USDT', asset: USDT_INFO.address },
      { symbol: 'USAT', asset: USAT_INFO.address },
    ],
    listedPriceAtomic: item.amountAtomic,
    seller: { name: item.label },
    selfAgent: { id: FIRST_PARTY_SELF_AGENT_ID, idVerified: true, registryListed: true },
    ...overrides,
    ...(overrides.candidate ? { candidate } : {}),
  };
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('Provisional AD-419: first-party curated service pre-approval', () => {
  it('filters strictly to the 6 pinned first-party Celo Mainnet profiles and excludes external/unpinned entries', () => {
    const items = listFirstPartyProfiles();
    expect(items).toHaveLength(6);
    expect(items.map(p => p.serviceKey)).toEqual([
      'extract-v2',
      'x-search-v1',
      'x-user-posts-v1',
      'tube-summary-v2',
      'site-brief-v2',
      'celo-explain-v1',
    ]);
    for (const item of items) {
      expect(item.origin).toBe(FIRST_PARTY_ORIGIN);
      expect(item.selfAgentId).toBe(FIRST_PARTY_SELF_AGENT_ID);
      expect(item.payTo).toBe(FIRST_PARTY_PAY_TO);
      expect(item.chainId).toBe(FIRST_PARTY_CHAIN_ID);
    }

    const polluted = [
      ...PROFILES,
      { ...PROFILES[0], serviceKey: 'evil-origin', providers: [{ ...PROFILES[0].providers[0], origin: 'https://evil.example' }] },
      { ...PROFILES[0], serviceKey: 'evil-self', providers: [{ ...PROFILES[0].providers[0], selfAgentId: '999' }] },
      { ...PROFILES[0], serviceKey: 'evil-payee', providers: [{ ...PROFILES[0].providers[0], payTo: `0x${'e'.repeat(40)}` }] },
      { ...PROFILES[0], serviceKey: 'sepolia-row', providers: [{ ...PROFILES[0].providers[0], chainId: ROW.chainId }] },
    ];
    expect(listFirstPartyProfiles(polluted).map(p => p.serviceKey)).toEqual(items.map(p => p.serviceKey));
  });

  it('approves all 6 verified services across USDC, USD₮, and USA₮ so decide() returns auto on all 3 assets', async () => {
    const { ledger, policy: p } = makeWallet();
    try {
      const items = listFirstPartyProfiles();
      const byKey = new Map(items.map(item => [item.serviceKey, item]));
      const select = vi.fn(async ({ serviceDocId }) => liveSelectionFor(byKey.get(serviceDocId)));

      const result = await preapproveFirstPartyServices({
        ledger,
        policy: p,
        select,
        row: MAINNET,
        now: () => NOW,
      });

      expect(result.approved).toHaveLength(6);
      expect(result.skipped).toEqual([]);
      for (const entry of result.approved) {
        expect(entry.assets).toEqual(['USDC', 'USDT', 'USAT']);
        expect(entry.fingerprints).toHaveLength(3);
      }

      // Every pre-approved service passes decide() with result:'auto' on USDC, USDT, and USAT!
      const parsedPolicy = readPolicy(bytes(p));
      for (const item of items) {
        const baseSelected = liveSelectionFor(item);
        for (const token of [USDC_INFO, USDT_INFO, USAT_INFO]) {
          const candidate = { ...baseSelected.candidate, asset: token.address };
          const snap = ledger.snapshot({
            wallet: p.wallet,
            chainId: MAINNET.chainId,
            seller: candidate.agentId,
            alias: baseSelected.alias,
            daySinceMs: NOW - 86_400_000,
            totalSinceMs: p.validFromMs,
            burstSinceMs: NOW - 60_000,
            approvalsSinceMs: p.validFromMs,
          });
          const verdict = decide({
            policy: parsedPolicy,
            snapshot: snap,
            row: MAINNET,
            kind: 'payment',
            context: { ...baseSelected, candidate },
            profiles: PROFILES,
            now: NOW,
          });
          expect(verdict.result, `${item.serviceKey} on ${token.symbol}`).toBe('auto');
          expect(verdict.fingerprint).toBe(fingerprint(candidate));
        }
      }

      // Renewing the policy window expires pre-approvals (APPROVALS_END_WITH_WINDOW = true).
      const renewedSnap = ledger.snapshot({
        wallet: p.wallet,
        chainId: MAINNET.chainId,
        seller: items[0].agentDocId,
        alias: alias(items[0].serviceKey, items[0].agentDocId),
        daySinceMs: NOW + 10_000 - 86_400_000,
        totalSinceMs: NOW + 10_000,
        burstSinceMs: NOW + 10_000 - 60_000,
        approvalsSinceMs: NOW + 10_000,
      });
      expect(renewedSnap.approvals).toEqual([]);
    } finally { ledger.close(); }
  });

  it('refuses drifted price, drifted payee, unverified payee, Self mismatch, schema drift, and over-cap services with zero approvals', async () => {
    const lowCap = MAINNET_POLICY({ caps: { perCallAtomic: '10000', dailyAtomic: '1000000', totalAtomic: '5000000' } });
    const { ledger, policy: p } = makeWallet(lowCap);
    try {
      const items = listFirstPartyProfiles();
      const byKey = new Map(items.map(item => [item.serviceKey, item]));
      const select = vi.fn(async ({ serviceDocId }) => {
        const item = byKey.get(serviceDocId);
        switch (serviceDocId) {
          case 'extract-v2':
            return liveSelectionFor(item, { candidate: { amount: '20000' }, listedPriceAtomic: '20000' });
          case 'x-search-v1':
            return liveSelectionFor(item, { candidate: { payTo: `0x${'e'.repeat(40)}` } });
          case 'x-user-posts-v1':
            return liveSelectionFor(item, { candidate: { payeeAssociation: 'unverified' } });
          case 'tube-summary-v2':
            return liveSelectionFor(item, { selfAgent: { id: '198', idVerified: true, registryListed: true } });
          case 'celo-explain-v1':
            return liveSelectionFor(item, { candidate: { inputSchemaHash: '0'.repeat(64) } });
          default:
            return liveSelectionFor(item);
        }
      });

      const result = await preapproveFirstPartyServices({
        ledger,
        policy: p,
        select,
        row: MAINNET,
        now: () => NOW,
      });

      expect(result.approved).toEqual([]);
      expect(Object.fromEntries(result.skipped.map(s => [s.serviceKey, s.reason]))).toEqual({
        'extract-v2': 'price_drifted',
        'x-search-v1': 'payee_mismatch',
        'x-user-posts-v1': 'payee_unverified',
        'tube-summary-v2': 'self_agent_mismatch',
        'site-brief-v2': 'over_per_call_cap', // 40000 > perCallAtomic 10000 (skipped before even calling select)
        'celo-explain-v1': 'schema_drifted',
      });
      expect(ledger.approvals(WALLET)).toEqual([]);
    } finally { ledger.close(); }
  });

  it('ignores unallowlisted assets in acceptedAssets and refuses frozen/expired/Sepolia wallets', async () => {
    const { ledger, policy: p } = makeWallet();
    try {
      const items = listFirstPartyProfiles();
      const byKey = new Map(items.map(item => [item.serviceKey, item]));
      const select = vi.fn(async ({ serviceDocId }) => liveSelectionFor(byKey.get(serviceDocId), {
        acceptedAssets: [
          { symbol: 'USDC', asset: USDC_INFO.address },
          { symbol: 'EVIL', asset: `0x${'d'.repeat(40)}` },
        ],
      }));
      const res = await preapproveFirstPartyServices({ ledger, policy: p, select, row: MAINNET, now: () => NOW });
      expect(res.approved).toHaveLength(6);
      for (const entry of res.approved) {
        expect(entry.assets).toEqual(['USDC']);
        expect(entry.fingerprints).toHaveLength(1);
      }

      // Frozen wallet fails closed
      ledger.setFrozen(WALLET, true);
      const frozenRes = await preapproveFirstPartyServices({ ledger, policy: p, select, row: MAINNET, now: () => NOW });
      expect(frozenRes.approved).toEqual([]);
      expect(frozenRes.skipped.every(s => s.reason === 'wallet_frozen')).toBe(true);

      // Expired policy window fails closed
      ledger.setFrozen(WALLET, false);
      const expiredRes = await preapproveFirstPartyServices({ ledger, policy: p, select, row: MAINNET, now: () => p.validUntilMs + 1 });
      expect(expiredRes.approved).toEqual([]);
      expect(expiredRes.skipped.every(s => s.reason === 'policy_expired')).toBe(true);

      // Non-Mainnet row fails closed
      const sepoliaRes = await preapproveFirstPartyServices({ ledger, policy: p, select, row: ROW, now: () => NOW });
      expect(sepoliaRes.approved).toEqual([]);
      expect(sepoliaRes.skipped.every(s => s.reason === 'network_unsupported')).toBe(true);
    } finally { ledger.close(); }
  });

  it('resolves serviceDocId from catalogServices and caches MCP get_agent_profile per agentDocId', async () => {
    const { ledger, policy: p } = makeWallet();
    try {
      const items = listFirstPartyProfiles();
      const extractItem = items.find(i => i.serviceKey === 'extract-v2');
      const xSearch = items.find(i => i.serviceKey === 'x-search-v1');
      const xPosts = items.find(i => i.serviceKey === 'x-user-posts-v1');
      const catalogServices = [
        { agentDocId: extractItem.agentDocId, serviceDocId: 'doc-extract-live', url: `${extractItem.origin}${extractItem.path}` },
      ];
      const mcp = {
        callTool: vi.fn(async ({ arguments: { agent_doc_id } }) => {
          if (agent_doc_id === xSearch.agentDocId) {
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  agent_doc_id,
                  listed: true,
                  services: [
                    { service_doc_id: 'doc-x-search', url: `${xSearch.origin}${xSearch.path}`, version: xSearch.serviceVersion },
                    { service_doc_id: 'doc-x-posts', url: `${xPosts.origin}${xPosts.path}`, version: xPosts.serviceVersion },
                  ],
                }),
              }],
            };
          }
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'NOT_FOUND' }) }] };
        }),
      };
      const select = vi.fn(async ({ agentDocId, serviceDocId }) => {
        const match = items.find(i => i.agentDocId === agentDocId && (
          (serviceDocId === 'doc-extract-live' && i.serviceKey === 'extract-v2')
          || (serviceDocId === 'doc-x-search' && i.serviceKey === 'x-search-v1')
          || (serviceDocId === 'doc-x-posts' && i.serviceKey === 'x-user-posts-v1')
        ));
        return match ? liveSelectionFor(match) : { code: 'not_found' };
      });

      const res = await preapproveFirstPartyServices({
        ledger,
        policy: p,
        select,
        row: MAINNET,
        now: () => NOW,
        catalogServices,
        mcp,
      });

      expect(res.approved.map(a => a.serviceKey)).toEqual(['extract-v2', 'x-search-v1', 'x-user-posts-v1']);
      expect(res.skipped.map(s => s.serviceKey)).toEqual(['tube-summary-v2', 'site-brief-v2', 'celo-explain-v1']);
      // Agent #10000 is fetched only once for both x-search-v1 and x-user-posts-v1; extract-v2 resolved from catalogServices without MCP call.
      const queriedAgents = mcp.callTool.mock.calls.map(c => c[0].arguments.agent_doc_id);
      expect(queriedAgents.filter(id => id === xSearch.agentDocId)).toHaveLength(1);
      expect(queriedAgents).not.toContain(extractItem.agentDocId);
    } finally { ledger.close(); }
  });

  it('commits atomically in one transaction: mid-verification window renewal, wallet freeze, or expiry aborts with ZERO partial approvals', async () => {
    const items = listFirstPartyProfiles();
    const byKey = new Map(items.map(item => [item.serviceKey, item]));

    // 1. Mid-verification policy window renewal -> policy_changed + zero partial approvals written!
    {
      let clock = NOW;
      const { ledger, policy: p } = makeWallet(MAINNET_POLICY(), () => clock);
      try {
        let calls = 0;
        const select = vi.fn(async ({ serviceDocId }) => {
          calls += 1;
          if (calls === 3) {
            // Confirm nothing has been written yet mid-verification.
            expect(ledger.approvals(WALLET)).toEqual([]);
            clock = NOW + 1_000;
            const renewed = nextPolicy(p, { renew: true }, clock);
            ledger.writePolicy({ wallet: WALLET, bytes: renewed, kind: 'policy_changed' });
          }
          return liveSelectionFor(byKey.get(serviceDocId));
        });
        const res = await preapproveFirstPartyServices({ ledger, policy: p, select, row: MAINNET, now: () => clock });
        expect(res.approved).toEqual([]);
        expect(res.skipped).toHaveLength(6);
        expect(res.skipped.every(s => s.reason === 'policy_changed')).toBe(true);
        expect(ledger.approvals(WALLET)).toEqual([]);
      } finally { ledger.close(); }
    }

    // 2. Mid-verification wallet freeze -> wallet_frozen + zero partial approvals written!
    {
      const { ledger, policy: p } = makeWallet();
      try {
        let calls = 0;
        const select = vi.fn(async ({ serviceDocId }) => {
          calls += 1;
          if (calls === 4) {
            expect(ledger.approvals(WALLET)).toEqual([]);
            ledger.setFrozen(WALLET, true);
          }
          return liveSelectionFor(byKey.get(serviceDocId));
        });
        const res = await preapproveFirstPartyServices({ ledger, policy: p, select, row: MAINNET, now: () => NOW });
        expect(res.approved).toEqual([]);
        expect(res.skipped).toHaveLength(6);
        expect(res.skipped.every(s => s.reason === 'wallet_frozen')).toBe(true);
        expect(ledger.approvals(WALLET)).toEqual([]);
      } finally { ledger.close(); }
    }

    // 3. Mid-verification policy window expiry -> policy_expired + zero partial approvals written!
    {
      let clock = NOW;
      const { ledger, policy: p } = makeWallet(MAINNET_POLICY(), () => clock);
      try {
        let calls = 0;
        const select = vi.fn(async ({ serviceDocId }) => {
          calls += 1;
          if (calls === 5) {
            clock = p.validUntilMs + 1;
          }
          return liveSelectionFor(byKey.get(serviceDocId));
        });
        const res = await preapproveFirstPartyServices({ ledger, policy: p, select, row: MAINNET, now: () => clock });
        expect(res.approved).toEqual([]);
        expect(res.skipped).toHaveLength(6);
        expect(res.skipped.every(s => s.reason === 'policy_expired')).toBe(true);
        expect(ledger.approvals(WALLET)).toEqual([]);
      } finally { ledger.close(); }
    }
  });

  it('areFirstPartyProfilesApproved requires all Mainnet stablecoin assets per service (rejects legacy 6 USDC-only approvals)', async () => {
    const { ledger, policy: p } = makeWallet();
    try {
      const items = listFirstPartyProfiles();
      const byKey = new Map(items.map(item => [item.serviceKey, item]));
      expect(areFirstPartyProfilesApproved({ ledger, policy: p, row: MAINNET })).toBe(false);

      // Seed 6 legacy USDC-only approvals (1 asset per service) -> MUST still return false!
      for (const item of items) {
        const sel = liveSelectionFor(item);
        ledger.approve({
          wallet: p.wallet,
          seller: sel.candidate.agentId,
          alias: sel.alias,
          fingerprint: fingerprint({ ...sel.candidate, asset: USDC_INFO.address }),
        });
      }
      expect(ledger.approvals(p.wallet)).toHaveLength(6);
      expect(areFirstPartyProfilesApproved({ ledger, policy: p, row: MAINNET })).toBe(false);

      // Full multi-asset pre-approval (6 x 3 = 18 fingerprints) -> returns true!
      const select = vi.fn(async ({ serviceDocId }) => liveSelectionFor(byKey.get(serviceDocId)));
      const res = await preapproveFirstPartyServices({ ledger, policy: p, select, row: MAINNET, now: () => NOW });
      expect(res.approved).toHaveLength(6);
      expect(ledger.approvals(p.wallet)).toHaveLength(18);
      expect(areFirstPartyProfilesApproved({ ledger, policy: p, row: MAINNET })).toBe(true);

      // After policy window renewal -> returns false!
      expect(areFirstPartyProfilesApproved({
        ledger,
        policy: { ...p, validFromMs: NOW + 1_000 },
        row: MAINNET,
      })).toBe(false);
    } finally { ledger.close(); }
  });

  it('rejects cap increases made during consent via expectedPolicySha256 and requires distinct canonical assets (not mixed-case row counts)', async () => {
    // 1. Cap raise between displaying policy and committing -> rejected via expectedPolicySha256!
    {
      const lowerCaps = MAINNET_POLICY({
        caps: { perCallAtomic: '100000', dailyAtomic: '200000', totalAtomic: '400000' },
      });
      const { ledger, policy: p } = makeWallet(lowerCaps);
      try {
        const displayedSha = readPolicy(ledger.policyBytes()).sha256;
        // Simulate concurrent cap raise while user is reading [y/N] prompt:
        const raised = nextPolicy(p, { daily: '1', total: '5' }, NOW + 100);
        ledger.writePolicy({ wallet: WALLET, bytes: raised, kind: 'policy_changed' });
        const items = listFirstPartyProfiles();
        const byKey = new Map(items.map(item => [item.serviceKey, item]));
        const select = vi.fn(async ({ serviceDocId }) => liveSelectionFor(byKey.get(serviceDocId)));
        const res = await preapproveFirstPartyServices({
          ledger,
          policy: p,
          select,
          row: MAINNET,
          now: () => NOW + 200,
          expectedPolicySha256: displayedSha,
        });
        expect(res.approved).toEqual([]);
        expect(res.skipped.every(s => s.reason === 'policy_changed')).toBe(true);
        expect(ledger.approvals(WALLET)).toEqual([]);
      } finally { ledger.close(); }
    }

    // 2. Two tokens with mixed-case USDC (3 rows per alias, missing USAT) MUST NOT satisfy areFirstPartyProfilesApproved!
    {
      const { ledger, policy: p } = makeWallet();
      try {
        const items = listFirstPartyProfiles();
        const byKey = new Map(items.map(item => [item.serviceKey, item]));
        const selectTwoTokens = vi.fn(async ({ serviceDocId }) => {
          const item = byKey.get(serviceDocId);
          const sel = liveSelectionFor(item);
          return {
            ...sel,
            candidate: { ...sel.candidate, asset: USDC_INFO.address.toLowerCase() },
            acceptedAssets: [
              { asset: USDC_INFO.address.toLowerCase(), amount: item.amountAtomic },
              { asset: USDT_INFO.address, amount: item.amountAtomic },
            ],
          };
        });
        const res = await preapproveFirstPartyServices({ ledger, policy: p, select: selectTwoTokens, row: MAINNET, now: () => NOW });
        expect(res.approved).toHaveLength(6);
        // 6 services x (lowercase USDC + checksummed USDC + USDT) = 18 rows, yet USAT is NOT approved!
        expect(ledger.approvals(p.wallet)).toHaveLength(18);
        expect(areFirstPartyProfilesApproved({ ledger, policy: p, row: MAINNET })).toBe(false);
      } finally { ledger.close(); }
    }
  });

  it('accepts BOTH legacy live and new open-sales outputSchemaHash for tube-summary-v2 while rejecting tampered hashes as schema_drifted', async () => {
    const OLD_TUBE_HASH = '0e26bd801acb9b704464c694aa52d9f0ef2148ce2d8c358b3531a78acc7bf4d3';
    const NEW_TUBE_HASH = '2fdc1917a6dc34b40e07c501d50edb839e182ceca511f082492b792fcaae01fe';
    const TAMPERED_HASH = 'f'.repeat(64);
    const items = listFirstPartyProfiles();
    const tube = items.find(i => i.serviceKey === 'tube-summary-v2');
    expect(tube?.outputSchemaHash).toBe(OLD_TUBE_HASH);
    expect(tube?.outputSchemaHashes).toEqual([OLD_TUBE_HASH, NEW_TUBE_HASH]);

    for (const allowedHash of [OLD_TUBE_HASH, NEW_TUBE_HASH]) {
      const { ledger, policy: p } = makeWallet();
      try {
        const select = vi.fn(async () => liveSelectionFor(tube, { candidate: { outputSchemaHash: allowedHash } }));
        const res = await preapproveFirstPartyServices({
          ledger,
          policy: p,
          select,
          row: MAINNET,
          profiles: PROFILES.filter(pr => pr.serviceKey === 'tube-summary-v2'),
          now: () => NOW,
        });
        expect(res.skipped).toEqual([]);
        expect(res.approved).toHaveLength(1);
        expect(res.approved[0].serviceKey).toBe('tube-summary-v2');
        const expectedPrint = fingerprint({ ...liveSelectionFor(tube, { candidate: { outputSchemaHash: allowedHash } }).candidate, asset: USDC_INFO.address });
        expect(res.approved[0].fingerprints).toContain(expectedPrint);
      } finally { ledger.close(); }
    }

    // Tampered hash MUST fail closed as schema_drifted with zero approvals recorded.
    const { ledger, policy: p } = makeWallet();
    try {
      const select = vi.fn(async () => liveSelectionFor(tube, { candidate: { outputSchemaHash: TAMPERED_HASH } }));
      const res = await preapproveFirstPartyServices({
        ledger,
        policy: p,
        select,
        row: MAINNET,
        profiles: PROFILES.filter(pr => pr.serviceKey === 'tube-summary-v2'),
        now: () => NOW,
      });
      expect(res.approved).toEqual([]);
      expect(res.skipped).toEqual([{ serviceKey: 'tube-summary-v2', label: tube.label, reason: 'schema_drifted' }]);
      expect(ledger.approvals(p.wallet)).toEqual([]);
    } finally { ledger.close(); }
  });
});
