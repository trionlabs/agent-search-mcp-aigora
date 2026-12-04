import { getAddress, keccak256, toBytes } from 'viem';

export function canonicalSelfAgentPath(url) {
  const parsed = new URL(String(url || '/'), 'http://aigora.local');
  return `${parsed.pathname}${parsed.search}`;
}

/** Self Agent ID official request hash; body must be the exact bytes sent over HTTP. */
export function selfAgentRequestHash({ timestamp, method, url, body = '' }) {
  const bodyHash = keccak256(toBytes(String(body)));
  return keccak256(toBytes(`${timestamp}${String(method).toUpperCase()}${canonicalSelfAgentPath(url)}${bodyHash}`));
}

/**
 * Build the official x-self-agent-* headers with an injected wallet/runtime signer. This helper never
 * accepts or stores a private key; viem accounts, HSMs, or remote agents can supply signMessage.
 */
export async function createSelfAgentHeaders({ agentAddress, method, url, body = '', signMessage, timestamp = Date.now() }) {
  if (typeof signMessage !== 'function') throw new TypeError('signMessage is required');
  const address = getAddress(agentAddress);
  const ts = String(timestamp);
  const hash = selfAgentRequestHash({ timestamp: ts, method, url, body });
  const signature = await signMessage({ message: { raw: hash } });
  return {
    'x-self-agent-address': address,
    'x-self-agent-signature': signature,
    'x-self-agent-timestamp': ts,
  };
}

/** Sign the exact challenge returned by Aigora's selfAgentLink prepare action. */
export async function signSelfAgentLinkChallenge({ message, signMessage }) {
  if (typeof signMessage !== 'function') throw new TypeError('signMessage is required');
  if (typeof message !== 'string' || !message.startsWith('Aigora Self Agent ID Link\nVersion: 1\n')) throw new TypeError('invalid Aigora link challenge');
  return signMessage({ message });
}
