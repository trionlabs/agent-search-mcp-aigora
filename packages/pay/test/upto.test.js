import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseAbi, encodeFunctionData, encodeEventTopics, encodeAbiParameters, erc20Abi } from 'viem';
const x402UptoPermit2ProxyAddress = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';
const x402UptoPermit2ProxyABI = parseAbi([
  'function settle(((address token,uint256 amount) permitted,uint256 nonce,uint256 deadline) permit,uint256 amount,address owner,(address to,address facilitator,uint256 validAfter) witness,bytes signature)',
]);
import { createPayHost } from '../src/payHost.js';
import { log as walletLog } from '../src/cli.js';
import { openLedger, payDir } from '../src/ledger.js';
import { MAINNET } from '../src/chain.js';
import { createSigner } from '../src/signer.js';
import { PAY_TO, TEST_KEY, WALLET, policy, seed } from './helpers/fixtures.js';

// Simulate the verified deployment in this offline chain. All other viem
// operations, permit validation, ledger transitions and hashes run normally.
vi.mock('../../sdk/node_modules/viem/_esm/index.js', async importOriginal => {
  const api = await importOriginal();
  return {...api, keccak256: (value,...args) => value === '0xfacade'
    ? '0x4662dc27323421a3698be49ac95f7b0dba141c238d31ef543248d1a11f8d8eec'
    : api.keccak256(value,...args)};
});

const url = 'https://service.example/generate';
const hash = '0x'+'ab'.repeat(32);
const blockHash = '0x'+'cd'.repeat(32);
const facilitator = '0x0d74d5cefd2e7f24e623330ebe3d8d4cb45ffb48';
const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64');

function setup(ctx) {
  const home = mkdtempSync(join(tmpdir(),'aigora-upto-'));
  const dir = payDir(home);
  const now = Date.now();
  const ledger = seed(dir, policy({ network:MAINNET.name, chainId:42220, mainWallet:null,
    validFromMs:now-10000, validUntilMs:now+3600000 }));
  const local = createSigner({dir,keyStore:{read:async () => TEST_KEY}});
  const signer = { unlock:vi.fn(() => local.unlock()), presence:async () => true,
    sign:vi.fn(async (typedData,rowId,opts) => (await local.sign({typedData,rowId,...opts})).signature) };
  const entry = { scheme:'upto', amount:'50000', asset:MAINNET.usdc, network:'eip155:42220',
    payTo:PAY_TO, maxTimeoutSeconds:90, extra:{facilitatorAddress:facilitator} };
  const chain = { allowance:50000n, finality:50n, timestamp:undefined, nonceBitmap:0n, txMissing:false, code:'0xfacade', actual:12000n, transfer:12000n, nonce:null };
  let input;
  let customResponse = null;
  const rpc = {
    getChainId:async () => 42220, getCode:async () => chain.code,
    readContract:async req => req.functionName === 'allowance' ? chain.allowance
      : req.functionName === 'nonceBitmap' ? chain.nonceBitmap : 200000n,
    getTransaction:async () => {
      if (chain.txMissing) throw new Error('TransactionNotFoundError');
      return {hash,blockHash,to:x402UptoPermit2ProxyAddress,from:facilitator,input};
    },
    getBlock:async () => ({number:chain.finality,hash:blockHash,...(chain.timestamp !== undefined ? {timestamp:chain.timestamp} : {})}),
    getTransactionReceipt:async () => ({transactionHash:hash,status:'success',blockHash,blockNumber:52n,logs:[{
      address: MAINNET.usdc, topics:encodeEventTopics({abi:erc20Abi,eventName:'Transfer',args:{from:WALLET,to:PAY_TO}}),
      data: encodeAbiParameters([{type:'uint256'}],[chain.transfer]),
    }]}),
  };
  let extraAccepts = [];
  const fetchImpl = vi.fn(async (_url,{headers}) => {
    if (!headers['payment-signature']) return Response.json({}, {status:402,headers:{'payment-required':
      b64({x402Version:2,resource:{url},accepts:[...extraAccepts, entry]})}});
    if (customResponse) return customResponse(headers);
    const paid = JSON.parse(Buffer.from(headers['payment-signature'],'base64').toString());
    const {signature,permit2Authorization:a} = paid.payload;
    expect(paid.accepted.scheme).toBe('upto');
    expect(paid.extensions).toBeUndefined();
    input = encodeFunctionData({abi:x402UptoPermit2ProxyABI,functionName:'settle',args:[
      {permitted:a.permitted,nonce:chain.nonce ?? a.nonce,deadline:a.deadline},chain.actual,WALLET,a.witness,signature]});
    return Response.json({ok:true},{headers:{'payment-response':b64({
      success:true,network:entry.network,transaction:hash,payer:WALLET,amount:String(chain.actual),
    })}});
  });
  const openDecision = vi.fn(async () => 'approve');
  const host = createPayHost({home,signer,fetchImpl,mainnet:{rpc,select:vi.fn()},openDecision});
  const call = async (name,args={}) => JSON.parse((await host.callTool(name,args,{clientName:'opencode',requestId:'test'})).content[0].text);
  ctx.onTestFinished(async () => {await host.close(); local.close?.(); ledger.close(); rmSync(home,{recursive:true,force:true});});
  return {call,chain,entry,openDecision,signer,ledger,dir,setExtraAccepts: list => { extraAccepts = list; }, setCustomResponse: fn => { customResponse = fn; }, setCalldata: v => { input = v; }};
}

it('reserves the maximum and reconciles only this permit and its finalized transfer',async ctx => {
  const {call,chain,openDecision,ledger,signer} = setup(ctx);
  expect(await call('quote_service',{url})).toMatchObject({scheme:'upto',maximumUsdc:'0.050000'});
  const bought = await call('buy_service',{url,maxAmountUsdc:'0.05'});
  expect(bought).toMatchObject({scheme:'upto',paymentVerified:false,payment:'seller_reported',maximumUsdc:'0.050000'});
  expect(openDecision.mock.calls[0][0].display.rows).toContainEqual(['Maximum charge',expect.stringContaining('0.050000')]);
  expect(signer.sign).toHaveBeenCalledOnce();
  expect(ledger.approvals(WALLET)).toEqual([]);
  expect(await call('wallet_status')).toMatchObject({availableBalance:'0.150000',pendingAmount:'0.050000'});
  const read = () => call('get_purchase',{purchaseId:bought.purchaseId});
  chain.finality = 53n;
  chain.transfer = 10000n;
  expect(await read()).toMatchObject({settled:false,amountAtomic:'50000'});
  chain.transfer = 12000n;
  expect(await read()).toMatchObject({settled:true,chargedAtomic:'12000',maximumAtomic:'50000'});
  expect(await call('wallet_status')).toMatchObject({spentLast24h:'0.012000',pendingAmount:'0.000000'});
  expect(await read()).toMatchObject({settled:true,chargedAtomic:'12000'});
});

it('stops before unlock for excessive cap, unsupported method, proxy drift or missing allowance',async ctx => {
  const {call,chain,entry,openDecision,signer} = setup(ctx);
  const buy = () => call('buy_service',{url,maxAmountUsdc:'0.05'});
  expect(await call('buy_service',{url,maxAmountUsdc:'0.01'})).toHaveProperty('code');
  chain.code='0x12';
  expect(await buy()).toMatchObject({code:'upto_proxy_unverified'});
  chain.code='0xfacade';
  chain.allowance=0n;
  expect(await buy()).toMatchObject({code:'permit2_allowance_required'});
  entry.extra.assetTransferMethod='eip3009';
  expect(await buy()).toMatchObject({code:'upto_unsupported'});
  expect(signer.unlock).not.toHaveBeenCalled();
  expect(openDecision).not.toHaveBeenCalled();
});

it('keeps the maximum when the seller supplies a receipt for a different nonce',async ctx => {
  const {chain,call} = setup(ctx);
  chain.nonce=4n;
  chain.finality=60n;
  const result = await call('buy_service',{url,maxAmountUsdc:'0.05'});
  expect(result).toMatchObject({paymentVerified:false});
  expect(await call('get_purchase',{purchaseId:result.purchaseId})).toMatchObject({settled:false,amountAtomic:'50000'});
});

it('keeps the full reservation through the Permit2 deadline second',async ctx => {
  const {call,dir,signer} = setup(ctx);
  const result = await call('buy_service',{url,maxAmountUsdc:'0.05'});
  let time = Number(signer.sign.mock.calls[0][0].message.deadline) * 1000;
  const ledger = openLedger(dir,{now:() => time});
  try {
    expect(ledger.inFlightAtomic(WALLET)).toBe('50000');
    time += 1000;
    expect(ledger.inFlightAtomic(WALLET)).toBe('0');
    expect(ledger.getPurchaseById(WALLET,result.purchaseId)).toMatchObject({amountAtomic:'50000',settled:false});
  } finally { ledger.close(); }
});

it('requires a fresh human decision even for a repeat and never signs after rejection',async ctx => {
  const {call,signer,openDecision} = setup(ctx);
  await call('buy_service',{url,maxAmountUsdc:'0.05'});
  openDecision.mockResolvedValueOnce('reject');
  expect(await call('buy_service',{url,maxAmountUsdc:'0.05'})).toMatchObject({code:'approval_rejected'});
  expect(openDecision).toHaveBeenCalledTimes(2);
  expect(signer.sign).toHaveBeenCalledOnce();
});

it.for([
  ['wrong chain', d => { d.domain.chainId = 1; }, 'typed_data_refused'],
  ['other spender', d => { d.message.spender = PAY_TO; }, 'typed_data_refused'],
  ['other facilitator', d => { d.message.witness.facilitator = WALLET; }, 'typed_data_refused'],
  ['other token', d => { d.message.permitted.token = WALLET; }, 'typed_data_refused'],
  ['expired', d => { d.message.deadline = 1n; }, 'typed_data_refused'],
  ['other payee', d => { d.message.witness.to = WALLET; }, 'reservation_mismatch'],
  ['other maximum', d => { d.message.permitted.amount = 50001n; }, 'reservation_mismatch'],
  ['other nonce', d => { d.message.nonce = 123n; }, 'reservation_mismatch'],
])('the isolated signer refuses a substituted permit (%s)',async ([,mutate,code],ctx) => {
  const {call,signer,ledger} = setup(ctx);
  const sign = signer.sign.getMockImplementation();
  signer.sign.mockImplementationOnce((data,...args) => {
    const changed = structuredClone(data);
    mutate(changed);
    return sign(changed,...args);
  });
  expect(await call('buy_service',{url,maxAmountUsdc:'0.05'})).toMatchObject({code});
  expect(ledger.inFlightAtomic(WALLET)).toBe('0');
  expect(ledger.approvals(WALLET)).toEqual([]);
});

it('releases zero-charge upto caps only after finalized deadline with unset Permit2 nonce, preserving burst count and blocking late setOutcome', async ctx => {
  const { call, chain, signer, ledger, dir, setCustomResponse } = setup(ctx);
  setCustomResponse(() => Response.json({ ok: true }, { headers: { 'payment-response': b64({
    success: true, network: 'eip155:42220', transaction: '', payer: WALLET, amount: '0',
  }) } }));
  const bought = await call('buy_service', { url, maxAmountUsdc: '0.05' });
  expect(bought).toMatchObject({ scheme: 'upto', paymentVerified: false, payment: 'unknown', maximumUsdc: '0.050000' });
  const deadline = BigInt(signer.sign.mock.calls[0][0].message.deadline);
  const nonce = BigInt(signer.sign.mock.calls[0][0].message.nonce);

  // Seller's 0-charge claim alone never releases the cap before deadline passes on a finalized block.
  chain.timestamp = deadline;
  expect(await call('get_purchase', { purchaseId: bought.purchaseId })).toMatchObject({
    outcome: 'unknown', settled: false, amountAtomic: '50000',
  });
  expect(await call('wallet_status')).toMatchObject({ spentLast24h: '0.050000' });

  // Past finalized deadline but Permit2 nonce bit is set -> still keeps full maximum.
  chain.timestamp = deadline + 1n;
  chain.nonceBitmap = 1n << (nonce & 0xffn);
  expect(await call('get_purchase', { purchaseId: bought.purchaseId })).toMatchObject({
    outcome: 'unknown', settled: false, amountAtomic: '50000',
  });

  // Finalized past deadline AND Permit2 nonce bit is 0 -> releases spend cap, keeps settled:false & burst count.
  chain.nonceBitmap = 0n;
  expect(await call('get_purchase', { purchaseId: bought.purchaseId })).toMatchObject({
    outcome: 'finalized_zero', chargedAtomic: '0', maximumAtomic: '50000', settled: false,
  });
  expect(await call('wallet_status')).toMatchObject({ spentLast24h: '0.000000', spentSinceStart: '0.000000', pendingAmount: '0.000000' });

  // Burst count (COUNT(*)) still includes the signed row.
  const snap = ledger.snapshot({ wallet: WALLET, daySinceMs: 0, totalSinceMs: 0, burstSinceMs: 0, seller: '', alias: '', approvalsSinceMs: 0 });
  expect(snap.spentDayAtomic).toBe('0');
  expect(snap.spentTotalAtomic).toBe('0');
  expect(snap.burstCount).toBe(1);

  // Late setOutcome cannot downgrade finalized_zero back to unknown or seller_reported.
  ledger.setOutcome(bought.purchaseId, 'unknown');
  expect(ledger.getPurchaseById(WALLET, bought.purchaseId)).toMatchObject({
    outcome: 'finalized_zero', chargedAtomic: '0', settled: false,
  });

  // wallet log displays 0.000000 (not the 0.050000 maximum) for finalized_zero rows.
  let logged = '';
  expect(walletLog({ dir, out: /** @type {any} */ ({ write: s => { logged += s; } }) })).toBe(0);
  expect(logged).toContain('\t0.000000\t');
  expect(logged).not.toContain('\t0.050000\t');
});

it('still runs independent finalized nonce verification when a reported tx hash throws TransactionNotFoundError', async ctx => {
  const { call, chain, signer } = setup(ctx);
  chain.txMissing = true;
  const bought = await call('buy_service', { url, maxAmountUsdc: '0.05' });
  expect(bought).toMatchObject({ scheme: 'upto', payment: 'seller_reported', paymentVerified: false });
  const deadline = BigInt(signer.sign.mock.calls[0][0].message.deadline);
  chain.timestamp = deadline + 1n;
  chain.nonceBitmap = 0n;
  expect(await call('get_purchase', { purchaseId: bought.purchaseId })).toMatchObject({
    outcome: 'finalized_zero', chargedAtomic: '0', settled: false,
  });
});

it('preserves broadcast hash hint on settlement_pending (success:false) and reconciles positively after finality', async ctx => {
  const { call, chain, setCustomResponse, setCalldata } = setup(ctx);
  setCustomResponse(headers => {
    const paid = JSON.parse(Buffer.from(headers['payment-signature'], 'base64').toString());
    const { signature, permit2Authorization: a } = paid.payload;
    setCalldata(encodeFunctionData({ abi: x402UptoPermit2ProxyABI, functionName: 'settle', args: [
      { permitted: a.permitted, nonce: a.nonce, deadline: a.deadline }, 12000n, WALLET, a.witness, signature,
    ] }));
    return Response.json({ ok: true }, { headers: { 'payment-response': b64({
      success: false, errorReason: 'settlement_pending', network: 'eip155:42220', transaction: hash, payer: WALLET,
    }) } });
  });
  const pendingBuy = await call('buy_service', { url, maxAmountUsdc: '0.05' });
  expect(pendingBuy).toMatchObject({ scheme: 'upto', payment: 'unknown', paymentVerified: false });
  chain.finality = 60n;
  expect(await call('get_purchase', { purchaseId: pendingBuy.purchaseId })).toMatchObject({
    outcome: 'finalized', settled: true, chargedAtomic: '12000', maximumAtomic: '50000',
  });
});

it('prefers the single valid exact option when a seller advertises both exact and upto in quote_service and buy_service', async ctx => {
  const { call, chain, setExtraAccepts, setCustomResponse } = setup(ctx);
  chain.allowance = 0n; // Exact payment needs no Permit2 allowance.
  setExtraAccepts([{
    scheme: 'exact', amount: '10000', asset: MAINNET.usdc, network: 'eip155:42220',
    payTo: PAY_TO, maxTimeoutSeconds: 90, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' },
  }]);
  setCustomResponse(() => Response.json({ ok: true }, { headers: { 'payment-response': b64({
    success: true, network: 'eip155:42220', transaction: hash, payer: WALLET, amount: '10000',
  }) } }));
  const quoted = await call('quote_service', { url });
  expect(quoted).toMatchObject({ scheme: 'exact', amountUsdc: '0.010000' });
  const bought = await call('buy_service', { url, maxAmountUsdc: '0.02' });
  expect(bought).toMatchObject({ state: 'delivered', payment: 'seller_reported' });
  expect(bought.scheme).toBeUndefined();
});
