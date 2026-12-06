# @aigora/mcp 0.4.2 — wallet safety, cancellation propagation, Tier 2 consent & validator hardening (`Provisional AD-410` amendment)

Patch release superseding the unpublished `0.4.1` candidate (keeping `release/0.1.0.json`..`0.4.1.json` untouched as
historical records, default `https://mcp.aigora.org/mcp` unchanged per `PRD M6.12`, zero runtime npm dependencies,
`BUNDLED_PACKAGES` & `EXPECTED_FILES` unchanged, `< 3 MB` unpacked bundle, 100% `checkJs` across `sdk`/`pay`/`mcp`,
and `src/clientConfig.js` and `apps/web` parity preserved):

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

# @aigora/mcp 0.4.1 — Tier 2 catalog on-chain `payTo` verification & `validate` 7-check CLI (`Provisional AD-410` amendment)

Patch release superseding the unpublished `0.4.0` candidate (keeping `release/0.4.0.json` untouched as historical
`candidate`, default `https://mcp.aigora.org/mcp` unchanged per `PRD M6.12`, zero runtime npm dependencies,
`BUNDLED_PACKAGES` & `EXPECTED_FILES` unchanged, `< 3 MB` unpacked bundle, 100% `checkJs` across `sdk`/`pay`/`mcp`,
and `src/clientConfig.js`, historical `release/0.1.0.json`..`0.4.0.json`, and `apps/web` parity preserved):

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

# @aigora/mcp 0.4.0 — universal Celo x402 payments, unified host bridge & wallet lifecycle (`Provisional AD-410`)

Minor release bundling all unpublished `0.3.2` cross-OS/recovery hardenings plus `Provisional AD-410` universal
Celo x402 v1/v2 support (`quote_service`, Tier 1 curated + Tier 2 standard x402), unified direct in-process
host bridging, and burner lifecycle CLI commands (default `https://mcp.aigora.org/mcp` unchanged per `PRD M6.12`,
zero runtime npm dependencies, zero `npm audit` vulnerabilities, 100% `checkJs` across `sdk`/`pay`/`mcp`, and
`src/clientConfig.js`, historical `release/0.1.0.json`..`0.3.2.json`, and `apps/web` parity preserved):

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
    preserving frozen `src/clientConfig.js` and `apps/web` parity, and updates pinned next-step commands and
    auto-pinning to `@aigora/mcp@0.4.0`.

`release/0.4.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.3.2 — cross-OS filesystem, x402 recovery & bridge reliability hardening

Patch release building on `0.3.1` (default `https://mcp.aigora.org/mcp` unchanged per `PRD M6.12`, zero runtime
npm dependencies, zero `npm audit` vulnerabilities, 100% `checkJs` across `sdk`/`pay`/`mcp`, and
`src/clientConfig.js`, `release/0.1.0.json`..`0.3.1.json`, and `apps/web` parity preserved):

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
`src/clientConfig.js`, `release/0.1.0.json`..`0.3.0.json`, and `apps/web` parity preserved untouched:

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

Minor release building on the unpublished `0.2.2` source-hardening checkpoint (`Provisional AD-408` P4 lifted)
with zero runtime npm dependencies, zero `npm audit` vulnerabilities, single-copy third-party bundling, and
`src/clientConfig.js`, `release/0.1.0.json`..`0.2.2.json`, and `apps/web` parity preserved untouched:

- **Default MCP URL switched to `https://mcp.aigora.org/mcp` (`src/bridge.js`, `packages/pay/src/chain.js`):**
  replaces the raw Cloud Run URL with the canonical custom-domain Streamable HTTP endpoint (`AD-372 §2` /
  `OA-243` / `OA-385`) in both the bridge default (`DEFAULT_MCP_URL`) and the Celo Mainnet payment row
  (`MAINNET.mcpUrl`), using a minor version bump per `PRD M6.12` semver policy (Celo Sepolia RC keeps its RC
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
  guards), and adds Layer B `feedbackPrompt` parity on delivered `get_purchase` responses within OA-485
  `8192` bytes;
- **Carries forward all `0.2.2` security & `Provisional AD-408` UX hardenings:** walletless + wallet-mode
  reserved payment tool anti-shadowing, English-only human screens (`yes` + legacy `evet`), `openclaw` client
  support, lazy + retryable `--keystore file` unlock with `pagehide` cancel beacon, Linux absolute paths &
  local-FS precheck before keygen, isolated HTML decision rows, signer `valid_before` + `inFlightRows` TOCTOU
  union, single-copy `~2.03 MB` bundle, and 0 `npm audit` vulnerabilities.

`release/0.3.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL (`https://mcp.aigora.org/mcp`) the bundle connects
to. `npm run verify:release` fails if any of them changes.

---

# @aigora/mcp 0.2.2 — security & UX hardening (`Provisional AD-408`)

Patch release building on `0.2.1` with zero runtime npm dependencies, zero `npm audit` vulnerabilities,
single-copy third-party bundling, and `DEFAULT_MCP_URL` (`AD-274`), `src/clientConfig.js`,
`release/0.1.0.json`..`0.2.1.json`, and `apps/web` parity preserved untouched:

- **Walletless & wallet-mode tool-name reservation (`bridge.js`, `payServer.js`):** reserves `wallet_status`,
  `buy_service`, and `get_purchase` even when no local burner wallet exists — rejecting remote `tools/list`
  shadowing (including paginated pages, case/whitespace/NFKC/control/bidi tricks, and malformed replies) and
  refusing to forward `tools/call` for reserved names to remote;
- **Single-copy bundle & license hygiene (`scripts/build.mjs`, `package.json`):** enforces single-copy
  resolution from `packages/mcp/node_modules` across all chunks, verifies identical bundled package versions
  across `sdk`/`pay`/`mcp` lockfiles, emits exact resolved package versions in `dist/THIRD_PARTY_LICENSES.txt`,
  sets `repository.directory: "packages/mcp"`, uses dynamic package version in `payServer.js` and `walletCli.js`,
  and resolves all `npm audit` findings (`0` vulnerabilities);
- **Provisional AD-408 UX upgrades (P1–P4):**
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

Builds on `0.2.0` (`Provisional AD-403`..`AD-406`, `#1308`) with zero runtime npm dependencies and preserves
`src/clientConfig.js`, `release/0.1.0.json`, `release/0.2.0.json`, and `apps/web` parity untouched:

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
under `Provisional AD-403`..`AD-406` (`#1308`) with zero runtime npm dependencies:

- Zero-overhead pass-through `run` bridge when no local wallet exists (unchanged from `0.1.0`);
- Lazy-loaded `dist/wallet-cli.js` (`npx @aigora/mcp wallet init|status|log|freeze|unfreeze|caps`),
  retiring `wallet use-existing` and `wallet trial-mainnet` (`action_retired`, exit `2`);
- Cross-OS zero-dep keystores (macOS Keychain `-T ""`, Linux `secret-tool`, Windows DPAPI, and `0600`
  AES-256-GCM + `scrypt` fallback) with `mainWallet: null` isolated burner keys only (`file` keystores
  open a one-shot local `127.0.0.1` browser passphrase page at session start and mandatory approvals);
- Lazy-loaded `dist/pay-server.js` + isolated `--disable-sigusr1` `dist/pay-signer.js` subprocess
  multiplexing local `wallet_status`, `buy_service`, and `get_purchase` tools when a local wallet exists;
- Hard rejection of any remote MCP server tool attempting to shadow local payment tool names and
  `OA-485` (`8192` UTF-8 bytes + `untrusted_provider_data`) response clamping;
- Receipt-bound `0 CELO`-gas EIP-712 off-chain feedback attestation (`Provisional AD-406`, opt-in via
  HTTPS `AIGORA_RECEIPT_FEEDBACK_URL`, `AD-079` C1 parity, isolated from canonical `AD-076` on-chain
  counts, with exception-only `> $0.50` / failure Layer B prompt using user-funded CELO per `AD-188`);
- Preserves `src/clientConfig.js`, `release/0.1.0.json`, and `apps/web` parity intact.

`release/0.2.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL the bundle connects to. `npm run verify:release`
fails if any of them changes.
