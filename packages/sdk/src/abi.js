import { parseAbi } from 'viem';

// Minimal ABI fragments for the tasksV2 lifecycle (AD-052), matching the deployed interfaces
// (contracts/src/interfaces/IAigoraFactory.sol / IEscrowBounty.sol / IContestBounty.sol). Human-readable
// signatures (viem parseAbi) — no forge artifact shipped, mirroring services/mcp/src/intents/abi.js.

export const ERC20_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

export const FACTORY_ABI = parseAbi([
  // AD-094 §3 — `address judge` sits between kycRequired and specURI (Direct only; `address(0)` =
  // hub.defaultJudge()). ContestParams deliberately gains NO judge field: Contest has no dispute path
  // and therefore no ruling authority (AD-052 §B / ADR-057).
  'struct PostParams { uint96 budget; uint64 applicationWindow; uint64 submissionWindow; uint64 reviewTimeout; bool requireVerifiedWorker; bool kycRequired; address judge; string specURI; }',
  'struct ContestParams { uint96 budget; uint64 entryWindow; uint64 selectionWindow; bool requireVerifiedWorker; bool kycRequired; string specURI; }',
  'function postTask(PostParams params) returns (address task)',
  'function postContest(ContestParams params) returns (address task)',
]);

// AD-013 / M1.8 — only the privacy-preserving boolean/expiry reads are client-facing. Issuance and
// revocation are privileged gateway operations and deliberately are not exposed as wallet builders.
export const KYC_GATEWAY_ABI = parseAbi([
  'function hasToken(address wallet) view returns (bool)',
  'function validUntil(address wallet) view returns (uint64)',
  'function isRevoked(address wallet) view returns (bool)',
  'function SESSION_VALIDITY() view returns (uint64)',
  'function sessionAuthorizationDigest(address wallet, bytes32 nonce, uint64 issuedAt, uint64 deadline) view returns (bytes32)',
  'function isSessionConsumed(address wallet, bytes32 nonce) view returns (bool)',
]);

// AD-093 — shared read surface implemented by both SelfNullifierBanList and KYCGateway. Callers
// construct/sign the canonical typed data locally; these reads are for release/audit introspection.
export const SELF_SESSION_AUTH_ABI = parseAbi([
  'function SESSION_VALIDITY() view returns (uint64)',
  'function sessionAuthorizationDigest(address wallet, bytes32 nonce, uint64 issuedAt, uint64 deadline) view returns (bytes32)',
  'function isSessionConsumed(address wallet, bytes32 nonce) view returns (bool)',
]);

// Direct (EscrowBountyImpl) clone lifecycle — the calls a poster/worker signs against the task clone.
export const ESCROW_ABI = parseAbi([
  'function applyForTask(uint256 workerAgentId, string proposalURI)',
  'function selectWorker(address applicant)',
  'function submitWork(string deliverableURI)',
  'function approveWork()',
  'function requestRevision(string feedbackURI)',
  'function withdrawApplication()',
  'function expireTask()',
  'function dispute(string reasonURI)',
  'function depositJudgeFee()',
  'function fileAppeal(string reasonURI)',
]);

// Contest (ContestBountyImpl) clone lifecycle (AD-052 §B — no judge/dispute).
export const CONTEST_ABI = parseAbi([
  'function submitEntry(uint256 workerAgentId, string workURI)',
  'function closeEntries()',
  'function selectWinner(address winner)',
  'function withdrawEntry()',
  'function expireContest()',
]);
