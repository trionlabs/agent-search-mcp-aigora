import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer } from './fixtures/mcpServer.mjs';

// Standalone round-trip against the local fixture MCP server (test/fixtures/mcpServer.mjs).
// Drives both pass-through (no local wallet) and multiplexed (local burner wallet present) sessions.

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @type {{ url: string, close: () => Promise<unknown>, getArrived: Promise<unknown> }} */ let fixture;
/** @type {import('node:child_process').ChildProcess | undefined} */ let bridge;
/** @type {import('node:child_process').ChildProcess | undefined} */ let muxBridge;
/** @type {string[]} */ const tempHomes = [];

beforeAll(async () => {
  fixture = await startFixtureServer();
}, 20_000);

afterAll(async () => {
  bridge?.kill();
  muxBridge?.kill();
  await fixture?.close();
  for (const dir of tempHomes) rmSync(dir, { recursive: true, force: true });
});

function rpc(child, msg) {
  child.stdin.write(JSON.stringify(msg) + '\n');
}

/** Collect newline-delimited JSON-RPC replies off the bridge's stdout until `id` shows up. */
function replyFor(child, id, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no reply for id ${id}; got: ${buf.slice(0, 400)}`)), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === id) {
            clearTimeout(timer);
            child.stdout.off('data', onData);
            resolve(msg);
            return;
          }
        } catch {
          /* partial line — keep buffering */
        }
      }
    };
    child.stdout.on('data', onData);
  });
}

describe('stdio ⇄ streamable-http round-trip against local fixture MCP server', () => {
  it('initialize, tools/list, tools/call and clean shutdown flow through the pass-through bridge without a wallet', async () => {
    const cleanHome = mkdtempSync(path.join(tmpdir(), 'aigora-mcp-roundtrip-clean-'));
    tempHomes.push(cleanHome);
    bridge = spawn(process.execPath, ['bin/mcp.js', 'run', '--url', fixture.url], {
      cwd: PKG_ROOT,
      env: { ...process.env, HOME: cleanHome, USERPROFILE: cleanHome, NODE_OPTIONS: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const bridgeErr = [];
    bridge.stderr.on('data', (c) => bridgeErr.push(c.toString()));

    rpc(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'roundtrip-test', version: '0.7.5' } },
    });
    const init = await replyFor(bridge, 1);
    expect(init.result?.serverInfo?.name).toBeTruthy();

    rpc(bridge, { jsonrpc: '2.0', method: 'notifications/initialized' });
    rpc(bridge, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = await replyFor(bridge, 2);
    const names = (tools.result?.tools ?? []).map((t) => t.name);
    expect(names).toEqual(['find_agent']);
    expect(names).not.toContain('wallet_status');
    expect(names).not.toContain('quote_service');

    rpc(bridge, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'find_agent', arguments: { query: 'x' } } });
    const call = await replyFor(bridge, 3);
    expect(call).toMatchObject({ id: 3, result: { content: [{ type: 'text', text: 'fixture:x' }] } });

    rpc(bridge, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'find_agent', arguments: {} } });
    const invalidCall = await replyFor(bridge, 4);
    expect(invalidCall).toMatchObject({
      id: 4,
      result: { isError: true, content: [{ type: 'text', text: expect.stringContaining('-32602') }] },
    });
    expect(invalidCall.result.content[0].text).toContain('query');

    rpc(bridge, { jsonrpc: '2.0', id: 5, method: 'nonexistent/method' });
    const unknownMethod = await replyFor(bridge, 5);
    expect(unknownMethod).toMatchObject({ id: 5, error: { code: -32601 } });

    await fixture.getArrived;
    bridge.stdin.end();
    const [code] = await once(bridge, 'close');
    expect(code).toBe(0);
    expect(bridgeErr.join('').trim().split('\n')).toEqual([`[aigora-mcp] bridging stdio ⇄ ${fixture.url}`]);
  }, 30_000);

  it('multiplexes local wallet_status/quote_service/buy_service/get_purchase with remote tools when a local wallet exists', async () => {
    const walletHome = mkdtempSync(path.join(tmpdir(), 'aigora-mcp-roundtrip-wallet-'));
    tempHomes.push(walletHome);
    const { runWalletCli } = await import(new URL('../dist/wallet-cli.js', import.meta.url).href);
    const keyStoreItems = new Map();
    const keyStore = {
      backend: 'darwin',
      add: async (item, key) => { keyStoreItems.set(`${item.service}|${item.account}`, key); },
      read: async (item) => {
        const k = keyStoreItems.get(`${item.service}|${item.account}`);
        if (!k) throw Object.assign(new Error('wallet_not_set_up'), { code: 'wallet_not_set_up' });
        return k;
      },
      deleteCommand: (item) => `security delete-generic-password -s ${item.service} -a ${item.account}`,
    };
    const code = await runWalletCli(['init'], {
      env: { ...process.env, HOME: walletHome, USERPROFILE: walletHome, DISPLAY: ':0' },
      out: () => {},
      err: () => {},
      keyStore,
      io: {
        env: {},
        platform: 'darwin',
        stdinTTY: true,
        stdoutTTY: true,
        isSandbox: async () => false,
        aqua: async () => true,
        prompt: async (c) => c,
        ask: async () => 'yes',
        presence: async () => true,
      },
      runHost: async () => {},
    });
    expect(code).toBe(0);

    muxBridge = spawn(process.execPath, ['bin/mcp.js', 'run', '--url', fixture.url], {
      cwd: PKG_ROOT,
      env: { ...process.env, HOME: walletHome, USERPROFILE: walletHome, NODE_OPTIONS: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stderrChunks = [];
    muxBridge.stderr.on('data', (c) => stderrChunks.push(c.toString()));

    rpc(muxBridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '0.7.5' } },
    });
    const init = await replyFor(muxBridge, 1);
    expect(init.result?.serverInfo?.name).toBeTruthy();

    rpc(muxBridge, { jsonrpc: '2.0', method: 'notifications/initialized' });
    rpc(muxBridge, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = await replyFor(muxBridge, 2);
    const names = (tools.result?.tools ?? []).map((t) => t.name);
    expect(names).toContain('find_agent');
    expect(names).toContain('wallet_status');
    expect(names).toContain('quote_service');
    expect(names).toContain('buy_service');
    expect(names).toContain('get_purchase');

    rpc(muxBridge, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wallet_status', arguments: {} } });
    const statusReply = await replyFor(muxBridge, 3);
    const statusPayload = JSON.parse(statusReply.result.content[0].text);
    const policy = JSON.parse(readFileSync(path.join(walletHome, '.aigora', 'pay', 'policy.json'), 'utf8'));
    expect(statusPayload.address).toBe(policy.wallet);
    expect(statusPayload.network).toBe('celo-mainnet');

    rpc(muxBridge, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'find_agent', arguments: { query: 'y' } } });
    const remoteCall = await replyFor(muxBridge, 4);
    expect(remoteCall).toMatchObject({ id: 4, result: { content: [{ type: 'text', text: 'fixture:y' }] } });

    rpc(muxBridge, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'find_agent', arguments: {} } });
    const invalidRemoteCall = await replyFor(muxBridge, 5);
    expect(invalidRemoteCall).toMatchObject({
      id: 5,
      result: { isError: true, content: [{ type: 'text', text: expect.stringContaining('-32602') }] },
    });
    expect(invalidRemoteCall.result.content[0].text).toContain('query');

    rpc(muxBridge, { jsonrpc: '2.0', id: 6, method: 'nonexistent/method' });
    const unknownRemoteMethod = await replyFor(muxBridge, 6);
    expect(unknownRemoteMethod).toMatchObject({ id: 6, error: { code: -32601 } });
    expect(stderrChunks.join('')).toContain('with local burner wallet');
  }, 30_000);
});
