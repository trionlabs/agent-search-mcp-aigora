// The signer process (spine AD-15): the only code that reads the key, through keychain.js, and only to
// sign an x402 TransferWithAuthorization on the policy's own row for its own approved reservation, or an
// AD-406 ReceiptFeedbackAttestation for an already signed and settled row. It speaks line-JSON on
// stdin/stdout with exactly four ops: unlock, presence, sign and attestReceipt. No network listener, no MCP.
import { createInterface } from 'node:readline';
import { privateKeyToAccount } from 'viem/accounts';
import { ROWS } from './chain.js';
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
const RECEIPT_FEEDBACK_FIELDS = JSON.stringify([
  { name: 'agentId', type: 'uint256' }, { name: 'serviceDocId', type: 'string' }, { name: 'paymentTxHash', type: 'bytes32' },
  { name: 'payer', type: 'address' }, { name: 'payTo', type: 'address' }, { name: 'amountAtomic', type: 'uint256' },
  { name: 'httpStatus', type: 'uint16' }, { name: 'schemaValid', type: 'bool' }, { name: 'latencyMs', type: 'uint32' },
  { name: 'value', type: 'uint8' }, { name: 'valueDecimals', type: 'uint8' }, { name: 'tag1', type: 'string' },
  { name: 'tag2', type: 'string' }, { name: 'issuedAt', type: 'uint64' },
]);
const RECEIPT_MESSAGE_KEYS = JSON.stringify([
  'agentId', 'amountAtomic', 'httpStatus', 'issuedAt', 'latencyMs', 'payTo', 'payer',
  'paymentTxHash', 'schemaValid', 'serviceDocId', 'tag1', 'tag2', 'value', 'valueDecimals',
]);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/, UINT = /^(0|[1-9]\d{0,77})$/, POSITIVE_UINT = /^[1-9]\d{0,77}$/, HEX32 = /^0x[0-9a-fA-F]{64}$/;
const SERVICE_DOC_ID = /^[A-Za-z0-9._:-]{1,256}$/, RESERVED_DOC_ID = /^__.*__$/, UINT64_MAX = (1n << 64n) - 1n, UINT256_MAX = (1n << 256n) - 1n;
const validServiceDocId = value => typeof value === 'string' && SERVICE_DOC_ID.test(value)
  && value !== '.' && value !== '..' && !RESERVED_DOC_ID.test(value);

/** The x402 authorization, rebuilt from validated fields only; anything else is typed_data_refused. */
function authorization(typedData, wallet, row) {
  const { domain, types, primaryType, message } = typedData ?? {};
  const ok = primaryType === 'TransferWithAuthorization'
    && JSON.stringify(Object.keys(domain ?? {}).sort()) === '["chainId","name","verifyingContract","version"]'
    && domain.name === 'USDC' && domain.version === '2' && !!row && Number(domain.chainId) === row.chainId
    && String(domain.verifyingContract).toLowerCase() === row.usdc.toLowerCase()
    && JSON.stringify(Object.keys(types ?? {})) === '["TransferWithAuthorization"]' && JSON.stringify(types.TransferWithAuthorization) === FIELDS
    && String(message?.from).toLowerCase() === wallet && ADDRESS.test(message.to) && HEX32.test(message.nonce)
    && ['value', 'validAfter', 'validBefore'].every(key => UINT.test(String(message[key])));
  if (!ok) fail('typed_data_refused');
  const value = BigInt(message.value), validAfter = BigInt(message.validAfter), validBefore = BigInt(message.validBefore);
  if (value <= 0n || value > UINT256_MAX || validBefore > UINT256_MAX || validAfter >= validBefore) fail('typed_data_refused');
  return { domain: { name: 'USDC', version: '2', chainId: row.chainId, verifyingContract: domain.verifyingContract },
    types, primaryType, message: { from: message.from, to: message.to, value, validAfter, validBefore, nonce: message.nonce } };
}

/** AD-406 receipt-bound off-chain feedback attestation, rebuilt strictly from validated fields only. */
function receiptAttestation(typedData, wallet, row) {
  const { domain, types, primaryType, message } = typedData ?? {};
  const ok = primaryType === 'ReceiptFeedbackAttestation'
    && JSON.stringify(Object.keys(domain ?? {}).sort()) === '["chainId","name","verifyingContract","version"]'
    && domain.name === 'AigoraReceiptFeedback' && domain.version === '1' && !!row && Number(domain.chainId) === row.chainId
    && String(domain.verifyingContract).toLowerCase() === row.identityRegistry.toLowerCase()
    && JSON.stringify(Object.keys(types ?? {})) === '["ReceiptFeedbackAttestation"]'
    && JSON.stringify(types.ReceiptFeedbackAttestation) === RECEIPT_FEEDBACK_FIELDS
    && message !== null && typeof message === 'object' && !Array.isArray(message)
    && JSON.stringify(Object.keys(message).sort()) === RECEIPT_MESSAGE_KEYS
    && POSITIVE_UINT.test(String(message.agentId)) && BigInt(message.agentId) <= UINT256_MAX
    && validServiceDocId(message.serviceDocId)
    && typeof message.paymentTxHash === 'string' && HEX32.test(message.paymentTxHash)
    && typeof message.payer === 'string' && ADDRESS.test(message.payer) && message.payer.toLowerCase() === wallet
    && typeof message.payTo === 'string' && ADDRESS.test(message.payTo) && message.payTo.toLowerCase() !== wallet
    && /^[1-9]\d{0,11}$/.test(String(message.amountAtomic))
    && Number.isInteger(message.httpStatus) && message.httpStatus >= 100 && message.httpStatus <= 599
    && typeof message.schemaValid === 'boolean'
    && Number.isSafeInteger(message.latencyMs) && message.latencyMs >= 0 && message.latencyMs <= 3_600_000
    && Number.isInteger(message.value) && message.value >= 0 && message.value <= 100
    && message.valueDecimals === 0
    && message.tag1 === 'starred' && message.tag2 === 'service'
    && POSITIVE_UINT.test(String(message.issuedAt)) && BigInt(message.issuedAt) <= UINT64_MAX;
  if (!ok) fail('typed_data_refused');
  return {
    domain: {
      name: 'AigoraReceiptFeedback',
      version: '1',
      chainId: row.chainId,
      verifyingContract: domain.verifyingContract,
    },
    types,
    primaryType,
    message: {
      agentId: BigInt(message.agentId),
      serviceDocId: message.serviceDocId,
      paymentTxHash: message.paymentTxHash.toLowerCase(),
      payer: message.payer,
      payTo: message.payTo,
      amountAtomic: BigInt(message.amountAtomic),
      httpStatus: message.httpStatus,
      schemaValid: message.schemaValid,
      latencyMs: message.latencyMs,
      value: message.value,
      valueDecimals: 0,
      tag1: 'starred',
      tag2: 'service',
      issuedAt: BigInt(message.issuedAt),
    },
  };
}

export function createSigner({ dir = payDir(), keyStore = undefined, env = undefined, now = Date.now, rows = ROWS } = {}) {
  const store = keyStore ?? createKeyStore({ dir, env: env ?? {} });
  let ledger = null, cached = null;
  const open = () => (ledger ??= openLedger(dir, { now, env }));
  /** Re-read the owner before every op; a changed wallet or epoch, or a missing policy.json, drops the key. */
  function owner() {
    const p = readPolicy(open().policyBytes()).value;
    if (!p || cached && (cached.wallet !== p.wallet || cached.epoch !== p.walletEpoch)) {
      cached = null;
    }
    if (!p) fail('wallet_not_set_up');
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
    /** Validate, then approved → signed in the ledger (S1/S3 recheck; a freeze wins), then sign. */
    async sign({ typedData, rowId }) {
      const p = owner(), row = rows[p.network], signed = authorization(typedData, p.wallet, row);
      if (!cached) fail('wallet_locked');
      open().markSigned({
        rowId,
        nonce: signed.message.nonce,
        payTo: signed.message.to,
        amount: String(signed.message.value),
        chainId: signed.domain.chainId,
        validAfter: String(signed.message.validAfter),
        validBefore: String(signed.message.validBefore),
      }, recheck(rows));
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
        reply = { id, ok: false, code: CODES.has(error?.code) ? error.code : 'signer_error' };
      }
      output.write(`${JSON.stringify(reply)}\n`);
    }
  } finally {
    lines.close();
    signer.close();
  }
}
