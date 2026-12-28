import { describe, expect, it } from 'vitest';
import {
  AIGORA_ERC8021_CODE,
  ERC_8021_MARKER,
  appendErc8021Suffix,
  fromErc8021Suffix,
  toErc8021Suffix,
} from '../src/index.js';

// Verified byte-for-byte against `@celo/attribution-tags@0.7.0` / `ox/erc8021` Attribution.toDataSuffix({ codes: ['aigora'] }).
const EXPECTED_AIGORA_SUFFIX = '0x6169676f7261060080218021802180218021802180218021';

describe('ERC-8021 Schema-0 attribution suffix (Provisional AD-418)', () => {
  it('encodes the canonical aigora app suffix byte-for-byte with ox/erc8021', () => {
    expect(AIGORA_ERC8021_CODE).toBe('aigora');
    expect(toErc8021Suffix()).toBe(EXPECTED_AIGORA_SUFFIX);
    expect(toErc8021Suffix('aigora')).toBe(EXPECTED_AIGORA_SUFFIX);
    expect(toErc8021Suffix(['aigora'])).toBe(EXPECTED_AIGORA_SUFFIX);
    expect(EXPECTED_AIGORA_SUFFIX.endsWith(`00${ERC_8021_MARKER}`)).toBe(true);
  });

  it('round-trips single and multiple attribution codes and rejects malformed inputs', () => {
    expect(fromErc8021Suffix(EXPECTED_AIGORA_SUFFIX)).toEqual({ schemaId: 0, codes: ['aigora'] });

    const multi = toErc8021Suffix(['aigora', 'celo_app']);
    expect(fromErc8021Suffix(multi)).toEqual({ schemaId: 0, codes: ['aigora', 'celo_app'] });

    expect(() => toErc8021Suffix([])).toThrow('erc8021_invalid_codes');
    expect(() => toErc8021Suffix(['Bad-Upper'])).toThrow('erc8021_invalid_codes');
    expect(() => toErc8021Suffix(['a,b'])).toThrow('erc8021_invalid_codes');
    expect(fromErc8021Suffix('0xa9059cbb')).toBeNull();
    expect(fromErc8021Suffix('not-hex')).toBeNull();
  });

  it('appends suffix cleanly to ERC-20 transfer calldata and is idempotent', () => {
    const erc20Transfer = '0xa9059cbb00000000000000000000000011111111111111111111111111111111111111110000000000000000000000000000000000000000000000000000000000002710';
    const tagged = appendErc8021Suffix(erc20Transfer, AIGORA_ERC8021_CODE);
    expect(tagged.startsWith(erc20Transfer)).toBe(true);
    expect(tagged.endsWith(EXPECTED_AIGORA_SUFFIX.slice(2))).toBe(true);
    expect(fromErc8021Suffix(tagged)).toEqual({ schemaId: 0, codes: ['aigora'] });
    expect(appendErc8021Suffix(tagged, AIGORA_ERC8021_CODE)).toBe(tagged);
    expect(() => appendErc8021Suffix('0x123')).toThrow('erc8021_invalid_data');
  });
});
