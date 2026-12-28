import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INIT_COMMANDS } from '../src/clientConfig.js';
import pkg from '../package.json' with { type: 'json' };

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The README, docs, and bundled skill must name the package's pinned setup/discover commands and every client
 * install command. The aigora.org web snippets mirror initSnippet byte for byte; that parity is checked in the
 * Aigora monorepo against the published package. */
export async function verifyDocsParity() {
  const [readme, docs, skill] = await Promise.all([
    readFile(join(PACKAGE_ROOT, 'README.md'), 'utf8'),
    readFile(join(PACKAGE_ROOT, 'docs', 'index.md'), 'utf8'),
    readFile(join(PACKAGE_ROOT, 'skills', 'aigora-mcp.md'), 'utf8'),
  ]);
  const onboard = `npx -y @aigora/mcp@${pkg.version} onboard`;
  const discover = `npx -y @aigora/mcp@${pkg.version} discover`;
  if (![readme, docs, skill].every((text) => text.includes(onboard))) {
    throw new Error('release verification failed: pinned onboarding commands');
  }
  if (![readme, docs, skill].every((text) => text.includes(discover))) {
    throw new Error('release verification failed: pinned discover command');
  }
  for (const [client, command] of Object.entries(INIT_COMMANDS)) {
    if (!readme.includes(command)) throw new Error(`release verification failed: README ${client} command`);
    if (!docs.includes(command)) throw new Error(`release verification failed: docs ${client} command`);
  }
}
