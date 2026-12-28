// Fixture seller for trusted selection: a row-MCP mock, a row-RPC mock and SDK-guarded documents.
// Every outbound call is recorded in `calls` so tests can check the allowlist and the order.
import { AGENT_DOC_ID, INPUT_SCHEMA, NOW, ORIGIN, OUTPUT_SCHEMA, OWNER, PAY_TO, REGISTRY, SERVICE_DOC_ID, USDC, sha } from './fixtures.js';
import { EXTRACT_V2, EXTRACT_V2_INPUT_SCHEMA, EXTRACT_V2_OUTPUT_SCHEMA } from './extractV2.js';

export const TOKEN_URI = 'https://metadata.example/agent.json';
const SEPOLIA = { chainId: 11142220, registry: REGISTRY, usdc: USDC, version: '1', price: '0.05', amount: '50000', payTo: PAY_TO,
  inputSchema: INPUT_SCHEMA, outputSchema: OUTPUT_SCHEMA, serviceDocId: SERVICE_DOC_ID, self: undefined };
/** The Extract v2 seller (agent 9993, H) on Mainnet, listed truthfully: version 2, price 0.01, Self 197 verified. */
export const MAINNET = { chainId: 42220, registry: EXTRACT_V2.registry, usdc: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', version: '2',
  price: '0.01', amount: EXTRACT_V2.amount, payTo: EXTRACT_V2.payTo, inputSchema: EXTRACT_V2_INPUT_SCHEMA,
  outputSchema: EXTRACT_V2_OUTPUT_SCHEMA, serviceDocId: EXTRACT_V2.serviceDocId,
  self: { self_agent_id: EXTRACT_V2.selfAgentId, registry: EXTRACT_V2.selfRegistry, verified: true } };

export function seller({ agentId = undefined, origin = undefined, now = () => NOW, chain = SEPOLIA } = {}) {
  const mainnet = chain.chainId === 42220;
  agentId ??= mainnet ? EXTRACT_V2.agentId : '1';
  origin ??= mainnet ? EXTRACT_V2.origin : ORIGIN;
  const agentDocId = !mainnet && agentId === '1' ? AGENT_DOC_ID : `${chain.chainId}_${chain.registry}_${agentId}`;
  const card = { method: 'POST', url: `${origin}/extract`, operation_id: 'extract', service_version: chain.version,
    input_schema: structuredClone(chain.inputSchema), output_schema: structuredClone(chain.outputSchema),
    seller_declaration: { descriptor_version: 1, origin, registration: { chain_id: chain.chainId, identity_registry: chain.registry, agent_id: agentId },
      payment: { protocol: 'x402', version: 2, scheme: 'exact', network: `eip155:${chain.chainId}`, asset: chain.usdc, decimals: 6,
        amount_atomic: chain.amount, pay_to: chain.payTo }, observed_at: NOW / 1000, price_provenance: null } };
  const metadata = { active: true, x402Support: true, services: [{ name: 'web', endpoint: card.url, version: chain.version }] };
  const profile = { agent_doc_id: agentDocId, agentId, name: 'Aigora Web Extract', chainId: chain.chainId, contract_addr: chain.registry, owner: OWNER,
    agent_wallet: chain.payTo, metadata: { dirty: false }, registration_pending: false,
    ...(chain.self ? { self_agent_identity: structuredClone(chain.self) } : {}),
    services: [{ service_doc_id: chain.serviceDocId, transport: 'x402', url: card.url, version: chain.version, price_usdc: chain.price }] };
  // Registry reads, plus the wallet's USDC balanceOf for status and funding checks.
  const registration = { ownerOf: OWNER, tokenURI: TOKEN_URI, getAgentWallet: chain.payTo, balanceOf: 1_000_000n };
  const calls = [];
  const fixture = { agentDocId, card, metadata, profile, registration, calls,
    reference: { agentDocId, serviceDocId: chain.serviceDocId },
    mcp: { async callTool(params, schema, options) {
      calls.push(['mcp', params, Object.keys(options ?? {})]);
      return fixture.profileResult();
    } },
    profileResult: () => ({ content: [{ type: 'text', text: JSON.stringify(profile) }] }),
    rpc: {
      async getChainId() { calls.push(['rpc', 'getChainId']); return chain.chainId; },
      async getBlock(opts) { calls.push(['rpc', 'getBlock']); return { number: opts?.blockNumber ?? 123n, hash: `0x${'d'.repeat(64)}`, timestamp: BigInt(Math.floor(now() / 1000)) }; },
      async readContract({ functionName }) {
        calls.push(['rpc', functionName]);
        const value = registration[functionName];
        if (value instanceof Error) throw value;
        return value;
      },
    },
    async readPublicDocument(target) {
      calls.push(['document', target.uri]);
      const text = JSON.stringify(target.kind === 'metadata' ? metadata : card);
      return { text, fetchedAt: now(), contentHash: sha(text), integrity: 'https' };
    },
  };
  return fixture;
}
