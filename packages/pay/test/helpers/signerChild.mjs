// A real signer child process with a MOCKED key store (the SDK tests' synthetic key). argv: <pay dir>.
import { createSigner, runSigner } from '../../src/signer.js';
import { NOW, TEST_KEY } from './fixtures.js';

await runSigner(createSigner({ dir: process.argv[2], keyStore: { read: async () => TEST_KEY }, now: () => NOW }));
