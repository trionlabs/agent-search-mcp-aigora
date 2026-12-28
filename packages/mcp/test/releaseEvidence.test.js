import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { DEFAULT_MCP_URL } from '../src/bridge.js';

const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

// AD-372 §2 / OA-102: a published version freezes its default authority. The release evidence records it, so a
// later bridge.js change (custom domain, recreated service) fails here instead of silently diverging from npm.
it('the release evidence binds the default MCP URL and preserves 0.1.0..0.7.4 evidence', async () => {
  const pkg = await read('../package.json');
  expect(pkg.version).toBe('0.7.5');
  expect(pkg.engines?.node).toBe('>=24');
  expect(pkg.repository?.directory).toBe('packages/mcp');
  expect(pkg.dependencies).toEqual({});
  expect(pkg.optionalDependencies).toBeUndefined();

  const legacy010 = await read('../release/0.1.0.json');
  expect(legacy010.package).toBe('@aigora/mcp@0.1.0');
  const legacy020 = await read('../release/0.2.0.json');
  expect(legacy020.package).toBe('@aigora/mcp@0.2.0');
  const legacy021 = await read('../release/0.2.1.json');
  expect(legacy021.package).toBe('@aigora/mcp@0.2.1');
  const legacy022 = await read('../release/0.2.2.json');
  expect(legacy022.package).toBe('@aigora/mcp@0.2.2');
  const legacy030 = await read('../release/0.3.0.json');
  expect(legacy030.package).toBe('@aigora/mcp@0.3.0');
  const published031 = await read('../release/0.3.1.json');
  expect(published031).toMatchObject({
    package: '@aigora/mcp@0.3.1',
    status: 'published',
    published_at: '2026-12-05T10:51:44.370Z',
    publish_method: 'owner-2fa-no-provenance',
  });
  const legacy032 = await read('../release/0.3.2.json');
  expect(legacy032).toMatchObject({
    package: '@aigora/mcp@0.3.2',
    status: 'candidate',
    default_mcp_url: 'https://mcp.aigora.org/mcp',
  });
  const legacy040 = await read('../release/0.4.0.json');
  expect(legacy040).toMatchObject({
    package: '@aigora/mcp@0.4.0',
    status: 'candidate',
    default_mcp_url: 'https://mcp.aigora.org/mcp',
  });
  const legacy041 = await read('../release/0.4.1.json');
  expect(legacy041).toMatchObject({
    package: '@aigora/mcp@0.4.1',
    status: 'candidate',
    default_mcp_url: 'https://mcp.aigora.org/mcp',
  });

  const evidence042 = await read('../release/0.4.2.json');
  expect(evidence042.package).toBe('@aigora/mcp@0.4.2');
  expect(evidence042.status).toBe('published');
  expect(evidence042.published_at).toBe('2026-12-06T22:31:30.082Z');
  expect(evidence042.publish_method).toBe('owner-2fa-no-provenance');
  expect(evidence042.runtime_dependencies).toBe(0);
  expect(evidence042.unpacked_bytes).toBeLessThan(3_000_000);
  expect(evidence042.default_mcp_url).toBe('https://mcp.aigora.org/mcp');
  expect(evidence042.default_mcp_url).toBe(DEFAULT_MCP_URL);

  const published050 = await read('../release/0.5.0.json');
  expect(published050).toMatchObject({
    package: '@aigora/mcp@0.5.0',
    status: 'published',
    published_at: '2026-12-14T12:48:04.368Z',
    publish_method: 'owner-2fa-no-provenance',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });

  const published051 = await read('../release/0.5.1.json');
  expect(published051).toMatchObject({
    package: '@aigora/mcp@0.5.1',
    status: 'published',
    published_at: '2026-12-14T15:26:02.716Z',
    publish_method: 'owner-2fa-no-provenance',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });

  const published052 = await read('../release/0.5.2.json');
  expect(published052).toMatchObject({
    package: '@aigora/mcp@0.5.2',
    status: 'published',
    published_at: '2026-12-14T15:56:59.440Z',
    publish_method: 'owner-2fa-no-provenance',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });

  const published053 = await read('../release/0.5.3.json');
  expect(published053).toMatchObject({
    package: '@aigora/mcp@0.5.3',
    status: 'published',
    published_at: '2026-12-14T18:31:45.941Z',
    publish_method: 'owner-2fa-no-provenance',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });

  const candidate060 = await read('../release/0.6.0.json');
  expect(candidate060).toMatchObject({
    package: '@aigora/mcp@0.6.0', status: 'candidate', runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });

  const candidate071 = await read('../release/0.7.1.json');
  expect(candidate071).toMatchObject({
    package: '@aigora/mcp@0.7.1', status: 'candidate', runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });

  const published072 = await read('../release/0.7.2.json');
  expect(published072).toMatchObject({
    package: '@aigora/mcp@0.7.2',
    status: 'published',
    published_at: '2026-12-22T11:43:46.238Z',
    publish_method: 'owner-2fa-no-provenance',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });
  expect(published072.unpacked_bytes).toBeLessThan(3_000_000);

  const published073 = await read('../release/0.7.3.json');
  expect(published073).toMatchObject({
    package: '@aigora/mcp@0.7.3',
    status: 'published',
    published_at: '2026-12-24T01:07:46.056Z',
    publish_method: 'owner-2fa-no-provenance',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });
  expect(published073.unpacked_bytes).toBeLessThan(3_000_000);

  const published074 = await read('../release/0.7.4.json');
  expect(published074).toMatchObject({
    package: '@aigora/mcp@0.7.4',
    status: 'published',
    published_at: '2026-12-28T19:09:09.319Z',
    publish_method: 'owner-2fa-no-provenance',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
  });
  expect(published074.unpacked_bytes).toBeLessThan(3_000_000);

  const candidate075 = await read(`../release/${pkg.version}.json`);
  expect(candidate075).toMatchObject({
    package: '@aigora/mcp@0.7.5',
    status: 'candidate',
    runtime_dependencies: 0,
    default_mcp_url: DEFAULT_MCP_URL,
    registry_preflight: {
      checked_on: '2026-12-28',
      result: 'not_published',
    },
  });
  expect(candidate075.unpacked_bytes).toBeLessThan(3_000_000);

  // Built dist chunks must not leak stale version strings or the retired raw Cloud Run URL, and must carry exact third-party versions.
  const [srcPayServer, distCli, distPayServer, distPaySigner, distWalletCli, licenses] = await Promise.all([
    readFile(new URL('../src/payServer.js', import.meta.url), 'utf8'),
    readFile(new URL('../dist/cli.js', import.meta.url), 'utf8'),
    readFile(new URL('../dist/pay-server.js', import.meta.url), 'utf8'),
    readFile(new URL('../dist/pay-signer.js', import.meta.url), 'utf8'),
    readFile(new URL('../dist/wallet-cli.js', import.meta.url), 'utf8'),
    readFile(new URL('../dist/THIRD_PARTY_LICENSES.txt', import.meta.url), 'utf8'),
  ]);
  expect(srcPayServer).not.toContain('InMemoryTransport');
  expect(distPayServer).not.toContain('InMemoryTransport');
  for (const chunk of [distCli, distPayServer, distPaySigner, distWalletCli]) {
    expect(chunk).not.toContain('"0.7.4"');
    expect(chunk).not.toContain('"0.7.3"');
    expect(chunk).not.toContain('"0.7.2"');
    expect(chunk).not.toContain('"0.6.0"');
    expect(chunk).not.toContain('"0.5.3"');
    expect(chunk).not.toContain('"0.5.2"');
    expect(chunk).not.toContain('"0.5.1"');
    expect(chunk).not.toContain('"0.5.0"');
    expect(chunk).not.toContain('"0.4.2"');
    expect(chunk).not.toContain('"0.4.1"');
    expect(chunk).not.toContain('"0.4.0"');
    expect(chunk).not.toContain('"0.3.2"');
    expect(chunk).not.toContain('"0.3.1"');
    expect(chunk).not.toContain('"0.3.0"');
    expect(chunk).not.toContain('"0.2.2"');
    expect(chunk).not.toContain('"0.2.1"');
    expect(chunk).not.toContain('aigora-prd-mcp-vfl5n4ujkq');
  }
  expect(distPaySigner).not.toContain('node:https');
  expect(distCli).toContain('https://mcp.aigora.org/mcp');
  expect(licenses).toContain(`Aigora MCP (${pkg.version})`);
  expect(licenses).toMatch(/viem@\d+\.\d+\.\d+/);
  expect(licenses).toMatch(/zod@\d+\.\d+\.\d+/);
  expect(licenses).toMatch(/@modelcontextprotocol\/sdk@\d+\.\d+\.\d+/);
});
