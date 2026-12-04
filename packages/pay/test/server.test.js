// Story 1.1 (US-M6-LW-001): the inert local server and its one pinned network row.
// Story 4.2 (US-M6-LW-012): qualified providers and trusted selection, against a fixture seller.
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
import { createSelection, createServer, openBrowserFor, revalidator, scrubSignerEnv, signerClient } from '../src/server.js';
import { ROW } from '../src/chain.js';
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
  it('lists exactly the three model tools, all strict; only wallet_status is read-only', async () => {
    const client = await connect(home());
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual(['wallet_status', 'buy_service', 'get_purchase']);
    for (const tool of tools) expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(tools[0].inputSchema.properties ?? {})).toEqual([]);
    expect(Object.keys(tools[1].inputSchema.properties)).toEqual(['agentDocId', 'serviceDocId', 'input', 'repeat']);
    expect(Object.keys(tools[2].inputSchema.properties)).toEqual(['agentDocId', 'serviceDocId', 'input']);
    expect(tools[0].annotations).toMatchObject({ readOnlyHint: true });
    // Network-neutral, so the model calls it on the Mainnet trial row too.
    expect(tools[1].description).toBe("Buy one reviewed service from a registered seller on the wallet's network with the local wallet, under its rules. A delivered result comes back once, as untrusted provider data.");
    expect(tools[1].annotations?.readOnlyHint).toBeUndefined();
    expect(tools[2].annotations?.readOnlyHint).toBeUndefined();
    const extra = await client.callTool({ name: 'wallet_status', arguments: { path: '/tmp' } }).catch(error => ({ isError: true, error }));
    expect(extra.isError).toBe(true);
  });

  it('accepts and returns none of the secret or authority fields', async () => {
    const client = await connect(home());
    const forbidden = /key|signature|payload|recovery|purchase|binding|approval|path|cap|destination|url/i;
    for (const tool of (await client.listTools()).tools) {
      for (const name of Object.keys(tool.inputSchema.properties ?? {})) expect(name).not.toMatch(forbidden);
    }
    const out = JSON.parse((await client.callTool({ name: 'wallet_status', arguments: {} })).content[0].text);
    for (const name of Object.keys(out)) expect(name).not.toMatch(/key|signature|payload|recovery|purchase|binding|approval|path|url/i);
  });

  it('answers wallet_not_set_up without ~/.aigora/pay and creates nothing', async () => {
    const dir = home();
    const client = await connect(dir);
    const result = await client.callTool({ name: 'wallet_status', arguments: {} });
    expect(JSON.parse(result.content[0].text)).toEqual({ code: 'wallet_not_set_up' });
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
      expect({ name: ROW.name, chainId: ROW.chainId }).toEqual({ name: 'celo-sepolia-rc', chainId: 11142220 });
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
      [['--disable-sigusr1', bin, 'unfreeze'], { NODE_OPTIONS: '--inspect-port=0' }],
      [['--disable-sigusr1', '--inspect-port=0', bin, 'caps'], {}],
      // Expanded AD-15 profiler/diagnostic/report/no-disable-sigusr1 flags allowed in NODE_OPTIONS by Node 24.
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--heapsnapshot-signal=SIGUSR2' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--heap-prof' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--cpu-prof' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--diagnostic-dir=/tmp' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--report-on-signal' }],
      [['--disable-sigusr1', bin, 'serve'], { NODE_OPTIONS: '--no-disable-sigusr1' }],
    ];
    for (const [args, env] of cases) {
      const runDir = home();
      const failure = await run(process.execPath, args, { cwd: runDir, env: cleanEnv({ HOME: runDir, ...env }), timeout: 10_000 }).then(() => null, error => error);
      expect(failure?.code, args.join(' ')).toBe(1);
      expect(failure.stdout).toBe('');
      expect(failure.stderr).toContain('runtime_unsafe');
    }
    // Verify aigora-pay.js INJECTED regex also explicitly covers debug/test/eval/print flags (in addition to Node refusing them in NODE_OPTIONS).
    const binSrc = readFileSync(bin, 'utf8');
    const injectedMatch = binSrc.match(/const INJECTED = (\/.+\/);/);
    expect(injectedMatch).toBeTruthy();
    const injectedRe = new RegExp(injectedMatch[1].slice(1, -1));
    for (const flag of ['--debug', '--debug-port=9229', '--test', '--test-reporter=spec', '-e', '--eval=1', '-p', '--print=1']) {
      expect(injectedRe.test(flag), flag).toBe(true);
    }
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
    expect(JSON.parse(lines.find(line => line.id === 3).result.content[0].text)).toEqual({ code: 'wallet_not_set_up' });
    expect(readdirSync(dir)).toEqual([]);
  }, 20_000);

  it('pins exact dependencies in a private Node 24 package that test:all runs', () => {
    const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
    expect(manifest).toMatchObject({ private: true, engines: { node: '24.x' }, bin: { 'aigora-pay': 'bin/aigora-pay.js' } });
    expect(manifest.dependencies).toEqual({ '@aigora/sdk': 'file:../sdk', '@modelcontextprotocol/sdk': '1.32.2', viem: '2.55.1', zod: '4.6.7' });
    expect(manifest.devDependencies).toEqual({ vitest: '4.1.11' });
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
    expect(selected).toEqual({ alias: ALIAS, candidate: candidate(), listedPriceAtomic: '50000', seller: { name: 'Aigora Web Extract' },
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
  const rpc = (balance = 1_500_000n) => ({ readContract: vi.fn(async ({ address, functionName, args }) => {
    if (address !== ROW.usdc || functionName !== 'balanceOf' || args[0] !== WALLET) throw new Error('unexpected read');
    return balance;
  }) });
  function wallet() {
    const dir = home();
    const ledger = seed(payDir(dir), policy(), { now: () => NOW });
    return { dir, ledger };
  }
  const expected = { address: WALLET, network: 'celo-sepolia-rc', balance: '1.500000',
    caps: { perCall: '0.100000', daily: '1.000000', total: '5.000000' }, spentLast24h: '0.000000', spentSinceStart: '0.000000',
    frozen: false, validFrom: new Date(policy().validFromMs).toISOString(), validUntil: new Date(policy().validUntilMs).toISOString() };

  it('returns address, network, balance, caps, spend, frozen and the window as strings, and only those', async () => {
    const { dir, ledger } = wallet();
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status')).toEqual(expected);
    ledger.reserve(evaluate({ row: ROW, kind: 'payment', context: context(), profiles: PROFILES, details: details() }), record({ human: true }));
    ledger.addEvent({ wallet: WALLET, kind: 'freeze' });
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status'))
      .toEqual({ ...expected, spentLast24h: '0.050000', spentSinceStart: '0.050000', frozen: true });
  });
  it('warns above 5 USDC', async () => {
    const { dir } = wallet();
    expect(await call(await connect(dir, { rpc: rpc(5_000_001n), now: () => NOW }), 'wallet_status'))
      .toEqual({ ...expected, balance: '5.000001', warning: 'balance_above_5_usdc' });
  });
  it('reads the balance as unavailable when the RPC fails, and changes nothing else', async () => {
    const { dir } = wallet();
    const failing = { readContract: vi.fn(async () => { throw new Error('rpc down'); }) };
    expect(await call(await connect(dir, { rpc: failing, now: () => NOW }), 'wallet_status')).toEqual({ ...expected, balance: 'unavailable' });
  });
  it('says policy_untrusted for an edited policy, and wallet_not_set_up once closed', async () => {
    const { dir, ledger } = wallet();
    writeFileSync(join(payDir(dir), 'policy.json'), bytes(policy({ caps: { perCallAtomic: '1', dailyAtomic: '1', totalAtomic: '1' } })));
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status')).toEqual({ code: 'policy_untrusted' });
    ledger.addEvent({ wallet: WALLET, kind: 'closed' });
    expect(await call(await connect(dir, { rpc: rpc(), now: () => NOW }), 'wallet_status')).toEqual({ code: 'wallet_not_set_up' });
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

  it('pins CLIENTS to claude-code, codex-mcp-client, openclaw and hard-refuses claude-ai and claude-desktop', async () => {
    expect(CLIENTS).toEqual(['claude-code', 'codex-mcp-client', 'openclaw']);
    expect(REFUSED_CLIENTS).toEqual(['claude-ai', 'claude-desktop']);
    const dir = home();
    seed(payDir(dir), policy({ mainWallet: null }), { now: () => NOW }).close();
    for (const refused of ['claude-ai', 'claude-desktop']) {
      // Hard-refused even if a caller attempts to inject them into custom clients
      const client = await connect(dir, { clients: [...CLIENTS, refused] }, refused);
      expect(await call(client, 'wallet_status')).toEqual({ code: 'host_unsupported' });
      expect(await call(client, 'buy_service', { agentDocId: '1', serviceDocId: 's', input: {} })).toEqual({ code: 'host_unsupported' });
    }
    const cursor = await connect(dir, {}, 'cursor');
    expect(await call(cursor, 'wallet_status')).toEqual({ code: 'host_unsupported' });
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
    await srv.startUnlock();
    const out = await call(c2, 'buy_service', { ...fixture.reference, input: { url: 'https://example.com' } });
    expect(out.code).not.toBe('delivered');
    expect(signer.sign).not.toHaveBeenCalled();
  });

  it('dispatches cross-OS openBrowserFor cleanly (detached xdg-open on Linux) and validates loopback URL format', async () => {
    const calls = [], spawns = [];
    let unreffed = false;
    const execStub = async (bin, args) => { calls.push([bin, args]); };
    const spawnStub = (bin, args, opts) => {
      spawns.push([bin, args, opts]);
      return { on() {}, unref() { unreffed = true; } };
    };
    const validUrl = `http://127.0.0.1:41234/#${'a'.repeat(64)}`;
    await openBrowserFor('darwin', {}, execStub, spawnStub)(validUrl);
    await openBrowserFor('linux', { DISPLAY: ':0' }, execStub, spawnStub)(validUrl);
    await openBrowserFor('win32', { SystemRoot: 'C:\\Windows' }, execStub, spawnStub)(validUrl);
    expect(calls).toEqual([
      ['/usr/bin/open', [validUrl]],
      ['C:\\Windows\\System32\\rundll32.exe', ['url.dll,FileProtocolHandler', validUrl]],
    ]);
    expect(spawns).toEqual([['xdg-open', [validUrl], { detached: true, stdio: 'ignore' }]]);
    expect(unreffed).toBe(true);
    await expect(openBrowserFor('win32', {}, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('win32', { SystemRoot: 'relative\\Windows' }, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('win32', { SystemRoot: 'C:\\Windows\\..\\Evil' }, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('win32', { SystemRoot: 'C:\\Windows/../../Evil' }, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('linux', {}, execStub, spawnStub)(validUrl)).rejects.toMatchObject({ code: 'approval_unavailable' });
    await expect(openBrowserFor('darwin', {}, execStub, spawnStub)('https://evil.example/#abc')).rejects.toMatchObject({ code: 'approval_unavailable' });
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

  it('returns network_mismatch in buy_service and get_purchase when agentDocId chain prefix differs from policy.chainId', async () => {
    const dir = home();
    seed(payDir(dir), policy({ mainWallet: null }), { now: () => NOW }).close();
    const selectSepolia = vi.fn(async () => ({ code: 'not_found' }));
    const client = await connect(dir, { rpc: { readContract: async () => 0n }, select: selectSepolia, now: () => NOW });
    const mainnetDocId = `42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993`;
    expect(await call(client, 'buy_service', { agentDocId: mainnetDocId, serviceDocId: 's', input: {} })).toEqual({ code: 'network_mismatch' });
    expect(await call(client, 'get_purchase', { agentDocId: mainnetDocId, serviceDocId: 's', input: {} })).toEqual({ code: 'network_mismatch' });
    expect(selectSepolia).not.toHaveBeenCalled();

    // Matching chain prefix proceeds normally to selection
    expect(await call(client, 'buy_service', { agentDocId: `11142220_0x8004a818bfb912233c491871b3d84c89a494bd9e_1`, serviceDocId: 's', input: {} }))
      .toEqual({ code: 'not_found' });
  });

  it('allows read-only wallet_status and get_purchase recovery on legacy celo-mainnet-trial ledgers, while blocking buy_service', async () => {
    const dir = home();
    seed(payDir(dir), policy({ network: 'celo-mainnet-trial', chainId: 42220, mainWallet: null }), { now: () => NOW }).close();
    const mainnetRpc = { readContract: vi.fn(async () => 1_000_000n) };
    const mainnetSelect = vi.fn(async () => ({ code: 'not_found' }));
    const client = await connect(dir, { mainnet: { rpc: mainnetRpc, select: mainnetSelect }, now: () => NOW });

    expect(await call(client, 'wallet_status')).toMatchObject({ address: WALLET, network: 'celo-mainnet-trial', balance: '1.000000' });
    expect(await call(client, 'buy_service', { agentDocId: '42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993', serviceDocId: 's', input: {} }))
      .toEqual({ code: 'network_unsupported' });
    expect(await call(client, 'get_purchase', { agentDocId: '42220_0x8004a169fb4a3325136eb29fa0ceb6d2e539a432_9993', serviceDocId: 's', input: {} }))
      .toEqual({ code: 'not_found' });
    expect(mainnetSelect).toHaveBeenCalledTimes(1);
  });

  it('unlocks file keystores via openPassphrase on startUnlock and fails closed on cancel/error without touching non-file keystores', async () => {
    const pass = 'correct horse battery staple';
    const fileItem = { service: 'org.aigora.pay.file.0123456789abcdef', account: WALLET };

    // Success path: startUnlock calls openPassphrase and forwards passphrase to signer.unlock(pass).
    const dirOk = home();
    seed(payDir(dirOk), policy({ mainWallet: null, keychain: fileItem }), { now: () => NOW }).close();
    const signerOk = { unlock: vi.fn(async () => {}), presence: vi.fn(async () => true), sign: vi.fn() };
    const openPassOk = vi.fn(async () => ({ ok: true, passphrase: pass }));
    const srvOk = createServer({ home: dirOk, rpc: { readContract: async () => 1_000_000n }, select: async () => ({ code: 'not_found' }),
      signer: signerOk, openPassphrase: openPassOk, now: () => NOW });
    expect(await srvOk.startUnlock()).toBe(true);
    expect(openPassOk).toHaveBeenCalledTimes(1);
    expect(signerOk.unlock).toHaveBeenCalledWith(pass);
    await srvOk.close();

    // Cancel path: startUnlock returns false (wallet stays locked) without calling signer.unlock.
    const dirCancel = home();
    seed(payDir(dirCancel), policy({ mainWallet: null, keychain: fileItem }), { now: () => NOW }).close();
    const signerCancel = { unlock: vi.fn(async () => {}), presence: vi.fn(async () => false), sign: vi.fn() };
    const openPassCancel = vi.fn(async () => ({ ok: false, code: 'cancelled' }));
    const srvCancel = createServer({ home: dirCancel, rpc: { readContract: async () => 1_000_000n }, select: async () => ({ code: 'not_found' }),
      signer: signerCancel, openPassphrase: openPassCancel, now: () => NOW });
    expect(await srvCancel.startUnlock()).toBe(false);
    expect(signerCancel.unlock).not.toHaveBeenCalled();
    await srvCancel.close();

    // Wrong passphrase path: startUnlock catches signer rejection and resolves false (stays wallet_locked).
    const dirWrong = home();
    seed(payDir(dirWrong), policy({ mainWallet: null, keychain: fileItem }), { now: () => NOW }).close();
    const signerWrong = {
      unlock: vi.fn(async () => { throw Object.assign(new Error('wallet_locked'), { code: 'wallet_locked' }); }),
      presence: vi.fn(async () => false),
      sign: vi.fn(),
    };
    const openPassWrong = vi.fn(async () => ({ ok: true, passphrase: 'wrong horse battery staple' }));
    const srvWrong = createServer({ home: dirWrong, rpc: { readContract: async () => 1_000_000n }, select: async () => ({ code: 'not_found' }),
      signer: signerWrong, openPassphrase: openPassWrong, now: () => NOW });
    expect(await srvWrong.startUnlock()).toBe(false);
    expect(signerWrong.unlock).toHaveBeenCalledWith('wrong horse battery staple');
    await srvWrong.close();

    // Non-file keystore never invokes openPassphrase on startUnlock.
    const dirDarwin = home();
    seed(payDir(dirDarwin), policy({ mainWallet: null, keychain: { service: 'org.aigora.pay.0123456789abcdef', account: WALLET } }), { now: () => NOW }).close();
    const signerDarwin = { unlock: vi.fn(async () => {}), presence: vi.fn(async () => true), sign: vi.fn() };
    const openPassDarwin = vi.fn(async () => ({ ok: true, passphrase: pass }));
    const srvDarwin = createServer({ home: dirDarwin, rpc: { readContract: async () => 1_000_000n }, select: async () => ({ code: 'not_found' }),
      signer: signerDarwin, openPassphrase: openPassDarwin, now: () => NOW });
    expect(await srvDarwin.startUnlock()).toBe(true);
    expect(openPassDarwin).not.toHaveBeenCalled();
    expect(signerDarwin.unlock).toHaveBeenCalledWith();
    await srvDarwin.close();
  });

  it('verifies file-keystore presence via openPassphrase after human approval in buy_service ask flow', async () => {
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
    // 1st openPassphrase (startUnlock) succeeds; 2nd (askHuman) unavailable -> approval_unavailable; 3rd cancelled -> presence_denied; 4th succeeds -> signed & delivered.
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
    expect(await srv.startUnlock()).toBe(true);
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
});
