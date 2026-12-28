// Celo Mainnet x402 v2 only. No permit creation, arbitrary approvals or gas extensions.
import { PERMIT2_ADDRESS, uptoPermit2WitnessTypes, x402UptoPermit2ProxyABI, x402UptoPermit2ProxyAddress } from '@x402/evm';
import { UptoEvmScheme } from '@x402/evm/upto/client';
import { decodeFunctionData, erc20Abi, keccak256, parseAbi, parseEventLogs } from 'viem';
import { CELO_MAINNET_USDC } from './x402.js';

const PERMIT2_NONCE_BITMAP_ABI = parseAbi([
  'function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)',
]);

const facilitator = '0x0d74d5cefd2e7f24e623330ebe3d8d4cb45ffb48';
const proxy = x402UptoPermit2ProxyAddress;
const same = (a,b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const uint = n => /^(0|[1-9]\d{0,77})$/.test(String(n)) && BigInt(n) < 1n << 256n;
const refuse = code => { throw Object.assign(Error(code),{code}); };
// keccak256 of Celo Blockscout's verified deployed bytecode, 2026-12-12.
// https://celo.blockscout.com/address/0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002
export const UPTO_CODE_HASH = '0x4662dc27323421a3698be49ac95f7b0dba141c238d31ef543248d1a11f8d8eec';

export function acceptsUpto(entry) {
  return entry?.scheme === 'upto' && entry.network === 'eip155:42220' && same(entry.asset, CELO_MAINNET_USDC)
    && typeof entry.amount === 'string' && /^[1-9]\d{0,11}$/.test(entry.amount)
    && same(entry.extra?.facilitatorAddress,facilitator)
    && [undefined,'permit2'].includes(entry.extra.assetTransferMethod)
    && [undefined,'authorization'].includes(entry.extra.paymentFlow);
}

export async function uptoPayload(quote, signer) {
  const entry = quote.requirement;
  if (!acceptsUpto(entry) || !same(entry.payTo,quote.payTo) || entry.amount !== quote.amount ||
    quote.protocolVersion !== 2 || quote.network !== entry.network || entry.maxTimeoutSeconds !== quote.maxTimeoutSeconds ||
    !Number.isSafeInteger(entry.maxTimeoutSeconds) || entry.maxTimeoutSeconds < 1 || entry.maxTimeoutSeconds > 600) refuse('challenge_invalid');
  const client = new UptoEvmScheme({address:signer.address, signTypedData:data => signer.signTypedData(data)});
  const {payload} = await client.createPaymentPayload(2,entry);
  return {x402Version:2,resource:quote.rawChallenge.resource,accepted:entry,payload};
}

export async function checkUptoAllowance(rpc, wallet, amount) {
  const [chain, code, allowance] = await Promise.all([
    rpc.getChainId(), rpc.getCode({address:proxy}),
    rpc.readContract({address:CELO_MAINNET_USDC, abi:erc20Abi, functionName:'allowance', args:[wallet,PERMIT2_ADDRESS]}),
  ]);
  if (chain !== 42220 || !code || keccak256(code) !== UPTO_CODE_HASH) refuse('upto_proxy_unverified');
  if (typeof allowance !== 'bigint' || allowance < BigInt(amount)) refuse('permit2_allowance_required');
}

// The signer rebuilds every field. The reservation separately binds nonce, payee,
// deadline, human decision, scheme and maximum, and never records seller approval.
export function validateUptoAuthorization(data, chainId, now) {
  const { domain:d, types, primaryType, message:m } = data ?? {};
  const w = m?.witness;
  if (chainId !== 42220 || d?.name !== 'Permit2' || d.chainId !== chainId || !same(d.verifyingContract,PERMIT2_ADDRESS)
    || primaryType !== 'PermitWitnessTransferFrom' || JSON.stringify(types) !== JSON.stringify(uptoPermit2WitnessTypes)
    || !same(m?.spender,proxy) || !same(m?.permitted?.token,CELO_MAINNET_USDC) || !uint(m.permitted.amount)
    || BigInt(m.permitted.amount) === 0n || !uint(m.nonce) || !uint(m.deadline) || !same(w?.facilitator,facilitator)
    || !/^0x[0-9a-f]{40}$/i.test(w.to) || String(w.validAfter) !== '0'
    || BigInt(m.deadline) <= BigInt(Math.floor(now / 1000)) || BigInt(m.deadline) > BigInt(Math.floor(now / 1000)+600)) {
    refuse('typed_data_refused');
  }
  return {
    domain:{ name:'Permit2', chainId, verifyingContract:PERMIT2_ADDRESS }, types:uptoPermit2WitnessTypes, primaryType,
    message:{ permitted:{ token:CELO_MAINNET_USDC, amount:BigInt(m.permitted.amount) }, spender:proxy,
      nonce:BigInt(m.nonce), deadline:BigInt(m.deadline), witness:{to:w.to,facilitator,validAfter:0n} },
  };
}

// A seller header can point us at a transaction. Only finalized chain data
// proving this exact permit and USDC transfer can reduce the reserved maximum.
export async function verifiedUptoCharge(rpc, pending) {
  const { hash, wallet, payTo, nonce, deadline, maximum } = pending;
  if (await rpc.getChainId() !== 42220) return null;
  const [tx,receipt,finalized] = await Promise.all([
    rpc.getTransaction({ hash }), rpc.getTransactionReceipt({ hash }), rpc.getBlock({blockTag:'finalized'}),
  ]);
  if (!same(tx.hash,hash) || !same(receipt.transactionHash,hash) || receipt.status !== 'success'
    || !same(tx.from,facilitator) || !same(tx.to,proxy) || !same(tx.blockHash,receipt.blockHash)
    || typeof finalized.number !== 'bigint' || typeof receipt.blockNumber !== 'bigint' || finalized.number < receipt.blockNumber) return null;
  const block = await rpc.getBlock({blockNumber:receipt.blockNumber});
  if (!same(block.hash,receipt.blockHash)) return null;
  const decoded = decodeFunctionData({abi:x402UptoPermit2ProxyABI, data:tx.input});
  if (decoded.functionName !== 'settle') return null;
  const [permit,amount,owner,witness] = decoded.args;
  if (!same(wallet,owner) || !same(witness.to,payTo) || !same(witness.facilitator,facilitator)
    || witness.validAfter !== 0n || !same(permit.permitted.token,CELO_MAINNET_USDC)
    || String(permit.permitted.amount) !== maximum || String(permit.nonce) !== nonce ||
    String(permit.deadline) !== deadline || amount <= 0n || amount > permit.permitted.amount) return null;
  const transfers = parseEventLogs({abi:erc20Abi, eventName:'Transfer', logs:receipt.logs})
    .filter(log => same(log.address,CELO_MAINNET_USDC) && same(log.args.from,wallet));
  if (transfers.length !== 1 || !same(transfers[0].args.to,payTo) || transfers[0].args.value !== amount) return null;
  return String(amount);
}

// A seller reporting amount=0 (or no tx) cannot alone release the spending cap.
// Only finalized Celo Mainnet state past Permit2 deadline with the exact nonce bit unset proves zero charge.
export async function verifiedUptoUnused(rpc, pending) {
  const { wallet, nonce, deadline } = pending ?? {};
  if (typeof wallet !== 'string' || !/^0x[0-9a-f]{40}$/i.test(wallet) || !uint(nonce) || !uint(deadline)) return false;
  if (await rpc.getChainId() !== 42220) return false;
  const finalized = await rpc.getBlock({ blockTag: 'finalized' });
  if (typeof finalized?.number !== 'bigint' || typeof finalized?.timestamp !== 'bigint'
    || finalized.timestamp <= BigInt(deadline)) return false;
  const nonceInt = BigInt(nonce);
  const wordPos = nonceInt >> 8n;
  const bitPos = nonceInt & 0xffn;
  const bitmap = await rpc.readContract({
    address: PERMIT2_ADDRESS,
    abi: PERMIT2_NONCE_BITMAP_ABI,
    functionName: 'nonceBitmap',
    args: [wallet, wordPos],
    blockNumber: finalized.number,
  });
  if (typeof bitmap !== 'bigint' || bitmap < 0n) return false;
  return (bitmap & (1n << bitPos)) === 0n;
}
