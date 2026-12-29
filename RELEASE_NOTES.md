> **Current release candidate (`0.7.5`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.7.5.json`](packages/mcp/release/0.7.5.json) (`sha256: 39bf9e30d6663f9b0936b53a202661cd78cefd814db8798906d2450a7004d293`). `@aigora/mcp@0.7.5` runs on Node `24+` and builds deterministically under Node `24.21.0` with zero runtime dependencies, zero high/critical `npm audit` vulnerabilities (`npm audit --audit-level=high`), and 100% `checkJs` typechecking across `packages/{sdk,pay,mcp}`. Releases `0.1.0`–`0.7.4` were published from the owner's machine with npm 2FA (`owner-2fa-no-provenance`); `0.7.5+` targets npm OIDC trusted publishing with SLSA `--provenance` via `.github/workflows/release.yml`.

## 0.7.5

# @aigora/mcp 0.7.5 — Hardening, Host Refusal Guidance, Dual-Hash Compat & OSS Hygiene

- **Actionable `serve-pay` / bridge refusals (`bridge.js`):** returns `isError: true` alongside structured `{ code, message, nextStep, retryable: false }` guidance on `host_unsupported` and `target_unavailable`, listing supported paying clients (`claude-code`, `codex`, `opencode`, `openclaw`, `antigravity`) and noting that `cursor` and `claude-desktop` are read/intent-only.
- **Refusal guidance & bridge error attribution fixes (`payHost.js`, `bridge.js`):** aligns `REFUSAL_GUIDANCE` keys with emitted refusal codes and attributes bridge errors accurately in stderr logs.
- **Node `< 24` startup warning on `init` (`cli.js`):** warns clearly when running `init` under Node.js `< 24` so users upgrade before enabling local wallet flows.
- **YouTube Summary v2 dual-hash compatibility (`profiles.json`, `preapprove.js`, `directSelection.js`):** accepts both `tube-summary-v2` canonical output schema hashes during seller transition while keeping strict hash verification intact.
- **OSS source & docs comment hygiene:** strips internal tracking IDs and monorepo sibling-path notes from tarball-bundled source and docs with zero behavioral changes.

`packages/mcp/release/0.7.5.json` qualifies this Node 24 tarball (`sha256: 39bf9e30d6663f9b0936b53a202661cd78cefd814db8798906d2450a7004d293`); `npm run verify:release` fails if the packed artifact or default URL diverges.

---

> **Previous published release (`0.7.4`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.7.4.json`](packages/mcp/release/0.7.4.json) (`sha256: ec8b1cdaa7eb5b7ec0bef5c3ba54f494ebb610bb6578f82c3e3f9bcc0e671a2d`). `@aigora/mcp@0.7.4` runs on Node `24+` and builds deterministically under Node `24.21.0` with zero runtime dependencies, zero high/critical `npm audit` vulnerabilities (`npm audit --audit-level=high`), and 100% `checkJs` typechecking across `packages/{sdk,pay,mcp}`. Releases `0.1.0`–`0.7.4` were published from the owner's machine with npm 2FA (`owner-2fa-no-provenance`); OIDC `--provenance` via `.github/workflows/release.yml` targets `0.7.5+`.

# @aigora/mcp 0.7.4 — Partner Hardening Pack, Consent & Human-TTY Wallet Boundaries

- **Opt-in receipt feedback (`payServer.js`, `onboard.js`, `walletCli.js`):** off-chain receipt feedback telemetry defaults to OFF in `0.7.4+` unless opted in via `AIGORA_RECEIPT_FEEDBACK_URL=default` (`1`/`true`) or a custom `https://` URL, matching explicit setup and README disclosures across both interactive and headless paths.
- **Human-TTY enforcement on policy-loosening wallet actions (`packages/pay` `cli.js`, `ledger.js`):** `--headless` / `--allow-assistant` stay allowed on initial setup and rule-tightening actions (`wallet allow --remove`, lowering caps/days/burstCount, raising burstWindowSeconds, `--no-tier3`, `--approval-mode browser`, `--tier2-policy allowlist`) while `unfreeze`, `sweep`, `allow --add`, and any cap/mode loosening require a live interactive human terminal and typed challenge, protected against concurrent `caps` updates via `policy_changed` CAS inside `writePolicy`.
- **Actionable payment refusals & Tier 2 confirmation guidance (`payHost.js`):** payment refusals return `isError: true` with `{ message, nextStep, retryable }`; `buy_service` and `confirmation_required` instruct showing seller, price, asset, and `payTo` for explicit human approval before passing `confirmQuote`; 3-Tier multi-stablecoin (`USDC`/`USD₮`/`USA₮`) schemas and transport-category bridge errors (`bridge.js`) are clarified; external `README.md` / `--help` disclose `approvalMode: "auto"` defaults up front.

`packages/mcp/release/0.7.4.json` qualifies this Node 24 tarball (`sha256: ec8b1cdaa7eb5b7ec0bef5c3ba54f494ebb610bb6578f82c3e3f9bcc0e671a2d`); `npm run verify:release` fails if the packed artifact or default URL diverges.

For full `0.5.0`–`0.7.3` notes (`onboard`, `discover`, `serve-pay`, multi-stablecoin USDC/USD₮/USA₮, zero-GUI 3-Tier `approvalMode: "auto"`, Antigravity `agy` host, and free Celo Build docs tools `celo_search`/`celo_get`/`celo_latest`), see [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md).

---

> **Previous published release (`0.4.2`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.4.2.json`](packages/mcp/release/0.4.2.json). `@aigora/mcp@0.4.2` (`Provisional AD-410` amendment) supersedes the unpublished `0.4.0` and `0.4.1` candidates (keeping `release/0.1.0.json`..`0.4.1.json` untouched as historical records and default `https://mcp.aigora.org/mcp` unchanged), adding wallet-safety guards (`wallet retire` checks both USDC and native CELO via strict hex validation before prompting; strict EIP-55 `wallet sweep --to` + pre-prompt confirmation echo), Tier 1 `{ signal }` abort propagation, Tier 2 untruncated `Host` row & `Extra headers (N)` consent parity, catalog on-chain ERC-8004 `payTo` verification + `price_mismatch`/`invalid_method` alignment, and the read-only `npx @aigora/mcp validate <url>` 7-check CLI — with zero runtime dependencies, zero `npm audit` vulnerabilities (automated CI/release enforce `--audit-level=high`; manual pre-release verification checks `--audit-level=low`), 100% `checkJs` typechecking across `packages/{sdk,pay,mcp}`, and published from the owner's machine with npm 2FA (`owner-2fa-no-provenance`, like `0.1.0`, `0.1.2`, `0.2.1`, `0.3.0`, and `0.3.1`; OIDC `--provenance` via `.github/workflows/release.yml` targets `0.4.3+`).

# @aigora/mcp 0.4.2 — wallet safety, cancellation propagation, Tier 2 consent & validator hardening (`Provisional AD-410` amendment)

Patch release superseding unpublished `0.4.1` and `0.4.0` candidates (`packages/mcp/release/0.4.2.json`, `sha256: 87e54145c95e6967e7120f6a316ea88743767e786ce1b0046a8c9a6daee07fae`):

- **Wallet lifecycle safety & sweep confirmation (`packages/pay/src/{cli,chain}.js`):** non-`--force` `wallet retire` reads BOTH USDC and native CELO balances (raw `eth_getBalance` strict canonical hex check) before confirmation/Keychain prompts, failing closed on `rpc_unavailable` or `balance_nonzero` with honest CELO hints; `--force` warns pre-prompt and preserves the keystore intact; `wallet sweep --to` enforces strict EIP-55 checksum validation (`invalid_destination`) and prints checksummed recipient, amount (noting CIP-64 USDC fee reserve when sweeping full balance), and network/chain ID before confirmation;
- **Tier 1 cancellation propagation (`packages/pay/src/payHost.js`, `packages/sdk/src/directContinuation.js`):** forwards `{ signal }` across `continuation.prepare`, `refreshTerms`, `pay`, and `recover` so aborts cancel probes/refreshes cleanly and mid-sign aborts preserve signed authority for reconciliation without sending a paid POST;
- **Tier 2 consent display, catalog alignment & `validate` CLI (`packages/pay/src/{browser,payHost,selection}.js`, `packages/sdk/src/x402Validate.js`, `packages/mcp/src/{cli,validateCli}.js`):** adds untruncated 253-char `Host` row, surrogate-safe `…` truncation, and `Extra headers (N)` (`content-type: application/json` parity on `POST`+body) in Tier 2 approval pages & `inputDigest`; aligns `quote_service` `price_mismatch`/`invalid_method` and header forwarding with `buy_service`; verifies on-chain ERC-8004 `ownerOf`/`tokenURI`/`getAgentWallet` and `payTo` on catalog Tier 2 lookups (`payee_mismatch` fail-closed); ships zero-dependency read-only `npx @aigora/mcp validate <url>` 7-check CLI with Origin-bearing 402 `PAYMENT-REQUIRED` consistency validation and strict lowercase `eip155:<chainId>`.

`packages/mcp/release/0.4.2.json` qualifies this Node 24 tarball (`sha256: 87e54145c95e6967e7120f6a316ea88743767e786ce1b0046a8c9a6daee07fae`); `npm run verify:release` fails if the packed artifact or default URL diverges.

---

> **Unpublished checkpoint (`0.4.1`, folded into `0.4.2`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.4.1.json`](packages/mcp/release/0.4.1.json). Added Tier 2 catalog on-chain ERC-8004 `payTo`/`tokenURI` verification (`payee_mismatch` fail-closed) and the read-only `npx @aigora/mcp validate <url>` 7-check CLI; superseded unpublished by `0.4.2`.

---

> **Unpublished checkpoint (`0.4.0`, folded into `0.4.2`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.4.0.json`](packages/mcp/release/0.4.0.json). `@aigora/mcp@0.4.0` (`Provisional AD-410`) ships universal Celo x402 v1/v2 support (`quote_service`, Tier 1 curated + Tier 2 standard x402), direct in-process `createPayHost` bridge composition, unified lazy OS/file unlock, `wallet sweep` & `wallet retire`, `init --client=all`, and folds in all unpublished `0.3.2` cross-OS/recovery hardenings (keeping default `https://mcp.aigora.org/mcp`), with zero runtime dependencies, zero `npm audit` vulnerabilities (automated CI/release enforce `--audit-level=high`; manual pre-release verification checks `--audit-level=low`), and 100% `checkJs` typechecking across `packages/{sdk,pay,mcp}`.

# @aigora/mcp 0.4.0 — universal Celo x402 payments, unified host bridge & wallet lifecycle (`Provisional AD-410`)

Minor release building on `0.3.1` and folding in the unpublished `0.3.2` checkpoint (`packages/mcp/release/0.4.0.json`, `sha256: e9b47a3d35095bcd9191d4cdf691cf28cbbcc400f400f15c7ad9f8f8f3458049`):

- **Unified bridge & direct `createPayHost` composition (`packages/mcp`, `packages/pay`):** eliminates the redundant in-process `InMemoryTransport` + `McpServer` hop by wiring `startPayBridge` directly to `createPayHost` through `startBridge({ localTools })`, expands reserved `LOCAL_PAY_TOOLS` to all 4 local tools (`wallet_status`, `quote_service`, `buy_service`, `get_purchase`) with fail-closed anti-shadowing in both walletless and wallet-enabled modes, cleans up pending request maps on remote `notifications/cancelled`, guards async reply paths against shutdown races, fires `onClientInitialized` only on error-free `initialize` (or admitted-host outage degradation), and fails closed without leaking upstream/parser error text on malformed remote JSON-RPC replies;
- **Two-tier universal Celo x402 payments & unified lazy unlock (`packages/sdk`, `packages/pay`):** adds `quote_service` (`readOnlyHint: false`, `destructiveHint` omitted — probes direct URLs / catalog fallback endpoints without signing or spending), pairs **Tier 1 (`aigora_curated`)** repeat auto-pay + same-ID recovery with **Tier 2 (`standard_x402`)** universal Celo USDC x402 v1/v2 (SSRF-hardened DNS pinning, mandatory `127.0.0.1` human approval with no-recovery banner on every call, never auto-paid, never written to `approvals`, reporting `payment: "seller_reported"` + `paymentVerified: false`), adds read-only `get_purchase` lookup by `purchaseId` + `suggestedCycleId`, and unifies lazy retryable unlock across both OS keystores and `--keystore file` (zero startup popups);
- **Wallet lifecycle & CLI ergonomics (`packages/mcp`, `packages/pay`):** adds `wallet sweep --to <0xAddress> [--amount <usdc>]` (native CELO gas or Mainnet CIP-64 USDC fee currency, pre-prompt `inFlightWarning`, `status: "confirmed" | "submitted"`, `txHash` on revert/timeout), `wallet retire [--force]` (zero-balance clean retire or forced archive with `keystorePreserved: true`), raising `wallet caps` back up to v1 ceilings (`$0.10`/`$1`/`$5`, `1..7` days), and `init --client=all` across detected supported clients without creating stray directories;
- **Folds in all unpublished `0.3.2` hardenings:** macOS `/bin/df -T apfs,hfs`, Linux ZFS/F2FS/bcachefs & Fedora Silverblue, hot `-journal` magic verification, `USDC.authorizationState` + `get_purchase` `retryOriginal`, `preSignRefused` handling, `NODE_OPTIONS` walletless fallback, `init` hosted-HTTP protection & auto-pinning, structural JSON `clampEnvelope`, and `wallet log` `payment_tx_hash`.

`packages/mcp/release/0.4.0.json` qualifies this Node 24 tarball (`sha256: e9b47a3d35095bcd9191d4cdf691cf28cbbcc400f400f15c7ad9f8f8f3458049`); `npm run verify:release` fails if the packed artifact or default URL diverges.

---

> **Unpublished checkpoint (`0.3.2`, folded into `0.4.0`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.3.2.json`](packages/mcp/release/0.3.2.json). `@aigora/mcp@0.3.2` is a cross-OS filesystem, x402 recovery, and bridge reliability hardening patch on top of `0.3.1` (keeping default `https://mcp.aigora.org/mcp`), folded directly into `@aigora/mcp@0.4.0` with zero runtime dependencies, zero `npm audit` vulnerabilities, and 100% `checkJs` typechecking across `packages/{sdk,pay,mcp}`.

# @aigora/mcp 0.3.2 — cross-OS filesystem, x402 recovery & bridge reliability hardening

Patch release building on `0.3.1` (`packages/mcp/release/0.3.2.json`, `sha256: d8c0510d431e4aa8a0a5672a23ec750a67901a111b20feaec4e22708ed369a34`):

- **Cross-OS local storage & crash recovery (`packages/sdk`, `packages/pay`):** verifies macOS APFS/HFS+ via `/bin/df -T apfs,hfs` with minimal env (macOS 13–15+ compatible, replacing hardcoded XNU `statfs.f_type`), adds Linux ZFS/F2FS/bcachefs & Fedora Silverblue (`/home -> /var/home`) canonical home support, validates SQLite rollback journal magic on hot `-journal` crash recovery, and tracks verified Windows local-private paths with delta sidecar checks;
- **x402 recovery & deadlock fixes (`packages/pay`, `packages/sdk`):** wires finalized on-chain `USDC.authorizationState` into `readAuthorization` (unblocking expired `closed_unpaid` repeats), replays saved authorizations in `get_purchase` (`retryOriginal`) on `404`/`409` without re-signing (strictly gated on active rows, policy check, and abort signal), clears `signingStarted` on definitive `preSignRefused` errors from `markSigned` instead of stranding in `reconciliation_required`, and deduplicates redundant `select()` calls (`15s` TTL + live pre-sign `revalidate`);
- **Bridge, CLI & graceful degradation (`packages/mcp`):** clean Node 24+ startup guard, `NODE_OPTIONS` `runtime_unsafe` walletless read-only fallback on `run` (never loading key/pay code while keeping reserved payment tools blocked `-32601`), strict `--url` validation (exit `2`), `--version`/`-v` & non-hanging `run --help`, `init` refusal to overwrite hosted HTTP/SSE `aigora` entries + local-wallet `@aigora/mcp@0.3.2` auto-pin, public `onRequestSettled`/`abortInFlightRequests` lifecycle hooks (zero private SDK monkey-patching) + Zod-rejected cancel ID reclamation, auto-reconnecting `rowMcp`, idempotent `SIGTERM`/`SIGINT`/`stdin close` teardown, and `hostAdmitted`-gated local payment tool fallback during `mcp.aigora.org` outages;
- **Payload, unlock & CLI polish:** JSON-safe structural `clampEnvelope` (`<= 8192` UTF-8 bytes), distinct file-unlock codes (`approval_unavailable`, `unlock_cancelled`, `passphrase_incorrect`), stderr-aware Linux `secret-tool` `wallet_not_set_up` vs `wallet_locked` distinction + `--keystore file` hint, single-use `https.Agent` for receipt feedback, `--days` `1..7` bounds, non-zero exit on `wallet status` errors, `payment_tx_hash` column in `wallet log`, and modularized `packages/pay/src/` (`browser.js`, `receiptFeedbackClient.js`, `selection.js`, `signerClient.js`, `unlockController.js`).

`packages/mcp/release/0.3.2.json` qualifies this Node 24 tarball (`sha256: d8c0510d431e4aa8a0a5672a23ec750a67901a111b20feaec4e22708ed369a34`); `npm run verify:release` fails if the packed artifact or default URL diverges.

---

> **Previous published release (`0.3.1`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.3.1.json`](packages/mcp/release/0.3.1.json). `@aigora/mcp@0.3.1` is a comprehensive security, IPC, and UX hardening patch on top of `0.3.0` (keeping default `https://mcp.aigora.org/mcp`), with zero runtime dependencies, zero `npm audit` vulnerabilities (automated CI/release enforce `--audit-level=high`; manual pre-release verification checks `--audit-level=low`), 100% `checkJs` typechecking across `packages/{sdk,pay,mcp}`, and was published from the owner's machine with npm 2FA (`owner-2fa-no-provenance`, like `0.1.0`, `0.1.2`, `0.2.1`, and `0.3.0`; OIDC `--provenance` via `.github/workflows/release.yml` targets `0.3.2+`).

# @aigora/mcp 0.3.1 — comprehensive security & UX hardening

Patch release building on `0.3.0` (`packages/mcp/release/0.3.1.json`, `sha256: b8dfc590b5d984ec50da1ef524e2f1e5a957dca7c459361e475019d74c734517`):

- **`init` preservation of custom `--url` & `@aigora/mcp@x.y.z` pins:** re-running `init` keeps existing custom `--url` overrides and pinned `@aigora/mcp@x.y.z` package specs alongside `aigora.env` (never downgrading wallet pins back to `@latest` or stripping staging/Sepolia URLs), failing closed on malformed `aigora.args`;
- **AD-15 strict allowlist runtime guard:** rejects ANY non-empty `NODE_OPTIONS` (closing Node 24 flag bypasses such as `--openssl-config` and `--snapshot-blob`) and any `execArgv` other than `--disable-sigusr1`, with a clear `"env": { "NODE_OPTIONS": "" }` recovery hint;
- **Ledger, signer & Owner Q4 unlock resilience:** verifies active policy window + `policy_sha256` inside `markSigned`'s `BEGIN IMMEDIATE` transaction (with idempotent migration for pre-`0.3.1` SQLite DBs), fixes incomplete-reservation retry at cap boundaries, extends retryable unlock on subsequent `buy_service` to OS keystores after startup refusal or signer restart (Owner Q4), adds `decisionPage` `pagehide` cancel beacon + security headers, hardens `signerClient`/`runSigner` sequential line-JSON IPC and `server.close()` cleanup;
- **Bridge, CLI & full `checkJs` parity:** propagates negotiated `protocolVersion` via `remote.setProtocolVersion`, strips combining marks (`\p{Mn}`) and `Default_Ignorable_Code_Point` in reserved-tool anti-shadowing, enforces `<= 512`-char `AIGORA_API_KEY`, includes Sepolia RC `--url` in `wallet init --network celo-sepolia-rc` instructions, and enables `tsc --noEmit` across 100% of `packages/{sdk,pay,mcp}/src/*.js`.

`packages/mcp/release/0.3.1.json` qualifies this Node 24 tarball (`sha256: b8dfc590b5d984ec50da1ef524e2f1e5a957dca7c459361e475019d74c734517`); `npm run verify:release` fails if the packed artifact or default URL diverges.

---

> **Previous published release (`0.3.0`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.3.0.json`](packages/mcp/release/0.3.0.json). `@aigora/mcp@0.3.0` switches the default MCP endpoint to `https://mcp.aigora.org/mcp` (carrying forward the unpublished `0.2.2` security & UX hardening checkpoint), ships zero runtime dependencies and zero `npm audit` vulnerabilities, and was published from the owner's machine with npm 2FA (`owner-2fa-no-provenance`, like `0.1.0`, `0.1.2`, and `0.2.1`).

# @aigora/mcp 0.3.0 — custom-domain default MCP endpoint (`https://mcp.aigora.org/mcp`)

Minor release building on `0.2.1` and folding in the unpublished `0.2.2` hardening checkpoint (`packages/mcp/release/0.2.2.json`):

- **Custom-domain default MCP endpoint (`https://mcp.aigora.org/mcp`):** replaces the retired raw Cloud Run URL in both the bridge default (`DEFAULT_MCP_URL`) and the Celo Mainnet payment row (`MAINNET.mcpUrl`), using a minor version bump per semver policy (Celo Sepolia RC keeps its RC endpoint);
- **English UX, paying-client matrix & lazy `--keystore file` unlock:** all local burner disclosures, terminal confirmations (`yes`; legacy `evet` still accepted), and loopback approval/passphrase pages render in English; `openclaw` joins `claude-code` and `codex` as supported paying clients (`cursor`, `claude-desktop`, `claude-ai` remain read/intent-only); `--keystore file` no longer opens a passphrase tab at client `initialize`, unlocking lazily on the first `buy_service` call with `pagehide` cancel beacon and clean retries;
- **Walletless + wallet-mode anti-shadowing & multiplexer hardening:** reserves `wallet_status`, `buy_service`, and `get_purchase` even without a local wallet; enforces strict client `msg.id` validation, concurrent duplicate/type-collision blocking (`activeTargetIds`), cancel-settlement tracking (`PAY_CANCELLED`, including numeric `id: 0`), and exact-origin `AIGORA_API_KEY` scoping (`apiKeyForRow`);
- **Payment & SDK resilience:** adds bounded `3s` RPC timeouts (`rpc_unavailable`), non-blocking background Layer A receipt attestation with durable cross-row `(chain_id, payment_tx_hash)` single-use guard, Layer B `feedbackPrompt` parity on delivered `get_purchase`, target-bound `disclose({ purchaseId })`, absolute Linux paths for `secret-tool`/`xdg-open`, isolated `<dl>/<bdi>` review HTML rows, Linux local-FS precheck before keygen, signer `valid_before` binding + parent `inFlightRows` balance TOCTOU union, single-copy `~2.04 MB` bundle, and `0` `npm audit` vulnerabilities.

`packages/mcp/release/0.3.0.json` qualifies this Node 24 tarball (`sha256: 8d9962b37747710fd884ab109b8c51b1fb997e250ec61e0db7ad329402831799`); `npm run verify:release` fails if the packed artifact or default URL diverges.

---

> **Previous published release (`0.2.1`):** See [`packages/mcp/RELEASE_NOTES.md`](packages/mcp/RELEASE_NOTES.md) and [`packages/mcp/release/0.2.1.json`](packages/mcp/release/0.2.1.json). Like `0.1.0` and `0.1.2`, `0.2.1` was published from the owner's machine with npm 2FA (without SLSA provenance). Below are the historical `0.1.x` release notes preserved from the pre-workspace layout (`release/0.1.*.json` now live under `packages/mcp/release/`).

# @aigora/mcp 0.1.2 — release candidate notes

Documentation release on top of 0.1.1 (it includes everything in 0.1.1, which is not published to npm):

- the README and `docs/index.md` give the client lines for Codex, OpenCode, Hermes and OpenClaw, beside Claude Code,
  Cursor and Claude Desktop;
- the packaged skill (`skills/aigora-mcp.md`, exported as `./skill`) now points to the maintained Aigora MCP skill in
  `github.com/trionlabs/aigora-skills`, so there is one source.

The bridge, default MCP URL, tools and configuration are unchanged from 0.1.1. `release/0.1.2.json` qualifies this
Node 24 tarball.

0.1.2 is published from the owner's machine with npm 2FA and without npm provenance, as 0.1.0 was. The release
workflow's publish job needs a GitHub-hosted runner (npm trusted publishing supports no other), and that runner is not
available to this repository yet. Later versions publish only through `.github/workflows/release.yml` with npm trusted
publishing and provenance. Owner steps for 0.1.2:

1. Under **Node 24.21.0** (other Node versions gzip differently), from the release commit on `main`: `npm ci`,
   `npm test`, `npm run typecheck` and `npm run verify:release`.
2. `npm pack`, then check that the tarball's SHA-256 and npm integrity equal `release/0.1.2.json`.
3. `npm publish ./aigora-mcp-0.1.2.tgz --access public` with npm 2FA.
4. Confirm that `npm view @aigora/mcp@0.1.2 dist.integrity` equals `release/0.1.2.json`, then push the tag `v0.1.2`
   on the release commit. For an already published version, `release.yml` only reads the registry back.

# @aigora/mcp 0.1.1 — release candidate notes

Not published to npm: 0.1.2 includes these changes and is published instead.

Patch release:

- a clean shutdown (the editor closes stdin) no longer prints `[aigora-mcp] http: request failed`. Closing aborts
  the bridge's own server-event stream, and that abort is no longer reported as a failure. Errors while the session
  is open are still reported, with the same fixed messages.

The default MCP URL, tools and configuration are unchanged from 0.1.0. `release/0.1.1.json` qualifies this Node 24
tarball as `release/0.1.0.json` did for 0.1.0.

0.1.1 was to be the first version published only through `.github/workflows/release.yml`, with npm trusted
publishing and provenance. CI and the release checks run on Blacksmith runners; the publish job alone runs on a GitHub-hosted
runner, because npm trusted publishing does not support self-hosted runners. Owner steps:

1. On the release commit, `ci` must pass, including `npm run verify:release`; that proves the Linux tarball equals
   `release/0.1.1.json`. The organization's billing must also allow GitHub-hosted jobs, which the publish job needs.
   Do not configure trust before both hold.
2. Configure the `npm-publish` environment (the owner as required reviewer, `v*` tags only) and the npm trusted
   publisher for `release.yml` with that environment. npm expects a new trusted-publisher configuration to publish
   within two days.
3. Merge the release commit to `main`, then push the tag `v0.1.1` on it.
4. Approve the `npm-publish` deployment. The workflow checks that the packed tarball equals `release/0.1.1.json`
   before it publishes, then reads the registry back against it.

# @aigora/mcp 0.1.0 — release notes

Initial public bridge release:

- stdio ↔ streamable-http transport;
- safe config merge for Claude Code, Cursor and Claude Desktop;
- public Tier‑0 operation plus optional `AIGORA_API_KEY`;
- packaged Aigora skill file;
- zero runtime npm dependencies through a Node 24 single-file bundle;
- deterministic tarball allowlist, secret scan, clean install and installed-binary roundtrip gate;
- default connection to Aigora's production MCP service.

`release/0.1.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist and the
default MCP URL the bundle connects to. `npm run verify:release` fails if any of them changes.

Owner release steps for 0.1.0:

1. Confirm npm `@aigora` organization ownership and `0.1.0` availability.
2. Run `npm run verify:release` from the exact release commit; its SHA-256/integrity must equal `release/0.1.0.json`.
3. Keep `github.com/trionlabs/agent-search-mcp-aigora` private until its security review passes, then make it public.
4. Publish 0.1.0 from the owner's machine with npm 2FA, from the verified tarball: under **Node 24.21.0** (other Node
   versions gzip differently), `npm pack`, check that the tarball's SHA-256 and npm integrity equal
   `release/0.1.0.json`, then `npm publish ./aigora-mcp-0.1.0.tgz --access public`. 0.1.0 is published without npm
   provenance, and so is 0.1.2 (see its notes); other later versions publish only through
   `.github/workflows/release.yml` with npm trusted publishing and provenance from this public repository.
5. Confirm that `npm view @aigora/mcp@0.1.0 dist.integrity` equals `release/0.1.0.json`, then tag `v0.1.0`.

The bundle connects only to the exact production MCP URL recorded in `release/0.1.0.json`; a later default-URL change
needs a minor+ release.
