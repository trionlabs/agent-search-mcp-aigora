// Compiled network rows (spine AD-11 + Provisional AD-405). No env var, flag or file can inject an arbitrary chain.
import {
  AIGORA_ERC8021_CODE,
  CELO_X402_ASSETS_BY_CHAIN,
  appendErc8021Suffix,
  createDirectRegistrationReader,
  findCeloX402Asset,
} from '@aigora/sdk/direct';
import { createPublicClient, encodeFunctionData, getAddress, http, isAddress, keccak256, parseAbi } from 'viem';
import { celo } from 'viem/chains';

const erc20 = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
]);

export const ROW = Object.freeze({
  name: 'celo-sepolia-rc',
  label: 'Celo Sepolia',
  chainId: 11142220,
  identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
  usdc: '0x01C5C0122039549AD1493B8220cABEdD739BC44E',
  assets: CELO_X402_ASSETS_BY_CHAIN[11142220],
  rpcUrl: 'https://forno.celo-sepolia.celo-testnet.org',
  mcpUrl: 'https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp',
});

/** General bounded <= 5 USDC Mainnet burner row (Provisional AD-405, retiring single-payer OA-484 TRIAL).
 * Requires Self Agent ID verification in `selfRegistry` (OA-453 Rule 3) and `facilitatorUrl`. */
export const MAINNET = Object.freeze({
  name: 'celo-mainnet',
  label: 'Celo Mainnet',
  chainId: 42220,
  identityRegistry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  usdc: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
  assets: CELO_X402_ASSETS_BY_CHAIN[42220],
  rpcUrl: 'https://forno.celo.org',
  // The public Aigora MCP, as @aigora/mcp's bridge defaults to it (AD-408 P4).
  mcpUrl: 'https://mcp.aigora.org/mcp',
  // OA-314 / OA-453 Rule 3 on Mainnet: a verified Self Agent ID in this registry (S5).
  selfRegistry: '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944',
  facilitatorUrl: 'https://api.x402.celo.org',
  // Provisional AD-410: Forno-verified CIP-64 USDC feeCurrency adapter (18-decimal fee unit -> 6-decimal USDC).
  usdcFeeAdapter: '0x2F25deB3848C207fc8E0c34035B3Ba7fC157602B',
});

/** Every active row, by the network name a trusted policy carries. */
export const ROWS = Object.freeze({ [ROW.name]: ROW, [MAINNET.name]: MAINNET });

/** Retired single-payer trial row: read-only recovery in `status` and `get_purchase` only; never `wallet create` or `buy`. */
export const LEGACY_ROWS = Object.freeze({
  'celo-mainnet-trial': Object.freeze({ ...MAINNET, name: 'celo-mainnet-trial' }),
});

/** @typedef {{ symbol: 'USDC' | 'USDT' | 'USAT', label: string, address: string, decimals: 6, eip712Name: string, eip712Version: string, feeAdapter: string | null }} RowAsset */
/** @typedef {{ name: string, label: string, chainId: number, identityRegistry: string, usdc: string, assets?: readonly RowAsset[], rpcUrl: string, mcpUrl: string, selfRegistry?: string, facilitatorUrl?: string, usdcFeeAdapter?: string }} NetworkRow */

/** Allowlisted 6-decimal EIP-3009 stablecoins for a compiled row (falls back to row.usdc for synthetic test rows).
 * @param {NetworkRow | undefined} row
 * @returns {readonly RowAsset[]} */
export function rowAssets(row) {
  if (!row) return [];
  if (Array.isArray(row.assets) && row.assets.length > 0) return row.assets;
  const canonical = CELO_X402_ASSETS_BY_CHAIN[row.chainId];
  if (canonical && canonical.some(a => a.address.toLowerCase() === String(row.usdc ?? '').toLowerCase())) {
    return canonical;
  }
  return row.usdc
    ? [Object.freeze({
        symbol: /** @type {const} */ ('USDC'),
        label: 'USDC',
        address: row.usdc,
        decimals: /** @type {const} */ (6),
        eip712Name: 'USDC',
        eip712Version: '2',
        feeAdapter: row.usdcFeeAdapter ?? null,
      })]
    : [];
}

/** Resolve an allowlisted asset on `row` by symbol (`USDC` | `USDT` | `USAT`) or token address; null if unsupported.
 * @param {NetworkRow | undefined} row
 * @param {unknown} [assetOrSymbol]
 * @returns {RowAsset | null} */
export function rowAsset(row, assetOrSymbol = 'USDC') {
  if (!row) return null;
  const list = rowAssets(row);
  if (assetOrSymbol === undefined || assetOrSymbol === null || String(assetOrSymbol).trim() === '') {
    return list[0] ?? null;
  }
  const raw = String(assetOrSymbol).trim();
  const canonical = findCeloX402Asset(row.chainId, raw);
  if (canonical) {
    const match = list.find(a => a.address.toLowerCase() === canonical.address.toLowerCase());
    if (match) return match;
  }
  const lower = raw.toLowerCase();
  return list.find(a => a.symbol.toLowerCase() === lower || a.address.toLowerCase() === lower) ?? null;
}

/** Current ERC-8004 registration reads over a host-supplied read-only client (5 s per read).
 * @param {any} client
 * @param {() => number} [now]
 * @param {NetworkRow} [row] */
export const registrationReader = (client, now = Date.now, row = ROW) => createDirectRegistrationReader({ client, chain: row, now });

/** Bounded RPC read timeout strictly below directContinuation's 4 s hostRead timeout so stalled RPCs report rpc_unavailable. */
export const RPC_TIMEOUT_MS = 3_000;
/** Slightly longer budget for multi-step finalized authorizationState verification. */
export const AUTH_STATE_TIMEOUT_MS = 4_500;
/** Timeout for single-shot non-retrying sweep broadcast RPC clients. */
export const SWEEP_SEND_TIMEOUT_MS = 15_000;
/** Allow 1 quick retry within the 3 s budget to survive single-packet Forno RPC hiccups. */
export const RPC_RETRY_COUNT = 1;
export const RPC_RETRY_DELAY_MS = 250;

/** A read-only client for the row's public Forno RPC; no Aigora credential (AD-188 §4).
 * Attaches viem's `celo` chain definition on Mainnet so CIP-64 `feeCurrency` parameters serialize cleanly.
 * @param {NetworkRow} [row]
 * @param {{ timeout?: number, retryCount?: number, retryDelay?: number }} [opts] */
export const publicClient = (row = ROW, { timeout = RPC_TIMEOUT_MS, retryCount = RPC_RETRY_COUNT, retryDelay = RPC_RETRY_DELAY_MS } = {}) =>
  createPublicClient({
    ...(row.chainId === MAINNET.chainId ? { chain: celo } : {}),
    transport: http(row.rpcUrl, { timeout, retryCount, retryDelay }),
  });

async function raceBounded(work, { signal = undefined, timeoutMs = RPC_TIMEOUT_MS, onTimeout }) {
  if (signal?.aborted) return onTimeout();
  const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RPC_TIMEOUT_MS;
  let timer;
  const timeoutPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      try { resolve(onTimeout()); } catch (err) { reject(err); }
    }, boundedTimeoutMs);
    timer.unref?.();
  });
  let onAbort;
  const abortPromise = signal
    ? new Promise((resolve, reject) => {
        onAbort = () => {
          try { resolve(onTimeout()); } catch (err) { reject(err); }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  const workPromise = Promise.resolve().then(work);
  workPromise.catch(() => {});
  try {
    return await Promise.race(abortPromise ? [workPromise, timeoutPromise, abortPromise] : [workPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

const toUnsignedDecimal = value => {
  if (typeof value === 'bigint') return value >= 0n ? String(value) : null;
  if (typeof value === 'string' && /^(?:0|[1-9]\d*|0x[0-9a-fA-F]+)$/.test(value)) {
    const parsed = BigInt(value);
    return parsed >= 0n ? String(parsed) : null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
};

/** The wallet's ERC-20 balance for `tokenAddress` at latest as an atomic decimal string, or null when the RPC fails, times out, or is aborted.
 * @param {any} client
 * @param {string} wallet
 * @param {string} tokenAddress
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts] */
export async function tokenBalance(client, wallet, tokenAddress, { signal = undefined, timeoutMs = RPC_TIMEOUT_MS } = {}) {
  if (!client || typeof client.readContract !== 'function' || !tokenAddress || signal?.aborted) return null;
  return raceBounded(
    () => Promise.resolve()
      .then(() => client.readContract({ address: tokenAddress, abi: erc20, functionName: 'balanceOf', args: [wallet] }))
      .then(value => toUnsignedDecimal(value), () => null),
    { signal, timeoutMs, onTimeout: () => null },
  );
}

/** The wallet's USDC balance at latest as an atomic decimal string, or null when the RPC fails, times out, or is aborted.
 * @param {any} client
 * @param {string} wallet
 * @param {NetworkRow} [row]
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts] */
export async function usdcBalance(client, wallet, row = ROW, { signal = undefined, timeoutMs = RPC_TIMEOUT_MS } = {}) {
  return tokenBalance(client, wallet, row.usdc, { signal, timeoutMs });
}

/** Read latest balances for every allowlisted stablecoin on `row` in parallel.
 * @param {any} client
 * @param {string} wallet
 * @param {NetworkRow} [row]
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<Record<string, string | null>>} */
export async function allTokenBalances(client, wallet, row = ROW, opts = undefined) {
  const assets = rowAssets(row);
  const entries = await Promise.all(assets.map(async a => [a.symbol, await tokenBalance(client, wallet, a.address, opts)]));
  return Object.fromEntries(entries);
}

const HEX_QUANTITY = /^0x[0-9a-fA-F]+$/;

/** Ask the RPC which network served the balance, within the same read budget. */
export async function observedChainId(client, signal = undefined) {
  if (!client?.getChainId || signal?.aborted) return null;
  return raceBounded(async () => {
    try {
      const id = await client.getChainId();
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    } catch { return null; }
  }, { signal, onTimeout: () => null });
}

/** The wallet's native CELO balance at latest as a wei decimal string, or null when the RPC fails, times out, or is aborted.
 * Uses raw `eth_getBalance` when `client.request` is available and accepts ONLY canonical hex quantities so malformed RPC
 * payloads (`false`, `""`, `[]`, `null`) can never be coerced to `0n` by viem's `getBalance`.
 * @param {any} client
 * @param {string} wallet
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts] */
export async function nativeBalance(client, wallet, { signal = undefined, timeoutMs = RPC_TIMEOUT_MS } = {}) {
  if (!client || signal?.aborted) return null;
  if (typeof client.request === 'function') {
    return raceBounded(
      () => Promise.resolve()
        .then(() => client.request({ method: 'eth_getBalance', params: [wallet, 'latest'] }))
        .then(raw => (typeof raw === 'string' && HEX_QUANTITY.test(raw) ? String(BigInt(raw)) : null), () => null),
      { signal, timeoutMs, onTimeout: () => null },
    );
  }
  if (typeof client.getBalance !== 'function') return null;
  return raceBounded(
    () => Promise.resolve()
      .then(() => client.getBalance({ address: wallet }))
      .then(value => toUnsignedDecimal(value), () => null),
    { signal, timeoutMs, onTimeout: () => null },
  );
}

/** Read EIP-3009 `authorizationState(authorizer, nonce)` at the finalized checkpoint for SDK `readAuthorization`.
 * Verifies chainId and finalized block hash stability before returning proof; throws on any unavailable/inconsistent RPC state.
 * @param {any} client
 * @param {{ chainId: number, asset: string, payer: string, nonce: string, signal?: AbortSignal, timeoutMs?: number }} params */
export async function readAuthorizationState(client, { chainId, asset, payer, nonce, signal = undefined, timeoutMs = AUTH_STATE_TIMEOUT_MS }) {
  if (!client || typeof client.getChainId !== 'function' || typeof client.getBlock !== 'function'
    || typeof client.readContract !== 'function' || signal?.aborted) {
    throw new Error('rpc_unavailable');
  }
  return raceBounded(async () => {
    const [observedChainId, block] = await Promise.all([
      client.getChainId(),
      client.getBlock({ blockTag: 'finalized' }),
    ]);
    if (Number(observedChainId) !== chainId) throw new Error('rpc_unavailable');
    if (!block || typeof block.number !== 'bigint' || block.number < 0n
      || typeof block.hash !== 'string' || !/^0x[\da-f]{64}$/i.test(block.hash)
      || typeof block.timestamp !== 'bigint' || block.timestamp <= 0n) {
      throw new Error('rpc_unavailable');
    }
    const used = await client.readContract({
      address: asset,
      abi: erc20,
      functionName: 'authorizationState',
      args: [payer, nonce],
      blockNumber: block.number,
    });
    if (typeof used !== 'boolean') throw new Error('rpc_unavailable');
    const verifiedBlock = await client.getBlock({ blockNumber: block.number });
    if (signal?.aborted || !verifiedBlock || verifiedBlock.hash !== block.hash) throw new Error('rpc_unavailable');
    return {
      used,
      finality: 'finalized',
      timestamp: String(block.timestamp),
      blockHash: block.hash,
      chainId,
      asset,
      payer,
      nonce,
    };
  }, {
    signal,
    timeoutMs,
    onTimeout: () => { throw new Error('rpc_unavailable'); },
  });
}

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const ADAPTER_TO_USDC_DIVISOR = 10n ** 12n; // 18-decimal CIP-64 adapter unit -> 6-decimal USDC atomic unit
const ceilDiv = (num, den) => (num + den - 1n) / den;
const fail = (code, extra = undefined) => { throw Object.assign(new Error(code), { code, ...(extra ?? {}) }); };

/**
 * Sweep an allowlisted Celo stablecoin (`USDC`, `USDT`, or `USAT`) from the local burner EOA to `to`
 * (Provisional AD-410 Q3 + Provisional AD-418, AD-188 user-funded gas).
 * - Appends the ERC-8021 Schema-0 `aigora` app attribution suffix to ERC-20 `transfer` calldata.
 * - Uses native CELO gas when the burner holds enough CELO.
 * - On Celo Mainnet (42220) when CELO is insufficient, uses that token's CIP-64 `feeCurrency` adapter
 *   (`0x2F25...` USDC, `0x0E2A...` USD₮, `0x0357...` USA₮) and deducts the conservative token fee reserve when sweeping full balance.
 * - On Celo Sepolia (11142220) without CELO, fails cleanly with `insufficient_gas`.
 * @param {{ rpc: any, account: any, to: string, row?: NetworkRow, asset?: string, amountAtomic?: string, signal?: AbortSignal }} opts
 */
export async function sweepToken({ rpc, account, to, row = MAINNET, asset = 'USDC', amountAtomic = undefined, signal = undefined }) {
  if (!rpc || !account?.address || typeof account.signTransaction !== 'function') fail('sweep_unavailable');
  const assetInfo = rowAsset(row, asset);
  if (!assetInfo) fail('unsupported_asset');
  const trimmedTo = typeof to === 'string' ? to.trim() : '';
  if (!isAddress(trimmedTo)) fail('invalid_destination');
  let recipient;
  try { recipient = getAddress(trimmedTo); } catch { fail('invalid_destination'); }
  if (recipient.toLowerCase() === ZERO_ADDRESS) fail('invalid_destination');
  if (recipient.toLowerCase() === account.address.toLowerCase()) fail('self_sweep');
  if (signal?.aborted) fail('request_aborted');

  const rawBalance = await tokenBalance(rpc, account.address, assetInfo.address, { signal, timeoutMs: 10_000 });
  if (rawBalance === null) fail('rpc_unavailable');
  const balance = BigInt(rawBalance);
  if (balance <= 0n) fail('zero_balance');

  let requested = null;
  if (amountAtomic !== undefined) {
    if (typeof amountAtomic !== 'string' || !/^[1-9]\d{0,17}$/.test(amountAtomic)) fail('invalid_amount');
    requested = BigInt(amountAtomic);
    if (requested > balance) fail('insufficient_balance');
  }

  let nativeBal = 0n;
  try {
    nativeBal = BigInt(await rpc.getBalance({ address: account.address }));
  } catch { fail('rpc_unavailable'); }

  let nonce;
  try {
    nonce = Number(await rpc.getTransactionCount({ address: account.address, blockTag: 'pending' }));
  } catch { fail('rpc_unavailable'); }

  const encodeTransfer = (amt) => appendErc8021Suffix(
    encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [recipient, amt] }),
    AIGORA_ERC8021_CODE,
  );
  const probeData = encodeTransfer(requested ?? balance);

  // Check native CELO path first.
  let nativeGasPrice = null;
  let nativePriorityFee = null;
  let nativeGasLimit = null;
  if (nativeBal > 0n) {
    try {
      const fees = typeof rpc.estimateFeesPerGas === 'function' ? await rpc.estimateFeesPerGas() : null;
      const gp = fees?.maxFeePerGas ?? BigInt(await rpc.getGasPrice());
      nativeGasPrice = BigInt(gp);
      nativePriorityFee = BigInt(fees?.maxPriorityFeePerGas ?? (nativeGasPrice / 5n));
      if (nativePriorityFee > nativeGasPrice) nativePriorityFee = nativeGasPrice;
      const est = typeof rpc.estimateGas === 'function'
        ? BigInt(await rpc.estimateGas({ account: account.address, to: assetInfo.address, data: probeData }))
        : 65_000n;
      nativeGasLimit = (est * 120n) / 100n + 10_000n;
    } catch {
      nativeGasPrice = null;
    }
  }

  const canUseNative = nativeGasPrice !== null && nativeGasLimit !== null && nativeBal >= nativeGasLimit * nativeGasPrice;
  const feeAdapter = assetInfo.feeAdapter ?? (assetInfo.symbol === 'USDC' ? row.usdcFeeAdapter : null);

  /** @type {'native_celo' | 'cip64_usdc' | 'cip64_usdt' | 'cip64_usat'} */
  let feeMode;
  let sweepAmount;
  let signedTx;
  /** @type {bigint | undefined} */
  let cip64GasLimit;

  if (canUseNative) {
    feeMode = 'native_celo';
    sweepAmount = requested ?? balance;
    const data = encodeTransfer(sweepAmount);
    signedTx = await account.signTransaction({
      chainId: row.chainId,
      nonce,
      to: assetInfo.address,
      data,
      value: 0n,
      gas: nativeGasLimit,
      maxFeePerGas: nativeGasPrice,
      maxPriorityFeePerGas: nativePriorityFee,
    });
  } else if (feeAdapter && row.chainId === MAINNET.chainId) {
    feeMode = /** @type {'cip64_usdc' | 'cip64_usdt' | 'cip64_usat'} */ (`cip64_${assetInfo.symbol.toLowerCase()}`);
    let adapterGasPrice;
    try {
      const rawPrice = await rpc.request({ method: 'eth_gasPrice', params: [feeAdapter] });
      adapterGasPrice = BigInt(rawPrice);
      if (adapterGasPrice <= 0n) fail('rpc_unavailable');
    } catch (error) {
      if (error?.code === 'rpc_unavailable') throw error;
      fail('rpc_unavailable');
    }
    const maxFeePerGas = (adapterGasPrice * 125n) / 100n + 1n;
    let maxPriorityFeePerGas = adapterGasPrice / 5n;
    if (maxPriorityFeePerGas > maxFeePerGas) maxPriorityFeePerGas = maxFeePerGas;

    // On full-balance sweeps, probe with 1 atomic unit (never 100% balance) so CIP-64 feeCurrency debit
    // does not cause eth_estimateGas to revert with "transfer amount exceeds balance".
    const CIP64_GAS_FALLBACK = 200_000n;
    const cip64ProbeAmount = requested ?? (balance > 1n ? 1n : balance);
    const cip64ProbeData = encodeTransfer(cip64ProbeAmount);
    let gasEstimate = null;
    if (typeof rpc.request === 'function') {
      try {
        const rawEst = await rpc.request({
          method: 'eth_estimateGas',
          params: [{
            from: account.address,
            to: assetInfo.address,
            data: cip64ProbeData,
            feeCurrency: feeAdapter,
          }],
        });
        const parsedEst = BigInt(rawEst);
        if (parsedEst > 0n) gasEstimate = parsedEst;
      } catch {
        gasEstimate = null;
      }
    }
    if (gasEstimate === null && typeof rpc.estimateGas === 'function') {
      try {
        const parsedEst = BigInt(await rpc.estimateGas({
          account: account.address,
          to: assetInfo.address,
          data: cip64ProbeData,
          feeCurrency: feeAdapter,
        }));
        if (parsedEst > 0n) gasEstimate = parsedEst;
      } catch {
        gasEstimate = null;
      }
    }
    const effectiveEstimate = gasEstimate !== null && gasEstimate > CIP64_GAS_FALLBACK ? gasEstimate : CIP64_GAS_FALLBACK;
    const gasLimit = (effectiveEstimate * 125n) / 100n + 15_000n;
    cip64GasLimit = gasLimit;
    const maxFeeAdapterWei = gasLimit * maxFeePerGas;
    // Add 1 atomic unit buffer on top of rounded-up adapter fee (all 3 Celo adapters use 18-dec fee units -> 6-dec token).
    const feeReserveToken = ceilDiv(maxFeeAdapterWei, ADAPTER_TO_USDC_DIVISOR) + 1n;

    if (requested !== null) {
      if (balance < requested + feeReserveToken) fail('balance_below_gas');
      sweepAmount = requested;
    } else {
      if (balance <= feeReserveToken) fail('balance_below_gas');
      sweepAmount = balance - feeReserveToken;
    }

    const data = encodeTransfer(sweepAmount);
    signedTx = await account.signTransaction({
      chainId: row.chainId,
      nonce,
      to: assetInfo.address,
      data,
      value: 0n,
      gas: gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
      feeCurrency: feeAdapter,
    }, { serializer: celo.serializers.transaction });
  } else {
    fail('insufficient_gas');
  }

  let expectedHash;
  if (typeof signedTx === 'string' && /^0x[0-9a-fA-F]+$/.test(signedTx)) {
    try { expectedHash = keccak256(/** @type {`0x${string}`} */ (signedTx)).toLowerCase(); } catch {}
  }
  let txHash;
  try {
    txHash = await rpc.sendRawTransaction({ serializedTransaction: signedTx });
  } catch {
    fail('broadcast_failed', expectedHash ? { txHash: expectedHash } : undefined);
  }
  if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    fail('broadcast_failed', expectedHash ? { txHash: expectedHash } : undefined);
  }
  const normalizedTxHash = txHash.toLowerCase();
  /** @type {'confirmed' | 'submitted'} */
  let status = 'submitted';
  if (typeof rpc.waitForTransactionReceipt === 'function') {
    try {
      const receipt = await rpc.waitForTransactionReceipt({ hash: txHash, timeout: 30_000 });
      const sameHash = !receipt?.transactionHash || String(receipt.transactionHash).toLowerCase() === normalizedTxHash;
      if (sameHash && receipt?.status === 'reverted') fail('sweep_reverted', { txHash: normalizedTxHash });
      if (receipt?.status !== undefined && sameHash) status = 'confirmed';
    } catch (error) {
      if (error?.code === 'sweep_reverted') throw error;
      status = 'submitted';
    }
  }
  return {
    txHash: normalizedTxHash,
    to: recipient.toLowerCase(),
    asset: assetInfo.address,
    assetSymbol: assetInfo.symbol,
    amountAtomic: String(sweepAmount),
    feeMode,
    chainId: row.chainId,
    network: row.name,
    status,
    ...(cip64GasLimit !== undefined ? { gasLimit: String(cip64GasLimit) } : {}),
  };
}

/** Backwards-compatible USDC sweep wrapper delegating to `sweepToken`.
 * @param {{ rpc: any, account: any, to: string, row?: NetworkRow, amountAtomic?: string, signal?: AbortSignal }} opts */
export const sweepUsdc = opts => sweepToken({ ...opts, asset: 'USDC' });
