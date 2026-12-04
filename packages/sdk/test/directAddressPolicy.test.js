import { expect, it } from 'vitest';
import * as direct from '../src/direct.js';

// R7: one IPv4 deny table for the Node document reader and the browser's (directRuntime publicHttps).
it.each(['0.0.0.1', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.0.0.8',
  '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.1', '224.0.0.1',
  '240.0.0.1', '255.255.255.255'])('blocks the non-public IPv4 literal %s', ip => {
  expect(direct.isBlockedV4Literal(ip)).toBe(true);
});

it.each(['8.8.8.8', '100.63.255.255', '100.128.0.0', '198.20.0.1', '172.32.0.1', 'example.org', '1.2.3', '256.1.1.1'])('does not block %s', host => {
  expect(direct.isBlockedV4Literal(host)).toBe(false);
});
