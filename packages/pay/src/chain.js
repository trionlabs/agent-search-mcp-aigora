// Compiled network rows (spine AD-11 + Provisional AD-405). No env var, flag or file can inject an arbitrary chain.
import { createDirectRegistrationReader } from '@aigora/sdk/direct';
import { createPublicClient, http, parseAbi } from 'viem';

const erc20 = parseAbi(['function balanceOf(address owner) view returns (uint256)']);

export const ROW = Object.freeze({
  name: 'celo-sepolia-rc',
  label: 'Celo Sepolia',
  chainId: 11142220,
  identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
  usdc: '0x01C5C0122039549AD1493B8220cABEdD739BC44E',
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
  rpcUrl: 'https://forno.celo.org',
  // The public Aigora MCP, as @aigora/mcp's bridge defaults to it (AD-408 P4).
  mcpUrl: 'https://mcp.aigora.org/mcp',
  // OA-314 / OA-453 Rule 3 on Mainnet: a verified Self Agent ID in this registry (S5).
  selfRegistry: '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944',
  facilitatorUrl: 'https://api.x402.celo.org',
});

/** Every active row, by the network name a trusted policy carries. */
export const ROWS = Object.freeze({ [ROW.name]: ROW, [MAINNET.name]: MAINNET });

/** Retired single-payer trial row: read-only recovery in `status` and `get_purchase` only; never `wallet create` or `buy`. */
export const LEGACY_ROWS = Object.freeze({
  'celo-mainnet-trial': Object.freeze({ ...MAINNET, name: 'celo-mainnet-trial' }),
});

/** @typedef {{ name: string, label: string, chainId: number, identityRegistry: string, usdc: string, rpcUrl: string, mcpUrl: string, selfRegistry?: string, facilitatorUrl?: string }} NetworkRow */

/** Current ERC-8004 registration reads over a host-supplied read-only client (5 s per read).
 * @param {any} client
 * @param {() => number} [now]
 * @param {NetworkRow} [row] */
export const registrationReader = (client, now = Date.now, row = ROW) => createDirectRegistrationReader({ client, chain: row, now });

/** Bounded RPC read timeout strictly below directContinuation's 4 s hostRead timeout so stalled RPCs report rpc_unavailable. */
export const RPC_TIMEOUT_MS = 3_000;

/** A read-only client for the row's public Forno RPC; no Aigora credential (AD-188 §4).
 * @param {NetworkRow} [row]
 * @param {{ timeout?: number }} [opts] */
export const publicClient = (row = ROW, { timeout = RPC_TIMEOUT_MS } = {}) =>
  createPublicClient({ transport: http(row.rpcUrl, { timeout, retryCount: 0 }) });

/** The wallet's USDC balance at latest as an atomic decimal string, or null when the RPC fails, times out, or is aborted.
 * @param {any} client
 * @param {string} wallet
 * @param {NetworkRow} [row]
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts] */
export async function usdcBalance(client, wallet, row = ROW, { signal = undefined, timeoutMs = RPC_TIMEOUT_MS } = {}) {
  if (!client || typeof client.readContract !== 'function' || signal?.aborted) return null;
  const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RPC_TIMEOUT_MS;
  let timer;
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => resolve(null), boundedTimeoutMs);
    timer.unref?.();
  });
  let onAbort;
  const abortPromise = signal
    ? new Promise(resolve => {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  const readPromise = Promise.resolve()
    .then(() => client.readContract({ address: row.usdc, abi: erc20, functionName: 'balanceOf', args: [wallet] }))
    .then(value => String(value), () => null);
  try {
    return await Promise.race(abortPromise ? [readPromise, timeoutPromise, abortPromise] : [readPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
