// Synthetic data only: no key, no network, no real seller.
import { createHash } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { openLedger } from '../../src/ledger.js';

const DAY = 24 * 60 * 60 * 1000;
const sort = item => Array.isArray(item) ? item.map(sort)
  : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])])) : item;
export const sha = value => createHash('sha256').update(value).digest('hex');
export const schemaHash = schema => sha(JSON.stringify(sort(schema)));

export const NOW = 1_793_235_600_000;
/** The SDK tests' synthetic key; never a real wallet. Only the mocked key store returns it. */
export const TEST_KEY = `0x${'11'.repeat(32)}`;
export const WALLET = privateKeyToAccount(TEST_KEY).address.toLowerCase();
export const REGISTRY = '0x8004a818bfb912233c491871b3d84c89a494bd9e';
export const USDC = '0x01C5C0122039549AD1493B8220cABEdD739BC44E';
export const OWNER = `0x${'b'.repeat(40)}`;
export const PAY_TO = `0x${'c'.repeat(40)}`;
export const AGENT_DOC_ID = `11142220_${REGISTRY}_1`;
export const SERVICE_DOC_ID = 'service-opaque-01';
export const ORIGIN = 'https://seller.example';
export const ALIAS = `extract:${AGENT_DOC_ID}`;
export const INPUT_SCHEMA = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] };
export const OUTPUT_SCHEMA = { type: 'object', properties: { markdown: { type: 'string' } }, required: ['markdown'] };

export const PROFILES = [{ serviceKey: 'extract', operationId: 'extract', serviceVersion: '1', path: '/extract',
  inputSchemaHash: schemaHash(INPUT_SCHEMA), outputSchemaHash: schemaHash(OUTPUT_SCHEMA),
  maxTimeoutSeconds: 120, deliveryPolicy: 'canonical_receipt', recoveryProfile: 'aigora-private-get-v1',
  providers: [{ chainId: 11142220, identityRegistry: REGISTRY, registryAgentId: '1', origin: ORIGIN }] }];

export function policy(overrides = {}) {
  return { version: 2, network: 'celo-sepolia-rc', chainId: 11142220, wallet: WALLET,
    walletEpoch: '6f1c2b8e-0d4a-4c5e-9a7b-3e2f1d0c9b8a', mainWallet: `0x${'2'.repeat(40)}`,
    caps: { perCallAtomic: '100000', dailyAtomic: '1000000', totalAtomic: '5000000' },
    validFromMs: NOW - 3_600_000, validUntilMs: NOW - 3_600_000 + 7 * DAY, burst: { count: 5, windowSeconds: 60 },
    keychain: { service: 'org.aigora.pay', account: WALLET },
    tier2Policy: 'model_confirm', tier3Enabled: true, approvalMode: 'browser', ...overrides };
}
export const bytes = value => Buffer.from(JSON.stringify(value));

export function candidate(overrides = {}) {
  return { agentId: AGENT_DOC_ID, identityRegistry: REGISTRY, registryAgentId: '1', registrationOwner: OWNER,
    registeredMetadataURI: 'https://metadata.example/agent.json', service: 'extract', version: '1', path: '/extract',
    origin: ORIGIN, chainId: 11142220, asset: USDC, amount: '50000', payTo: PAY_TO, maxTimeoutSeconds: 120,
    deliveryPolicy: 'canonical_receipt', recoveryProfile: 'aigora-private-get-v1',
    inputSchemaHash: schemaHash(INPUT_SCHEMA), outputSchemaHash: schemaHash(OUTPUT_SCHEMA),
    payeeAssociation: 'registered_agent_wallet', ...overrides };
}
export function context(overrides = {}) {
  return { alias: ALIAS, reference: { agentDocId: AGENT_DOC_ID, serviceDocId: SERVICE_DOC_ID },
    candidate: candidate(), listedPriceAtomic: '50000', ...overrides };
}
/** The confirm-time details the SDK continuation passes for a payment. */
export function details(c = candidate(), overrides = {}) {
  const terms = Object.fromEntries(['agentId', 'service', 'version', 'origin', 'chainId', 'asset', 'payTo', 'amount'].map(key => [key, c[key]]));
  return { kind: 'payment', purchaseId: 'purchase-1', payeeAssociation: c.payeeAssociation,
    terms: { ...terms, maxTimeoutSeconds: 120, expiresAt: Math.floor(NOW / 1000) + 300, resultRetentionSeconds: 3600 },
    businessInput: { url: 'https://example.com' }, nonce: `0x${'9'.repeat(64)}`, validBefore: String(Math.floor(NOW / 1000) + 120),
    termsHash: 'e'.repeat(64), ...overrides };
}
/** The per-payment facts for ledger.reserve, matching details(); the decision supplies the binding. */
export function record(overrides = {}) {
  const d = details();
  return { purchaseId: d.purchaseId, intentDigest: 'f'.repeat(64), nonce: d.nonce, validBefore: d.validBefore,
    serviceDocId: SERVICE_DOC_ID, inputSha256: 'd'.repeat(64), termsHash: d.termsHash, human: false, ...overrides };
}

/** A trusted wallet as the gated CLI would leave it: policy.json plus its trusted-copy event. */
export function seed(dir, value = policy(), options = {}) {
  const ledger = openLedger(dir, { create: true, ...options });
  ledger.writePolicy({ wallet: value.wallet, bytes: bytes(value), kind: 'wallet_created' });
  return ledger;
}
