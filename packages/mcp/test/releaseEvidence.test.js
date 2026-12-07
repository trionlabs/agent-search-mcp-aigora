import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { DEFAULT_MCP_URL } from '../src/bridge.js';

const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

// AD-372 §2 / OA-102: a published version freezes its default authority. The release evidence records it, so a
// later bridge.js change (custom domain, recreated service) fails here instead of silently diverging from npm.
it('the release evidence binds the published default MCP URL and preserves historical 0.1.x, 0.2.x, 0.3.x, and 0.4.0..0.4.1 evidence', async () => {
  const pkg = await read('../package.json');
  expect(pkg.version).toBe('0.4.2');
  expect(pkg.repository?.directory).toBe('packages/mcp');
  expect(pkg.dependencies).toEqual({});
  expect(pkg.optionalDependencies).toBeUndefined();

  for (const historical of ['0.1.0', '0.1.1', '0.1.2', '0.2.0', '0.2.1', '0.2.2', '0.3.0', '0.3.1', '0.3.2', '0.4.0', '0.4.1']) {
    const rec = await read(`../release/${historical}.json`);
    expect(rec.package).toBe(`@aigora/mcp@${historical}`);
  }
  for (const publishedVer of ['0.2.1', '0.3.0', '0.3.1', '0.4.2']) {
    const rec = await read(`../release/${publishedVer}.json`);
    expect(rec.status).toBe('published');
    expect(rec.publish_method).toBe('owner-2fa-no-provenance');
  }
  const published031 = await read('../release/0.3.1.json');
  expect(published031.published_at).toBe('2026-12-05T10:51:44.370Z');
  const published042 = await read('../release/0.4.2.json');
  expect(published042.published_at).toBe('2026-12-06T22:31:30.082Z');
  for (const candidateVer of ['0.3.2', '0.4.0', '0.4.1']) {
    const rec = await read(`../release/${candidateVer}.json`);
    expect(rec).toMatchObject({
      package: `@aigora/mcp@${candidateVer}`,
      status: 'candidate',
      default_mcp_url: 'https://mcp.aigora.org/mcp',
    });
  }

  const evidence = await read(`../release/${pkg.version}.json`);
  expect(evidence.package).toBe('@aigora/mcp@0.4.2');
  expect(evidence.status).toBe('published');
  expect(evidence.publish_method).toBe('owner-2fa-no-provenance');
  expect(evidence.published_at).toBe('2026-12-06T22:31:30.082Z');
  expect(evidence.runtime_dependencies).toBe(0);
  expect(evidence.unpacked_bytes).toBeLessThan(3_000_000);
  expect(evidence.default_mcp_url).toBe('https://mcp.aigora.org/mcp');
  expect(evidence.default_mcp_url).toBe(DEFAULT_MCP_URL);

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
