# Security policy

Please report a vulnerability privately through this repository's **Security → Report a vulnerability** form
(GitHub Security Advisories / private vulnerability reporting) or by emailing **`legal@trionlabs.dev`**. Do not open a public issue for it.

Supported version: the latest published `@aigora/mcp`.

`AIGORA_API_KEY` (bounded to `<= 512` chars) is read from the environment and sent only as a Bearer header to the configured MCP URL (default `https://mcp.aigora.org/mcp`), which must
be `https://` unless it is localhost. In wallet mode, per-row discovery calls (`apiKeyForRow`) forward `AIGORA_API_KEY` only when the bridge origin exactly matches the target row's `mcpUrl` (never leaking a Mainnet key to Sepolia RC or vice versa). When a request fails in transport (network, HTTP status, startup), the bridge's own diagnostics and error replies carry
a fixed message and, when known, the HTTP status, never the upstream or transport error text. Error responses that the
MCP server itself returns in JSON-RPC pass through the bridge unchanged. `init` rewrites
your client config file owner-only (`0600` on macOS and Linux; on Windows the new file's inherited ACL entries are
removed with `icacls` before anything is written, and `init` fails if that does not succeed). It never adds a key, preserves
any existing `aigora.env` (including a key you configured yourself), custom `--url` override, and pinned `@aigora/mcp@x.y.z`
spec (automatically pinning `@aigora/mcp@0.4.2` when a local wallet exists), supports `init --client=all` across detected
clients without creating stray directories, refuses to silently overwrite existing hosted
HTTP/SSE `aigora` entries, and fails closed on malformed `aigora.args` or `--url` values. A URL with a username or password is refused.

## Opt-in local burner wallet (`@aigora/mcp wallet`)

When you explicitly opt in via `npx -y @aigora/mcp@0.4.2 wallet init` from an interactive local terminal, `@aigora/mcp` creates
a dedicated petty-cash burner EOA (`<= 5 USDC` total window cap, `<= 1 USDC/24h` rolling daily cap, `<= 0.10 USDC/call`
automatic-payment threshold — higher single calls within the daily/total caps require explicit human browser approval;
`wallet caps --renew` starts a new window; `--days` bounded `1..7`; `wallet sweep` enforces strict EIP-55 checksum validation
on mixed-case recipients, echoes recipient/amount/network before confirmation, and recovers USDC via native CELO or Mainnet
CIP-64 USDC fee currency; `wallet retire` verifies BOTH zero USDC and zero native CELO balances via strict `eth_getBalance`
hex validation before prompting unless `--force`, failing closed on `rpc_unavailable` or `balance_nonzero`, while `--force`
warns pre-prompt and preserves the keystore intact; `0 CELO` gas for x402 payments) stored
in your OS keystore (`macOS Keychain`, Linux `/usr/bin/secret-tool` / `/bin/secret-tool`, Windows DPAPI, or an explicit `0600`
AES-256-GCM + `scrypt` passphrase keystore).
Storage verification enforces durable local filesystems before key generation and ledger open (macOS `/bin/df -T apfs,hfs` with
minimal env, Linux ext4/xfs/btrfs/ZFS/F2FS/bcachefs plus Fedora Silverblue `/home -> /var/home` canonicalization strictly above
`~/.aigora`, Windows ReparsePoint ancestor checks with verified-path sidecar delta tracking, and SQLite rollback journal magic checks
on hot `-journal` recovery).

**Process, protocol & trust boundaries:**
- During setup (`wallet init`), the interactive CLI generates the key, writes it to the keystore, and verifies key derivation.
- At runtime (`run`), private key bytes live only inside the isolated `pay-signer` child process (scrubbed env allowlist,
  AD-15 strict allowlist runtime isolation rejecting ANY non-empty `NODE_OPTIONS` — wallet-mode `run` degrades cleanly
  to the read-only walletless bridge without loading key/pay code while keeping reserved payment tools blocked `-32601`,
  and key-touching `wallet` subcommands refuse with exit `1`; clear `NODE_OPTIONS` with `"env": { "NODE_OPTIONS": "" }`
  if exported by your shell/IDE — and any `execArgv` other than `--disable-sigusr1`; the signer binds `valid_before`,
  processes IPC lines sequentially with `reader.on('error')` cleanup, clears `signingStarted` only on explicit
  `preSignRefused` errors before signing, and verifies both active policy window and `policy_sha256` inside
  `markSigned`'s `BEGIN IMMEDIATE` SQLite transaction, while the parent `server.js` enforces the union of `inFlightRows`
  against on-chain USDC balance to prevent concurrent funding TOCTOU races; the signer makes no network calls, though no
  OS-level network sandbox is applied). Both OS keystores (macOS Keychain, Linux `secret-tool`, Windows DPAPI) and
  `--keystore file` unlock lazily on first `buy_service` (never prompting on `initialize`, returning distinct
  `approval_unavailable`/`unlock_cancelled`/`passphrase_incorrect` codes) and retry cleanly on subsequent `buy_service`
  calls after a refusal, cancel, timeout, or signer restart (zero popups on `wallet_status`/frozen/expired).
- Keys never leave the local machine and never reach the remote MCP server. All 4 local payment tool names (`wallet_status`,
  `quote_service`, `buy_service`, `get_purchase`) are reserved in **both walletless and wallet modes**: remote `tools/list`
  replies attempting to shadow them (including paginated pages or case/whitespace/NFKC/combining-mark/Default_Ignorable/control/bidi
  tricks) are hard-rejected, and `tools/call` for reserved names is never forwarded to remote. Malformed remote JSON-RPC
  replies fail closed with a fixed error (`Malformed remote JSON-RPC response`) without leaking parser/upstream text.
  Negotiated MCP `protocolVersion` is propagated to `StreamableHTTPClientTransport` on `initialize`. During remote
  `mcp.aigora.org` outages, admitted paying hosts (`hostAdmitted`) degrade gracefully to the local payment tools for
  balance/recovery access while read/intent-only hosts still receive the upstream error.
- **Two-tier x402 boundary (`Provisional AD-410`):** Tier 1 (`aigora_curated`) supports repeat auto-pay under caps,
  same-ID recovery, and `{ signal }` abort propagation across `prepare`/`refreshTerms`/`pay`/`recover`; Tier 2
  (`standard_x402`) probes via DNS-pinned public HTTPS (refusing private IPs, redirects, and proxy env vars), independently
  verifies on-chain ERC-8004 `ownerOf`/`tokenURI`/`getAgentWallet` and `tokenURI` endpoint membership for catalog lookups
  (failing closed with `payee_mismatch` before unlock/approval if `quote.payTo !== (agentWallet ?? owner)`), rejects
  non-`GET`/`POST` catalog HTTP methods with `invalid_method`, requires explicit `127.0.0.1` human approval with a
  no-recovery warning, untruncated `Host` row (up to 253 chars), `…` truncation markers, and normalized `Extra headers (N)`
  (`content-type: application/json` parity on `POST`+body) on EVERY call, never auto-pays, never writes to `approvals`,
  binds the exact request URL and extra headers into `termsHash`/`inputDigest`, and reports `payment: "seller_reported"`
  + `paymentVerified: false`. `npx @aigora/mcp validate <url>` runs 7 read-only compatibility checks without keys, signing,
  or spend (including Origin-bearing 402 `PAYMENT-REQUIRED` consistency checks and strict lowercase `eip155:<chainId>`).
- Target-bound `buy_service` / `get_purchase` calls enforce strict client JSON-RPC `msg.id` validation, block concurrent
  duplicate or number-vs-string (`1` vs `"1"`) ID collisions (`activeTargetIds`), cancel in-flight calls directly via
  `createPayHost` (including numeric `id: 0` and clean teardown on shutdown), gate `get_purchase` `retryOriginal` strictly
  on active network rows, active policy checks, and live abort signals, scope private delivery disclosure to the explicit
  `disclose({ purchaseId })`, clamp provider responses structurally to valid JSON within `8192` UTF-8 bytes
  (`untrusted_provider_data`), and bound chain RPC checks to `3s` with `rpc_unavailable` refusal and finalized
  `USDC.authorizationState` reconciliation.
- Local browser approval and passphrase screens render seller/provider fields inside isolated `<dl>/<bdi>` rows with
  control/bidi sanitization, send `Referrer-Policy`/`Cross-Origin-*` headers, cancel immediately via `pagehide` beacon on
  tab close, and invoke absolute Linux `/usr/bin` or `/bin` paths for `xdg-open` and `secret-tool`.
  Loopback URLs (`http://127.0.0.1:<port>/#<capability>`) assume a single-user desktop environment because the URL is
  passed to the OS browser launcher in argv; on shared multi-user Linux hosts, use `--keystore file` so every approval
  also requires your passphrase.
- Document/descriptor fetches and optional non-blocking background `AIGORA_RECEIPT_FEEDBACK_URL` attestations (guarded
  by durable cross-row `(chain_id, payment_tx_hash)` single-use tracking) use DNS-pinned public HTTPS only (refusing
  private IPs, non-443 ports, redirects, and proxy env vars); x402 seller calls use HTTPS with TLS hostname verification
  and `redirect: 'error'`. Remote `https://mcp.aigora.org/mcp` is trusted for the `self_agent_identity` profile
  projection returned by `get_agent_profile`.
- Published `@aigora/mcp` tarballs carry zero runtime npm dependencies and single-copy verified bundles with exact
  versions in `dist/THIRD_PARTY_LICENSES.txt`; all three workspace packages (`packages/{sdk,pay,mcp}`) pass 100%
  `checkJs` typechecking (`npm run typecheck`), automated CI and release workflows enforce `npm audit --audit-level=high`
  plus `packages/mcp/dist` drift guards, manual pre-release verification checks `npm audit --audit-level=low` (`0`
  vulnerabilities), and `0.4.3+` targets OIDC `--provenance` with `slsa.dev/provenance` unconditionally required on
  readback (`0.1.0`, `0.1.2`, `0.2.1`, `0.3.0`, `0.3.1`, and `0.4.2` were published via owner 2FA without provenance).

Please include exact OS, Node version, and repro steps when reporting any keystore, signer-isolation, spend-cap,
plugin-distribution, or bridge vulnerability via GitHub Security Advisories or `legal@trionlabs.dev`.
