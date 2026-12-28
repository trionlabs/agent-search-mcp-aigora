// OA-453 rule defaults + Provisional AD-405 Wave 2 burner rules (PRD OQ-3, OQ-5; spine Q5).

const DAY_MS = 24 * 60 * 60 * 1000;

/** Cross-OS platforms (Provisional AD-405): macOS (`darwin`) uses `/usr/bin/security -T ""` with
 * per-read OS prompts; `linux` (`secret-tool` / `0600` AES-256-GCM fallback) and `win32` (PowerShell
 * DPAPI / `0600` AES-256-GCM fallback) lack per-process OS prompting so same-user reads are silent
 * (`<= 5 USDC` burner balance is the worst-case bound).
 * Sibling `packages/sdk/src/directNodeStore.js` enforces private local filesystems on `darwin`, `linux`,
 * and `win32` (excluding network/synced shares and container `overlayfs`/`tmpfs`). */
export const PLATFORMS = Object.freeze(['darwin', 'linux', 'win32']);

/** 5 unreleased (approved or signed) payments in a rolling 60 s freeze the wallet before the 6th.
 * A policy may only tighten this: fewer payments or a longer window. */
export const BURST = Object.freeze({ count: 5, windowSeconds: 60 });

/** The daily cap counts a rolling 24 h. A calendar day would need new code, not just a new value. */
export const DAY_WINDOW_MS = DAY_MS;

/** Suggested caps, also the v1 ceiling: 0.10 / 1 / 5 USDC (6 decimals) over at most 7 days. */
export const CAPS = Object.freeze({ perCallAtomic: '100000', dailyAtomic: '1000000', totalAtomic: '5000000', durationMs: 7 * DAY_MS });

/** 'stop' or 'ask'. A payment outside [validFromMs, validUntilMs) stops; nothing renews. */
export const ON_WINDOW_END = 'stop';

/** 'stop' or 'ask'. A listed price that differs from the quote stops. */
export const ON_PRICE_MISMATCH = 'stop';

/** Seller approvals count only inside the current window (Story 3.1 A3; the spine is silent). */
export const APPROVALS_END_WITH_WINDOW = true;

/** Env names that mark an assistant, CI, or sandbox shell for the AD-10 gate (OA-453 Rule 2). */
export const MARKERS = Object.freeze(['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PID', 'AI_AGENT', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED',
  'OPENCODE', 'OPENCODE_PID', 'OPENCLAW_SHELL', 'OPENCLAW_CLI', 'ANTIGRAVITY_AGENT', 'CI', 'DOCKER_CONTAINER', 'CODESPACES', 'GITPOD_WORKSPACE_ID']);

/** MCP clientInfo names that may use the paying tools (OA-453 + Provisional AD-405 + OA-771). Self-reported. */
export const CLIENTS = Object.freeze(['claude-code', 'codex-mcp-client', 'openclaw', 'openclaw-bundle-mcp', 'opencode', 'antigravity-client', 'antigravity']);

/** Explicitly excluded hosts (OA-453 Rule 1): never admitted even when custom clients are injected. */
export const REFUSED_CLIENTS = Object.freeze(['claude-ai', 'claude-desktop']);
