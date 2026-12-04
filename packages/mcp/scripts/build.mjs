import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(PACKAGE_ROOT, 'dist');
const CHUNKS = [
  { entry: join(PACKAGE_ROOT, 'src', 'cli.js'), out: join(DIST, 'cli.js'), cjsShim: false },
  { entry: join(PACKAGE_ROOT, 'src', 'walletCli.js'), out: join(DIST, 'wallet-cli.js'), cjsShim: true },
  { entry: join(PACKAGE_ROOT, 'src', 'payServer.js'), out: join(DIST, 'pay-server.js'), cjsShim: true },
  { entry: join(PACKAGE_ROOT, 'src', 'paySigner.js'), out: join(DIST, 'pay-signer.js'), cjsShim: true },
];
const BUNDLED_PACKAGES = [
  '@modelcontextprotocol/sdk',
  '@noble/curves',
  '@noble/hashes',
  '@scure/base',
  '@scure/bip32',
  '@scure/bip39',
  '@x402/core',
  '@x402/evm',
  'abitype',
  'ajv',
  'ajv-formats',
  'content-type',
  'eventsource-parser',
  'fast-deep-equal',
  'fast-uri',
  'isows',
  'json-schema-traverse',
  'ox',
  'pkce-challenge',
  'viem',
  'ws',
  'zod',
  'zod-to-json-schema',
];

await mkdir(DIST, { recursive: true });

const actualPackages = new Set();
const packageSampleFiles = new Map();

for (const chunk of CHUNKS) {
  const result = await build({
    entryPoints: [chunk.entry],
    outfile: chunk.out,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    minify: true,
    legalComments: 'eof',
    metafile: true,
    nodePaths: [join(PACKAGE_ROOT, 'node_modules')],
    ...(chunk.cjsShim
      ? {
          banner: {
            js: "import { createRequire as __aigoraCreateRequire } from 'node:module'; const require = __aigoraCreateRequire(import.meta.url);",
          },
        }
      : {}),
  });

  for (const input of Object.keys(result.metafile.inputs)) {
    const marker = 'node_modules/';
    const at = input.lastIndexOf(marker);
    if (at < 0) continue;
    const parts = input.slice(at + marker.length).split('/');
    const pkgName = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    actualPackages.add(pkgName);
    if (!packageSampleFiles.has(pkgName)) {
      packageSampleFiles.set(pkgName, resolve(PACKAGE_ROOT, input));
    }
  }
}

const actual = [...actualPackages].sort();
const expected = [...BUNDLED_PACKAGES].sort();
if (JSON.stringify(actual) !== JSON.stringify(expected)) {
  throw new Error(`bundled dependency set changed: expected ${expected.join(', ')}, got ${actual.join(', ')}`);
}

const notices = [
  'Aigora MCP — bundled third-party license notices',
  '',
  ...(await Promise.all(
    BUNDLED_PACKAGES.map(async (name) => {
      const { packageDir, packageJson } = await findPackage(name, packageSampleFiles.get(name));
      const license = await readLicenseText(packageDir, packageJson);
      const version = packageJson.version;
      return [
        '='.repeat(80),
        `${name}@${version}`,
        '='.repeat(80),
        license.trim(),
        '',
      ].join('\n');
    }),
  )),
].join('\n');
await writeFile(join(DIST, 'THIRD_PARTY_LICENSES.txt'), notices, 'utf8');

async function readLicenseText(packageDir, packageJson) {
  for (const filename of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'COPYING']) {
    const candidate = join(packageDir, filename);
    try {
      await access(candidate);
      return await readFile(candidate, 'utf8');
    } catch {
      // try next candidate
    }
  }
  return `License: ${packageJson.license ?? 'Unknown'} (declared in package.json; no LICENSE file shipped in package tarball)`;
}

async function findPackage(name, sampleFile) {
  let packageDir = sampleFile
    ? dirname(sampleFile)
    : dirname(fileURLToPath(import.meta.resolve(name)));
  while (true) {
    const candidate = join(packageDir, 'package.json');
    try {
      const packageJson = JSON.parse(await readFile(candidate, 'utf8'));
      if (packageJson.name === name) return { packageDir, packageJson };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = dirname(packageDir);
    if (parent === packageDir) throw new Error(`package root not found: ${name}`);
    packageDir = parent;
  }
}
