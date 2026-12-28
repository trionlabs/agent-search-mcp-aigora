// Provisional AD-405: single-payer OA-484 TRIAL is retired in favor of general bounded <= 5 USDC
// Mainnet burner usage (`MAINNET`, chain 42220), preserving Self Agent ID hard gate (`self_agent_required`),
// `facilitator_unset`, `price_mismatch -> stop`, `payee_unverified -> ask`, and `CAPS`/`BURST`.
// Mocked MCP and RPC only: no network, no real keychain, no real signature.
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CELO_MAINNET_USDC, CELO_X402_ASSETS_BY_CHAIN } from '@aigora/sdk';
import { celo } from 'viem/chains';
import { recoverTypedDataAddress } from 'viem';
import { MAINNET as MAINNET_ROW, ROW, ROWS } from '../src/chain.js';
import { wallet } from '../src/cli.js';
import { payDir } from '../src/ledger.js';
import { decide, fingerprint, readPolicy } from '../src/policy.js';
import { createServer } from '../src/server.js';
import { createSelection, revalidator } from '../src/selection.js';
import { createSigner } from '../src/signer.js';
import SHIPPED from '../src/profiles.json' with { type: 'json' };
import { NOW, TEST_KEY, WALLET, bytes, policy, schemaHash, seed, sha } from './helpers/fixtures.js';
import { EXTRACT_V2, EXTRACT_V2_INPUT_SCHEMA, EXTRACT_V2_OUTPUT_SCHEMA } from './helpers/extractV2.js';
import { MAINNET, seller } from './helpers/seller.js';

const repo = new URL('../../../', import.meta.url);
const MAINNET_POLICY = policy({ network: 'celo-mainnet', chainId: 42220, mainWallet: null });
const UNSET = { ...MAINNET_ROW, facilitatorUrl: null };
const human = (overrides = {}) => ({ env: {}, platform: 'darwin', stdinTTY: true, stdoutTTY: true, aqua: async () => true,
  prompt: async code => code, ask: async () => '', presence: async () => true, ...overrides });
const capture = () => { const out = []; return { out, write: text => out.push(text), last: () => JSON.parse(out.at(-1)) }; };

describe('the Mainnet row (chain 42220, general <= 5 USDC burner)', () => {
  it("pins the deployment, Forno, the public Aigora MCP, the SDK USDC and facilitator (no single-payer oneUse lock)", () => {
    const deploymentUrl = new URL('contracts/deployments/celo-mainnet.json', repo);
    if (existsSync(deploymentUrl)) {
      const deployment = JSON.parse(readFileSync(deploymentUrl, 'utf8'));
      expect(MAINNET_ROW).toEqual({
        name: 'celo-mainnet', label: 'Celo Mainnet', chainId: deployment.chainId,
        identityRegistry: deployment.addresses.identityRegistry, usdc: deployment.addresses.usdc,
        assets: CELO_X402_ASSETS_BY_CHAIN[42220],
        rpcUrl: celo.rpcUrls.default.http[0],
        mcpUrl: 'https://mcp.aigora.org/mcp', selfRegistry: deployment.addresses.selfAgentRegistry,
        facilitatorUrl: 'https://api.x402.celo.org',
        usdcFeeAdapter: '0x2F25deB3848C207fc8E0c34035B3Ba7fC157602B',
      });
    } else {
      expect(MAINNET_ROW).toMatchObject({
        name: 'celo-mainnet', label: 'Celo Mainnet', chainId: 42220,
        identityRegistry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
        assets: CELO_X402_ASSETS_BY_CHAIN[42220],
        selfRegistry: '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944',
        rpcUrl: celo.rpcUrls.default.http[0], mcpUrl: 'https://mcp.aigora.org/mcp',
        facilitatorUrl: 'https://api.x402.celo.org',
        usdcFeeAdapter: '0x2F25deB3848C207fc8E0c34035B3Ba7fC157602B',
      });
    }
    expect(MAINNET_ROW.usdc).toBe(CELO_MAINNET_USDC);
    expect(MAINNET_ROW.usdc).toBe('0xcebA9300f2b948710d2653dD7B07f33A8B32118C');
    expect(readFileSync(new URL('packages/mcp/src/bridge.js', repo), 'utf8')).toContain(`DEFAULT_MCP_URL = '${MAINNET_ROW.mcpUrl}'`);
    expect(ROWS).toEqual({ 'celo-sepolia-rc': ROW, 'celo-mainnet': MAINNET_ROW });
    expect(Object.isFrozen(MAINNET_ROW)).toBe(true);
  });
});

describe('the Extract v2 profile', () => {
  it("pins the operation, Root's schema hashes and one qualified provider (agent 9993, H, 0.01, Self 197) alongside the 5 AD-417 first-party profiles", () => {
    expect(schemaHash(EXTRACT_V2_INPUT_SCHEMA)).toBe(EXTRACT_V2.inputSha256);
    expect(schemaHash(EXTRACT_V2_OUTPUT_SCHEMA)).toBe(EXTRACT_V2.outputSha256);
    expect(SHIPPED[0]).toEqual({ serviceKey: 'extract-v2', operationId: 'extract', serviceVersion: '2', path: '/extract',
      inputSchemaHash: EXTRACT_V2.inputSha256, outputSchemaHash: EXTRACT_V2.outputSha256, maxTimeoutSeconds: 120,
      deliveryPolicy: 'canonical_receipt', recoveryProfile: 'aigora-private-get-v1',
      providers: [{ chainId: 42220, identityRegistry: EXTRACT_V2.registry, registryAgentId: '9993', origin: EXTRACT_V2.origin,
        payTo: EXTRACT_V2.payTo.toLowerCase(), amountAtomic: '10000', selfAgentId: '197' }] });
    expect(SHIPPED).toHaveLength(6);
  });
});

describe('deciding a Mainnet purchase for any fresh burner wallet', () => {
  async function judge({ row = MAINNET_ROW, change = () => {}, state = {}, liveCatalog = false } = {}) {
    const fixture = seller({ chain: MAINNET });
    change(fixture);
    const selected = await createSelection({ row: MAINNET_ROW, mcp: fixture.mcp, rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument, profiles: SHIPPED, liveCatalog, now: () => NOW })(fixture.reference);
    if (selected.code) return selected;
    return decide({ policy: readPolicy(bytes(MAINNET_POLICY)), row, kind: 'payment', profiles: SHIPPED, now: NOW,
      context: { reference: fixture.reference, ...selected },
      snapshot: { lifecycle: 'wallet_created', policySha256: sha(bytes(MAINNET_POLICY)), frozen: false, spentDayAtomic: '0', spentTotalAtomic: '0',
        burstCount: 0, approvals: [fingerprint(selected.candidate)], ...state } });
  }
  it('pays a truthful listing from the qualified, Self-verified seller for any burner wallet', async () => {
    expect(await judge()).toMatchObject({ result: 'auto', amount: '10000', wallet: WALLET, binding: { chainId: 42220, payTo: EXTRACT_V2.payTo } });
  });
  it('pays a live curated catalog Mainnet seller with valid Self + ERC-8004 even when not hardcoded in profiles.json', async () => {
    const fixture = seller({ agentId: '9999', origin: 'https://curated-mainnet.example', chain: MAINNET });
    const selected = await createSelection({ row: MAINNET_ROW, mcp: fixture.mcp, rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument, profiles: SHIPPED, liveCatalog: true, now: () => NOW })(fixture.reference);
    expect(selected.catalogAdmitted).toBe(true);
    expect(decide({ policy: readPolicy(bytes(MAINNET_POLICY)), row: MAINNET_ROW, kind: 'payment', profiles: SHIPPED, now: NOW,
      context: { reference: fixture.reference, ...selected },
      snapshot: { lifecycle: 'wallet_created', policySha256: sha(bytes(MAINNET_POLICY)), frozen: false, spentDayAtomic: '0', spentTotalAtomic: '0',
        burstCount: 0, approvals: [fingerprint(selected.candidate)] } })).toMatchObject({ result: 'auto', amount: '10000' });
  });
  it.each([
    ['the row has no facilitator', { row: UNSET }, 'facilitator_unset'],
    ['the seller shows no Self identity', { change: x => { delete x.profile.self_agent_identity; } }, 'self_agent_required'],
    ['the Self identity is unverified', { change: x => { x.profile.self_agent_identity.verified = false; } }, 'self_agent_required'],
    ['the Self identity is on another registry', { change: x => { x.profile.self_agent_identity.registry = `0x${'7'.repeat(40)}`; } }, 'self_agent_required'],
    ['the listed price is blank', { change: x => { x.profile.services[0].price_usdc = ''; } }, 'price_mismatch'],
    ['another Self agent ID', { change: x => { x.profile.self_agent_identity.self_agent_id = '198'; } }, 'provider_unqualified'],
    ['a payee other than H', { change: x => { x.card.seller_declaration.payment.pay_to = `0x${'e'.repeat(40)}`; x.registration.getAgentWallet = `0x${'e'.repeat(40)}`; x.profile.agent_wallet = `0x${'e'.repeat(40)}`; } }, 'provider_unqualified'],
    ['another amount', { change: x => { x.card.seller_declaration.payment.amount_atomic = '20000'; x.profile.services[0].price_usdc = '0.02'; } }, 'provider_unqualified'],
  ])('stops when %s', async (_, options, code) => {
    expect(await judge(options)).toEqual({ result: 'stop', code });
  });
  it("refuses the live listing as Root observed it (blank version and price) before any seller call", async () => {
    expect(await judge({ change: x => { x.profile.services[0].version = ''; x.profile.services[0].price_usdc = ''; } })).toEqual({ code: 'unknown_service' });
  });
});

describe('wallet trial-mainnet is retired in favor of wallet create --network celo-mainnet', () => {
  it('hard-rejects trial-mainnet with exit 2 and action_retired without touching disk', async () => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-retired-trial-'))), '.aigora', 'pay');
    const stdout = capture();
    const code = await wallet({ argv: ['trial-mainnet', '--oa', '484'], dir, out: stdout, now: () => NOW, io: human() });
    expect(code).toBe(2);
    expect(stdout.last()).toMatchObject({ code: 'action_retired' });
  });
});

const TYPED_FIELDS = [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }];
const typedOn = (chainId, nonce) => ({ domain: { name: 'USDC', version: '2', chainId, verifyingContract: chainId === 42220 ? CELO_MAINNET_USDC : ROW.usdc },
  types: { TransferWithAuthorization: TYPED_FIELDS }, primaryType: 'TransferWithAuthorization',
  message: { from: WALLET, to: EXTRACT_V2.payTo, value: 10000n, validAfter: 0n, validBefore: 1n, nonce } });
function reserveRaw(dir, chainId, nonce) {
  const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
  db.prepare(`INSERT INTO payments (wallet, chain_id, purchase_id, intent_digest, nonce, valid_before, seller, service_doc_id, input_sha256,
    service_key, pay_to, payee_association, amount_atomic, terms_hash, fingerprint, binding_json, decided_by, reasons, status, created_at, updated_at)
    VALUES (?, ?, 'p', 'd', ?, '1', 's', 'sd', 'i', 'k', ?, 'registered_agent_wallet', 10000, 't', 'f', '{}', 'policy', '[]', 'approved', ?, ?)`)
    .run(WALLET, chainId, nonce, EXTRACT_V2.payTo.toLowerCase(), NOW, NOW);
  db.close();
}

describe('the signer on the Mainnet row', () => {
  it('refuses Mainnet typed data for a reservation made on Sepolia', async () => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-mainnet-chain-'))), '.aigora', 'pay');
    const ledger = seed(dir, policy(), { now: () => NOW });
    const nonce = `0x${'6'.repeat(64)}`;
    reserveRaw(dir, 11142220, nonce);
    ledger.writePolicy({ wallet: WALLET, bytes: bytes(MAINNET_POLICY) });
    const signer = createSigner({ dir, keyStore: { read: async () => TEST_KEY }, now: () => NOW, rows: ROWS });
    await signer.unlock();
    await expect(signer.sign({ typedData: typedOn(42220, nonce), rowId: 1 })).rejects.toThrow('reservation_mismatch');
    expect(ledger.payments()[0].status).toBe('approved');
  });
  it('signs TransferWithAuthorization on 42220 with Mainnet USDC for any burner wallet', async () => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'aigora-mainnet-signer-'))), '.aigora', 'pay');
    const ledger = seed(dir, MAINNET_POLICY, { now: () => NOW });
    const nonce = `0x${'5'.repeat(64)}`;
    const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
    db.prepare(`INSERT INTO payments (wallet, chain_id, purchase_id, intent_digest, nonce, valid_before, seller, service_doc_id, input_sha256,
      service_key, pay_to, payee_association, amount_atomic, terms_hash, fingerprint, binding_json, decided_by, reasons, status, policy_sha256, created_at, updated_at)
      VALUES (?, 42220, 'p', 'd', ?, '1', 's', 'sd', 'i', 'k', ?, 'registered_agent_wallet', 10000, 't', 'f', '{}', 'policy', '[]', 'approved', ?, ?, ?)`)
      .run(WALLET, nonce, EXTRACT_V2.payTo.toLowerCase(), sha(bytes(MAINNET_POLICY)), NOW, NOW);
    db.close();
    const signer = createSigner({ dir, keyStore: { read: async () => TEST_KEY }, now: () => NOW, rows: ROWS });
    await signer.unlock();
    const typed = chainId => ({ domain: { name: 'USDC', version: '2', chainId, verifyingContract: chainId === 42220 ? CELO_MAINNET_USDC : ROW.usdc },
      types: { TransferWithAuthorization: TYPED_FIELDS },
      primaryType: 'TransferWithAuthorization', message: { from: WALLET, to: EXTRACT_V2.payTo, value: 10000n, validAfter: 0n, validBefore: 1n, nonce } });
    await expect(signer.sign({ typedData: typed(11142220), rowId: 1 })).rejects.toThrow('typed_data_refused');
    const { signature } = await signer.sign({ typedData: typed(42220), rowId: 1 });
    expect((await recoverTypedDataAddress({ ...typed(42220), signature })).toLowerCase()).toBe(WALLET);
    expect(ledger.payments()[0].status).toBe('signed');
  });
});

describe('buy_service on the Mainnet row', () => {
  async function serverFor(listing) {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aigora-mainnet-buy-')));
    seed(payDir(home), MAINNET_POLICY, { now: () => NOW });
    const fixture = seller({ chain: MAINNET });
    listing(fixture);
    const fetchImpl = vi.fn(), signer = { unlock: vi.fn(), sign: vi.fn(), presence: vi.fn() };
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    await Promise.all([createServer({ home, now: () => NOW, fetchImpl, signer, profiles: SHIPPED, showBrowser: async () => { throw new Error('no browser'); },
      mainnet: { rpc: fixture.rpc, select: createSelection({ row: MAINNET_ROW, mcp: fixture.mcp, rpc: fixture.rpc,
        readPublicDocument: fixture.readPublicDocument, profiles: SHIPPED, now: () => NOW }) } }).connect(serverSide), client.connect(clientSide)]);
    const out = await client.callTool({ name: 'buy_service', arguments: { ...fixture.reference, input: { url: 'https://example.com/' } } });
    return { out: JSON.parse(out.content[0].text), fetchImpl, signer };
  }
  it('routes blank-version/blank-price external listings to Tier 2 (never Tier 1 auto-pay, never signing without browser approval)', async () => {
    const x = await serverFor(f => { f.profile.services[0].version = ''; f.profile.services[0].price_usdc = ''; });
    expect(x.out).toMatchObject({ code: 'challenge_transport_failed', retryable: false, message: expect.any(String), nextStep: expect.any(String) });
    expect(x.signer.sign).not.toHaveBeenCalled();
  });
});

describe('every revalidation on the Mainnet row re-checks Self (Codex v5 P2)', () => {
  const verified = { id: '197', idVerified: true, registryListed: true };
  const context = (row = MAINNET_ROW) => ({ reference: { agentDocId: EXTRACT_V2.agentDocId, serviceDocId: EXTRACT_V2.serviceDocId },
    alias: `extract-v2:${EXTRACT_V2.agentDocId}`, row, selfAgent: { ...verified } });
  const select = selfAgent => async () => ({ alias: `extract-v2:${EXTRACT_V2.agentDocId}`, candidate: { amount: '10000' },
    listedPriceAtomic: '10000', seller: { name: 'Aigora Web Extract' }, selfAgent });
  it('continues while Self stays verified, on the pinned registry, with the same ID', async () => {
    expect(await revalidator(select({ ...verified }), context())()).toEqual({ binding: { amount: '10000' } });
  });
  it.each([
    ['missing', undefined],
    ['unverified', { ...verified, idVerified: false }],
    ['on another registry', { ...verified, registryListed: false }],
    ['under another Self ID', { ...verified, id: '198' }],
  ])('stops when Self is %s', async (_, selfAgent) => {
    await expect(revalidator(select(selfAgent), context())()).rejects.toThrow('selection_unavailable');
  });
  it('leaves the Sepolia row alone, which has no Self requirement', async () => {
    expect(await revalidator(select(undefined), context(ROW))()).toEqual({ binding: { amount: '10000' } });
  });
});
