import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';
import { CELO_X402_ASSETS_BY_CHAIN } from '@aigora/sdk/direct';
import { openFundingFor } from '../src/browser.js';
import { LEGACY_ROWS, MAINNET, ROW } from '../src/chain.js';
import {
  MAINNET_FUND_URL_BASE,
  MAINNET_VERIFY_COMMAND,
  SELF_USAT_FAUCET_URL,
  fundingStatus,
  mainnetFundingInfo,
} from '../src/funding.js';
import { payDir } from '../src/ledger.js';
import { evaluateTier2, walletView } from '../src/policy.js';
import { NOW, WALLET, policy, seed } from './helpers/fixtures.js';

const [USDC_INFO, USDT_INFO, USAT_INFO] = CELO_X402_ASSETS_BY_CHAIN[42220];
const MAINNET_POLICY = (overrides = {}) => policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null, ...overrides });

const tempDirs = [];
function makeLedger(p = MAINNET_POLICY(), now = () => NOW) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-funding-')));
  tempDirs.push(home);
  const ledger = seed(payDir(home), p, { now });
  return { home, ledger };
}

function makeRpc({ chainId = MAINNET.chainId, balances = {}, failTokens = [] } = {}) {
  const failSet = new Set(failTokens.map(a => a.toLowerCase()));
  return {
    getChainId: vi.fn(async () => chainId),
    readContract: vi.fn(async ({ address }) => {
      const lower = String(address).toLowerCase();
      if (failSet.has(lower)) throw new Error('rpc_token_error');
      return balances[lower] ?? 0n;
    }),
  };
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('Provisional AD-419: fundingStatus & mainnetFundingInfo', () => {
  it('validates lowercase non-zero addresses strictly in mainnetFundingInfo', () => {
    expect(mainnetFundingInfo(`0x${'0'.repeat(40)}`)).toBeNull();
    expect(mainnetFundingInfo(getAddress(WALLET))).toBeNull(); // uppercase/mixed rejected; policy wallets are lowercase
    expect(mainnetFundingInfo(`${WALLET}&to=0xevil`)).toBeNull();
    const info = mainnetFundingInfo(WALLET);
    expect(info).toEqual({
      checksumAddress: getAddress(WALLET),
      network: 'Celo Mainnet (42220)',
      acceptedAssets: ['USDC', 'USDT', 'USAT'],
      gasRequired: '0 CELO (facilitator pays exact x402 gas)',
      fundUrl: `${MAINNET_FUND_URL_BASE}?to=${WALLET}&amount=2`,
      options: [
        {
          id: 'browser_wallet',
          label: 'Browser wallet (/fund)',
          url: `${MAINNET_FUND_URL_BASE}?to=${WALLET}&amount=2`,
          assets: ['USDC', 'USDT', 'USAT'],
        },
        {
          id: 'minipay',
          label: 'MiniPay (USD₮ on Celo Mainnet)',
          url: `${MAINNET_FUND_URL_BASE}?to=${WALLET}&amount=2&asset=usdt`,
          assets: ['USDT'],
        },
        {
          id: 'self_usat_faucet',
          label: 'Google Cloud × Self USA₮ Faucet (free Mainnet USA₮)',
          url: SELF_USAT_FAUCET_URL,
          assets: ['USAT'],
        },
        {
          id: 'direct_transfer',
          label: 'Direct Celo Mainnet ERC-20 transfer (USDC, USD₮, or USA₮)',
          address: getAddress(WALLET),
          assets: ['USDC', 'USDT', 'USAT'],
        },
      ],
      verifyInTerminal: MAINNET_VERIFY_COMMAND,
    });
  });

  it('preserves exact Celo Sepolia shape without adding Mainnet funding fields', async () => {
    const { ledger } = makeLedger(policy());
    try {
      const view = ledger.check(walletView({ [ROW.name]: ROW }));
      const rpc = makeRpc({ chainId: ROW.chainId, balances: { [ROW.usdc.toLowerCase()]: 1_500_000n } });
      const res = await fundingStatus(ledger, rpc, view, ROW);
      expect(res).toEqual({
        ...view,
        balance: '1.500000',
        availableBalance: '1.500000',
        pendingAmount: '0.000000',
      });
      expect(res).not.toHaveProperty('checksumAddress');
      expect(res).not.toHaveProperty('funding');
      expect(res).not.toHaveProperty('fundingEligible');
      expect(res).not.toHaveProperty('fundingBlockedReason');
    } finally { ledger.close(); }
  });

  it('attaches checksumAddress and all 4 deterministic Celo Mainnet top-up options when eligible', async () => {
    const { ledger } = makeLedger();
    try {
      const view = ledger.check(walletView({ [MAINNET.name]: MAINNET }));
      const rpc = makeRpc({
        balances: {
          [USDC_INFO.address.toLowerCase()]: 0n,
          [USDT_INFO.address.toLowerCase()]: 1_250_000n,
          [USAT_INFO.address.toLowerCase()]: 500_000n,
        },
      });
      const res = await fundingStatus(ledger, rpc, view, MAINNET);
      expect(res.address).toBe(WALLET);
      expect(res.checksumAddress).toBe(getAddress(WALLET));
      expect(res.totalAvailableUsd).toBe('1.750000');
      expect(res.fundingEligible).toBe(true);
      expect(res).not.toHaveProperty('fundingBlockedReason');
      expect(res.funding).toEqual(mainnetFundingInfo(WALLET));
      // Both /fund links satisfy browser.js openFundingFor allowlist verbatim.
      const launch = vi.fn(async () => {});
      const opener = openFundingFor('darwin', {}, /** @type {any} */ (launch));
      await opener(res.funding.fundUrl);
      await opener(res.funding.options[1].url);
      expect(launch).toHaveBeenCalledTimes(2);
    } finally { ledger.close(); }
  });

  it('suppresses funding URLs when wallet is frozen while keeping checksumAddress', async () => {
    const { ledger } = makeLedger();
    try {
      ledger.setFrozen(WALLET, true);
      const view = ledger.check(walletView({ [MAINNET.name]: MAINNET }));
      const res = await fundingStatus(ledger, makeRpc(), view, MAINNET);
      expect(res.checksumAddress).toBe(getAddress(WALLET));
      expect(res.fundingEligible).toBe(false);
      expect(res.fundingBlockedReason).toBe('wallet_frozen');
      expect(res.funding).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('suppresses funding URLs when policy window is expired or not yet active', async () => {
    const expiredPolicy = MAINNET_POLICY({ validFromMs: NOW - 10_000, validUntilMs: NOW - 1 });
    const { ledger } = makeLedger(expiredPolicy, () => NOW);
    try {
      const view = ledger.check(walletView({ [MAINNET.name]: MAINNET }));
      const res = await fundingStatus(ledger, makeRpc(), view, MAINNET);
      expect(res.checksumAddress).toBe(getAddress(WALLET));
      expect(res.fundingEligible).toBe(false);
      expect(res.fundingBlockedReason).toBe('policy_expired');
      expect(res.funding).toBeUndefined();

      const explicitFlag = await fundingStatus(ledger, makeRpc(), { ...view, validUntil: new Date(NOW + 100_000).toISOString(), policyStatus: 'expired' }, MAINNET);
      expect(explicitFlag.fundingEligible).toBe(false);
      expect(explicitFlag.fundingBlockedReason).toBe('policy_expired');
      expect(explicitFlag.funding).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('suppresses funding URLs on full RPC outage, partial token outage, or network mismatch', async () => {
    const { ledger } = makeLedger();
    try {
      const view = ledger.check(walletView({ [MAINNET.name]: MAINNET }));
      // Full outage
      const allDown = makeRpc({ failTokens: [USDC_INFO.address, USDT_INFO.address, USAT_INFO.address] });
      const resDown = await fundingStatus(ledger, allDown, view, MAINNET);
      expect(resDown.checksumAddress).toBe(getAddress(WALLET));
      expect(resDown.availableBalance).toBe('unavailable');
      expect(resDown.fundingEligible).toBe(false);
      expect(resDown.fundingBlockedReason).toBe('rpc_unavailable');
      expect(resDown.funding).toBeUndefined();

      // Partial 1-of-3 outage fails closed so an unreadable stablecoin cannot trigger double-funding
      const partialDown = makeRpc({ failTokens: [USDT_INFO.address] });
      const resPartial = await fundingStatus(ledger, partialDown, view, MAINNET);
      expect(resPartial.assets.USDT.balance).toBe('unavailable');
      expect(resPartial.fundingEligible).toBe(false);
      expect(resPartial.fundingBlockedReason).toBe('rpc_unavailable');
      expect(resPartial.funding).toBeUndefined();

      // Wrong chainId
      const wrongChain = makeRpc({ chainId: 1 });
      const resWrong = await fundingStatus(ledger, wrongChain, view, MAINNET);
      expect(resWrong.fundingEligible).toBe(false);
      expect(resWrong.fundingBlockedReason).toBe('network_mismatch');
      expect(resWrong.funding).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('suppresses funding URLs when any USDC, USD₮, or USA₮ payment is pending', async () => {
    for (const token of [USDC_INFO, USDT_INFO, USAT_INFO]) {
      const { ledger } = makeLedger();
      try {
        const quote = {
          chainId: 42220,
          asset: token.address,
          payTo: `0x${'3'.repeat(40)}`,
          resourceUrl: 'https://example.test/paid',
          protocolVersion: 2,
          amount: '10000',
        };
        const reserved = ledger.reserve(evaluateTier2({ row: MAINNET, quote }), {
          human: true,
          purchaseId: `pending-${token.symbol}`,
          serviceDocId: 'standard_x402',
          validBefore: String(Math.floor(NOW / 1000) + 120),
          nonce: `0x${'4'.repeat(64)}`,
          inputSha256: '1'.repeat(64),
          intentDigest: '2'.repeat(64),
          termsHash: '3'.repeat(64),
        });
        expect(reserved.rowId).toBeDefined();
        const view = ledger.check(walletView({ [MAINNET.name]: MAINNET }));
        const rpc = makeRpc({ balances: { [token.address.toLowerCase()]: 500_000n } });
        const res = await fundingStatus(ledger, rpc, view, MAINNET);
        expect(res.checksumAddress).toBe(getAddress(WALLET));
        expect(res.fundingEligible).toBe(false);
        expect(res.fundingBlockedReason).toBe('pending_payments');
        expect(res.funding).toBeUndefined();
      } finally { ledger.close(); }
    }
  });

  it('suppresses funding URLs when combined multi-stablecoin balance exceeds the 5 USD cap', async () => {
    const { ledger } = makeLedger();
    try {
      const view = ledger.check(walletView({ [MAINNET.name]: MAINNET }));
      const rpc = makeRpc({
        balances: {
          [USDC_INFO.address.toLowerCase()]: 2_000_000n,
          [USDT_INFO.address.toLowerCase()]: 2_000_000n,
          [USAT_INFO.address.toLowerCase()]: 1_000_001n,
        },
      });
      const res = await fundingStatus(ledger, rpc, view, MAINNET);
      expect(res.warning).toBe('balance_above_5_usdc');
      expect(res.checksumAddress).toBe(getAddress(WALLET));
      expect(res.fundingEligible).toBe(false);
      expect(res.fundingBlockedReason).toBe('balance_above_cap');
      expect(res.funding).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('suppresses funding URLs on retired celo-mainnet-trial legacy rows', async () => {
    const trialRow = LEGACY_ROWS['celo-mainnet-trial'];
    const { ledger } = makeLedger(MAINNET_POLICY({ network: 'celo-mainnet-trial' }));
    try {
      const view = ledger.check(walletView({ [trialRow.name]: trialRow }));
      const res = await fundingStatus(ledger, makeRpc(), view, trialRow);
      expect(res.checksumAddress).toBe(getAddress(WALLET));
      expect(res.fundingEligible).toBe(false);
      expect(res.fundingBlockedReason).toBe('network_unsupported');
      expect(res.funding).toBeUndefined();
    } finally { ledger.close(); }
  });
});
