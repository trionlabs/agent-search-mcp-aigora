import { expect, it } from 'vitest';
import { verifyDocsParity } from '../scripts/docsParity.mjs';

it('the README, docs, and bundled skill match the package install contract', async () => {
  await expect(verifyDocsParity()).resolves.toBeUndefined();
});
