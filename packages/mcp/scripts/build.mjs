import { realpathSync } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = resolve(PACKAGE_ROOT, '..');
const MCP_NODE_MODULES = realpathSync(join(PACKAGE_ROOT, 'node_modules'));
const SDK_SRC = realpathSync(join(PACKAGES_DIR, 'sdk', 'src'));
const MCP_PACKAGE_JSON = realpathSync(join(PACKAGE_ROOT, 'package.json'));
const DIST = join(PACKAGE_ROOT, 'dist');
const MCP_PKG = JSON.parse(await readFile(MCP_PACKAGE_JSON, 'utf8'));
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
  'jsonc-parser',
  'ox',
  'pkce-challenge',
  'viem',
  'ws',
  'zod',
  'zod-to-json-schema',
];

/**
 * Force bare package imports from sibling source trees (`packages/sdk/src`, `packages/pay/src`,
 * `packages/mcp/src`) to resolve from `packages/mcp/node_modules` so esbuild never bundles
 * duplicate copies across sibling `node_modules` directories. Also marks pure barrel modules
 * (`packages/sdk/src/*`, `@x402/core`, `@x402/evm`) as side-effect-free so `wallet-cli.js` and
 * `pay-signer.js` tree-shake unused x402/zod schemas, and trims `packages/mcp/package.json`
 * imports in bundled chunks down to `{ version }`.
 */
const singleNodeModulesPlugin = {
  name: 'aigora-single-node-modules',
  setup(buildApi) {
    const mcpNodeModulesPrefix = `${MCP_NODE_MODULES}${sep}`;
    const sdkSrcPrefix = `${SDK_SRC}${sep}`;
    const x402CorePrefix = `${join(MCP_NODE_MODULES, '@x402', 'core')}${sep}`;
    const x402EvmPrefix = `${join(MCP_NODE_MODULES, '@x402', 'evm')}${sep}`;

    buildApi.onLoad({ filter: /package\.json$/ }, (args) => {
      try {
        if (realpathSync(args.path) === MCP_PACKAGE_JSON) {
          return {
            contents: JSON.stringify({ version: MCP_PKG.version }),
            loader: 'json',
          };
        }
      } catch {
        // Not MCP's own package.json; fall through to default loader.
      }
      return null;
    });

    const realpathCache = new Map();
    const cachedRealpath = (target) => {
      if (!target) return '';
      if (realpathCache.has(target)) return realpathCache.get(target);
      let resolved = '';
      try {
        resolved = realpathSync(target);
      } catch {
        resolved = '';
      }
      realpathCache.set(target, resolved);
      return resolved;
    };

    buildApi.onResolve({ filter: /.*/ }, async (args) => {
      if (isBuiltin(args.path) || args.pluginData?.fromSingleRoot) return null;
      const isBare = /^[^./]/.test(args.path);
      const importerReal = cachedRealpath(args.importer);
      const inMcpNodeModules = importerReal.startsWith(mcpNodeModulesPrefix);
      const reroot = isBare && !inMcpNodeModules;
      const maybePure = !inMcpNodeModules
        || importerReal.startsWith(x402CorePrefix)
        || importerReal.startsWith(x402EvmPrefix)
        || args.path.startsWith('@x402/');
      if (!reroot && !maybePure) return null;
      const resolveDir = reroot ? PACKAGE_ROOT : args.resolveDir;
      // The UMD build uses runtime-relative require() which cannot survive a single-file bundle.
      const source = args.path === 'jsonc-parser' ? 'jsonc-parser/lib/esm/main.js' : args.path;
      const result = await buildApi.resolve(source, {
        resolveDir,
        kind: args.kind,
        pluginData: { fromSingleRoot: true },
      });
      if (result.errors.length > 0 || !result.path) return null;

      const targetReal = cachedRealpath(result.path) || result.path;
      const pureSideEffectFree = targetReal.startsWith(sdkSrcPrefix)
        || targetReal.startsWith(x402CorePrefix)
        || targetReal.startsWith(x402EvmPrefix);

      if (pureSideEffectFree) return { ...result, sideEffects: false };
      if (reroot) return result;
      return null;
    });
  },
};

await mkdir(DIST, { recursive: true });

const actualPackages = new Set();
const packageDirs = new Map();
const packageInfos = new Map();
const mcpNodeModulesPrefix = `${MCP_NODE_MODULES}${sep}`;

for (const chunk of CHUNKS) {
  const result = await build({
    entryPoints: [chunk.entry],
    outfile: chunk.out,
    absWorkingDir: PACKAGE_ROOT,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    minify: true,
    legalComments: 'eof',
    metafile: true,
    plugins: [singleNodeModulesPlugin],
    nodePaths: [MCP_NODE_MODULES],
    ...(chunk.cjsShim
      ? {
          banner: {
            js: "import { createRequire as __aigoraCreateRequire } from 'node:module'; const require = __aigoraCreateRequire(import.meta.url);",
          },
        }
      : {}),
  });

  for (const input of Object.keys(result.metafile.inputs)) {
    const normalizedInput = input.replace(/\\/g, '/');
    const marker = 'node_modules/';
    const at = normalizedInput.lastIndexOf(marker);
    if (at < 0) continue;
    const parts = normalizedInput.slice(at + marker.length).split('/');
    const pkgName = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
    const absInput = realpathSync(resolve(PACKAGE_ROOT, input));
    const found = await findPackage(pkgName, absInput);
    const realPkgDir = realpathSync(found.packageDir);

    if (!realPkgDir.startsWith(mcpNodeModulesPrefix)) {
      throw new Error(
        `bundled package "${pkgName}" resolved outside packages/mcp/node_modules: ${realPkgDir} (from ${chunk.out})`,
      );
    }

    actualPackages.add(pkgName);
    if (!packageDirs.has(pkgName)) packageDirs.set(pkgName, new Set());
    packageDirs.get(pkgName).add(realPkgDir);
    if (!packageInfos.has(pkgName)) {
      packageInfos.set(pkgName, { packageDir: realPkgDir, packageJson: found.packageJson });
    }
  }
}

const duplicates = [...packageDirs.entries()]
  .filter(([, dirs]) => dirs.size > 1)
  .map(([name, dirs]) => `${name}: ${[...dirs].join(' vs ')}`);
if (duplicates.length > 0) {
  throw new Error(`duplicate bundled third-party package copies detected:\n${duplicates.join('\n')}`);
}

const actual = [...actualPackages].sort();
const expected = [...BUNDLED_PACKAGES].sort();
if (JSON.stringify(actual) !== JSON.stringify(expected)) {
  throw new Error(`bundled dependency set changed: expected ${expected.join(', ')}, got ${actual.join(', ')}`);
}

await verifyLockfileAlignment(actual, packageInfos);

const licenseEntries = await Promise.all(
  actual.map(async (name) => {
    const info = packageInfos.get(name);
    if (!info) throw new Error(`missing package metadata for ${name}`);
    const { packageDir, packageJson } = info;
    const version = packageJson.version;
    if (typeof version !== 'string' || version.length === 0) {
      throw new Error(`missing exact version for bundled package: ${name}`);
    }
    const license = await readLicenseText(packageDir, packageJson);
    const declaredLicense = typeof packageJson.license === 'string' ? packageJson.license : 'Unknown';
    return { name, version, declaredLicense, license: license.trim() };
  }),
);

const notices = [
  `Aigora MCP (${MCP_PKG.version}) — bundled third-party license notices`,
  '',
  'Bundled packages (single-copy verified):',
  ...licenseEntries.map(({ name, version, declaredLicense }) => `- ${name}@${version} (${declaredLicense})`),
  '',
  ...licenseEntries.map(({ name, version, license }) => [
    '='.repeat(80),
    `${name}@${version}`,
    '='.repeat(80),
    license,
    '',
  ].join('\n')),
].join('\n');
await writeFile(join(DIST, 'THIRD_PARTY_LICENSES.txt'), notices, 'utf8');

async function verifyLockfileAlignment(bundledNames, infos) {
  const lockSpecs = [
    { label: 'packages/mcp/package-lock.json', path: join(PACKAGES_DIR, 'mcp', 'package-lock.json'), required: true },
    { label: 'packages/pay/package-lock.json', path: join(PACKAGES_DIR, 'pay', 'package-lock.json'), required: true },
    { label: 'packages/sdk/package-lock.json', path: join(PACKAGES_DIR, 'sdk', 'package-lock.json'), required: true },
  ];
  const lockfiles = await Promise.all(
    lockSpecs.map(async (spec) => ({
      ...spec,
      json: JSON.parse(await readFile(spec.path, 'utf8')),
    })),
  );

  const bundledSet = new Set(bundledNames);
  const mismatches = [];
  for (const name of bundledNames) {
    const expectedVersion = infos.get(name)?.packageJson?.version;
    for (const lock of lockfiles) {
      const entries = lockfileVersionsFor(lock.json, name, bundledSet);
      if (lock.label.startsWith('packages/mcp/') && entries.length === 0) {
        mismatches.push(`${name}: missing from ${lock.label} (expected ${expectedVersion})`);
        continue;
      }
      for (const entry of entries) {
        if (entry.version !== expectedVersion) {
          mismatches.push(
            `${name}: ${lock.label} (${entry.pkgPath}) has ${entry.version}, expected ${expectedVersion}`,
          );
        }
      }
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`bundled package lockfile version drift detected:\n${mismatches.join('\n')}`);
  }
}

function lockfileVersionsFor(lockJson, targetName, bundledSet) {
  const found = [];
  for (const [pkgPath, meta] of Object.entries(lockJson.packages ?? {})) {
    if (!pkgPath || !meta || meta.link === true || typeof meta.version !== 'string') continue;
    const segments = pkgPath.split('node_modules/').filter(Boolean).map((s) => s.replace(/\/$/, ''));
    if (segments.length === 0) continue;
    const name = segments[segments.length - 1];
    if (name !== targetName) continue;
    // Check top-level entries AND any nested copy inside a bundled package; skip unbundled server-only subtrees (e.g. express/body-parser).
    const ancestors = segments.slice(0, -1);
    if (ancestors.length > 0 && !ancestors.some((ancestor) => bundledSet.has(ancestor))) continue;
    found.push({ pkgPath, version: meta.version });
  }
  return found;
}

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
