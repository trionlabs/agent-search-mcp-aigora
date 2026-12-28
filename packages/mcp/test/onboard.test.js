import { expect, it, vi } from 'vitest';
import { execute, parseArgs } from '../src/cli.js';
import { LOCAL_PAY_TOOLS, startBridge } from '../src/bridge.js';
import { startPayBridge } from '../src/payServer.js';

it('does not repurpose the discovery credential of another deployment for serve-pay', async () => {
  const makePayHost = vi.fn(() => ({ host: {} }));
  const server = await startPayBridge({
    localOnly: true, env: { AIGORA_MCP_URL: 'https://other.invalid/mcp', AIGORA_API_KEY: 'test-only' },
    makePayHost, makeLocal: () => ({ start: async () => {}, close: async () => {} }),
  });
  try { expect(makePayHost).toHaveBeenCalledWith(expect.objectContaining({ apiKey: null })); }
  finally { await server.close(); }
});

it.each(['onboard', 'serve-pay'])('guards %s before loading any wallet code or touching client files', async cmd => {
  expect(parseArgs([cmd])).toEqual({ cmd });
  expect(parseArgs([cmd, '--yes'])).toMatchObject({ cmd: 'invalid' });
  expect(parseArgs([cmd, '--help'])).toEqual({ cmd: 'help' });
  const err = vi.fn();
  expect(await execute({ cmd }, { nodeVersion: '22', err })).toBe(1);
  expect(err).toHaveBeenLastCalledWith(expect.stringContaining('Node.js 24+'));
  expect(await execute({ cmd }, { nodeVersion: 'invalid', err })).toBe(1);
  expect(await execute({ cmd }, { nodeVersion: '26.4.0', env: { NODE_OPTIONS: '--inspect' }, err })).toBe(1);
  expect(err).toHaveBeenLastCalledWith(expect.stringContaining('runtime_unsafe'));
  expect(await execute({ cmd }, { env: { NODE_OPTIONS: '--inspect' }, err })).toBe(1);
  expect(err).toHaveBeenLastCalledWith(expect.stringContaining('runtime_unsafe'));
});

it('serves just the four local tools to admitted clients, with no remote transport or unknown call forwarding', async () => {
  const local = { onmessage: null, start: vi.fn(), send: vi.fn(async msg => {}), close: vi.fn() };
  const makeRemote = vi.fn();
  const callTool = vi.fn(async () => ({ content: [] }));
  const bridge = await startBridge({
    localOnly: true, makeLocal: () => local, makeRemote, onWarn: vi.fn(),
    localTools: { listTools: () => LOCAL_PAY_TOOLS.map(name => ({ name })), isAdmittedHost: name => name === 'claude-code', callTool },
  });
  const send = (method, params = {}) => local.onmessage({ id: 1, method, params, jsonrpc: '2.0' });
  const last = () => local.send.mock.lastCall[0];
  try {
    expect(makeRemote).not.toHaveBeenCalled();
    send('initialize', { clientInfo: { name: 'cursor' }, protocolVersion: 123 });
    expect(last().result.protocolVersion).toBe('2025-03-26');
    send('tools/list');
    expect(last().result.tools).toEqual([]);
    send('tools/call', { name: 'buy_service' });
    expect(last().result.isError).toBe(true);
    expect(JSON.parse(last().result.content[0].text)).toMatchObject({
      code: 'host_unsupported',
      retryable: false,
      message: expect.stringMatching(/cursor.*claude-desktop.*read\/intent-only/i),
      nextStep: expect.stringMatching(/claude-code.*codex.*opencode.*openclaw.*antigravity/i),
    });
    send('initialize', { clientInfo: { name: 'claude-code' }, protocolVersion: '2025-03-26' });
    expect(last().result.serverInfo.name).toBe('aigora-pay');
    send('tools/list');
    expect(last().result.tools.map(t => t.name)).toEqual(LOCAL_PAY_TOOLS);
    send('tools/call', { name: 'find_agent' });
    expect(last().error.code).toBe(-32601);
    expect(callTool).not.toHaveBeenCalled();
    send('tools/call', { name: 'wallet_status' });
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());
  } finally { await bridge.close(); }
});
