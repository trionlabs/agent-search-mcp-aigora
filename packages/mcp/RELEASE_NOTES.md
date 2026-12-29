# @aigora/mcp 0.7.5 — Hardening, Host Refusal Guidance, Dual-Hash Compat & OSS Hygiene

- **Actionable `serve-pay` / bridge refusals (`bridge.js`):** returns `isError: true` alongside structured `{ code, message, nextStep, retryable: false }` guidance on `host_unsupported` and `target_unavailable`, listing supported paying clients (`claude-code`, `codex`, `opencode`, `openclaw`, `antigravity`) and noting that `cursor` and `claude-desktop` are read/intent-only.
- **Refusal guidance & bridge error attribution fixes (`payHost.js`, `bridge.js`):** aligns `REFUSAL_GUIDANCE` keys with emitted refusal codes and attributes bridge errors accurately in stderr logs.
- **Node `< 24` startup warning on `init` (`cli.js`):** warns clearly when running `init` under Node.js `< 24` so users upgrade before enabling local wallet flows.
- **YouTube Summary v2 dual-hash compatibility (`profiles.json`, `preapprove.js`, `directSelection.js`):** accepts both `tube-summary-v2` canonical output schema hashes during seller transition while keeping strict hash verification intact.
- **OSS source & docs comment hygiene:** strips internal tracking IDs and monorepo sibling-path notes from tarball-bundled source and docs with zero behavioral changes.

# @aigora/mcp 0.7.4 — Partner Hardening Pack, Consent & Human-TTY Wallet Boundaries

- **Opt-in receipt feedback (`payServer.js`, `onboard.js`, `walletCli.js`):** off-chain receipt feedback telemetry defaults to OFF in `0.7.4+` unless opted in via `AIGORA_RECEIPT_FEEDBACK_URL=default` (`1`/`true`) or a custom `https://` URL, matching explicit setup and README disclosures across both interactive and headless paths.
- **Human-TTY enforcement on policy-loosening wallet actions (`packages/pay` `cli.js`, `ledger.js`):** `--headless` / `--allow-assistant` stay allowed on initial setup and rule-tightening actions (`wallet allow --remove`, lowering caps/days/burstCount, raising burstWindowSeconds, `--no-tier3`, `--approval-mode browser`, `--tier2-policy allowlist`) while `unfreeze`, `sweep`, `allow --add`, and any cap/mode loosening require a live interactive human terminal and typed challenge, protected against concurrent `caps` updates via `policy_changed` CAS inside `writePolicy`.
- **Actionable payment refusals & Tier 2 confirmation guidance (`payHost.js`):** payment refusals return `isError: true` with `{ message, nextStep, retryable }`; `buy_service` and `confirmation_required` instruct showing seller, price, asset, and `payTo` for explicit human approval before passing `confirmQuote`; 3-Tier multi-stablecoin (`USDC`/`USD₮`/`USA₮`) schemas and transport-category bridge errors (`bridge.js`) are clarified; external `README.md` / `--help` disclose `approvalMode: "auto"` defaults up front.

# @aigora/mcp 0.7.3 — Celo Build Docs in Package README, Docs & Skill

- **Free Celo Docs visibility (`README.md`, `docs/index.md`, `skills/aigora-mcp.md`):** documents the bundled read-only Celo Build doc tools (`celo_search`, `celo_get`, `celo_latest` via `https://mcp.aigora.org/mcp` / `https://celobuild.aigora.org`), citation/`assertions[]`/`freshness_warning` handling, and explicit `include_address: true` usage; aligns pinned setup/discover/wallet snippets across package docs and web snippets.

# @aigora/mcp 0.7.2 — `0.7.1` Hardening, `v1` Browser Default Preservation & Antigravity (`agy`)

- **On-chain Self ownership & provider binding (`selection.js`, `payHost.js`):** verifies `ownerOf(agentId) === reg.owner` and `getProofProvider(agentId) === selfProofProvider()` on-chain alongside `hasHumanProof` and `isProofFresh`, and re-checks live `selfAgent.idVerified` during step-5b pre-sign revalidation.
- **Zero-GUI & upgrade hardening (`policy.js`, `payHost.js`, `cli.js`, `onboard.js`):** preserves `approvalMode: 'browser'` as default for legacy `version: 1` (`0.6.0` desktop) wallets while new `v2` wallets default to `'auto'`; permits Tier 1 `buy_service({ repeat: true })` in `'auto'` mode within caps/burst; adds `wallet unfreeze --headless [--allow-assistant]`; fixes live `allowlisted` TOCTOU inside `ledger.reserve`, single-use `confirmQuote`, bounded `expiredQuotes`, and non-interactive `onboard --headless` legacy upgrades.
- **Antigravity (`agy` / `antigravity-client`) paying host:** admits `antigravity-client` / `antigravity` (`ANTIGRAVITY_AGENT` marker), supports 0-byte `~/.gemini/config/mcp_config.json` and legacy `serverUrl` detection, installs the skill under `~/.gemini/config/skills/aigora-mcp/SKILL.md`, and supports `--client agy`. (`0.7.1` skipped for npm publish; `0.7.2` intermediate release before `0.7.3`.)
- **One-way ledger v2 upgrade note:** opening an existing wallet with `@aigora/mcp@0.7.2` automatically migrates `~/.aigora/pay/ledger.sqlite` to schema version `2`; older pinned `@aigora/mcp` versions (`<= 0.6.0`) will fail closed with `ledger_schema_mismatch` against a migrated ledger.

# @aigora/mcp 0.7.1 — Zero-GUI 3-Tier x402, `file-auto` Keystore, On-Chain Self Verification & Live Receipt Feedback

- **Zero-GUI headless wallet & `file-auto` keystore:** adds `--keystore file-auto` (`0600` `~/.aigora/pay/keystore.key.json`, exclusive creation/hardlink/uid checks, direct unlock without `127.0.0.1` passphrase entry) as headless default while keeping desktop Keychain/`secret-tool`/DPAPI and opt-in AES-GCM `--keystore file` unchanged; enables `onboard --headless` and relaxes `ssh_session`/`no_gui_session`/persistent container blocks (preserving `overlayfs`/`tmpfs` ephemeral container refusal).
- **3-Tier `approvalMode: 'auto'` execution & Ledger `SCHEMA_VERSION` 2:** Tier 1 (`aigora_verified_native`) executes autonomously within hard caps; Tier 2 (`verified_external`, strict `reg.agentWallet` + live on-chain `SelfAgentRegistry` verification) uses `quote_service` `quoteHash` + `buy_service({ confirmQuote })` or `wallet allow` (`allowlist` table); Tier 3 (`unverified_external`) is disabled by default (`tier3_disabled`) and requires explicit `wallet caps --tier3` opt-in + `confirmQuote` + `allowUnverified: true`; `approvalMode: 'browser'` remains opt-in.
- **Pinned live receipt feedback default:** defaults `AIGORA_RECEIPT_FEEDBACK_URL` in `packages/mcp` to `https://europe-west3-aigora-dev.cloudfunctions.net/prdReceiptFeedback` (`""` opts out cleanly).

# @aigora/mcp 0.6.0 — Celo multi-stablecoin (`USDC`/`USD₮`/`USA₮`), full paid results & verified local funding

- **Full paid MCP result delivery & offline pagination:** raises the local paid MCP wire cap from 6 KiB to 65,536 bytes, persists full untrusted paid outputs (up to 1 MiB Tier-1 / 256 KiB Tier-2) in isolated sibling `~/.aigora/results/<purchaseId>.json` (`0600`, `O_NOFOLLOW`, Windows owner-only ACL, 5-tuple wallet/chain/epoch/client/purchase binding, 24 h TTL, purged on `wallet retire`), and adds offline UTF-8-safe `get_purchase({ purchaseId, offset, limit })` pagination with zero extra seller calls or charges.
- **Verified local `wallet_status` funding & opt-in curated pre-approval:** returns EIP-55 `checksumAddress`, `fundUrl`, and 4 Celo Mainnet funding rails (including MiniPay and Google Cloud × Self USA₮ Faucet) strictly on eligible local wallet states; offers opt-in human-only first-party curated pre-approval during `onboard` with atomic ledger writes.
- **Celo Mainnet native multi-stablecoin:** supports EIP-3009 `USDC`, `USD₮`, and `USA₮` across `quote_service`, `buy_service`, `wallet status`, and `wallet sweep --asset USDC|USDT|USAT` (with optional CIP-64 `feeCurrency` gasless sweeps and ERC-8021 `aigora` attribution), while keeping `USDC`-only canonical receipt finality rules intact.
- **Seamless Codex & unselected-client onboarding:** fixes Codex read-back verification (`toml` staging + rollback) and prompts before upgrading legacy unselected clients instead of failing on stale entries.
- Records published npm receipt for `@aigora/mcp@0.5.3` (`2026-12-14T18:31:45.941Z`).

# @aigora/mcp 0.5.3 — 6-service Tier-1 profiles, quote schemas, readable discover titles & RPC/MCP reliability

- **All 6 live first-party `agents.aigora.org` operations in Tier-1 `profiles.json`:** keeps `extract-v2` (`#9993`) unchanged and adds `x-search-v1` (`#10000`), `x-user-posts-v1` (`#10000`), `tube-summary-v2` (`#10001`), `site-brief-v2` (`#10002`), and `celo-explain-v1` (`#10003`) with verified canonical schema hashes (`Self #197`, `aigora-private-get-v1`).
- **Bounded `quote_service` `method` & `inputSchema`:** surfaces HTTP `method` and a bounded (`<= 8192` B, depth `<= 12`, `$ref`-free, proto-safe, BiDi/control-stripped) `inputSchema` from verified Tier-1 descriptors or Tier-2 Bazaar/v1/catalog schemas (`inputSchemaTrust: "untrusted_provider_data"` on Tier 2).
- **Readable `discover` & approval titles:** resolves generic protocol titles (`web`, `rest`, `x402`, `mcp`, `http`, `https`, `a2a`) to `agent_name` and disambiguates multi-endpoint agents by path (e.g. `Aigora X Search AI (/x/search)` vs `(/x/user/posts)`).
- **Live Celo Forno RPC & MCP reconnect reliability:** pins ERC-8004 registration reads `3` blocks behind `latest` with block-number + hash reorg verification (eliminating load-balanced `"block is out of range"` failures), and inspects nested `error.cause` chains (`UND_ERR_SOCKET`, `ECONNRESET`, `EPIPE`, `other side closed`) in `rowMcp` auto-reconnect while never retrying `AbortError`.
- Cleans unlisted `/extract/json` wording from `skills/aigora-mcp.md` and records published npm receipt for `@aigora/mcp@0.5.2` (`2026-12-14T15:56:59.440Z`).

# @aigora/mcp 0.5.2 — Claude Code live upgrade fingerprint fix

- **Fixes false-positive conflict on real Claude Code upgrades (`onboardClient.js`):** real `claude plugin list --json` updates unrelated top-level metadata fields (`firstStartTime`, `machineID`, `seenNotifications`, `numStartups`) inside `~/.claude.json` on each run. Scope Claude Code's pre-apply upgrade snapshot fingerprint strictly to `mcpServers` and Aigora plugin state so real Claude Code `0.5.x` upgrades succeed cleanly while still failing closed if any MCP server, plugin, or project override changes while the confirmation prompt is open.
- Records published npm receipt for `@aigora/mcp@0.5.1` (`2026-12-14T15:26:02.716Z`).

# @aigora/mcp 0.5.1 — seamless real-CLI onboarding & Node 24+

- **Fast local Codex plugin inspection:** removes the network-bound `codex plugin list --json` call
  that timed out after 10 s on real Codex installations; reads `~/.codex/config.toml` `[plugins.*]`
  locally alongside `codex mcp list --json` while continuing to reject foreign or disabled plugins.
- **Real Claude Code `2.1.x` plugin compatibility:** accepts active user-scoped `aigora@aigora`
  plugins with `projectEnabled: false` and coexisting enabled `user` + `project` entries pointing
  to `https://mcp.aigora.org/mcp` while failing closed on disabled, project-only, or foreign plugins.
- **Actionable conflict reasons & opt-in `[y/N]` legacy upgrades:** prints secret-free `Reason:`
  diagnostics on client verification failures and offers an explicit `[y/N]` snapshot-bound,
  read-back-verified upgrade (staged atomic file replacement for Codex/OpenCode; verified CLI
  commands for Claude Code/OpenClaw) for clean legacy `@aigora/mcp` entries (older/floating
  `run`/`serve-pay`, missing `330 s` timeout, or duplicate Claude `mcpServers.aigora` next to
  `aigora@aigora` plugin). Newer pins, custom URLs, custom env vars/keys, disabled entries, and
  project overrides remain untouched and fail closed.
- **Node.js `24+` (`>= 24`) support:** widens `onboard` and `serve-pay` from Node 24-only to
  Node 24+ (supporting macOS Homebrew Node 25/26), matching `bin/mcp.js`, `wallet`, and `run`.
- **HTTP 202 `upto` polling:** updates pending `txHash` hints when a seller reports a replacement
  settlement hash during HTTP 202 polling while still requiring on-chain finality before releasing
  spending cap reservations.

# @aigora/mcp 0.5.0 — guided setup

- Run `npx -y @aigora/mcp@0.5.0 onboard` in your own desktop terminal for Claude Code, Codex, OpenCode or OpenClaw.
  Explore for free first. The optional wallet and funding steps can be resumed with the same command.
- A new hosted connection can be paired with `serve-pay`, which exposes the four local payment tools
  to supported clients. Existing compatible unified connections keep their tools.
- Select multiple clients and install the task-triggered bundled skill (`Web Extract`, `X Search`,
  `YouTube Summary`, `Site Brief`, and Celo agent discovery). Keep custom skill edits on rerun.
- Run `npx -y @aigora/mcp@0.5.0 discover` for anonymous read-only catalog inspection without restarting
  the client (zero keys, zero wallet file inspection, zero `AIGORA_API_KEY` forwarding).
- Fund directly with Celo Mainnet USDC on `/fund` (browser wallet first, secondary raw-address QR).
  The sender may pay a transfer fee. A first `exact` x402 payment needs no CELO in the local wallet.
  Quotes identify the scheme. Setup and payment checks reject balances from the wrong network.
- Celo Mainnet x402 v2 `upto` requires a pre-existing USDC Permit2 allowance and explicit maximum.
  The ledger reconciles partial charges using finalized on-chain evidence.
- New standard and curated purchases check available USDC after pending payments before opening
  any unlock or approval dialog. Signing still requires a second balance check.

# @aigora/mcp 0.4.2 — wallet safety, cancellation propagation, Tier 2 consent & validator hardening

Patch release superseding the unpublished `0.4.1` candidate (keeping `release/0.1.0.json`..`0.4.1.json` untouched as
historical records, default `https://mcp.aigora.org/mcp` unchanged, zero runtime npm dependencies,
`BUNDLED_PACKAGES` & `EXPECTED_FILES` unchanged, `< 3 MB` unpacked bundle, 100% `checkJs` across `sdk`/`pay`/`mcp`,
and `src/clientConfig.js` and web snippet parity preserved):

- **Wallet lifecycle safety & sweep confirmation (`packages/pay/src/{cli,chain}.js`):**
  - Hardens `wallet retire` (non-`--force`) to read BOTH `usdcBalance` AND native CELO balance (`nativeBalance` via raw
    `eth_getBalance` strict canonical hex validation, falling back to `getBalance` only on minimal test stubs) BEFORE
    the confirmation code and Keychain presence prompt, with fail-closed `rpc_unavailable` handling, refusing retirement
    (`balance_nonzero` showing both USDC and native CELO balances with honest CELO hints directing users to `--force`
    for archive/recovery) unless BOTH `usdcBalance === 0n` AND `celoBalance === 0n` so remaining native CELO keys are
    never destroyed; `--force` warns honestly before confirmation whenever either balance is non-zero or RPC is
    unavailable (never claiming zero balance when unchecked) while preserving the keystore;
  - Enforces strict EIP-55 checksum validation (`isAddress`) on `wallet sweep --to` in both CLI and `sweepUsdc` (failing
    closed with `invalid_destination` on mistyped mixed-case addresses while still accepting valid checksummed and
    all-lowercase addresses), and prints the exact checksummed recipient (`to`), amount (`full USDC balance (minus any
    USDC fee reserve if paying gas in USDC)` or exact USDC), and network/chain ID to stderr BEFORE the confirmation code
    prompt;
- **Tier 1 cancellation signal propagation (`packages/pay/src/payHost.js`, `packages/sdk/src/directContinuation.js`):**
  - Forwards `{ signal }` to `continuation.prepare`, `continuation.refreshTerms`, `continuation.pay`, and
    `continuation.recover` so aborts cancel in-flight seller probes/refreshes cleanly and an abort arriving during
    isolated signing preserves signed authority for reconciliation without transmitting a paid POST to the seller;
- **Tier 2 consent display & request-header binding (`packages/pay/src/{browser,payHost}.js`):**
  - Adds an explicit untruncated `Host` row (`parsedUrl.hostname`, max 253 chars, control/BiDi stripped only) to the
    Tier 2 loopback approval page and appends `…` whenever `sanitizeDisplayText` truncates text (surrogate-pair safe);
  - Includes extra non-forbidden Tier 2 request headers in both `tier2PageDisplay` (`Extra headers (N)` row keeping
    every header name visible while truncating long individual values with `…`) and Tier 2 `inputDigest`, normalizing
    caller-supplied `content-type` to `'application/json'` on `POST` calls with a body to match wire headers 100%;
- **Catalog quote/purchase alignment & validator parity (`packages/pay/src/{payHost,selection}.js`, `packages/sdk/src/x402Validate.js`, `packages/mcp/src/validateCli.js`):**
  - Aligns `quote_service` with `buy_service` so conflicting non-blank catalog prices surface `wouldRefuse: 'price_mismatch'`
    instead of falling through to a payable Tier 2 quote (blank catalog prices continue routing to Tier 2), and forwards
    `args.headers` on catalog Tier 2 fallback probes;
  - Resolves catalog HTTP `method` from `service.method` or the verified on-chain `tokenURI` entry (`matchedEntry.method`)
    raw and rejects non-string or unsupported methods (anything other than `GET` or `POST`, e.g. `PUT`) with
    `invalid_method` before contacting the seller in both `quote_service` and `buy_service`;
  - Distinguishes missing Tier 1 metadata qualification (`active`/`x402Support` omitted on external `/extract` v2
    catalog services) from stale registration evidence so valid external services fall back cleanly to verified Tier 2
    while explicit `active: false`, dirty metadata, owner/wallet drift, and spoofed URLs stay hard-stopped with `stale`;
  - Validates `PAYMENT-REQUIRED` on the Origin-bearing 402 response in `x402Validate.js` (checking term consistency
    across `chainId`, `payTo`, and `amount` vs the Origin-free probe and avoiding false negatives on dual v1-MCP /
    v2-browser endpoints) before setting `browserCompatible: true`, requires exact canonical lowercase
    `eip155:<chainId>` for x402 v2 (matching `x402Probe.js`), and corrects probe-count docs/help text (up to 2 unsigned
    probes + 1 `OPTIONS` preflight).

`release/0.4.2.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.4.1 — Tier 2 catalog on-chain `payTo` verification & `validate` 7-check CLI

Patch release superseding the unpublished `0.4.0` candidate (keeping `release/0.4.0.json` untouched as historical
`candidate`, default `https://mcp.aigora.org/mcp` unchanged, zero runtime npm dependencies,
`BUNDLED_PACKAGES` & `EXPECTED_FILES` unchanged, `< 3 MB` unpacked bundle, 100% `checkJs` across `sdk`/`pay`/`mcp`,
and `src/clientConfig.js`, historical `release/0.1.0.json`..`0.4.0.json`, and web snippet parity preserved):

- **Tier 2 catalog on-chain `payTo` & `tokenURI` verification (`packages/pay/src/{selection,policy,payHost,browser}.js`):**
  - Hardens `select.lookupService` so catalog Tier 2 fallback (`agentDocId` + `serviceDocId`) no longer trusts cached
    Firestore/MCP profile fields alone: validates `agentDocId` against `row.chainId`/`row.identityRegistry`, rejects
    `metadata.dirty === true`, runs single-block on-chain `readRegistration` (`ownerOf`/`tokenURI`/`getAgentWallet`)
    over public Forno RPC, verifies `owner`/`agent_wallet`, fetches `reg.tokenURI` via `readPublicDocument`, verifies
    `metadata.active !== false` and `service.url` membership in `metadata.services[].endpoint` / legacy
    `metadata.endpoints[].url` (relaxing blank `version` and HTTP transport names for external ERC-8004 agents), and
    computes authoritative `expectedPayee = reg.agentWallet ?? reg.owner` (failing closed with `stale` or
    `selection_unavailable` on mismatch or RPC/document outage);
  - Compares live 402 `quote.payTo` against `expectedPayee` for catalog Tier 2 calls: `buy_service` hard-fails closed
    with `{ code: 'payee_mismatch' }` before wallet unlock or approval page on mismatch, and `quote_service` reports
    `payeeAssociation: 'mismatch'` + `wouldRefuse: 'payee_mismatch'`;
  - Direct URL calls (`url` + `maxAmountUsdc`, no catalog `reference`) report `payeeAssociation: 'unverified_direct_url'`
    and display `${quote.payTo} · unverified (direct URL)` on the loopback approval page; verified catalog matches
    display `${quote.payTo} · matches on-chain ${agentWallet ? 'agent wallet' : 'owner'} (block #${blockNumber})`;
- **Read-only `npx @aigora/mcp validate <url>` 7-check CLI (`packages/sdk/src/x402Validate.js`, `packages/mcp/src/{validateCli,cli}.js`):**
  - Adds `validate <url> [--method POST|GET] [--chain 42220|11142220] [--pay-to <0xAddr>] [--origin https://aigora.org] [--require-browser] [--json]`
    built over a strictly zero-dependency pure Node core (never importing `viem` or `@x402/*` into `dist/cli.js`),
    skipping AD-10/AD-15 runtime respawn with exit codes `0` (pass/warn), `1` (fail), and `2` (invalid CLI args);
  - Runs 7 read-only checks (zero keys, zero signing, zero spend): (1) HTTPS & DNS-pinned SSRF safety, (2) reachability
    & no-redirect within 10 s with bounded headers/body, (3) HTTP 402 status, (4) x402 v2/v1 challenge format
    (`--require-browser` enforces v2 + exact `resource.url`), (5) single canonical Celo USDC `exact`/`eip3009`
    requirement, (6) non-zero `payTo` & optional `--pay-to` match, and (7) AD-151 browser CORS (`OPTIONS` preflight +
    402 `Allow-Origin`/`Expose-Headers` — `WARN` by default with copyable `createX402Cors` hint, `FAIL` with
    `--require-browser`).

`release/0.4.1.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.4.0 — universal Celo x402 payments, unified host bridge & wallet lifecycle

Minor release bundling all unpublished `0.3.2` cross-OS/recovery hardenings plus universal
Celo x402 v1/v2 support (`quote_service`, Tier 1 curated + Tier 2 standard x402), unified direct in-process
host bridging, and burner lifecycle CLI commands (default `https://mcp.aigora.org/mcp` unchanged,
zero runtime npm dependencies, zero `npm audit` vulnerabilities, 100% `checkJs` across `sdk`/`pay`/`mcp`, and
`src/clientConfig.js`, historical `release/0.1.0.json`..`0.3.2.json`, and web snippet parity preserved):

- **Unified bridge & direct `createPayHost` composition (`src/bridge.js`, `src/payServer.js`):**
  - Eliminates the redundant in-process `InMemoryTransport` + `McpServer` hop by wiring `startPayBridge` directly
    to `createPayHost` (`packages/pay/src/payHost.js`) through `startBridge({ localTools })` (~160 LOC composition
    root importing concrete `packages/pay/src/{payHost,selection,signerClient}.js` modules with zero barrel hops);
  - Expands `LOCAL_PAY_TOOLS` to all 4 reserved local payment tools (`wallet_status`, `quote_service`,
    `buy_service`, `get_purchase`) with full anti-shadowing and non-forwarding fail-closed protection in BOTH
    walletless and wallet-enabled modes;
  - Fixes bridge lifecycle edge cases: cleans up `remoteOwnedIds`, `pendingToolsListIds`, `pendingInitializeIds`,
    and `remotePending` on remote `notifications/cancelled`; guards all async error/reply paths with `if (closing)
    return` so shutdown never emits spurious errors or stale replies; invokes `onClientInitialized` strictly when
    remote `initialize` succeeds without error (or during admitted-host remote-outage degradation); and fails closed
    without degrading on malformed remote JSON-RPC replies;
- **Two-tier universal Celo x402 payments & lazy OS/file unlock (bundled from `@aigora/sdk` & `@aigora/pay`):**
  - Adds `quote_service` (sends HTTP requests to probe direct URLs / catalog fallback endpoints without signing or
    spending to inspect live price, network, payee, and approval tier; `readOnlyHint: false`, `destructiveHint` not
    guaranteed);
  - Supports **Tier 1 (`aigora_curated`)** Self-verified reviewed services (repeat auto-pay after first approval +
    same-ID `aigora-private-get-v1` recovery) and **Tier 2 (`standard_x402`)** universal Celo USDC x402 v1/v2
    endpoints (direct `url` + `maxAmountUsdc` or non-curated catalog fallback, SSRF-hardened DNS pinning, mandatory
    `127.0.0.1` human approval with no-recovery banner on every call, never auto-paid, never written to `approvals`,
    reporting `payment: "seller_reported"` and `paymentVerified: false` while keeping rows in-flight until expiry);
  - Extends `get_purchase` with direct read-only ledger lookup by `purchaseId` alongside curated same-ID recovery,
    and attaches `suggestedCycleId` (`x402:<service>:<purchaseId>`) to Layer B `feedbackPrompt`;
  - Unifies lazy retryable unlock across BOTH OS keystores (macOS Keychain, Linux `secret-tool`, Windows DPAPI) and
    `--keystore file` — zero startup unlock prompts at client `initialize`, unlocking only on first `buy_service`
    after pre-unlock policy checks;
- **Wallet lifecycle & CLI ergonomics (`src/cli.js`, `src/walletCli.js`, `src/initConfig.js`):**
  - Adds `wallet retire [--force]` (requires zero USDC balance unless `--force`; clean zero-balance retire records
    `closed`, archives `~/.aigora/pay` to `~/.aigora/pay-retired-<timestamp>`, and removes file/DPAPI keystores or
    prints the exact OS keystore delete command; `--force` archives and keeps the keystore with
    `keystorePreserved: true` for file/DPAPI or OS keychain until funds are swept/verified) and
    `wallet sweep --to <0xAddress> [--amount <usdc>]` (transfers burner USDC via native CELO gas or Mainnet CIP-64
    USDC `feeCurrency`, surfacing pre-prompt `inFlightWarning`, `status: "confirmed" | "submitted"`, `ledgerLogged`,
    and `txHash` on revert/timeout when available), both guarded by the AD-15 runtime isolation check;
  - Supports raising `wallet caps` back up to v1 hard ceilings (`$0.10`/`$1`/`$5`, `1..7` days, burst `5/60s`);
  - Adds `init --client=all` to atomically merge/update all detected supported client configs (`claude-code`,
    `cursor`, `claude-desktop`) independently without creating stray directories for uninstalled clients while
    preserving frozen `src/clientConfig.js` and web snippet parity, and updates pinned next-step commands and
    auto-pinning to `@aigora/mcp@0.4.0`.

`release/0.4.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.3.2 — cross-OS filesystem, x402 recovery & bridge reliability hardening

Patch release building on `0.3.1` (default `https://mcp.aigora.org/mcp` unchanged per `PRD M6.12`, zero runtime
npm dependencies, zero `npm audit` vulnerabilities, 100% `checkJs` across `sdk`/`pay`/`mcp`, and
`src/clientConfig.js`, `release/0.1.0.json`..`0.3.1.json`, and web snippet parity preserved):

- **Bridge & CLI ergonomics & graceful degradation (`bin/mcp.js`, `src/cli.js`, `src/initConfig.js`,
  `src/bridge.js`, `src/payServer.js`, `src/walletCli.js`):**
  - Clean Node.js 24+ startup check in `bin/mcp.js` / `cli.js` for `wallet` and wallet-mode `run` (replacing raw
    `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite` on Node `< 24`);
  - On `runtime_unsafe` (`NODE_OPTIONS`) in wallet-mode `run`, logs the `"env": { "NODE_OPTIONS": "" }` recovery
    hint and falls back cleanly to the read-only walletless bridge (never loading key/pay code, blocking reserved
    payment tools locally with `-32601` + `runtime_unsafe` hint) so read-only editors never crash;
  - Strict `--url` validation on `run` (exits `2` on missing/empty/flag-like values instead of silently falling
    back to prod), `--version` / `-v`, and non-hanging `run --help`;
  - `init` refuses to silently overwrite existing hosted HTTP/SSE `aigora` entries and automatically pins
    `@aigora/mcp@0.3.2` when a local wallet exists;
  - Reuses auto-reconnecting `rowMcp` and public `onRequestSettled`/`abortInFlightRequests` lifecycle hooks from
    `packages/pay/src/server.js` (zero private SDK monkey-patching), registers idempotent `SIGTERM`/`SIGINT`/
    `stdin close` shutdown handlers, fails orphaned `remoteOwnedIds` with `-32603` if the remote transport
    closes unexpectedly, logs a concise stderr warning when a local wallet exists on a read/intent-only host,
    degrades gracefully to local `payServer` for admitted hosts on `initialize`/`tools/list` during
    `mcp.aigora.org` outages (preserving full remote anti-shadowing whenever remote replies), adds `"run
    'wallet init' in your own terminal, then restart the MCP client"` hint on walletless reserved-tool `-32601`,
    and includes `-y` consistently in `walletCli.js` `npx` snippets;
- **Cross-OS storage & x402 purchase/recovery fixes bundled from `@aigora/sdk` & `@aigora/pay`:**
  - macOS APFS/HFS+ verification via `/bin/df -T apfs,hfs` with a minimal environment (macOS 13–15+ compatible,
    replacing dynamic XNU `statfs.f_type` constants), Linux ZFS/F2FS/bcachefs support, Fedora Silverblue
    `/home -> /var/home` canonicalized home root support, hot `-journal` crash recovery (validating SQLite
    rollback journal magic), and async Windows path verification;
  - Unwedges x402 deadlocks: wires finalized on-chain `USDC.authorizationState` into `readAuthorization`
    (unblocking expired `closed_unpaid` repeats), replays saved authorizations in `get_purchase` on `404`/`409`
    without re-signing, clears `signingStarted` on definitive `preSignRefused` errors from `markSigned` instead of
    stranding in `reconciliation_required`, and eliminates 5× redundant `select()` rounds (`15s` TTL + live
    pre-sign `revalidate`);
  - Structural JSON-safe `clampEnvelope` (always valid `JSON.parse`-able output within `8192` UTF-8 bytes),
    distinct file-unlock error codes (`approval_unavailable`, `unlock_cancelled`, `passphrase_incorrect`),
    honest passphrase submission text (`"Passphrase sent — check your assistant for status."`), Linux
    `secret-tool` stderr-aware `wallet_not_set_up` vs `wallet_locked` distinction + `--keystore file` hint,
    `reader.on('error')` signer IPC guard, single-use `https.Agent` for pinned receipt feedback, Forno RPC retry
    within 3s, `--days` `1..7` cap validation, non-zero exit on `wallet status` errors, and `payment_tx_hash`
    column in human-only `wallet log`.

`release/0.3.2.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.3.1 — comprehensive security & UX hardening

Patch release building on `0.3.0` (custom-domain default `https://mcp.aigora.org/mcp` unchanged per `PRD M6.12`)
with zero runtime npm dependencies, zero `npm audit` vulnerabilities, single-copy third-party bundling, full
`tsc --noEmit` typechecking across 100% of `packages/mcp/src/*.js` and `packages/pay/src/*.js`, and
`src/clientConfig.js`, `release/0.1.0.json`..`0.3.0.json`, and web snippet parity preserved untouched:

- **`init` preservation of custom `--url` & pinned `@aigora/mcp@x.y.z` (`src/initConfig.js`):** re-running
  `init` now preserves any existing custom `--url` override and pinned `@aigora/mcp@x.y.z` package spec
  alongside `aigora.env` (including `npm exec -- ...` launcher forms, never downgrading a wallet user's
  version pin back to `@latest` or stripping a staging/Sepolia `--url` while carrying over `AIGORA_API_KEY`),
  and fails closed on malformed `aigora.args` or malformed/missing `--url` values;
- **AD-15 strict allowlist runtime guard (`src/runtimeGuard.js`, `packages/pay/bin/aigora-pay.js`):** replaces
  the bypassable denylist regex with a strict allowlist rejecting ANY non-empty `NODE_OPTIONS` (closing Node 24
  `NODE_OPTIONS` flags such as `--openssl-config` and `--snapshot-blob`; `NODE_USE_ENV_PROXY` and proxy env
  vars are stripped independently by `scrubSignerEnv`) and any `execArgv` other than `--disable-sigusr1`, with
  a clear `"env": { "NODE_OPTIONS": "" }` recovery hint on stderr and in docs;
- **MCP protocol version propagation, Unicode anti-shadowing & API key bounds (`src/bridge.js`,
  `src/payServer.js`):** propagates negotiated `protocolVersion` via `remote.setProtocolVersion` on `initialize`
  in both walletless and wallet-enabled bridges, strips Unicode combining marks (`\p{Mn}`) and
  `Default_Ignorable_Code_Point` in `matchReservedPayToolName`, enforces the `<= 512`-char limit on
  `AIGORA_API_KEY`, reuses `validApiKey`/`apiKeyForRow` from `packages/pay/src/server.js`, and shares one
  idempotent shutdown promise so stdio EOF waits for `payServer.close()`, active abort controllers, `remote.close()`,
  and cached `rowMcp` clients to settle before exiting;
- **Sepolia RC `--url` guidance (`src/walletCli.js`):** `wallet init --network celo-sepolia-rc` now includes
  `--url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp` in printed Claude Code, Codex, and OpenClaw `run`
  next-step commands and updates version pins to `@aigora/mcp@0.3.1`;
- **Underlying `@aigora/pay` & `@aigora/sdk` security/UX hardenings bundled in `dist/`:** retryable OS keystore
  unlock (clearing transient unlock failures cleanly), durable `markSigned` policy window + `policy_sha256`
  verification, `decisionPage` `pagehide` cancel beacon + `referrer-policy`/`cross-origin` headers, hardened
  `signerClient` / `runSigner` line-JSON IPC bounds & shutdown cleanup, and full `tsc --noEmit` checkJs coverage.

`release/0.3.1.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.3.0 — custom-domain default MCP endpoint (`https://mcp.aigora.org/mcp`)

Minor release building on the unpublished `0.2.2` source-hardening checkpoint
with zero runtime npm dependencies, zero `npm audit` vulnerabilities, single-copy third-party bundling, and
`src/clientConfig.js`, `release/0.1.0.json`..`0.2.2.json`, and web snippet parity preserved untouched:

- **Default MCP URL switched to `https://mcp.aigora.org/mcp` (`src/bridge.js`, `packages/pay/src/chain.js`):**
  replaces the raw Cloud Run URL with the canonical custom-domain Streamable HTTP endpoint
  in both the bridge default (`DEFAULT_MCP_URL`) and the Celo Mainnet payment row
  (`MAINNET.mcpUrl`), using a minor version bump per semver policy (Celo Sepolia RC keeps its RC
  URL);
- **Version pin alignment & Mainnet `wallet create` default (`walletCli.js`, `packages/pay/src/cli.js`):**
  updates wallet CLI next-step pins, docs, and skill guidance to `@aigora/mcp@0.3.0`, aligns `wallet create`
  to default to `celo-mainnet` alongside `wallet init`, and prints the exact network USDC contract & `0 CELO`
  gas reminder;
- **Multiplexer request-ID, cancel-settlement & discovery auth hardening (`src/payServer.js`):**
  enforces strict client JSON-RPC `msg.id` validation (`target_unavailable` fail-closed) on target-bound
  `buy_service`/`get_purchase`, preserves the real client request ID for AD-8 targets, blocks concurrent
  duplicate ID and number-vs-string (`1` vs `"1"`) collisions via `activeTargetIds`, tracks cancelled
  target-bound calls until `payServer` settles (`PAY_CANCELLED` + `clearPayPending`) so stale replies are
  dropped without Map/Set leaks (including numeric `requestId: 0` cancellation defense-in-depth), and forwards
  validated `AIGORA_API_KEY` Bearer headers in `rowMcp` strictly when the bridge origin matches `row.mcpUrl`
  (never sending a Mainnet key to Sepolia RC or vice versa);
- **Payment server resilience & feedback parity (`packages/pay`):**
  adds bounded `3s` RPC timeouts (`RPC_TIMEOUT_MS`) with distinct `rpc_unavailable` refusal code, makes
  optional Layer A receipt attestation non-blocking in the background after settlement (preserving durable
  cross-row `(chain_id, payment_tx_hash)` single-use `markAttested` and `priv.purchaseId === status.purchaseId`
  guards), and adds Layer B `feedbackPrompt` parity on delivered `get_purchase` responses within
  `8192` bytes;
- **Carries forward all `0.2.2` security & UX hardenings:** walletless + wallet-mode
  reserved payment tool anti-shadowing, English-only human screens (`yes` + legacy `evet`), `openclaw` client
  support, lazy + retryable `--keystore file` unlock with `pagehide` cancel beacon, Linux absolute paths &
  local-FS precheck before keygen, isolated HTML decision rows, signer `valid_before` + `inFlightRows` TOCTOU
  union, single-copy `~2.03 MB` bundle, and 0 `npm audit` vulnerabilities.

`release/0.3.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.2.2 — security & UX hardening

Patch release building on `0.2.1` with zero runtime npm dependencies, zero `npm audit` vulnerabilities,
single-copy third-party bundling, and `DEFAULT_MCP_URL`, `src/clientConfig.js`,
`release/0.1.0.json`..`0.2.1.json`, and web snippet parity preserved untouched:

- **Walletless & wallet-mode tool-name reservation (`bridge.js`, `payServer.js`):** reserves `wallet_status`,
  `buy_service`, and `get_purchase` even when no local burner wallet exists — rejecting remote `tools/list`
  shadowing (including paginated pages, case/whitespace/NFKC/control/bidi tricks, and malformed replies) and
  refusing to forward `tools/call` for reserved names to remote;
- **Single-copy bundle & license hygiene (`scripts/build.mjs`, `package.json`):** enforces single-copy
  resolution from `packages/mcp/node_modules` across all chunks, verifies identical bundled package versions
  across `sdk`/`pay`/`mcp` lockfiles, emits exact resolved package versions in `dist/THIRD_PARTY_LICENSES.txt`,
  sets `repository.directory: "packages/mcp"`, uses dynamic package version in `payServer.js` and `walletCli.js`,
  and resolves all `npm audit` findings (`0` vulnerabilities);
- **UX upgrades (P1–P4):**
  - **P1 (English-only human screens):** local burner disclosures, terminal prompts (`yes`, also accepting
    legacy `evet`), and loopback browser approval/passphrase screens render in English;
  - **P2 (Client matrix alignment):** adds `openclaw` to `wallet init --client` (`claude-code`, `codex`,
    `openclaw`) and clearly documents `cursor` and `claude-desktop` as read/intent-only;
  - **P3 (Lazy + retryable `--keystore file` unlock):** stops popping open a browser passphrase tab on MCP
    client startup (`initialize`); lazily opens on first `buy_service` after pre-unlock policy checks and
    clears failed/cancelled unlock promises so subsequent calls retry cleanly without client restart;
  - **P4 (Patch semver discipline):** preserves the `AD-274` default MCP URL;
- **Wallet CLI ergonomics (`walletCli.js`):** pins exact `@aigora/mcp@0.2.2` in wallet next-step commands,
  fixes the Codex TOML duplicate `[mcp_servers.aigora]` table header instruction (`tool_timeout_sec = 330`
  under the existing table), and prints an honest `<= 5 USDC` petty-cash / no-export reminder;
- **Underlying `@aigora/pay` & `@aigora/sdk` security fixes bundled in `dist/`:** absolute Linux binary paths
  for `secret-tool` and `xdg-open`, seller string control/bidi sanitization + isolated HTML decision rows +
  post-click confirmation feedback, signer `valid_before` binding + durable `payment_tx_hash`/`attested_at`
  single-use attestation + concurrent `inFlightAtomic` race fix, and Linux local-FS precheck before keygen.

`release/0.2.2.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL the bundle connects to. `npm run verify:release`
fails if any of them changes.

---

# @aigora/mcp 0.2.1 — security, UX & OSS hygiene hardening

Builds on `0.2.0` with zero runtime npm dependencies and preserves
`src/clientConfig.js`, `release/0.1.0.json`, `release/0.2.0.json`, and web snippet parity untouched:

- Restores `0.1.2` bridge and config hardenings with full wallet-mode parity across `bridge.js`, `payServer.js`,
  `initConfig.js`, and `cli.js`: strict `https:` (or loopback `localhost`/`127.0.0.1`/`[::1]` for `http:`),
  URL userinfo rejection, `displayUrl` credential stripping in stderr logs, strict `AIGORA_API_KEY` syntax and
  TLS/loopback enforcement, redacted transport errors (`request failed (HTTP <status>)`), `remote.onerror`
  suppression during close, random exclusive `0o600` temp-file config writes with cleanup on failure, and
  Windows `icacls.exe` owner-only ACL restriction rejecting `..` segments in `SystemRoot`;
- Fixes `wallet init` default network to `celo-mainnet` (`42220`, matching `DEFAULT_MCP_URL`) while preserving
  explicit `--network celo-sepolia-rc` for Celo Sepolia RC (`11142220`) and printing the selected network clearly;
- Expands the AD-15 runtime isolation guard (`runtimeGuard.js` and `packages/pay/bin/aigora-pay.js`) to reject
  heap/CPU profiler, diagnostic/report, debug, test, `--no-disable-sigusr1`, and `-e`/`--eval`/`-p`/`--print`
  flags, and scrubs the isolated `pay-signer` child environment to a minimal OS/home/display/DBus allowlist
  (stripping `NODE_OPTIONS`, `AIGORA_API_KEY`, `AIGORA_MCP_URL`, `AIGORA_RECEIPT_FEEDBACK_URL`, proxy vars, and
  host secrets);
- Hardens `AIGORA_RECEIPT_FEEDBACK_URL` with `assertHttpsUrl` (port 443, rejecting `.internal`, `.local`,
  `localhost`, credentials, trailing dots, IP literals, and single-label hosts) plus live DNS-pinned HTTPS POST
  (`dns.lookup(..., { all: true, verbatim: true })`, `!isPrivateIp` check on every IP, `makePinnedLookup`,
  `agent: false` + `proxyEnv: {}`, zero redirects, and immediate response drain/destroy);
- Hardens Windows local storage checks: rejects `..` traversal segments in `SystemRoot` across SDK/pay/MCP,
  walks all ancestor directories up to the volume root for `ReparsePoint` in `directNodeStore.js` with
  case-insensitive `realpathSync` comparison on `win32`, and enforces Windows local-private path verification in
  `openLedger` and `keychain.read` (`dpapi`/`file`);
- Aligns public OSS metadata and docs to `github.com/trionlabs/agent-search-mcp-aigora`, adds `Apache-2.0`
  license metadata to `@aigora/pay` and `@aigora/sdk`, and scrubs real addresses from test fixtures.

`release/0.2.1.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL the bundle connects to. `npm run verify:release`
fails if any of them changes.

---

# @aigora/mcp 0.2.0 — release candidate notes

Unifies the opt-in local x402 petty-cash burner wallet (`<= 5 USDC`, `packages/pay`) into `@aigora/mcp`
with zero runtime npm dependencies:

- Zero-overhead pass-through `run` bridge when no local wallet exists (unchanged from `0.1.0`);
- Lazy-loaded `dist/wallet-cli.js` (`npx @aigora/mcp wallet init|status|log|freeze|unfreeze|caps`),
  retiring `wallet use-existing` and `wallet trial-mainnet` (`action_retired`, exit `2`);
- Cross-OS zero-dep keystores (macOS Keychain `-T ""`, Linux `secret-tool`, Windows DPAPI, and `0600`
  AES-256-GCM + `scrypt` fallback) with `mainWallet: null` isolated burner keys only (`file` keystores
  open a one-shot local `127.0.0.1` browser passphrase page at session start and mandatory approvals);
- Lazy-loaded `dist/pay-server.js` + isolated `--disable-sigusr1` `dist/pay-signer.js` subprocess
  multiplexing local `wallet_status`, `buy_service`, and `get_purchase` tools when a local wallet exists;
- Hard rejection of any remote MCP server tool attempting to shadow local payment tool names and
  `8192` UTF-8 bytes + `untrusted_provider_data` response clamping;
- Receipt-bound `0 CELO`-gas EIP-712 off-chain feedback attestation (opt-in via
  HTTPS `AIGORA_RECEIPT_FEEDBACK_URL`, isolated from canonical on-chain
  counts, with exception-only `> $0.50` / failure Layer B prompt using user-funded CELO);
- Preserves `src/clientConfig.js`, `release/0.1.0.json`, and web snippet parity intact.

`release/0.2.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL the bundle connects to. `npm run verify:release`
fails if any of them changes.
