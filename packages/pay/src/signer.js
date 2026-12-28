// The signer process (spine AD-15): the only code that reads the key, through keychain.js, and only to
// sign an x402 TransferWithAuthorization or upto Permit2 witness on the policy's own approved reservation, or an
// AD-406 ReceiptFeedbackAttestation for an already signed and settled row. It speaks line-JSON on
// stdin/stdout with exactly four ops: unlock, presence, sign and attestReceipt. No network listener, no MCP.
import { createInterface } from 'node:readline';
import { validateUptoAuthorization } from '@aigora/sdk/direct/node';
import { validateReceiptFeedbackTypedData } from '@aigora/sdk/direct';
import { privateKeyToAccount } from 'viem/accounts';
import { ROWS, rowAssets } from './chain.js';
import { createKeyStore } from './keychain.js';
import { openLedger, payDir } from './ledger.js';
import { readPolicy, recheck } from './policy.js';

const fail = code => { throw Object.assign(new Error(code), { code }); };
// Only these codes leave the process; anything else becomes signer_error, so no key text can escape.
const CODES = new Set(['wallet_not_set_up', 'wallet_locked', 'typed_data_refused', 'reservation_mismatch',
  'wallet_frozen', 'policy_invalid', 'policy_untrusted', 'policy_changed', 'policy_expired',
  'network_unsupported', 'op_unsupported', 'storage_path_unsafe']);
const FIELDS = JSON.stringify([{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }]);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/, UINT = /^(0|[1-9]\d{0,77})$/, HEX32 = /^0x[0-9a-fA-F]{64}$/;
const UINT256_MAX = (1n << 256n) - 1n;

/** The x402 authorization, rebuilt from validated fields only; anything else is typed_data_refused.
 * Enforces exact per-asset EIP-712 `(verifyingContract, name, version)` tuple against `rowAssets(row)`. */
function authorization(typedData, wallet, row) {
  const { domain, types, primaryType, message } = typedData ?? {};
  const verifyingContract = typeof domain?.verifyingContract === 'string' ? domain.verifyingContract : '';
  const matchedAsset = row
    ? rowAssets(row).find(a => a.address.toLowerCase() === verifyingContract.toLowerCase())
    : null;
  const ok = primaryType === 'TransferWithAuthorization'
    && JSON.stringify(Object.keys(domain ?? {}).sort()) === '["chainId","name","verifyingContract","version"]'
    && !!matchedAsset
    && domain.name === matchedAsset.eip712Name && domain.version === matchedAsset.eip712Version
    && !!row && Number(domain.chainId) === row.chainId
    && JSON.stringify(Object.keys(types ?? {})) === '["TransferWithAuthorization"]' && JSON.stringify(types.TransferWithAuthorization) === FIELDS
    && String(message?.from).toLowerCase() === wallet && ADDRESS.test(message.to) && HEX32.test(message.nonce)
    && ['value', 'validAfter', 'validBefore'].every(key => UINT.test(String(message[key])));
  if (!ok) fail('typed_data_refused');
  const value = BigInt(message.value), validAfter = BigInt(message.validAfter), validBefore = BigInt(message.validBefore);
  if (value <= 0n || value > UINT256_MAX || validBefore > UINT256_MAX || validAfter >= validBefore) fail('typed_data_refused');
  return { domain: { name: matchedAsset.eip712Name, version: matchedAsset.eip712Version, chainId: row.chainId, verifyingContract },
    types, primaryType, message: { from: message.from, to: message.to, value, validAfter, validBefore, nonce: message.nonce } };
}

/** AD-406 receipt-bound off-chain feedback attestation, delegating canonical 14-field EIP-712 validation
 * to `@aigora/sdk/direct`'s `validateReceiptFeedbackTypedData` and enforcing signer wallet/row pins on top. */
function receiptAttestation(typedData, wallet, row) {
  let canonical;
  try {
    canonical = validateReceiptFeedbackTypedData(typedData);
  } catch {
    fail('typed_data_refused');
  }
  const ok = !!row
    && canonical.domain.chainId === row.chainId
    && canonical.domain.verifyingContract.toLowerCase() === row.identityRegistry.toLowerCase()
    && canonical.message.payer.toLowerCase() === wallet
    && canonical.message.payTo.toLowerCase() !== wallet;
  if (!ok) fail('typed_data_refused');
  return canonical;
}

export function createSigner({ dir = payDir(), keyStore = undefined, env = undefined, now = Date.now, rows = ROWS } = {}) {
  const store = keyStore ?? createKeyStore({ dir, env: env ?? {} });
  let ledger = null, cached = null;
  const open = () => (ledger ??= openLedger(dir, { now, env }));
  /** Re-read the owner before every op; a changed wallet/epoch, closed wallet, or invalid/missing policy drops the key
   * and surfaces `policy_invalid` distinctly from `wallet_not_set_up`. */
  function owner() {
    if (!open().currentWallet()) {
      cached = null;
      fail('wallet_not_set_up');
    }
    const parsed = readPolicy(open().policyBytes());
    const p = parsed.value;
    if (!p || cached && (cached.wallet !== p.wallet || cached.epoch !== p.walletEpoch)) {
      cached = null;
    }
    if (!p) fail(parsed.code ?? 'wallet_not_set_up');
    return p;
  }
  function validPassphrase(raw) {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || !raw.length || raw.length > 256 || Buffer.byteLength(raw, 'utf8') > 512) fail('wallet_locked');
    return raw;
  }
  async function account(p, passphrase = undefined) {
    const wallet = p.wallet;
    let key;
    try { key = passphrase !== undefined ? await store.read(p.keychain, { passphrase }) : await store.read(p.keychain); }
    catch (error) { fail(error?.code === 'wallet_not_set_up' ? 'wallet_not_set_up' : 'wallet_locked'); }
    let derived;
    try { derived = privateKeyToAccount(key); } catch { fail('wallet_locked'); }
    if (derived.address.toLowerCase() !== wallet) fail('wallet_locked');
    return derived;
  }
  return {
    async unlock(request = {}) {
      const p = owner();
      const passphrase = validPassphrase(request?.passphrase);
      if (!cached) cached = { wallet: p.wallet, epoch: p.walletEpoch, account: await account(p, passphrase) };
      return {};
    },
    /** A fresh OS-authenticated (or passphrase-verified file-keystore) read every time; any failure means no. */
    async presence(request = {}) {
      const p = owner();
      let passphrase;
      try { passphrase = validPassphrase(request?.passphrase); } catch { return { present: false }; }
      return { present: await account(p, passphrase).then(() => true, () => false) };
    },
    /** Validate, then approved → signed in the ledger (S1/S3 recheck; a freeze wins), then sign.
     * Any refusal BEFORE `cached.account.signTypedData` is marked `preSignRefused: true` so the buyer continuation
     * knows definitively that no signature was produced. */
    async sign({ typedData, rowId, recordApproval = true }) {
      let signed;
      try {
        const p = owner(), row = rows[p.network];
        const upto = typedData?.primaryType === 'PermitWitnessTransferFrom';
        if (upto && recordApproval !== false) fail('typed_data_refused');
        signed = upto ? validateUptoAuthorization(typedData, row?.chainId, now()) : authorization(typedData, p.wallet, row);
        if (!cached) fail('wallet_locked');
        open().markSigned({
          rowId,
          upto,
          asset: upto ? signed.message.permitted.token : signed.domain.verifyingContract,
          nonce: String(signed.message.nonce),
          payTo: upto ? signed.message.witness.to : signed.message.to,
          amount: String(upto ? signed.message.permitted.amount : signed.message.value),
          chainId: signed.domain.chainId,
          validAfter: String(upto ? signed.message.witness.validAfter : signed.message.validAfter),
          validBefore: String(upto ? signed.message.deadline : signed.message.validBefore),
          recordApproval: recordApproval !== false,
        }, recheck(rows));
      } catch (error) {
        if (error && typeof error === 'object') Object.assign(error, { preSignRefused: true });
        throw error;
      }
      return { signature: await cached.account.signTypedData(signed) };
    },
    /** AD-406: sign a 0-CELO-gas EIP-712 ReceiptFeedbackAttestation strictly once for one settled signed row + tx hash. */
    async attestReceipt({ typedData, rowId }) {
      const p = owner(), row = rows[p.network], attestation = receiptAttestation(typedData, p.wallet, row);
      if (!cached) fail('wallet_locked');
      if (!Number.isSafeInteger(rowId) || rowId <= 0) fail('reservation_mismatch');
      open().markAttested({
        rowId,
        chainId: attestation.domain.chainId,
        payTo: attestation.message.payTo,
        amount: String(attestation.message.amountAtomic),
        serviceDocId: attestation.message.serviceDocId,
        registryAgentId: String(attestation.message.agentId),
        paymentTxHash: attestation.message.paymentTxHash,
      }, recheck(rows, { requireActiveWindow: false }));
      return { signature: await cached.account.signTypedData(attestation) };
    },
    close() { ledger?.close(); ledger = null; cached = null; },
  };
}

/** Serve line-JSON requests `{id, op, ...}` sequentially until stdin closes; never close ledger mid-op on EOF. */
export async function runSigner(signer = createSigner(), input = process.stdin, output = process.stdout) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let id = null, reply;
      try {
        const request = JSON.parse(line);
        id = Number.isSafeInteger(request?.id) ? request.id : null;
        if (!['unlock', 'presence', 'sign', 'attestReceipt'].includes(request?.op)) fail('op_unsupported');
        reply = { id, ok: true, ...await signer[request.op](request) };
      } catch (error) {
        reply = {
          id,
          ok: false,
          code: CODES.has(error?.code) ? error.code : 'signer_error',
          ...(error?.preSignRefused === true ? { preSignRefused: true } : {}),
        };
      }
      output.write(`${JSON.stringify(reply)}\n`);
    }
  } finally {
    lines.close();
    signer.close();
  }
}
