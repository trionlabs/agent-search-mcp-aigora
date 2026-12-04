import { describe, expect, it } from 'vitest';
import { KYC_GATEWAY_ABI, SELF_SESSION_AUTH_ABI } from '../src/index.js';

const functionNames = (abi) => abi
  .filter((item) => item.type === 'function')
  .map((item) => item.name);

describe('AD-093 verifier read ABI', () => {
  it('exports the exact shared signed-session inspection surface', () => {
    expect(functionNames(SELF_SESSION_AUTH_ABI)).toEqual([
      'SESSION_VALIDITY',
      'sessionAuthorizationDigest',
      'isSessionConsumed',
    ]);
    expect(functionNames(KYC_GATEWAY_ABI)).toEqual([
      'hasToken',
      'validUntil',
      'isRevoked',
      'SESSION_VALIDITY',
      'sessionAuthorizationDigest',
      'isSessionConsumed',
    ]);
  });
});
