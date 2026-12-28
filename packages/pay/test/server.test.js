// Story 1.1 (US-M6-LW-001): the inert local server and its one pinned network row.
// Story 4.2 (US-M6-LW-012): qualified providers and trusted selection, against a fixture seller.
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { celoSepolia } from 'viem/chains';
import { PassThrough } from 'node:stream';
import { createServer } from '../src/server.js';
import { FILE_UNLOCK_CODES } from '../src/unlockController.js';
import { LINUX_XDG_OPEN_PATHS, openBrowserFor, passphraseDisplay, sanitizeDisplayText, tier2PageDisplay } from '../src/browser.js';
import { apiKeyForRow, createSelection, revalidator, rowMcp, validApiKey } from '../src/selection.js';
import { scrubSignerEnv, signerClient } from '../src/signerClient.js';
import { MAINNET, ROW } from '../src/chain.js';
import { CLIENTS, REFUSED_CLIENTS } from '../src/config.js';
import { decide, evaluate, fingerprint, readPolicy } from '../src/policy.js';
import { payDir } from '../src/ledger.js';
import SHIPPED from '../src/profiles.json' with { type: 'json' };
import { ALIAS, NOW, PROFILES, WALLET, bytes, candidate, context, details, policy, record, seed, sha } from './helpers/fixtures.js';
import { TOKEN_URI, seller } from './helpers/seller.js';
import { challenge, delivered, paymentRequired, result } from '../../sdk/test/helpers/direct.fixtures.js';

const run = promisify(execFile);
const pkg = fileURLToPath(new URL('..', import.meta.url));
const bin = join(pkg, 'bin', 'aigora-pay.js');
const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'aigora-home-')));
const cleanEnv = extra => ({ ...process.env, NODE_OPTIONS: '', ...extra });
async function connect(dir, deps = {}, name = 'claude-code') {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: '0' });
  await Promise.all([createServer({ home: dir, ...deps }).connect(serverSide), client.connect(clientSide)]);
  return client;
}
const call = async (client, name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
function closure(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, spec] of readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    closure(resolve(dirname(file), spec), seen);
  }
  return seen;
}

describe('Story 1.1: inert server', () => {
  it('lists exactly the four model tools, all strict; only wallet_status is read-only (quote_service sends HTTP probes)', async () => {
    const client = await connect(home());
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual(['wallet_status', 'quote_service', 'buy_service', 'get_purchase']);
    for (const tool of tools) expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(tools[0].inputSchema.properties ?? {})).toEqual([]);
    expect(Object.keys(tools[1].inputSchema.properties)).toEqual(['url', 'method', 'body', 'headers', 'agentDocId', 'serviceDocId', 'input', 'asset']);
    expect(Object.keys(tools[2].inputSchema.properties)).toEqual(['agentDocId', 'serviceDocId', 'input', 'repeat', 'url', 'method', 'body', 'headers', 'maxAmountUsdc', 'asset', 'confirmQuote', 'allowUnverified']);
    expect(Object.keys(tools[3].inputSchema.properties)).toEqual(['purchaseId', 'offset', 'limit', 'agentDocId', 'serviceDocId', 'input']);
    expect(tools[0].annotations).toMatchObject({ readOnlyHint: true });
    expect(tools[1].annotations).toEqual({ readOnlyHint: false, idempotentHint: false, openWorldHint: true });
    expect(tools[1].annotations).not.toHaveProperty('destructiveHint');
    expect(tools[1].description).toContain('HTTP requests');
    expect(tools[1].description).toContain('catalog fallback');
    expect(tools[2].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(tools[3].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    for (const tool of tools) {
      for (const prop of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(typeof tool.inputSchema.properties[prop].description).toBe('string');
        expect(tool.inputSchema.properties[prop].description.length).toBeGreaterThan(5);
      }
    }
    const extra = await client.callTool({ name: 'wallet_status', arguments: { path: '/tmp' } }).catch(error => ({ isError: true, error }));
    expect(extra.isError).toBe(true);
  });

  it('accepts and returns none of the secret or authority fields', async () => {
    const client = await connect(home());
    const forbidden = /key|signature|payload|recovery|binding|approval|path|cap|destination/i;
    for (const tool of (await client.listTools()).tools) {
      for (const name of Object.keys(tool.inputSchema.properties ?? {})) expect(name).not.toMatch(forbidden);
    }
    const out = JSON.parse((await client.callTool({ name: 'wallet_status', arguments: {} })).content[0].text);
    for (const name of Object.keys(out)) expect(name).not.toMatch(/key|signature|payload|recovery|purchase|binding|approval|path|cap|destination|url/i);
  });

  it('answers wallet_not_set_up without ~/.aigora/pay and creates nothing', async () => {
    const dir = home();
    const client = await connect(dir);
    const result = await client.callTool({ name: 'wallet_status', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: 'wallet_not_set_up', retryable: false, message: expect.any(String), nextStep: expect.any(String) });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('compiles one row equal to the RC deployment and Forno', () => {
    const deploymentPath = join(pkg, '..', '..', 'contracts', 'deployments', 'celo-sepolia-rc.json');
    if (existsSync(deploymentPath)) {
      const deployment = JSON.parse(readFileSync(deploymentPath, 'utf8'));
      expect({ name: ROW.name, chainId: ROW.chainId, identityRegistry: ROW.identityRegistry, usdc: ROW.usdc }).toEqual({
        name: deployment.network, chainId: deployment.chainId,
        identityRegistry: deployment.addresses.identityRegistry, usdc: deployment.addresses.usdc });
    } else {
      expect({ name: ROW.name, chainId: ROW.chainId, identityRegistry: ROW.identityRegistry, usdc: ROW.usdc }).toEqual({
        name: 'celo-sepolia-rc', chainId: 11142220,
        identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
        usdc: '0x01C5C0122039549AD1493B8220cABEdD739BC44E',
      });
    }
    expect(ROW.rpcUrl).toBe(celoSepolia.rpcUrls.default.http[0]);
    expect(Object.isFrozen(ROW)).toBe(true);
  });

  it('ignores env vars and flags that name another network', async () => {
    const script = `import(${JSON.stringify(pathToFileURL(join(pkg, 'src', 'chain.js')).href)}).then(m => process.stdout.write(JSON.stringify(m.ROW)))`;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script, '--', '--network', 'celo-mainnet', '--rpc', 'https://evil.example'],
      { env: cleanEnv({ AIGORA_PAY_NETWORK: 'celo-mainnet', AIGORA_PAY_RPC_URL: 'https://evil.example', AIGORA_PAY_CHAIN_ID: '42220' }) });
    expect(JSON.parse(stdout)).toEqual({ ...ROW });
    for (const file of readdirSync(join(pkg, 'src')).filter(name => name.endsWith('.js'))) {
      expect(readFileSync(join(pkg, 'src', file), 'utf8'), file).not.toMatch(/process\.(env|argv)/);
    }
  });

  it('keeps server.js away from cli.js, signer.js and keychain.js, and off stdout', () => {
    const files = closure(join(pkg, 'src', 'server.js'));
    expect(files.size).toBeGreaterThan(3);
    for (const file of files) {
      expect(['cli.js', 'signer.js', 'keychain.js']).not.toContain(basename(file));
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/console\.(log|info|debug)|process\.stdout/);
    }
  });

  it('refuses to start without --disable-sigusr1, with an inspector flag, or with injected code', async () => {
    const empty = join(home(), 'empty.cjs');
    writeFileSync(empty, '');
    const cases = [
      [[bin, 'serve'], {}],
      [['--disable-sigusr1', '--inspect-port=0', bin, 'serve'], {}],
      [['--disable-sigusr1', '--import', 'data:text/javascript,', bin, 'serve'], {}],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: `--require ${empty}` }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--inspect-port=0' }],
      // Node splits NODE_OPTIONS with "double quotes" and backslash escapes, and reads `_` as `-` in option names.
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: `"--require" ${empty}` }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: `--re"qui"re ${empty}` }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: `"--re\\quire" ${empty}` }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--inspect_port=0' }],
      [['--disable-sigusr1', '--inspect_port=0', bin, 'serve'], {}],
      // Key-handling standalone CLI commands enforce the same AD-15 runtime guard.
      [[bin, 'wallet', 'create'], {}],
      [[bin, 'retire'], {}],
      [[bin, 'sweep', '--to', '0x4444444444444444444444444444444444444444'], {}],
      [['--disable-sigusr1', bin, 'unfreeze'], { NODE_OPTIONS: '--inspect-port=0' }],
      [['--disable-sigusr1', '--inspect-port=0', bin, 'caps'], {}],
      // Strict AD-15 allowlist rejects ANY non-empty NODE_OPTIONS or extra execArgv (including Node 24 openssl/snapshot/proxy/heap flags).
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--heapsnapshot-signal=SIGUSR2' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--heap-prof' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--cpu-prof' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--diagnostic-dir=/tmp' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--report-on-signal' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--no-disable-sigusr1' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--openssl-config=/tmp/nonexistent.cnf' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--use-env-proxy' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--dns-result-order=ipv4first' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--max-old-space-size=4096' }],
      [['--disable-sigusr1', '--max-old-space-size=4096', bin, 'serve'], {}],
    ];
    for (const [args, env] of cases) {
      const runDir = home();
      const failure = await run(process.execPath, args, { cwd: runDir, env: cleanEnv({ HOME: runDir, ...env }), timeout: 10_000 }).then(() => null, error => error);
      expect(failure?.code, args.join(' ')).toBe(1);
      expect(failure.stdout).toBe('');
      expect(failure.stderr).toContain('runtime_unsafe');
    }
    // Verify aigora-pay.js uses strict allowlist rather than a bypassable INJECTED denylist regex.
    const binSrc = readFileSync(bin, 'utf8');
    expect(binSrc).not.toContain('const INJECTED');
    expect(binSrc).toContain('hasNodeOptions');
    expect(binSrc).toContain('hasUnexpectedExecArgv');
    // Read-only standalone status stays unguarded even when NODE_OPTIONS carries an inspector flag.
    const statusOk = await run(process.execPath, [bin, 'status'], { env: cleanEnv({ HOME: home(), NODE_OPTIONS: '--inspect-port=0' }), timeout: 10_000 });
    expect(JSON.parse(statusOk.stdout)).toEqual({ code: 'wallet_not_set_up' });
  }, 20_000);

  it('runs from its shebang with --disable-sigusr1 and writes only MCP JSON-RPC to stdout', async () => {
    expect(readFileSync(bin, 'utf8').split('\n')[0]).toBe('#!/usr/bin/env -S node --disable-sigusr1');
    expect(statSync(bin).mode & 0o111).not.toBe(0);
    const dir = home();
    const child = spawn(bin, ['serve'], { env: cleanEnv({ HOME: dir }), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    const done = new Promise(resolveDone => child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.split('\n').filter(Boolean).length >= 3) resolveDone();
    }));
    const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } } });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list' });
    send({ id: 3, method: 'tools/call', params: { name: 'wallet_status', arguments: {} } });
    await done;
    child.kill();
    const lines = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(lines.every(line => line.jsonrpc === '2.0')).toBe(true);
    const walletStatusRes = lines.find(line => line.id === 3).result;
    expect(walletStatusRes.isError).toBe(true);
    expect(JSON.parse(walletStatusRes.content[0].text)).toMatchObject({ code: 'wallet_not_set_up', retryable: false });
    expect(readdirSync(dir)).toEqual([]);
  }, 20_000);

  it('pins exact dependencies in a private Node 24 package that test:all runs', () => {
    const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
    expect(manifest).toMatchObject({ private: true, engines: { node: '24.x' }, bin: { 'aigora-pay': 'bin/aigora-pay.js' } });
    expect(manifest.dependencies).toEqual({ '@aigora/sdk': 'file:../sdk', '@modelcontextprotocol/sdk': '1.32.2', viem: '2.58.10', zod: '4.6.7' });
    expect(manifest.devDependencies).toEqual({ '@types/node': '24.19.2', typescript: '5.9.3', vitest: '4.1.12' });
    const lock = JSON.parse(readFileSync(join(pkg, 'package-lock.json'), 'utf8'));
    expect(lock.packages[''].dependencies).toEqual(manifest.dependencies);
    for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
      if (!version.startsWith('file:')) expect(lock.packages[`node_modules/${name}`].version, name).toBe(version);
    }
    expect(readFileSync(join(pkg, 'package.json'), 'utf8')).not.toContain('latest');
    const root = JSON.parse(readFileSync(join(pkg, '..', '..', 'package.json'), 'utf8'));
    expect(root.scripts['test:all'] ?? root.scripts['test:pay']).toContain('npm --prefix packages/pay test');
  });
});

describe('Story 4.2: qualified provider and trusted selection', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const select = (fixture, extra = {}) => createSelection({ mcp: fixture.mcp, rpc: fixture.rpc,
    readPublicDocument: fixture.readPublicDocument, profiles: PROFILES, now: () => NOW, ...extra });

  it('ships an append-only profile list with qualified providers (entries are pinned in trial.test.js)', () => {
    const tuples = SHIPPED.map(p => `${p.operationId}|${p.serviceVersion}|${p.path}`);
    expect(new Set(tuples).size).toBe(tuples.length);
    expect(new Set(SHIPPED.map(p => p.serviceKey)).size).toBe(SHIPPED.length);
    for (const p of SHIPPED) expect(p.providers.length).toBeGreaterThan(0);
  });

  it('resolves a fixture into the per-call context, reading the profile only by agent_doc_id', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    const fixture = seller();
    const selected = await select(fixture)(fixture.reference);
    expect(selected).toEqual({ alias: ALIAS, candidate: candidate(), inputSchema: fixture.card.input_schema, listedPriceAtomic: '50000', seller: { name: 'Aigora Web Extract' },
      selfAgent: { id: null, idVerified: false, registryListed: false } });
    expect(fixture.calls.filter(([kind]) => kind === 'mcp')).toEqual([
      ['mcp', { name: 'get_agent_profile', arguments: { agent_doc_id: fixture.agentDocId } }, ['signal']]]);
    expect(new Set(fixture.calls.map(([kind]) => kind))).toEqual(new Set(['mcp', 'rpc', 'document']));
    expect(fixture.calls.filter(([kind]) => kind === 'document').map(([, uri]) => uri)).toEqual([TOKEN_URI, fixture.card.url]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('feeds decide(): a listed provider pays, a copied schema from another provider stops (S9)', async () => {
    const P = policy();
    const state = c => ({ lifecycle: 'wallet_created', policySha256: sha(bytes(P)), frozen: false, spentDayAtomic: '0',
      spentTotalAtomic: '0', burstCount: 0, approvals: [fingerprint(c)] });
    const judge = selected => decide({ policy: readPolicy(bytes(P)), snapshot: state(selected.candidate), row: ROW,
      kind: 'payment', context: selected, profiles: PROFILES, now: NOW });
    const real = seller();
    expect(judge(await select(real)(real.reference))).toMatchObject({ result: 'auto' });
    const copy = seller({ agentId: '2', origin: 'https://copy.example' });
    const copied = await select(copy)(copy.reference);
    expect(copied.candidate).toMatchObject({ registryAgentId: '2', origin: 'https://copy.example' });
    expect(judge(copied)).toEqual({ result: 'stop', code: 'provider_unqualified' });
  });

  it('carries an unverified payee association, which decide() always asks about', async () => {
    const fixture = seller();
    fixture.card.seller_declaration.payment.pay_to = `0x${'e'.repeat(40)}`;
    expect((await select(fixture)(fixture.reference)).candidate.payeeAssociation).toBe('unverified');
  });

  it.each([
    ['a service missing from the profile', fixture => { fixture.reference.serviceDocId = 'other-service'; }],
    ['a service outside the reviewed profiles', fixture => { fixture.profile.services[0].url = `${fixture.card.url}/v9`; }],
  ])('returns unknown_service for %s before any seller call', async (_, change) => {
    const fixture = seller();
    change(fixture);
    expect(await select(fixture)(fixture.reference)).toEqual({ code: 'unknown_service' });
    expect(fixture.calls.map(([kind]) => kind)).toEqual(['mcp']);
  });

  it.each([
    ['delisted', fixture => { fixture.profileResult = () => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'NOT_FOUND' }) }] }); }, 'not_found'],
    ['pending (OA-218)', fixture => { fixture.profile.registration_pending = true; }, 'not_found'],
    ['unregistered', fixture => { fixture.registration.ownerOf = new Error('ERC721NonexistentToken'); }, 'selection_unavailable'],
    ['owned by someone else now', fixture => { fixture.registration.ownerOf = `0x${'f'.repeat(40)}`; }, 'stale'],
    ['an MCP outage', fixture => { fixture.profileResult = () => ({ isError: true, content: [{ type: 'text', text: '{"error":"SERVICE_UNAVAILABLE"}' }] }); }, 'selection_unavailable'],
  ])('gives no binding for a %s seller', async (_, change, code) => {
    const fixture = seller();
    change(fixture);
    expect(await select(fixture)(fixture.reference)).toEqual({ code });
  });

  it.each([
    ['the profile read', 5000, fixture => { fixture.mcp.callTool = () => new Promise(() => {}); }],
    ['a chain read', 5000, fixture => { fixture.rpc.getBlock = () => new Promise(() => {}); }],
    ['a document', 8000, fixture => { fixture.readPublicDocument = () => new Promise(() => {}); }],
  ])('bounds %s at %i ms, then selection_unavailable', async (_, budget, hang) => {
    vi.useFakeTimers();
    const fixture = seller();
    hang(fixture);
    let settled;
    const pending = select(fixture)(fixture.reference).then(value => { settled = value; });
    await vi.advanceTimersByTimeAsync(budget - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toEqual({ code: 'selection_unavailable' });
  });

  it('revalidates by re-resolving the reference, keeps the context current, and compares by alias', async () => {
    const fixture = seller();
    const resolveIt = select(fixture);
    const context = { reference: fixture.reference, ...await resolveIt(fixture.reference) };
    expect(await revalidator(resolveIt, context)(context.candidate, {})).toEqual({ binding: candidate() });
    fixture.card.seller_declaration.payment.amount_atomic = '60000';
    fixture.profile.services[0].price_usdc = '0.06';
    expect((await revalidator(resolveIt, context)()).binding.amount).toBe('60000');
    expect(context).toMatchObject({ candidate: { amount: '60000' }, listedPriceAtomic: '60000' });
    const renamed = select(fixture, { profiles: [{ ...PROFILES[0], serviceKey: 'extract-v1b' }] });
    await expect(revalidator(renamed, context)()).rejects.toThrow('selection_unavailable');
    fixture.metadata.active = false;
    await expect(revalidator(resolveIt, context)()).rejects.toThrow('selection_unavailable');
  });
});

describe('Story 2.2: wallet_status', () => {
  const rpc = (balance = 1_500_000n) => ({ getChainId: async () => ROW.chainId, readContract: vi.fn(async ({ address, functionName, args }) => {
    if (address !== ROW.usdc || functionName !== 'balanceOf' || args[0] !== WALLET) throw new Error('unexpected read');
    return balance;
  }) });
  function wallet() {
    const dir = home();
    const ledger = seed(payDir(dir), policy(), { now: () => NOW });
    return { dir, ledger };
  }
  const expected = { address: WALLET, network: 'celo-sepolia-rc', balance: '1.500000',
    pendingAmount:'0.000000', availableBalance:'1.500000',
    caps: { perCall: '0.100000', daily: '1.000000', total: '5.000000' }, spentLast24h: '0.000000', spentSinceStart: '0.000000',
    frozen: false, approvalMode: 'browser', tier2Policy: 'model_confirm', tier3Enabled: true,
    validFrom: new Date(policy().validFromMs).toISOString(), validUntil: new Date(policy().validUntilMs).toISOString() };

  it('returns address, network, balance, caps, spend, frozen and the window as strings, and only those', async () => {
    const { dir, ledger } = wallet();
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status')).toEqual(expected);
    ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }), record({ human: true }));
    ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status'))
      .toEqual({ ...expected, pendingAmount:'0.050000', availableBalance:'1.450000', spentLast24h: '0.050000', spentSinceStart: '0.050000', frozen: true });
  });
  it('warns above 5 USDC', async () => {
    const { dir } = wallet();
    expect(await call(await connect(dir, { rpc: rpc(5_000_001n), now: () => NOW }), 'wallet_status'))
      .toEqual({ ...expected, availableBalance:'5.000001', balance: '5.000001', warning: 'balance_above_5_usdc' });
  });
  it('reads the balance as unavailable when the RPC fails, and changes nothing else', async () => {
    const { dir } = wallet();
    const failing = { getChainId: async () => ROW.chainId, readContract: vi.fn(async () => { throw new Error('rpc down'); }) };
    expect(await call(await connect(dir, { rpc: failing, now: () => NOW }), 'wallet_status')).toEqual({ ...expected, pendingAmount:'unavailable', availableBalance:'unavailable', balance: 'unavailable' });
  });
  it('says policy_untrusted for an edited policy, and wallet_not_set_up once closed', async () => {
    const { dir, ledger } = wallet();
    writeFileSync(join(payDir(dir), 'policy.json'), bytes(policy({ caps: { perCallAtomic: '1', dailyAtomic: '1', totalAtomic: '1' } })));
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status')).toMatchObject({ code: 'policy_untrusted', retryable: false });
    ledger.addEvent({ wallet: WALLET, kind: 'closed' });
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status')).toMatchObject({ code: 'wallet_not_set_up', retryable: false });
  });
});

describe('Provisional AD-405: live curated catalog, client admission, targetOf & cross-OS openBrowserFor', () => {
  it('admits live curated catalog sellers not listed in static profiles.json providers, while rejecting delisted sellers and pinning payTo', async () => {
    const fixture = seller({ agentId: '42', origin: 'https://live-agent.example' });
    const P = policy({ mainWallet: null });
    const state = c => ({ lifecycle: 'wallet_created', policySha256: sha(bytes(P)), frozen: false, spentDayAtomic: '0',
      spentTotalAtomic: '0', burstCount: 0, approvals: [fingerprint(c)] });
    const selectLive = createSelection({ mcp: fixture.mcp, rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument, profiles: PROFILES, liveCatalog: true, now: () => NOW });
    const selected = await selectLive(fixture.reference);
    expect(selected).toMatchObject({
      alias: `extract:${fixture.agentDocId}`,
      catalogAdmitted: true,
      catalogPin: { registryAgentId: '42', origin: 'https://live-agent.example', registrationOwner: fixture.registration.ownerOf },
    });
    expect(decide({ policy: readPolicy(bytes(P)), snapshot: state(selected.candidate), row: ROW,
      kind: 'payment', context: selected, profiles: PROFILES, now: NOW })).toMatchObject({ result: 'auto' });

    // Unverified payTo drift still forces ask (payee_unverified)
    fixture.card.seller_declaration.payment.pay_to = `0x${'e'.repeat(40)}`;
    const drifted = await selectLive(fixture.reference);
    expect(drifted.candidate.payeeAssociation).toBe('unverified');
    expect(decide({ policy: readPolicy(bytes(P)), snapshot: { ...state(drifted.candidate), approvals: [fingerprint(drifted.candidate)] },
      row: ROW, kind: 'payment', context: drifted, profiles: PROFILES, now: NOW })).toEqual({
      result: 'ask', codes: ['payee_unverified'], wallet: P.wallet, fingerprint: fingerprint(drifted.candidate),
      amount: '50000', alias: drifted.alias, binding: drifted.candidate,
    });

    // Delisted profile (listed: false) is rejected before any RPC/document read
    fixture.profile.listed = false;
    expect(await selectLive(fixture.reference)).toEqual({ code: 'not_found' });
  });

  it('pins CLIENTS to claude-code, codex-mcp-client, openclaw, opencode, antigravity and hard-refuses claude-ai and claude-desktop', async () => {
    expect(CLIENTS).toEqual(['claude-code', 'codex-mcp-client', 'openclaw', 'openclaw-bundle-mcp', 'opencode', 'antigravity-client', 'antigravity']);
    expect(REFUSED_CLIENTS).toEqual(['claude-ai', 'claude-desktop']);
    const dir = home();
    seed(payDir(dir), policy({ mainWallet: null }), { now: () => NOW }).close();
    for (const refused of ['claude-ai', 'claude-desktop']) {
      // Hard-refused even if a caller attempts to inject them into custom clients
      const client = await connect(dir, { clients: [...CLIENTS, refused] }, refused);
      expect(await call(client, 'wallet_status')).toMatchObject({ code: 'host_unsupported', retryable: false });
      expect(await call(client, 'buy_service', { agentDocId: '1', serviceDocId: 's', input: {} })).toMatchObject({ code: 'host_unsupported', retryable: false });
    }
    const cursor = await connect(dir, {}, 'cursor');
    expect(await call(cursor, 'wallet_status')).toMatchObject({ code: 'host_unsupported', retryable: false });
    const opencode = await connect(dir, {}, 'opencode');
    expect(await call(opencode, 'wallet_status', {})).not.toEqual({ code: 'host_unsupported' });
    const openclaw = await connect(dir, {}, 'openclaw');
    expect(await call(openclaw, 'buy_service', { agentDocId: 'bad', serviceDocId: 's', input: {} })).not.toEqual({ code: 'host_unsupported' });
  });

  it('keeps strict targetOf() /^[\\w.-]{1,64}$/ rejection without normalizing invalid client names', async () => {
    const dir = home();
    seed(payDir(dir), policy({ mainWallet: null }), { now: () => NOW }).close();
    const client = await connect(dir, { clients: ['claude code'] }, 'claude code');
    const fixture = seller();
    const select = createSelection({ mcp: fixture.mcp, rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument, profiles: PROFILES, now: () => NOW });
    // Even if client is in custom clients, targetOf returns null so payment fails closed with target_unavailable before signing
    const dir2 = home();
    seed(payDir(dir2), policy({ mainWallet: null }), { now: () => NOW }).close();
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const c2 = new Client({ name: 'claude code', version: '0' });
    const signer = { unlock: vi.fn(async () => {}), sign: vi.fn(), presence: vi.fn(async () => true) };
    const srv = createServer({ home: dir2, rpc: fixture.rpc, select, clients: ['claude code'], signer,
      fetchImpl: vi.fn(async () => { throw new Error('must_not_call_seller'); }), now: () => NOW });
    await Promise.all([srv.connect(serverSide), c2.connect(clientSide)]);
    const out = await call(c2, 'buy_service', { ...fixture.reference, input: { url: 'https://example.com' } });
    expect(out.code).not.toBe('delivered');
    expect(signer.sign).not.toHaveBeenCalled();
  });

  it('dispatches cross-OS openBrowserFor cleanly with absolute Linux xdg-open paths and spawn error handling', async () => {
    expect(LINUX_XDG_OPEN_PATHS).toEqual(['/usr/bin/xdg-open', '/bin/xdg-open']);
    const calls = [], spawns = [];
    let unreffed = 0;
    const execStub = async (bin, args) => { calls.push([bin, args]); };
    const spawnStub = (bin, args, opts) => {
      spawns.push([bin, args, opts]);
      return { on() {}, once() {}, unref() { unreffed += 1; } };
    };
    const validUrl = `http://127.0.0.1:41234/#${'a'.repeat(64)}`;
    await openBrowserFor('darwin', {}, execStub, spawnStub)(validUrl);
    await openBrowserFor('linux', { DISPLAY: ':0' }, execStub, spawnStub, p => p === '/usr/bin/xdg-open')(validUrl);
    await openBrowserFor('linux', { WAYLAND_DISPLAY: 'wayland-0' }, execStub, spawnStub, p => p === '/bin/xdg-open')(validUrl);
    await openBrowserFor('win32', { SystemRoot: 'C:\\Windows' }, execStub, spawnStub)(validUrl);
    expect(calls).toEqual([
      ['/usr/bin/open', [validUrl]],
      ['C:\\Windows\\System32\\rundll32.exe', ['url.dll,FileProtocolHandler', validUrl]],
    ]);
    expect(spawns).toEqual([
      ['/usr/bin/xdg-open', [validUrl], { detached: true, stdio: 'ignore' }],
      ['/bin/xdg-open', [validUrl], { detached: true, stdio: 'ignore' }],
    ]);
    expect(unreffed).toBe(2);

    // Absent / non-executable absolute xdg-open fails closed without ever falling back to bare 'xdg-open'.
    await expect(openBrowserFor('linux', { DISPLAY: ':0', PATH: '/tmp/evil' }, execStub, spawnStub, () => false)(validUrl))
      .rejects.toMatchObject({ code: 'approval_unavailable' });
    // Bare relative DI candidates are rejected too.
    await expect(openBrowserFor('linux', { DISPLAY: ':0' }, execStub, spawnStub, { hasExecutable: () => true, linuxXdgOpenPaths: ['xdg-open'] })(validUrl))
      .rejects.toMatchObject({ code: 'approval_unavailable' });
    // Sync spawn throw -> approval_unavailable.
    await expect(openBrowserFor('linux', { DISPLAY: ':0' }, execStub, () => { throw new Error('EACCES'); }, () => true)(validUrl))
      .rejects.toMatchObject({ code: 'approval_unavailable' });
    // Async EventEmitter 'error' on child -> rejects approval_unavailable cleanly with zero unhandled error.
    const asyncErrSpawn = () => {
      const ee = Object.assign(new EventEmitter(), { unref() {} });
      queueMicrotask(() => ee.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      return ee;
    };
    await expect(openBrowserFor('linux', { DISPLAY: ':0' }, execStub, asyncErrSpawn, () => true)(validUrl))
      .rejects.toMatchObject({ code: 'approval_unavailable' });
    // Async EventEmitter 'spawn' succeeds and unrefs; immediate exit(0) succeeds; nonzero exit rejects approval_unavailable.
    let eeUnref = false;
    const asyncOkSpawn = () => {
      const ee = Object.assign(new EventEmitter(), { unref() { eeUnref = true; } });
      queueMicrotask(() => ee.emit('spawn'));
      return ee;
    };
    await expect(openBrowserFor('linux', { DISPLAY: ':0' }, execStub, asyncOkSpawn, { hasExecutable: () => true, probeMs: 30 })(validUrl)).resolves.toBeUndefined();
    expect(eeUnref).toBe(true);

    const asyncExit0 = () => {
      const ee = Object.assign(new EventEmitter(), { unref: vi.fn() });
      queueMicrotask(() => ee.emit('exit', 0, null));
      return ee;
    };
    await expect(openBrowserFor('linux', { DISPLAY: ':0' }, execStub, asyncExit0, { hasExecutable: () => true, probeMs: 50 })(validUrl)).resolves.toBeUndefined();

    const asyncNonzero = () => {
      const ee = Object.assign(new EventEmitter(), { unref: vi.fn() });
      queueMicrotask(() => ee.emit('exit', 3, null));
      return ee;
    };
    await expect(openBrowserFor('linux', { DISPLAY: ':0' }, execStub, asyncNonzero, { hasExecutable: () => true, probeMs: 50 })(validUrl))
      .rejects.toMatchObject({ code: 'approval_unavailable' });

    await expect(openBrowserFor('win32', {}, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('win32', { SystemRoot: 'relative\\Windows' }, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('win32', { SystemRoot: 'C:\\Windows\\..\\Evil' }, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('win32', { SystemRoot: 'C:\\Windows/../../Evil' }, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('linux', {}, execStub, spawnStub, () => true)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('darwin', {}, execStub, spawnStub)('https://evil.example/#abc')).rejects.toMatchObject({ code: 'approval_unavailable' });

    // sanitizeDisplayText strips control chars, newlines, line separators, and bidi overrides, appending `…` when truncated.
    expect(sanitizeDisplayText(`A\r\n\u202E\u2066\u2028\u2029${'x'.repeat(150)}`, 120)).toBe(`A${'x'.repeat(118)}…`);
    expect(sanitizeDisplayText('exact-fit', 9)).toBe('exact-fit');
    // Surrogate-pair safe truncation never emits a lone high surrogate before `…`.
    expect(sanitizeDisplayText('ab😀cd', 4)).toBe('ab…');

    // M1 regression: tier2PageDisplay exposes an explicit untruncated Host row up to 253 chars and appends `…` on truncated Endpoint/Seller.
    const longHost = `trusted.com.${'a'.repeat(55)}.${'b'.repeat(55)}.${'c'.repeat(55)}.${'d'.repeat(55)}.evil.example`;
    expect(longHost.length).toBeGreaterThan(240);
    expect(longHost.length).toBeLessThanOrEqual(253);
    const spoofUrl = `https://${longHost}/v1/extract?q=1`;
    const display = tier2PageDisplay({
      row: MAINNET,
      view: { spentLast24h: '0.000000', spentSinceStart: '0.000000', caps: { perCall: '0.100000', daily: '1.000000', total: '5.000000' } },
      quote: { requestUrl: spoofUrl, resourceUrl: spoofUrl, amount: '10000', payTo: `0x${'3'.repeat(40)}`, protocolVersion: 2 },
      method: 'POST',
      body: { q: 'hello' },
      headers: { 'X-Callback-Url': 'https://cb.example/hook', Prefer: 'respond-async\u202E' },
      inputSha256: 'a'.repeat(64),
      reasons: 'standard x402 endpoint (mandatory per-call approval)',
    });
    const displayRows = Object.fromEntries(display.rows);
    expect(displayRows.Host).toBe(longHost);
    expect(displayRows.Host.endsWith('.evil.example')).toBe(true);
    expect(displayRows.Endpoint.endsWith('…')).toBe(true);
    expect(displayRows.Endpoint.length).toBe(200);
    expect(displayRows.Seller.endsWith('…')).toBe(true);
    expect(displayRows.Seller.length).toBe(120);
    expect(displayRows['Extra headers (2)']).toBe('prefer: respond-async; x-callback-url: https://cb.example/hook');
    expect(displayRows['Extra headers (2)']).not.toContain('\u202E');

    // Many extra headers with long values keep EVERY header name visible (no 240-char outer truncation hiding later header names),
    // while truncating each individual long value cleanly with `…`.
    const manyHeadersDisplay = tier2PageDisplay({
      row: MAINNET,
      view: { spentLast24h: '0.000000', spentSinceStart: '0.000000', caps: { perCall: '0.100000', daily: '1.000000', total: '5.000000' } },
      quote: { requestUrl: 'https://seller.example/v1/pay', resourceUrl: 'https://seller.example/v1/pay', amount: '10000', payTo: `0x${'3'.repeat(40)}`, protocolVersion: 2 },
      method: 'POST',
      body: { q: 'hello' },
      headers: {
        'x-hdr-1': 'a'.repeat(80),
        'x-hdr-2': 'b'.repeat(80),
        'x-hdr-3': 'c'.repeat(80),
        'x-hdr-4': 'd'.repeat(80),
        'x-hdr-5': 'e'.repeat(80),
        'x-hdr-6': 'f'.repeat(80),
      },
      inputSha256: 'b'.repeat(64),
      reasons: 'standard x402 endpoint (mandatory per-call approval)',
    });
    const manyRows = Object.fromEntries(manyHeadersDisplay.rows);
    expect(manyRows['Extra headers (6)']).toBeDefined();
    for (let i = 1; i <= 6; i += 1) {
      expect(manyRows['Extra headers (6)']).toContain(`x-hdr-${i}: `);
    }
    expect(manyRows['Extra headers (6)']).toContain(`${'f'.repeat(63)}…`);
  });

  it('scrubs pay-signer child env to the minimal OS allowlist (stripping NODE_OPTIONS, API keys, proxies, and host secrets)', async () => {
    const clean = scrubSignerEnv({
      HOME: '/home/u',
      USERPROFILE: 'C:\\Users\\u',
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      DISPLAY: ':0',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus',
      NODE_OPTIONS: '--inspect-port=0',
      AIGORA_API_KEY: 'aigora_mcp_live_secret',
      AIGORA_MCP_URL: 'https://mcp.example/mcp',
      AIGORA_RECEIPT_FEEDBACK_URL: 'https://fb.example/receiptFeedback',
      HTTP_PROXY: 'http://127.0.0.1:8080',
      HTTPS_PROXY: 'http://127.0.0.1:8080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      OPENROUTER_API_KEY: 'sk-or-secret',
    });
    expect(clean).toEqual({
      HOME: '/home/u',
      USERPROFILE: 'C:\\Users\\u',
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      DISPLAY: ':0',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus',
    });

    // Real child spawn through signerClient receives scrubbed env only.
    const probe = join(home(), 'env-probe.mjs');
    writeFileSync(probe, `
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', line => {
        const req = JSON.parse(line);
        const keys = Object.keys(process.env).sort();
        const leaked = ['NODE_OPTIONS', 'AIGORA_API_KEY', 'AIGORA_MCP_URL', 'AIGORA_RECEIPT_FEEDBACK_URL', 'HTTPS_PROXY', 'SECRET_TOKEN'].filter(k => k in process.env);
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, present: leaked.length === 0 && process.env.HOME === '/tmp/aigora-scrub' && keys.includes('HOME') }) + '\\n');
      });
    `);
    const client = signerClient([process.execPath, probe], {
      env: {
        HOME: '/tmp/aigora-scrub',
        PATH: process.env.PATH,
        NODE_OPTIONS: '--inspect-port=0',
        AIGORA_API_KEY: 'secret-key',
        AIGORA_MCP_URL: 'https://mcp.example/mcp',
        AIGORA_RECEIPT_FEEDBACK_URL: 'https://fb.example/x',
        HTTPS_PROXY: 'http://127.0.0.1:8080',
        SECRET_TOKEN: 'leaked',
      },
    });
    try {
      expect(await client.presence()).toBe(true);
    } finally {
      client.close();
    }
  });

  it('rowMcp forwards AIGORA_API_KEY Bearer header ONLY to the row mcpUrl and omits it when missing/invalid', async () => {
    const captured = [];
    const makeTransport = (url, options) => {
      captured.push({ url: url.href, options });
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      const stub = createServer({ home: home() });
      void stub.connect(serverSide);
      return clientSide;
    };
    await rowMcp(MAINNET, 'aigora_mcp_live_test_123', makeTransport).callTool({ name: 'wallet_status', arguments: {} }).catch(() => {});
    await rowMcp(ROW, '', makeTransport).callTool({ name: 'wallet_status', arguments: {} }).catch(() => {});
    await rowMcp(ROW, 'bad\r\nheader', makeTransport).callTool({ name: 'wallet_status', arguments: {} }).catch(() => {});
    await rowMcp(ROW, 'bad key space', makeTransport).callTool({ name: 'wallet_status', arguments: {} }).catch(() => {});
    expect(captured).toEqual([
      { url: MAINNET.mcpUrl, options: { requestInit: { headers: { authorization: 'Bearer aigora_mcp_live_test_123' } } } },
      { url: ROW.mcpUrl, options: undefined },
      { url: ROW.mcpUrl, options: undefined },
      { url: ROW.mcpUrl, options: undefined },
    ]);

    // apiKeyForRow scopes AIGORA_API_KEY strictly to the matching deployment origin (never sends Mainnet key to RC).
    expect(apiKeyForRow(MAINNET, 'aigora_mcp_live_test_123')).toBe('aigora_mcp_live_test_123');
    expect(apiKeyForRow(ROW, 'aigora_mcp_live_test_123')).toBeNull();
    expect(apiKeyForRow(ROW, 'aigora_mcp_live_test_123', ROW.mcpUrl)).toBe('aigora_mcp_live_test_123');
    expect(apiKeyForRow(MAINNET, 'aigora_mcp_live_test_123', ROW.mcpUrl)).toBeNull();
    expect(apiKeyForRow(MAINNET, 'aigora_mcp_live_test_123', MAINNET.mcpUrl)).toBe('aigora_mcp_live_test_123');
    expect(apiKeyForRow(ROW, 'aigora_mcp_live_test_123', MAINNET.mcpUrl)).toBeNull();
    expect(apiKeyForRow(MAINNET, 'aigora_mcp_live_test_123', 'https://other.example/mcp')).toBeNull();
    expect(apiKeyForRow(ROW, 'aigora_mcp_live_test_123', 'not-a-url')).toBeNull();
    expect(apiKeyForRow(MAINNET, 'bad key space')).toBeNull();
  });

  it('registers MCP tool annotations and schema descriptions on wallet_status, buy_service, and get_purchase', async () => {
    const client = await connect(home());
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    expect(byName.wallet_status.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.buy_service.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(byName.buy_service.inputSchema.properties.agentDocId.description).toContain('agent_doc_id');
    expect(byName.buy_service.inputSchema.properties.repeat.description).toContain('buy the same service');
    expect(byName.get_purchase.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  });

  it('returns network_mismatch in buy_service and get_purchase when agentDocId chain prefix differs from policy.chainId', async () => {
    const dir = home();
    seed(payDir(dir), policy({ mainWallet: null }), { now: () => NOW }).close();
    const selectSepolia = vi.fn(async () => ({ code: 'not_found' }));
    const client = await connect(dir, { rpc: { readContract: async () => 0n }, select: selectSepolia, now: () => NOW });
    const mainnetDocId = `42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993`;
    expect(await call(client, 'buy_service', { agentDocId: mainnetDocId, serviceDocId: 's', input: {} })).toMatchObject({ code: 'network_mismatch', retryable: false });
    expect(await call(client, 'get_purchase', { agentDocId: mainnetDocId, serviceDocId: 's', input: {} })).toMatchObject({ code: 'network_mismatch', retryable: false });
    expect(selectSepolia).not.toHaveBeenCalled();

    // Matching chain prefix proceeds normally to selection
    expect(await call(client, 'buy_service', { agentDocId: `11142220_0x8004a818bfb912233c491871b3d84c89a494bd9e_1`, serviceDocId: 's', input: {} }))
      .toMatchObject({ code: 'not_found', retryable: false });
  });

  it('allows read-only wallet_status and get_purchase recovery on legacy celo-mainnet-trial ledgers, while blocking buy_service', async () => {
    const dir = home();
    seed(payDir(dir), policy({ network: 'celo-mainnet-trial', chainId: 42220, mainWallet: null }), { now: () => NOW }).close();
    const mainnetRpc = { getChainId: async () => 42220, readContract: vi.fn(async () => 1_000_000n) };
    const mainnetSelect = vi.fn(async () => ({ code: 'not_found' }));
    const client = await connect(dir, { mainnet: { rpc: mainnetRpc, select: mainnetSelect }, now: () => NOW });

    expect(await call(client, 'wallet_status')).toMatchObject({ address: WALLET, network: 'celo-mainnet-trial', balance: '1.000000' });
    expect(await call(client, 'buy_service', { agentDocId: '42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993', serviceDocId: 's', input: {} }))
      .toMatchObject({ code: 'network_unsupported', retryable: false });
    expect(await call(client, 'get_purchase', { agentDocId: '42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993', serviceDocId: 's', input: {} }))
      .toMatchObject({ code: 'not_found', retryable: false });
    expect(mainnetSelect).toHaveBeenCalledTimes(1);
  });

  it('Provisional AD-408 P3 + AD-410 Q4: keeps both OS and --keystore file lazy on startup/wallet_status/stopped calls, deduplicates concurrent buy_service unlocks, and retries after cancel/wrong passphrase/abort', async () => {
    const pass = 'correct horse battery staple';
    const fileItem = { service: 'org.aigora.pay.file.0123456789abcdef', account: WALLET };

    // OS keystore also stays lazy at startup (no startUnlock method, zero signer.unlock calls on create/connect/wallet_status).
    const dirDarwin = home();
    seed(payDir(dirDarwin), policy({ mainWallet: null, keychain: { service: 'org.aigora.pay.0123456789abcdef', account: WALLET } }), { now: () => NOW }).close();
    const signerDarwin = { unlock: vi.fn(async () => {}), presence: vi.fn(async () => true), sign: vi.fn() };
    const openPassDarwin = vi.fn(async () => ({ ok: true, passphrase: pass }));
    const srvDarwin = createServer({ home: dirDarwin, rpc: { getChainId: async () => ROW.chainId, readContract: async () => 1_000_000n }, select: async () => ({ code: 'not_found' }),
      signer: signerDarwin, openPassphrase: openPassDarwin, now: () => NOW });
    expect('startUnlock' in srvDarwin).toBe(false);
    expect(openPassDarwin).not.toHaveBeenCalled();
    expect(signerDarwin.unlock).not.toHaveBeenCalled();
    await srvDarwin.close();

    // File keystore: NEVER pops passphrase on startup / wallet_status / frozen / expired.
    const dir = home();
    let clock = NOW;
    const ledger = seed(payDir(dir), policy({ mainWallet: null, keychain: fileItem }), { now: () => clock });
    const fixture = seller({ now: () => clock });
    const select = createSelection({ mcp: fixture.mcp, rpc: fixture.rpc, readPublicDocument: fixture.readPublicDocument, profiles: PROFILES, now: () => clock });
    const declared = fixture.card.seller_declaration.payment;
    const signer = {
      unlock: vi.fn(async p => { if (p !== pass) throw Object.assign(new Error('wallet_locked'), { code: 'wallet_locked' }); }),
      presence: vi.fn(async p => p === pass),
      sign: vi.fn(async () => `0x${'1'.repeat(130)}`),
    };
    const openDecision = vi.fn(async () => 'approve');
    const openPassphrase = vi.fn();
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    const srv = createServer({
      home: dir,
      rpc: fixture.rpc,
      select,
      profiles: PROFILES,
      signer,
      openDecision,
      openPassphrase,
      showBrowser: () => {},
      fetchImpl: vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        if (init.headers?.['payment-signature']) {
          return delivered(body.request_id, 'canonical_receipt', { ...result, url: body.url });
        }
        return paymentRequired(challenge({ ...candidate(), amount: declared.amount_atomic, payTo: declared.pay_to }));
      }),
      now: () => clock,
    });
    await Promise.all([srv.connect(serverSide), client.connect(clientSide)]);

    // 1. Startup & wallet_status never trigger openPassphrase.
    expect(await call(client, 'wallet_status')).toMatchObject({ address: WALLET });
    expect(openPassphrase).not.toHaveBeenCalled();

    // 2. Frozen wallet and expired window stop BEFORE openPassphrase.
    ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } })).toMatchObject({ code: 'wallet_frozen' });
    ledger.addEvent({ wallet: WALLET, kind: 'unfreeze' });
    clock = policy().validUntilMs + 1;
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } })).toMatchObject({ code: 'policy_expired' });
    clock = NOW;
    expect(openPassphrase).not.toHaveBeenCalled();

    // 3. Cancel / unavailable / wrong passphrase 2x return distinct actionable codes AND clear unlock promise for retry!
    expect(passphraseDisplay({ wallet: WALLET, reason: 'unlock wallet for payment' }).submitted)
      .toBe('Passphrase sent — check your assistant for status.');
    openPassphrase.mockResolvedValueOnce({ ok: false, code: 'cancelled' });
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } })).toMatchObject({ code: FILE_UNLOCK_CODES.CANCELLED, retryable: true });
    openPassphrase.mockResolvedValueOnce({ ok: false, code: 'unavailable' });
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } })).toMatchObject({ code: FILE_UNLOCK_CODES.UNAVAILABLE, retryable: false });
    openPassphrase.mockResolvedValueOnce({ ok: true, passphrase: 'wrong-passphrase-one' });
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } })).toMatchObject({ code: FILE_UNLOCK_CODES.INCORRECT, retryable: false });
    openPassphrase.mockResolvedValueOnce({ ok: true, passphrase: 'wrong-passphrase-two' });
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } })).toMatchObject({ code: FILE_UNLOCK_CODES.INCORRECT, retryable: false });
    expect(openPassphrase).toHaveBeenCalledTimes(4);
    expect(signer.unlock).toHaveBeenCalledTimes(2);
    expect(signer.sign).not.toHaveBeenCalled();

    // 3b. Infrastructure errors from signer.unlock (storage_path_unsafe / keychain_unavailable) are preserved verbatim, not collapsed to passphrase_incorrect.
    for (const preservedCode of ['storage_path_unsafe', 'keychain_unavailable']) {
      openPassphrase.mockResolvedValueOnce({ ok: true, passphrase: pass });
      signer.unlock.mockRejectedValueOnce(Object.assign(new Error(preservedCode), { code: preservedCode }));
      expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } })).toMatchObject({ code: preservedCode, retryable: false });
    }

    // 4. Mid-prompt AbortSignal on single caller aborts passphrase page cleanly and allows next call to retry.
    let promptAborted = false;
    const ac1 = new AbortController();
    openPassphrase.mockImplementationOnce(({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { promptAborted = true; resolve({ ok: false, code: 'unavailable' }); }, { once: true });
      queueMicrotask(() => ac1.abort());
    }));
    await expect(client.callTool({ name: 'buy_service', arguments: { ...fixture.reference, input: { url: result.url } } }, undefined, { signal: ac1.signal }))
      .rejects.toThrow();
    await vi.waitFor(() => expect(promptAborted).toBe(true));

    // 5. Concurrent buy_service calls share ONE in-flight openPassphrase page (never 2 browser tabs!);
    //    if caller 1 aborts while caller 2 is still waiting, the open prompt stays alive for caller 2!
    let resolveSharedPrompt;
    let sharedAborted = false;
    const acConcurrent = new AbortController();
    openPassphrase.mockImplementationOnce(({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { sharedAborted = true; resolve({ ok: false, code: 'unavailable' }); }, { once: true });
      resolveSharedPrompt = resolve;
    }));
    // Approve seller so caller 2 pays automatically once unlocked without needing a second openPassphrase for presence.
    ledger.approve({ wallet: WALLET, seller: fixture.reference.agentDocId, alias: `extract:${fixture.reference.agentDocId}`, fingerprint: fingerprint(candidate()) });
    const p1 = client.callTool({ name: 'buy_service', arguments: { ...fixture.reference, input: { url: result.url } } }, undefined, { signal: acConcurrent.signal }).catch(e => ({ aborted: true, e }));
    const p2 = call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?two=1` } });
    await vi.waitFor(() => expect(openPassphrase).toHaveBeenCalledTimes(8));
    // Give concurrent caller 2 a moment to register onto the shared unlock promise before caller 1 aborts.
    await new Promise(r => setTimeout(r, 40));
    // Caller 1 aborts, but caller 2 is still waiting so shared prompt MUST NOT abort!
    acConcurrent.abort();
    expect(await p1).toMatchObject({ aborted: true });
    expect(sharedAborted).toBe(false);
    // Submitting right passphrase unlocks wallet and lets caller 2 succeed cleanly.
    resolveSharedPrompt({ ok: true, passphrase: pass });
    expect(await p2).toMatchObject({ state: 'delivered' });
    expect(openPassphrase).toHaveBeenCalledTimes(8); // Exactly ONE prompt for the concurrent pair!

    // 6. Subsequent buy_service call reuses cached unlock (zero additional openPassphrase calls).
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?three=1` } })).toMatchObject({ state: 'delivered' });
    expect(openPassphrase).toHaveBeenCalledTimes(8);
    ledger.close();
    await srv.close();

    // 7. Regression (#113): if sole waiter aborts while signer.unlock() is running (e.g. mid-scrypt) and
    //    signer.unlock() succeeds, fileUnlocked stays synced with signer cache (no redundant passphrase tab
    //    on next buy_service), while an in-flight failed unlock still stays locked and prompts on retry.
    const dirRace = home();
    const raceLedger = seed(payDir(dirRace), policy({ mainWallet: null, keychain: fileItem }), { now: () => NOW });
    const raceFixture = seller({ now: () => NOW });
    raceLedger.approve({ wallet: WALLET, seller: raceFixture.reference.agentDocId, alias: `extract:${raceFixture.reference.agentDocId}`, fingerprint: fingerprint(candidate()) });
    const raceSelect = createSelection({ mcp: raceFixture.mcp, rpc: raceFixture.rpc, readPublicDocument: raceFixture.readPublicDocument, profiles: PROFILES, now: () => NOW });
    const raceDeclared = raceFixture.card.seller_declaration.payment;
    let releaseBadUnlock, badUnlockEntered, releaseUnlock, unlockEntered;
    const badUnlockReady = new Promise(r => { badUnlockEntered = r; });
    const unlockReady = new Promise(r => { unlockEntered = r; });
    const raceSigner = {
      unlock: vi.fn(async p => {
        if (p === 'bad-pass-during-abort') {
          badUnlockEntered();
          await new Promise(r => { releaseBadUnlock = r; });
          throw Object.assign(new Error('wallet_locked'), { code: 'wallet_locked' });
        }
        unlockEntered();
        await new Promise(r => { releaseUnlock = r; });
        if (p !== pass) throw Object.assign(new Error('wallet_locked'), { code: 'wallet_locked' });
      }),
      presence: vi.fn(async p => p === pass),
      sign: vi.fn(async () => `0x${'1'.repeat(130)}`),
    };
    const raceOpenPass = vi.fn()
      .mockResolvedValueOnce({ ok: true, passphrase: 'bad-pass-during-abort' })
      .mockResolvedValueOnce({ ok: true, passphrase: pass });
    const [raceServerSide, raceClientSide] = InMemoryTransport.createLinkedPair();
    const raceClient = new Client({ name: 'claude-code', version: '0' });
    const raceSrv = createServer({
      home: dirRace,
      rpc: raceFixture.rpc,
      select: raceSelect,
      profiles: PROFILES,
      signer: raceSigner,
      openDecision: vi.fn(async () => 'approve'),
      openPassphrase: raceOpenPass,
      showBrowser: () => {},
      fetchImpl: vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        if (init.headers?.['payment-signature']) {
          return delivered(body.request_id, 'canonical_receipt', { ...result, url: body.url });
        }
        return paymentRequired(challenge({ ...candidate(), amount: raceDeclared.amount_atomic, payTo: raceDeclared.pay_to }));
      }),
      now: () => NOW,
    });
    await Promise.all([raceSrv.connect(raceServerSide), raceClient.connect(raceClientSide)]);

    // (a) Abort while wrong passphrase is in signer.unlock -> stays locked, next call still prompts.
    const acBad = new AbortController();
    const badCall = raceClient.callTool({ name: 'buy_service', arguments: { ...raceFixture.reference, input: { url: `${result.url}?race=bad` } } }, undefined, { signal: acBad.signal }).catch(e => ({ aborted: true, e }));
    await badUnlockReady;
    acBad.abort();
    expect(await badCall).toMatchObject({ aborted: true });
    releaseBadUnlock();
    await new Promise(r => setTimeout(r, 20));
    expect(raceSigner.sign).not.toHaveBeenCalled();

    // (b) Abort while valid passphrase is in signer.unlock -> aborted call does NOT pay,
    //     signer finishes unlocking, fileUnlocked syncs, and next buy_service pays with ZERO extra passphrase prompt!
    const acOk = new AbortController();
    const abortedCall = raceClient.callTool({ name: 'buy_service', arguments: { ...raceFixture.reference, input: { url: `${result.url}?race=ok1` } } }, undefined, { signal: acOk.signal }).catch(e => ({ aborted: true, e }));
    await unlockReady;
    acOk.abort();
    expect(await abortedCall).toMatchObject({ aborted: true });
    releaseUnlock();
    await new Promise(r => setTimeout(r, 20));
    expect(raceSigner.sign).not.toHaveBeenCalled();
    expect(raceOpenPass).toHaveBeenCalledTimes(2);

    expect(await call(raceClient, 'buy_service', { ...raceFixture.reference, input: { url: `${result.url}?race=ok2` } })).toMatchObject({ state: 'delivered' });
    expect(raceOpenPass).toHaveBeenCalledTimes(2); // Zero redundant passphrase prompt!
    expect(raceSigner.unlock).toHaveBeenCalledTimes(2);
    expect(raceSigner.sign).toHaveBeenCalledTimes(1);
    raceLedger.close();
    await raceSrv.close();
  }, 15_000);

  it('verifies file-keystore presence via openPassphrase after human approval in buy_service ask flow (after lazy unlock)', async () => {
    const pass = 'correct horse battery staple';
    const fileItem = { service: 'org.aigora.pay.file.abcdef0123456789', account: WALLET };
    const dir = home();
    seed(payDir(dir), policy({ mainWallet: null, keychain: fileItem }), { now: () => NOW }).close();
    const fixture = seller({ now: () => NOW });
    const select = createSelection({ mcp: fixture.mcp, rpc: fixture.rpc, readPublicDocument: fixture.readPublicDocument, profiles: PROFILES, now: () => NOW });
    const signer = {
      unlock: vi.fn(async (p) => { if (p !== pass) throw Object.assign(new Error('wallet_locked'), { code: 'wallet_locked' }); }),
      presence: vi.fn(async (p) => p === pass),
      sign: vi.fn(async () => `0x${'1'.repeat(130)}`),
    };
    const openDecision = vi.fn(async () => 'approve');
    // 1st openPassphrase (lazy unlock on 1st buy_service) succeeds; 2nd (askHuman) unavailable -> approval_unavailable;
    // 3rd (askHuman) cancelled -> presence_denied; 4th (askHuman) succeeds -> signed & delivered.
    const openPassphrase = vi.fn()
      .mockResolvedValueOnce({ ok: true, passphrase: pass })
      .mockResolvedValueOnce({ ok: false, code: 'unavailable' })
      .mockResolvedValueOnce({ ok: false, code: 'cancelled' })
      .mockResolvedValueOnce({ ok: true, passphrase: pass });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    const declared = fixture.card.seller_declaration.payment;
    const srv = createServer({
      home: dir,
      rpc: fixture.rpc,
      select,
      profiles: PROFILES,
      signer,
      openDecision,
      openPassphrase,
      showBrowser: () => {},
      fetchImpl: vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        if (init.headers?.['payment-signature']) {
          return delivered(body.request_id, 'canonical_receipt', { ...result, url: body.url });
        }
        return paymentRequired(challenge({ ...candidate(), amount: declared.amount_atomic, payTo: declared.pay_to }));
      }),
      now: () => NOW,
    });
    await Promise.all([srv.connect(serverSide), client.connect(clientSide)]);
    expect(openPassphrase).not.toHaveBeenCalled();
    const unavailable = await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } });
    expect(unavailable).toMatchObject({ code: 'approval_unavailable', decision: { by: 'human', codes: ['new_seller_or_terms'] } });
    const denied = await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } });
    expect(denied).toMatchObject({ code: 'presence_denied', decision: { by: 'human', codes: ['new_seller_or_terms'] } });
    expect(signer.sign).not.toHaveBeenCalled();

    const approved = await call(client, 'buy_service', { ...fixture.reference, input: { url: result.url } });
    expect(approved).toMatchObject({ state: 'delivered', decision: { by: 'human', codes: ['new_seller_or_terms'] } });
    expect(openDecision).toHaveBeenCalledTimes(3);
    expect(openPassphrase).toHaveBeenCalledTimes(4);
    expect(signer.presence).toHaveBeenCalledWith(pass);
    expect(signer.sign).toHaveBeenCalledTimes(1);
    await srv.close();
  });

  it('hardens signerClient IPC against stdin EPIPE and prevents stale child exits from clobbering a restarted child', async () => {
    const procs = [];
    const makeProc = () => {
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      procs.push(proc);
      return proc;
    };
    const client = signerClient(['fake-signer'], { spawnProc: makeProc });
    // 1. EPIPE emitted on proc1.stdin fails the pending request cleanly without crashing the process.
    const req1 = client.unlock();
    expect(procs).toHaveLength(1);
    const proc1 = procs[0];
    proc1.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await expect(req1).rejects.toMatchObject({ code: 'signer_unavailable' });

    // 2. Starting a second request spawns proc2; a delayed 'exit' from stale proc1 MUST NOT clobber proc2!
    const req2 = client.unlock();
    expect(procs).toHaveLength(2);
    const proc2 = procs[1];
    proc1.emit('exit', 1, null);
    proc2.stdout.write(`${JSON.stringify({ id: 2, ok: true })}\n`);
    await expect(req2).resolves.toBeUndefined();

    // 3. close() rejects in-flight requests cleanly, ends proc2.stdin, and rejects any subsequent requests without respawning (fable L4).
    const req3 = client.presence();
    client.close();
    await expect(req3).rejects.toMatchObject({ code: 'signer_unavailable' });
    await expect(client.unlock()).rejects.toMatchObject({ code: 'signer_unavailable' });
    expect(procs).toHaveLength(2);
  });

  it('closes opened selection MCP clients and SDK store cleanly in server.close() and exports validApiKey', async () => {
    expect(validApiKey('  ag_live_123-abc  ')).toBe('ag_live_123-abc');
    expect(validApiKey('bad key with spaces')).toBeNull();

    const dir = home();
    seed(payDir(dir), policy(), { now: () => NOW }).close();
    const sepoliaClose = vi.fn(async () => {});
    const mainnetClose = vi.fn(async () => {});
    const fixture = seller({ now: () => NOW });
    const select = createSelection({
      mcp: { ...fixture.mcp, close: sepoliaClose },
      rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument,
      profiles: PROFILES,
      now: () => NOW,
    });
    const mainnetSelect = createSelection({
      row: MAINNET,
      mcp: { ...fixture.mcp, close: mainnetClose },
      rpc: fixture.rpc,
      readPublicDocument: fixture.readPublicDocument,
      profiles: PROFILES,
      now: () => NOW,
    });
    const srv = createServer({
      home: dir,
      rpc: fixture.rpc,
      select,
      mainnet: { rpc: fixture.rpc, select: mainnetSelect },
      signer: { unlock: vi.fn(async () => {}), sign: vi.fn(async () => `0x${'1'.repeat(130)}`), presence: vi.fn(async () => true) },
      profiles: PROFILES,
      now: () => NOW,
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    await Promise.all([srv.connect(serverSide), client.connect(clientSide)]);
    // Trigger store initialization via get_purchase (no payment needed).
    await call(client, 'get_purchase', { ...fixture.reference, input: { url: result.url } });
    await srv.close();
    expect(sepoliaClose).toHaveBeenCalledTimes(1);
    expect(mainnetClose).toHaveBeenCalledTimes(1);

    // rowMcp().close() is idempotent and refuses post-close callTool (fable L3).
    const rm = rowMcp(ROW, 'ag_test_123');
    const c1 = rm.close();
    const c2 = rm.close();
    expect(c2).toBe(c1);
    await expect(c1).resolves.toBeUndefined();
    await expect(rm.callTool({ name: 'get_agent_profile', arguments: {} })).rejects.toThrow('mcp_closed');
  });

  it('Owner Q4 amendment: deduplicates concurrent OS keystore unlocks, recovers after signer restart, and triggers 0 unlocks on stopped calls', async () => {
    const dir = home();
    const ledger = seed(payDir(dir), policy(), { now: () => NOW });
    const fixture = seller({ now: () => NOW });
    const select = createSelection({ mcp: fixture.mcp, rpc: fixture.rpc, readPublicDocument: fixture.readPublicDocument, profiles: PROFILES, now: () => NOW });
    const declared = fixture.card.seller_declaration.payment;
    ledger.approve({ wallet: WALLET, seller: fixture.reference.agentDocId, alias: ALIAS, fingerprint: fingerprint(candidate()) });

    let releaseUnlock = () => {};
    let unlockCalls = 0;
    const signer = {
      unlock: vi.fn(async () => {
        unlockCalls += 1;
        if (unlockCalls === 1) throw Object.assign(new Error('denied at start'), { code: 'wallet_locked' });
        if (unlockCalls === 2) await new Promise(r => { releaseUnlock = r; });
      }),
      presence: vi.fn(async () => true),
      sign: vi.fn()
        .mockResolvedValueOnce(`0x${'1'.repeat(130)}`)
        .mockResolvedValueOnce(`0x${'1'.repeat(130)}`)
        .mockRejectedValueOnce(Object.assign(new Error('signer restarted'), { code: 'signer_unavailable' }))
        .mockResolvedValue(`0x${'1'.repeat(130)}`),
    };
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    const srv = createServer({
      home: dir,
      rpc: fixture.rpc,
      select,
      profiles: PROFILES,
      signer,
      fetchImpl: vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        if (init.headers?.['payment-signature']) {
          return delivered(body.request_id, 'canonical_receipt', { ...result, url: body.url });
        }
        return paymentRequired(challenge({ ...candidate(), amount: declared.amount_atomic, payTo: declared.pay_to }));
      }),
      now: () => NOW,
    });
    await Promise.all([srv.connect(serverSide), client.connect(clientSide)]);
    // 1. Startup triggers 0 unlock calls; frozen wallet buy_service and wallet_status trigger 0 unlock attempts.
    expect(unlockCalls).toBe(0);
    ledger.setFrozen(WALLET, true);
    expect(await call(client, 'wallet_status')).toMatchObject({ frozen: true });
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?frozen=1` } })).toMatchObject({ code: 'wallet_frozen' });
    expect(unlockCalls).toBe(0);
    ledger.setFrozen(WALLET, false);

    // 2. First buy_service hits initial OS refusal -> returns wallet_locked cleanly; preserved signer codes surface verbatim!
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?denied=1` } })).toMatchObject({ code: 'wallet_locked' });
    expect(unlockCalls).toBe(1);
    signer.unlock.mockRejectedValueOnce(Object.assign(new Error('keychain down'), { code: 'keychain_unavailable' }));
    expect(await call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?kc=1` } })).toMatchObject({ code: 'keychain_unavailable' });

    // 3. Two concurrent buy_service calls share ONE single OS keystore retry unlock (deduped) and both deliver.
    const p1 = call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?os=1` } });
    const p2 = call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?os=2` } });
    await vi.waitFor(() => expect(unlockCalls).toBe(2));
    releaseUnlock();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(unlockCalls).toBe(2);
    expect(r1).toMatchObject({ state: 'delivered' });
    expect(r2).toMatchObject({ state: 'delivered' });

    // 4. Mid-sign signer_unavailable clears osUnlocked so the next buy_service cleanly re-unlocks and delivers!
    const r3 = await call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?os=3` } });
    expect(r3).toMatchObject({ code: 'reconciliation_required' });
    const r4 = await call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?os=4` } });
    expect(r4).toMatchObject({ state: 'delivered' });
    expect(unlockCalls).toBe(3);

    ledger.close();
    await srv.close();
  }, 15_000);

  it('clears cached unlock on idle signerClient exit so retrying the same input succeeds without reconciliation_required (#258 3/3 HIGH)', async () => {
    const dir = home();
    const ledger = seed(payDir(dir), policy(), { now: () => NOW });
    const fixture = seller({ now: () => NOW });
    const select = createSelection({ mcp: fixture.mcp, rpc: fixture.rpc, readPublicDocument: fixture.readPublicDocument, profiles: PROFILES, now: () => NOW });
    const declared = fixture.card.seller_declaration.payment;
    ledger.approve({ wallet: WALLET, seller: fixture.reference.agentDocId, alias: ALIAS, fingerprint: fingerprint(candidate()) });

    // Real signerClient backed by fake child processes so we can kill proc1 while idle!
    const procs = [];
    const unlocksPerProc = [];
    let signCalls = 0;
    const spawnFakeSigner = () => {
      const proc = new EventEmitter();
      const idx = procs.length;
      unlocksPerProc.push(0);
      let unlocked = false;
      proc.stdout = new PassThrough();
      proc.stdin = new PassThrough();
      let buf = '';
      proc.stdin.on('data', chunk => {
        buf += String(chunk);
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.op === 'unlock') {
            unlocked = true;
            unlocksPerProc[idx] += 1;
            proc.stdout.write(`${JSON.stringify({ id: req.id, ok: true })}\n`);
          } else if (req.op === 'sign') {
            if (!unlocked) {
              proc.stdout.write(`${JSON.stringify({ id: req.id, ok: false, code: 'wallet_locked' })}\n`);
            } else {
              signCalls += 1;
              proc.stdout.write(`${JSON.stringify({ id: req.id, ok: true, signature: `0x${'1'.repeat(130)}` })}\n`);
            }
          }
        }
      });
      procs.push(proc);
      return proc;
    };
    const signer = signerClient(['fake-signer'], { spawnProc: spawnFakeSigner });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    const srv = createServer({
      home: dir,
      rpc: fixture.rpc,
      select,
      profiles: PROFILES,
      signer,
      fetchImpl: vi.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        if (init.headers?.['payment-signature']) {
          return delivered(body.request_id, 'canonical_receipt', { ...result, url: body.url });
        }
        return paymentRequired(challenge({ ...candidate(), amount: declared.amount_atomic, payTo: declared.pay_to }));
      }),
      now: () => NOW,
    });
    await Promise.all([srv.connect(serverSide), client.connect(clientSide)]);

    // 1. First buy_service lazily spawns and unlocks proc1.
    const firstBuy = await call(client, 'buy_service', { ...fixture.reference, input: { url: `${result.url}?idle-exit=0` } });
    expect(firstBuy).toMatchObject({ state: 'delivered', payment: 'canonical' });
    expect(procs).toHaveLength(1);
    expect(unlocksPerProc[0]).toBe(1);

    // 2. proc1 dies while idle BEFORE the next buy_service call.
    procs[0].emit('exit', 1, null);

    // 3. Next buy_service detects the disconnect BEFORE prepare/pay, respawns & unlocks proc2, and delivers cleanly with 1 new signature!
    const sameInput = { url: `${result.url}?idle-exit=1` };
    const bought = await call(client, 'buy_service', { ...fixture.reference, input: sameInput });
    expect(bought).toMatchObject({ state: 'delivered', payment: 'canonical' });
    expect(procs).toHaveLength(2);
    expect(unlocksPerProc[1]).toBe(1);
    expect(signCalls).toBe(2);

    signer.close();
    ledger.close();
    await srv.close();
  }, 15_000);

  it('never prompts OS keychain on startup, wallet_status, frozen wallet, or expired policy window (Provisional AD-410 Q4)', async () => {
    const frozenDir = home();
    const frozenLedger = seed(payDir(frozenDir), policy(), { now: () => NOW });
    frozenLedger.setFrozen(WALLET, true);
    frozenLedger.close();
    const frozenSigner = { unlock: vi.fn(async () => {}), sign: vi.fn(), presence: vi.fn() };
    const frozenSrv = createServer({ home: frozenDir, signer: frozenSigner, now: () => NOW });
    expect('startUnlock' in frozenSrv).toBe(false);
    expect(frozenSigner.unlock).not.toHaveBeenCalled();
    await frozenSrv.close();

    const expiredDir = home();
    const p = policy();
    seed(payDir(expiredDir), p, { now: () => NOW }).close();
    const expiredSigner = { unlock: vi.fn(async () => {}), sign: vi.fn(), presence: vi.fn() };
    const expiredSrv = createServer({ home: expiredDir, signer: expiredSigner, now: () => p.validUntilMs });
    expect('startUnlock' in expiredSrv).toBe(false);
    expect(expiredSigner.unlock).not.toHaveBeenCalled();
    await expiredSrv.close();
  });
});

describe('0.3.2 resilience: rowMcp reconnect, signerClient reader error guard, and public server lifecycle hooks', () => {
  it('rowMcp resets cached session on client.onclose and HTTP 404 session loss and retries once on a fresh session', async () => {
    const transports = [];
    let sessionCount = 0;
    let fail404Once = true;
    let failValidationOnce = false;
    const mcp = rowMcp(ROW, 'tok_reconnect', () => {
      const id = ++sessionCount;
      const transport = {
        onmessage: null,
        onerror: null,
        onclose: null,
        async start() {},
        async close() { this.onclose?.(); },
        async send(msg) {
          if (msg.method === 'initialize') {
            queueMicrotask(() => this.onmessage?.({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1' } },
            }));
            return;
          }
          if (msg.method === 'notifications/initialized') return;
          if (msg.method === 'tools/call') {
            if (id === 1 && fail404Once) {
              fail404Once = false;
              throw Object.assign(new Error('HTTP 404 session expired'), { code: 404 });
            }
            if (failValidationOnce) {
              failValidationOnce = false;
              throw Object.assign(new Error('Invalid tool params'), { code: -32602 });
            }
            queueMicrotask(() => this.onmessage?.({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ session: id }) }] },
            }));
          }
        },
      };
      transports.push(transport);
      return transport;
    }, { clientName: 'aigora-mcp', clientVersion: '0.3.2' });

    // 1. Session 1 fails with HTTP 404 -> rowMcp automatically reconnects as session 2 and succeeds.
    const r1 = await mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } });
    expect(JSON.parse(r1.content[0].text)).toEqual({ session: 2 });
    expect(sessionCount).toBe(2);

    // 1b. Non-reconnectable error (JSON-RPC -32602) rejects WITHOUT tearing down healthy session 2!
    failValidationOnce = true;
    await expect(mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'bad' } })).rejects.toThrow('Invalid tool params');
    const r1b = await mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } });
    expect(JSON.parse(r1b.content[0].text)).toEqual({ session: 2 });
    expect(sessionCount).toBe(2);

    // 2. When session 2's transport closes while idle, the next call transparently opens session 3.
    transports[1].onclose?.();
    const r2 = await mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } });
    expect(JSON.parse(r2.content[0].text)).toEqual({ session: 3 });
    expect(sessionCount).toBe(3);

    // 3. close() is idempotent and prevents further calls.
    await Promise.all([mcp.close(), mcp.close()]);
    await expect(mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: 'x' } })).rejects.toThrow('mcp_closed');
  });

  it('signerClient handles proc.stdout/readline stream errors without uncaught exception and propagates preSignRefused', async () => {
    const procs = [];
    const spawnProc = vi.fn(() => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
      });
      procs.push(proc);
      return proc;
    });
    const client = signerClient(['node', 'fake-signer'], { spawnProc });

    // 1. Reply carrying preSignRefused: true preserves the flag on the rejected Error.
    const signPromise = client.sign({ primaryType: 'TransferWithAuthorization' }, 1);
    procs[0].stdout.write(`${JSON.stringify({ id: 1, ok: false, code: 'wallet_frozen', preSignRefused: true })}\n`);
    await expect(signPromise).rejects.toMatchObject({ code: 'wallet_frozen', preSignRefused: true });

    // 2. Error emitted on proc.stdout (forwarded to readline.Interface) rejects pending call cleanly with signer_unavailable.
    const pendingUnlock = client.unlock();
    procs[0].stdout.emit('error', new Error('EPIPE broken stdout'));
    await expect(pendingUnlock).rejects.toMatchObject({ code: 'signer_unavailable' });
    expect(client.generation()).toBe(1);
    client.close();
  });

  it('exposes onRequestSettled and abortInFlightRequests lifecycle hooks without touching private SDK maps', async () => {
    const dir = home();
    seed(payDir(dir), policy(), { now: () => NOW }).close();
    let releaseRpc;
    let enteredRpc;
    const rpcEntered = new Promise(r => { enteredRpc = r; });
    const rpcGate = new Promise(r => { releaseRpc = r; });
    const hangingRpc = {
      getChainId: async () => ROW.chainId,
      readContract: vi.fn(async () => {
        enteredRpc();
        await rpcGate;
        return 1_000_000n;
      }),
    };
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'claude-code', version: '0' });
    const srv = createServer({ home: dir, rpc: hangingRpc, now: () => NOW });
    const settledIds = [];
    const unsubscribe = srv.onRequestSettled(id => settledIds.push(id));
    await Promise.all([srv.connect(serverSide), client.connect(clientSide)]);

    const callPromise = client.callTool({ name: 'wallet_status', arguments: {} });
    await rpcEntered;
    srv.abortInFlightRequests('bridge closed');
    releaseRpc();
    await callPromise;

    await vi.waitFor(() => expect(settledIds).toHaveLength(1));

    // Cancelling a request that failed Zod validation before entering withInFlightAbort still triggers onRequestSettled(reqId).
    const preRejectedId = 7;
    await clientSide.send({
      jsonrpc: '2.0',
      id: preRejectedId,
      method: 'tools/call',
      params: { name: 'buy_service', arguments: { invalid: true } },
    });
    await clientSide.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: preRejectedId, reason: 'cancelled during zod validation' },
    });
    await vi.waitFor(() => expect(settledIds).toContain(preRejectedId));

    unsubscribe();
    await srv.close();
  });
});
