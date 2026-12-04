// Pure IPv4 deny table (no node: imports), shared by the Node document reader (directNodeDocuments.js)
// and the browser's (apps/web directRuntime.js), so the two never drift.
export const V4_BLOCKED = [
  [0x00000000, 8], // this network / unspecified
  [0x0a000000, 8], // RFC1918
  [0x64400000, 10], // carrier-grade NAT
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local + cloud metadata
  [0xac100000, 12], // RFC1918
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // TEST-NET-1
  [0xc0586300, 24], // deprecated 6to4 relay anycast
  [0xc0a80000, 16], // RFC1918
  [0xc6120000, 15], // benchmark network
  [0xc6336400, 24], // TEST-NET-2
  [0xcb007100, 24], // TEST-NET-3
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved + limited broadcast
];

export function inV4Cidr(value, base, prefix) {
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((value & mask) >>> 0) === ((base & mask) >>> 0);
}

/** True for a dotted-quad IPv4 literal in a blocked range (a WHATWG URL hostname is already canonical). */
export function isBlockedV4Literal(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host));
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some(octet => octet > 255)) return false;
  const value = (((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3]) >>> 0;
  return V4_BLOCKED.some(([base, prefix]) => inV4Cidr(value, base, prefix));
}
