import { getAddress } from 'viem';
import { CAPS } from './config.js';
import { money, usdc, withBalance } from './policy.js';
import { observedChainId, rowAsset, rowAssets, tokenBalance } from './chain.js';

const LOWER_ADDRESS = /^0x[0-9a-f]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const MAINNET_CHAIN_ID = 42220;
const MAINNET_NETWORK_NAME = 'celo-mainnet';

export const MAINNET_FUND_URL_BASE = 'https://aigora.org/fund';
export const SELF_USAT_FAUCET_URL = 'https://cloud.google.com/application/web3/faucet/celo/mainnet';
export const MAINNET_VERIFY_COMMAND = 'npx -y @aigora/mcp wallet status';

function verifiedChecksumAddress(address) {
  if (typeof address !== 'string' || !LOWER_ADDRESS.test(address) || address === ZERO_ADDRESS) return null;
  try { return getAddress(address); } catch { return null; }
}

/** Deterministic local-trusted Celo Mainnet funding metadata built strictly from a verified lowercase burner address
 * and compiled URL constants matching `browser.js`. Returns null when `address` is invalid or zero.
 * @param {string} address */
export function mainnetFundingInfo(address) {
  const checksumAddress = verifiedChecksumAddress(address);
  if (!checksumAddress) return null;
  const fundUrl = `${MAINNET_FUND_URL_BASE}?to=${address}&amount=2`;
  const minipayUrl = `${MAINNET_FUND_URL_BASE}?to=${address}&amount=2&asset=usdt`;
  return {
    checksumAddress,
    network: 'Celo Mainnet (42220)',
    acceptedAssets: ['USDC', 'USDT', 'USAT'],
    gasRequired: '0 CELO (facilitator pays exact x402 gas)',
    fundUrl,
    options: [
      {
        id: 'browser_wallet',
        label: 'Browser wallet (/fund)',
        url: fundUrl,
        assets: ['USDC', 'USDT', 'USAT'],
      },
      {
        id: 'minipay',
        label: 'MiniPay (USD₮ on Celo Mainnet)',
        url: minipayUrl,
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
        address: checksumAddress,
        assets: ['USDC', 'USDT', 'USAT'],
      },
    ],
    verifyInTerminal: MAINNET_VERIFY_COMMAND,
  };
}

function currentNowMs(ledger, now) {
  if (typeof now === 'function') return now();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof ledger?.check === 'function') {
    try {
      const observed = ledger.check(({ now: at }) => (typeof at === 'number' ? at : null));
      if (typeof observed === 'number' && Number.isFinite(observed)) return observed;
    } catch { /* fall back to Date.now() */ }
  }
  return Date.now();
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim()) return Date.parse(value);
  return NaN;
}

function isPolicyWindowInactive(view, nowMs) {
  if (view?.policyStatus === 'expired') return true;
  const rawFrom = view?.validFromMs !== undefined ? view.validFromMs : view?.validFrom;
  if (rawFrom !== undefined) {
    const fromMs = parseTimestampMs(rawFrom);
    if (!Number.isFinite(fromMs) || nowMs < fromMs) return true;
  }
  const rawUntil = view?.validUntilMs !== undefined ? view.validUntilMs : view?.validUntil;
  if (rawUntil !== undefined) {
    const untilMs = parseTimestampMs(rawUntil);
    if (!Number.isFinite(untilMs) || nowMs >= untilMs) return true;
  }
  return false;
}

function hasLedgerPending(ledger, wallet) {
  if (!wallet || typeof ledger?.inFlightRows !== 'function') return false;
  try {
    const rows = ledger.inFlightRows(wallet);
    return Array.isArray(rows) && rows.some(r => BigInt(String(r?.amount ?? '0')) > 0n);
  } catch {
    return false;
  }
}

function mainnetFundingFields({ view, row, allReadable, anyReadable, totalAvailableUsd, hasPending, warning, errorCode, nowMs }) {
  const checksumAddress = verifiedChecksumAddress(view?.address);
  let blockedReason = null;
  if (!checksumAddress) blockedReason = 'invalid_address';
  else if (row?.name && row.name !== MAINNET_NETWORK_NAME) blockedReason = 'network_unsupported';
  else if (view?.frozen === true) blockedReason = 'wallet_frozen';
  else if (isPolicyWindowInactive(view, nowMs)) blockedReason = 'policy_expired';
  else if (errorCode === 'network_mismatch') blockedReason = 'network_mismatch';
  else if (errorCode === 'rpc_unavailable' || !anyReadable || !allReadable || totalAvailableUsd === 'unavailable') blockedReason = 'rpc_unavailable';
  else if (hasPending) blockedReason = 'pending_payments';
  else if (warning === 'balance_above_5_usdc') blockedReason = 'balance_above_cap';

  if (blockedReason) {
    return {
      ...(checksumAddress ? { checksumAddress } : {}),
      fundingEligible: false,
      fundingBlockedReason: blockedReason,
    };
  }
  return {
    checksumAddress,
    fundingEligible: true,
    funding: mainnetFundingInfo(view.address),
  };
}

function mergeInFlight(before, after) {
  const union = new Map();
  for (const r of before) union.set(r.id, BigInt(r.amount));
  for (const r of after) union.set(r.id, BigInt(r.amount));
  let total = 0n;
  for (const amt of union.values()) total += amt;
  return total;
}

// Both CLI and MCP report the same conservative estimate used before unlock.
// On single-asset non-Mainnet rows (e.g. Celo Sepolia), preserves the exact USDC top-level shape verbatim.
// On Celo Mainnet (42220: USDC + USD₮ + USA₮), preserves top-level USDC fields AND adds `assets`, `totalAvailableUsd`,
// EIP-55 `checksumAddress`, and deterministic local-trusted `funding` options when funding is safe/eligible.
export async function fundingStatus(ledger, rpc, view, row, signal = undefined, now = undefined) {
  const assets = rowAssets(row);
  const isMainnet = row?.chainId === MAINNET_CHAIN_ID;
  if (assets.length <= 1) {
    try {
      const funds = await readFunding(ledger, rpc, view.address, row, undefined, signal);
      const base = {
        ...withBalance(view, String(funds.balance)),
        availableBalance: usdc(String(funds.available)),
        pendingAmount: usdc(String(funds.inFlight)),
      };
      if (!isMainnet) return base;
      const nowMs = currentNowMs(ledger, now);
      return {
        ...base,
        ...mainnetFundingFields({
          view,
          row,
          allReadable: true,
          anyReadable: true,
          totalAvailableUsd: base.availableBalance,
          hasPending: funds.inFlight > 0n || hasLedgerPending(ledger, view.address),
          warning: base.warning,
          errorCode: null,
          nowMs,
        }),
      };
    } catch (error) {
      if (error.code !== 'rpc_unavailable' && error.code !== 'network_mismatch') throw error;
      const base = { ...withBalance(view, null), availableBalance: 'unavailable', pendingAmount: 'unavailable' };
      if (!isMainnet) return base;
      const nowMs = currentNowMs(ledger, now);
      return {
        ...base,
        ...mainnetFundingFields({
          view,
          row,
          allReadable: false,
          anyReadable: false,
          totalAvailableUsd: 'unavailable',
          hasPending: hasLedgerPending(ledger, view.address),
          warning: undefined,
          errorCode: error.code,
          nowMs,
        }),
      };
    }
  }
  const nowMs = isMainnet ? currentNowMs(ledger, now) : 0;
  try {
    const all = await readAllFunding(ledger, rpc, view.address, row, signal);
    const primary = all.bySymbol.USDC;
    const base = primary
      ? {
          ...withBalance(view, String(primary.balance)),
          availableBalance: usdc(String(primary.available)),
          pendingAmount: usdc(String(primary.inFlight)),
        }
      : { ...withBalance(view, null), availableBalance: 'unavailable', pendingAmount: 'unavailable' };
    /** @type {Record<string, { asset: string, label: string, balance: string, availableBalance: string, pendingAmount: string }>} */
    const assetsOut = {};
    let totalBalance = 0n;
    let totalAvailable = 0n;
    let anyReadable = false;
    let allReadable = true;
    let hasPending = false;
    for (const a of assets) {
      const f = all.bySymbol[a.symbol];
      if (f) {
        anyReadable = true;
        totalBalance += f.balance;
        totalAvailable += f.available;
        if (f.inFlight > 0n) hasPending = true;
        assetsOut[a.symbol] = {
          asset: a.address,
          label: a.label,
          balance: usdc(String(f.balance)),
          availableBalance: usdc(String(f.available)),
          pendingAmount: usdc(String(f.inFlight)),
        };
      } else {
        allReadable = false;
        assetsOut[a.symbol] = {
          asset: a.address,
          label: a.label,
          balance: 'unavailable',
          availableBalance: 'unavailable',
          pendingAmount: 'unavailable',
        };
      }
    }
    if (!hasPending) hasPending = hasLedgerPending(ledger, view.address);
    const warning = base.warning ?? (anyReadable && totalBalance > money(CAPS.totalAtomic) ? 'balance_above_5_usdc' : undefined);
    const totalAvailableUsd = anyReadable ? usdc(String(totalAvailable)) : 'unavailable';
    const out = {
      ...base,
      ...(warning ? { warning } : {}),
      assets: assetsOut,
      totalAvailableUsd,
    };
    if (!isMainnet) return out;
    return {
      ...out,
      ...mainnetFundingFields({
        view,
        row,
        allReadable,
        anyReadable,
        totalAvailableUsd,
        hasPending,
        warning,
        errorCode: null,
        nowMs,
      }),
    };
  } catch (error) {
    if (error.code !== 'rpc_unavailable' && error.code !== 'network_mismatch') throw error;
    const base = { ...withBalance(view, null), availableBalance: 'unavailable', pendingAmount: 'unavailable' };
    if (!isMainnet) return base;
    return {
      ...base,
      totalAvailableUsd: 'unavailable',
      ...mainnetFundingFields({
        view,
        row,
        allReadable: false,
        anyReadable: false,
        totalAvailableUsd: 'unavailable',
        hasPending: hasLedgerPending(ledger, view.address),
        warning: undefined,
        errorCode: error.code,
        nowMs,
      }),
    };
  }
}

// Count each pending payment once, including any that settled or started during the RPC.
export async function readFunding(ledger, rpc, wallet, row, excludeRowId = undefined, signal = undefined, assetOrSymbol = undefined) {
  if (signal?.aborted) throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  const assetInfo = rowAsset(row, assetOrSymbol ?? 'USDC');
  if (!assetInfo) throw Object.assign(new Error('unsupported_asset'), { code: 'unsupported_asset' });
  const filterOpts = { excludeRowId, asset: assetInfo.address, isDefaultUsdc: assetInfo.symbol === 'USDC' };
  const before = ledger.inFlightRows(wallet, filterOpts);
  const [chainId, balance] = await Promise.all([
    observedChainId(rpc, signal),
    tokenBalance(rpc, wallet, assetInfo.address, { signal }),
  ]);
  if (signal?.aborted) throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  if (chainId !== null && chainId !== row.chainId) throw Object.assign(new Error('network_mismatch'), { code: 'network_mismatch' });
  if (chainId === null || balance === null) throw Object.assign(new Error('rpc_unavailable'), { code: 'rpc_unavailable' });
  const after = ledger.inFlightRows(wallet, filterOpts);
  const inFlight = mergeInFlight(before, after);
  const available = BigInt(balance) - inFlight;
  return {
    asset: assetInfo.address,
    symbol: assetInfo.symbol,
    balance: BigInt(balance),
    available: available > 0n ? available : 0n,
    inFlight,
  };
}

/** Read conservative funding across every allowlisted stablecoin on `row` in parallel. */
export async function readAllFunding(ledger, rpc, wallet, row, signal = undefined) {
  if (signal?.aborted) throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  const assets = rowAssets(row);
  const beforeBySymbol = Object.fromEntries(assets.map(a => [
    a.symbol,
    ledger.inFlightRows(wallet, { asset: a.address, isDefaultUsdc: a.symbol === 'USDC' }),
  ]));
  const [chainId, ...rawBalances] = await Promise.all([
    observedChainId(rpc, signal),
    ...assets.map(a => tokenBalance(rpc, wallet, a.address, { signal })),
  ]);
  if (signal?.aborted) throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  if (chainId !== null && chainId !== row.chainId) throw Object.assign(new Error('network_mismatch'), { code: 'network_mismatch' });
  if (chainId === null) throw Object.assign(new Error('rpc_unavailable'), { code: 'rpc_unavailable' });
  /** @type {Record<string, { asset: string, symbol: string, balance: bigint, available: bigint, inFlight: bigint } | null>} */
  const bySymbol = {};
  let anyOk = false;
  for (let i = 0; i < assets.length; i += 1) {
    const a = assets[i];
    const raw = rawBalances[i];
    if (raw === null) {
      bySymbol[a.symbol] = null;
      continue;
    }
    anyOk = true;
    const after = ledger.inFlightRows(wallet, { asset: a.address, isDefaultUsdc: a.symbol === 'USDC' });
    const inFlight = mergeInFlight(beforeBySymbol[a.symbol], after);
    const bal = BigInt(raw);
    const available = bal - inFlight;
    bySymbol[a.symbol] = {
      asset: a.address,
      symbol: a.symbol,
      balance: bal,
      available: available > 0n ? available : 0n,
      inFlight,
    };
  }
  if (!anyOk) throw Object.assign(new Error('rpc_unavailable'), { code: 'rpc_unavailable' });
  return { bySymbol };
}
