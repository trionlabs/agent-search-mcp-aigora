import { describe, expect, it, vi } from 'vitest';
import { createSelfAgentHeaders, selfAgentRequestHash, signSelfAgentLinkChallenge } from '../src/index.js';

const AGENT = '0x1111111111111111111111111111111111111111';

describe('Self Agent ID request signing', () => {
  it('signs the raw official hash and emits only the three protocol headers', async () => {
    const signMessage = vi.fn(async () => '0xsigned');
    const headers = await createSelfAgentHeaders({ agentAddress: AGENT, method: 'post', url: 'https://aigora.run/mcp?x=1', body: '{}', timestamp: 123, signMessage });
    expect(headers).toEqual({
      'x-self-agent-address': AGENT,
      'x-self-agent-signature': '0xsigned',
      'x-self-agent-timestamp': '123',
    });
    expect(signMessage).toHaveBeenCalledWith({ message: { raw: selfAgentRequestHash({ timestamp: '123', method: 'POST', url: '/mcp?x=1', body: '{}' }) } });
  });

  it('binds signatures to exact body bytes', () => {
    expect(selfAgentRequestHash({ timestamp: '1', method: 'POST', url: '/mcp', body: '{}' }))
      .not.toBe(selfAgentRequestHash({ timestamp: '1', method: 'POST', url: '/mcp', body: '{ }' }));
  });

  it('signs only a versioned Aigora link challenge as text', async () => {
    const signMessage = vi.fn(async () => '0xlink');
    const message = 'Aigora Self Agent ID Link\nVersion: 1\nNonce: c1';
    await expect(signSelfAgentLinkChallenge({ message, signMessage })).resolves.toBe('0xlink');
    expect(signMessage).toHaveBeenCalledWith({ message });
    await expect(signSelfAgentLinkChallenge({ message: 'sign anything', signMessage })).rejects.toThrow('invalid Aigora link challenge');
  });
});
