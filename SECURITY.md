# Security policy

Please report a vulnerability privately through this repository's **Security → Report a vulnerability** form
(GitHub Security Advisories / private vulnerability reporting) or by emailing **`legal@trionlabs.dev`**. Do not open a public issue for it.

Supported version: the latest published `@aigora/mcp` (`0.7.4` release line).

`AIGORA_API_KEY` (bounded to `<= 512` chars) is read from the environment and sent only as a Bearer header to the configured MCP URL (default `https://mcp.aigora.org/mcp`), which must
be `https://` unless it is localhost. In wallet mode, per-row discovery calls (`apiKeyForRow`) forward `AIGORA_API_KEY` only when the bridge origin exactly matches the target row's `mcpUrl` (never leaking a Mainnet key to Sepolia RC or vice versa). `npx -y @aigora/mcp@0.7.4 discover` is strictly read-only and anonymous: it never reads wallet files, never forwards `AIGORA_API_KEY`, and enforces a bounded streaming byte cap. When a request fails in transport (network, HTTP status, startup), the bridge's own diagnostics and error replies carry
a fixed message and, when known, the HTTP status, never the upstream or transport error text. Error responses that the
MCP server itself returns in JSON-RPC pass through the bridge unchanged. `init` rewrites
your client config file owner-only (`0600` on macOS and Linux; on Windows the new file's inherited ACL entries are
removed with `icacls` before anything is written, and `init` fails if that does not succeed). It never adds a key, preserves
any existing `aigora.env` (including a key you configured yourself), custom `--url` override, and pinned `@aigora/mcp@x.y.z`
spec (automatically pinning `@aigora/mcp@0.7.4` when a local wallet exists), supports `init --client=all` across detected
clients without creating stray directories, refuses to silently overwrite existing hosted
HTTP/SSE `aigora` entries, and fails closed on malformed `aigora.args` or `--url` values. A URL with a username or password is refused.

## Opt-in local burner wallet (`@aigora/mcp onboard` / `wallet`)

When you explicitly opt in via `npx -y @aigora/mcp@0.7.4 onboard` (or `wallet init`) from your own terminal (Node.js 24+), `@aigora/mcp` creates
a dedicated petty-cash burner EOA (`<= 5 USD` total window cap, `<= 1 USD/24h` rolling daily cap, `<= 0.10 USD/call`
limit across Celo Mainnet native **USDC**, **USD₮**, and **USA₮**; new wallets default to `approvalMode: "auto"`, which pays reviewed Aigora services within these limits without asking and refuses any call above the per-call limit; `wallet caps --approval-mode browser` turns local browser approval on, and wallets created with `0.6.0` or earlier keep it;
`wallet caps --renew` starts a new window; `--days` bounded `1..7`; burst auto-freeze at `5` payments in `60s`;
`wallet sweep --to <0xAddress> [--asset USDC|USDT|USAT]` enforces strict EIP-55 checksum validation
on mixed-case recipients, echoes recipient/amount/network before confirmation, and recovers funds via native CELO or Mainnet
CIP-64 token fee currency with ERC-8021 `aigora` app attribution suffix; `wallet retire` verifies USDC, USD₮, USA₮, and native CELO balances are ALL `0` via strict balance checks
before prompting unless `--force`, failing closed on `rpc_unavailable` or `balance_nonzero`, while `--force`
warns pre-prompt and preserves the keystore intact; `0 CELO` gas for exact x402 payments) stored
in your OS keystore (`macOS Keychain` with per-read OS prompts, Linux `/usr/bin/secret-tool` / `/bin/secret-tool`, Windows DPAPI, or an explicit `0600`
AES-256-GCM + `scrypt` passphrase keystore). Without a desktop keystore, for example over SSH, the default is `file-auto`: an **unencrypted** `0600` key file (`~/.aigora/pay/keystore.key.json`) readable by your user account. Non-macOS OS keystores lack per-process read prompts, so the deposited `<= 5 USD` balance remains the real worst-case bound.
Storage verification enforces durable local filesystems before key generation, ledger open, and cached-result writes (macOS `/bin/df -T apfs,hfs` with
minimal env, Linux ext4/xfs/btrfs/ZFS/F2FS/bcachefs plus Fedora Silverblue `/home -> /var/home` canonicalization strictly above
`~/.aigora`, Windows ReparsePoint ancestor checks with verified-path sidecar delta tracking, and SQLite rollback journal magic checks
on hot `-journal` recovery).

**Process, protocol & trust boundaries:**
- During setup (`onboard` / `wallet init`), the CLI rejects agent shells and CI unless you pass both `--headless` and `--allow-assistant`, rejects non-TTY stdin unless you pass `--headless`, and refuses temporary container storage (`overlayfs`, `tmpfs`). It then generates the key, writes it to the keystore, and verifies key derivation. Optional first-party curated service pre-approval during `onboard` is strictly opt-in (`[y/N]`, default `N`) and scoped exclusively to the 6 pinned first-party profiles in `profiles.json` (`origin === "https://agents.aigora.org"`, `selfAgentId === "197"`, verified on-chain).
- At runtime (`run` / `serve-pay`), private key bytes live only inside the isolated `pay-signer` child process (scrubbed env allowlist,
  AD-15 strict allowlist runtime isolation rejecting ANY non-empty `NODE_OPTIONS` — wallet-mode `run` degrades cleanly
  to the read-only walletless bridge without loading key/pay code while keeping reserved payment tools blocked `-32601`,
  and key-touching `wallet`/`onboard`/`serve-pay` subcommands refuse with exit `1`; clear `NODE_OPTIONS` with `"env": { "NODE_OPTIONS": "" }`
  if exported by your shell/IDE — and any `execArgv` other than `--disable-sigusr1`; the signer validates `(verifyingContract, domain.name, domain.version)` strictly against the exact allowlisted Celo token asset, binds `valid_before`,
  processes IPC lines sequentially with `reader.on('error')` cleanup, clears `signingStarted` only on explicit
  `preSignRefused` errors before signing, and verifies both active policy window and `policy_sha256` inside
  `markSigned`'s `BEGIN IMMEDIATE` SQLite transaction, while the parent `server.js` enforces the union of `inFlightRows`
  against on-chain token balance to prevent concurrent funding TOCTOU races; the signer makes no network calls, though no
  OS-level network sandbox is applied). Both OS keystores (macOS Keychain, Linux `secret-tool`, Windows DPAPI) and
  `--keystore file` unlock lazily on first `buy_service` (never prompting on `initialize`, `wallet_status`, or `quote_service`, returning distinct
  `approval_unavailable`/`unlock_cancelled`/`passphrase_incorrect` codes) and retry cleanly on subsequent `buy_service`
  calls after a refusal, cancel, timeout, or signer restart (zero popups on `wallet_status`/frozen/expired).
- Admitted paying MCP clients (`PAY_CLIENTS`): `claude-code`, `codex-mcp-client`, `opencode`, `openclaw`, `openclaw-bundle-mcp`, `antigravity-client`, `antigravity`. Client names are self-reported. `cursor`, `claude-desktop`, and `claude-ai` remain read/intent-only (no local payment tools even when a local wallet exists).
- Keys never leave the local machine and never reach the remote MCP server. All 4 local payment tool names (`wallet_status`,
  `quote_service`, `buy_service`, `get_purchase`) are reserved in **both walletless and wallet modes**: remote `tools/list`
  replies attempting to shadow them (including paginated pages or case/whitespace/NFKC/combining-mark/Default_Ignorable/control/bidi
  tricks) are hard-rejected, and `tools/call` for reserved names is never forwarded to remote. Malformed remote JSON-RPC
  replies fail closed with a fixed error (`Malformed remote JSON-RPC response`) without leaking parser/upstream text.
  Negotiated MCP `protocolVersion` is propagated to `StreamableHTTPClientTransport` on `initialize`. During remote
  `mcp.aigora.org` outages, admitted paying hosts (`hostAdmitted`) degrade gracefully to the local payment tools for
  balance/recovery access while read/intent-only hosts still receive the upstream error.
- **Three-tier x402 boundary:** Tier 1 (`aigora_verified_native`) pays automatically under caps in `auto` mode, with
  same-ID recovery, and `{ signal }` abort propagation across `prepare`/`refreshTerms`/`pay`/`recover`. Tier 2 (`verified_external`: verified on-chain payee and Self Agent ID) needs a single-use `confirmQuote` or a seller you added with `wallet allow`. Tier 3 (`unverified_external`) is refused unless you enable it with `wallet caps --tier3`, and then needs `confirmQuote` and `allowUnverified: true`. `confirmQuote` is passed by the AI client, so it proves unchanged terms, not human consent. Both tiers use
  (`standard_x402`) probes via DNS-pinned public HTTPS (refusing private IPs, redirects, and proxy env vars), independently
  verifies on-chain ERC-8004 `ownerOf`/`tokenURI`/`getAgentWallet` (pinned 3 blocks behind `latest` with hash verification) and `tokenURI` endpoint membership for catalog lookups
  (failing closed with `payee_mismatch` if `quote.payTo !== agentWallet`, or `payee_not_set` if no agent wallet is registered), rejects
  non-`GET`/`POST` catalog HTTP methods with `invalid_method`, and in `browser` mode requires `127.0.0.1` human approval on every call with a
  no-recovery warning, untruncated `Host` row (up to 253 chars), exact token symbol and contract address, `…` truncation markers, and normalized `Extra headers (N)`
  (`content-type: application/json` parity on `POST`+body). It never writes to `approvals`,
  binds the exact request URL and extra headers into `termsHash`/`inputDigest`, and reports `payment: "seller_reported"`
  + `paymentVerified: false`. `upto` quotes require Celo Mainnet USDC v2 with the pinned Permit2 proxy/facilitator, an explicit `maxAmountUsdc`, and a pre-existing Permit2 allowance (setup creates none), reconciling finalized `chargedAtomic` on-chain via `get_purchase`. `npx -y @aigora/mcp@0.7.4 validate <url>` runs 7 read-only compatibility checks without keys, signing, or spend.
- **Paid result delivery & isolated cache (`Provisional AD-419`):** Local MCP `buy_service` and `get_purchase` wire replies are bounded to **`65,536` UTF-8 bytes** (`64 KiB`), while `quote_service` remains capped at **`8,192` UTF-8 bytes**. Full paid results (`<= 1 MiB` Tier 1, `<= 256 KiB` Tier 2) are persisted atomically as `0600` JSON files (`trust: "untrusted_provider_data"`, zero secret/auth/tx-hash fields) inside sibling **`~/.aigora/results/<purchaseId>.json`** (strictly outside `~/.aigora/pay/`, `0700` dir, `O_NOFOLLOW` + `fstat` checks, Win32 owner ACL, 24h TTL, 50-file / 32 MiB cap, bound to `(wallet, chainId, walletEpoch, clientName, purchaseId)` plus ledger ownership, purged on `wallet retire`), readable offline in UTF-8-safe chunks via `get_purchase({ purchaseId, offset, limit })`.
- **Verified local funding visibility (`Provisional AD-419`):** On Celo Mainnet (`42220`), `wallet_status` derives deterministic `checksumAddress` and `funding` links strictly from `policySha256`-verified `view.address` and hardcoded URL constants, automatically suppressing `funding` (`fundingEligible: false`) whenever the wallet is frozen, expired, unreadable, has pending payments, or exceeds the `$5` balance warning.
- Target-bound `buy_service` / `get_purchase` calls enforce strict client JSON-RPC `msg.id` validation, block concurrent
  duplicate or number-vs-string (`1` vs `"1"`) ID collisions (`activeTargetIds`), cancel in-flight calls directly via
  `createPayHost` (including numeric `id: 0` and clean teardown on shutdown), gate `get_purchase` `retryOriginal` strictly
  on active network rows, active policy checks, and live abort signals, scope private delivery disclosure to the explicit
  `disclose({ purchaseId })`, and bound chain RPC checks to `3s` with `rpc_unavailable` refusal and finalized per-asset
  `authorizationState` reconciliation.
- Local browser approval and passphrase screens render seller/provider fields inside isolated `<dl>/<bdi>` rows with
  control/bidi sanitization, send `Referrer-Policy`/`Cross-Origin-*` headers, cancel immediately via `pagehide` beacon on
  tab close, and invoke absolute Linux `/usr/bin` or `/bin` paths for `xdg-open` and `secret-tool`.
  Loopback URLs (`http://127.0.0.1:<port>/#<capability>`) assume a single-user desktop environment because the URL is
  passed to the OS browser launcher in argv; on shared multi-user Linux hosts, use `--keystore file` so every approval
  also requires your passphrase.
- Receipts are off by default in `0.7.4+` (set `AIGORA_RECEIPT_FEEDBACK_URL=default` to opt in; in `0.7.3` receipts default on unless set to `""`). When enabled, after a delivered Tier 1 purchase, the wallet sends a signed receipt (wallet address, seller, service, payment transaction, amount, response time and score) to Aigora. Document/descriptor fetches and these background attestations (guarded
  by durable cross-row `(chain_id, payment_tx_hash)` single-use tracking) use DNS-pinned public HTTPS only (refusing
  private IPs, non-443 ports, redirects, and proxy env vars); x402 seller calls use HTTPS with TLS hostname verification
  and `redirect: 'error'`. Remote `https://mcp.aigora.org/mcp` is trusted for the `self_agent_identity` profile
  projection returned by `get_agent_profile`.
- Published `@aigora/mcp` tarballs carry zero runtime npm dependencies and single-copy verified bundles with exact
  versions in `dist/THIRD_PARTY_LICENSES.txt`; automated CI and release workflows enforce `npm audit --audit-level=high`,
  `npm run typecheck`, `npm test`, `npm run verify:release`, and `npm run test:plugin`.

Please include exact OS, Node version, and repro steps when reporting any keystore, signer-isolation, spend-cap,
plugin-distribution, or bridge vulnerability via GitHub Security Advisories or `legal@trionlabs.dev`.
