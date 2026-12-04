import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { DEFAULT_MCP_URL } from '../src/bridge.js';

const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

// AD-372 §2 / OA-102: a published version freezes its default authority. The release evidence records it, so a
// later bridge.js change (custom domain, recreated service) fails here instead of silently diverging from npm.
it('the release evidence binds the published default MCP URL and preserves 0.1.0 and 0.2.0 evidence', async () => {
  const pkg = await read('../package.json');
  expect(pkg.version).toBe('0.2.1');
  expect(pkg.dependencies).toEqual({});
  expect(pkg.optionalDependencies).toBeUndefined();

  const legacy010 = await read('../release/0.1.0.json');
  expect(legacy010.package).toBe('@aigora/mcp@0.1.0');
  const legacy020 = await read('../release/0.2.0.json');
  expect(legacy020.package).toBe('@aigora/mcp@0.2.0');

  const evidence = await read(`../release/${pkg.version}.json`);
  expect(evidence.package).toBe('@aigora/mcp@0.2.1');
  expect(evidence.runtime_dependencies).toBe(0);
  expect(evidence.unpacked_bytes).toBeLessThan(3_000_000);
  expect(evidence.default_mcp_url).toBe(DEFAULT_MCP_URL);
});
