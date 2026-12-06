# @aigora/mcp

Aigora MCP client bridge & opt-in local x402 burner wallet (PRD M6.7 · M6-17 · Provisional AD-403..410). Connects any stdio MCP client (Claude Code, Codex, OpenClaw, Cursor, Claude Desktop, custom) to the public **Aigora MCP server** — the Celo agent registry, service catalog, and bounty toolset (`find_agent`, `list_services`, `rank_agent`, `get_agent_profile`, `list_tasks`, `create_bounty_intent`, …) over streamable-http — and optionally multiplexes 4 local `<= 5 USDC` burner payment tools (`wallet_status`, `quote_service`, `buy_service`, `get_purchase`) on supported paying clients when a local wallet exists.

## Quickstart

```bash
# Safely merge the Aigora server into supported read/intent client configs (individually or all at once):
npx @aigora/mcp@latest init --client=claude-code
npx @aigora/mcp@latest init --client=cursor
npx @aigora/mcp@latest init --client=claude-desktop
npx @aigora/mcp@latest init --client=all

# Custom client / debugging — run the bridge directly:
npx @aigora/mcp@latest run [--url https://…/mcp]

# Validate any Celo USDC x402 endpoint (7 read-only checks; zero keys, zero signing, zero spend):
npx @aigora/mcp@latest validate <url> [--method POST|GET] [--chain 42220|11142220] [--pay-to <0xAddress>] [--origin https://aigora.org] [--require-browser] [--json]

# Opt-in local <= 5 USDC petty-cash burner wallet (human-only interactive TTY; defaults to celo-mainnet):
npx -y @aigora/mcp@0.4.2 wallet init [--client claude-code|codex|openclaw] [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file]
npx -y @aigora/mcp@0.4.2 wallet status
npx -y @aigora/mcp@0.4.2 wallet log
npx -y @aigora/mcp@0.4.2 wallet freeze
npx -y @aigora/mcp@0.4.2 wallet unfreeze
npx -y @aigora/mcp@0.4.2 wallet caps [--per-call U] [--daily U] [--total U] [--days N] [--renew]
npx -y @aigora/mcp@0.4.2 wallet sweep --to <0xAddress> [--amount <usdc>]
npx -y @aigora/mcp@0.4.2 wallet retire [--force]
```

**Supported paying clients vs read/intent-only clients:**
- **Paying MCP clients** (`wallet_status`, `quote_service`, `buy_service`, `get_purchase` enabled after `wallet init`): `claude-code`, `codex`, `openclaw`.
- **Read/intent-only MCP clients** (no local payment tools, even if a local burner wallet exists): `cursor`, `claude-desktop`, `claude-ai`.

**Two-tier Celo x402 payment model (`Provisional AD-410`):**
- **Tier 1 (`aigora_curated`):** reviewed Self-verified Aigora services supporting `aigora-private-get-v1` same-ID recovery and repeat auto-pay under your local caps after first human approval.
- **Tier 2 (`standard_x402`):** any Celo USDC x402 v1/v2 endpoint (via direct `url` + `maxAmountUsdc` or non-curated catalog listing) — probe live price/network/tier/payee first with `quote_service` (sends the specified HTTP request for direct URLs or catalog fallback endpoints without signing or spending; `readOnlyHint: false`, `destructiveHint` not guaranteed), then buy via `buy_service` with mandatory local `127.0.0.1` human approval on every call (shows an untruncated `Host` row up to 253 chars, `…` truncation markers, and any extra non-forbidden request headers; never auto-pays, never writes to `approvals`, reports `payment: "seller_reported"` + `paymentVerified: false`). For catalog Tier 2 lookups (`agentDocId` + `serviceDocId`), the local host independently verifies on-chain ERC-8004 registration (`ownerOf`/`tokenURI`/`getAgentWallet`) and `tokenURI` endpoint membership via Forno RPC, failing closed with `payee_mismatch` before unlock/approval if `quote.payTo !== (agentWallet ?? owner)`; direct URL calls remain clearly labeled `unverified (direct URL)`. Use `npx @aigora/mcp validate <url>` to run the 7 read-only seller compatibility checks (up to 2 unsigned probes + 1 `OPTIONS` preflight; `--require-browser` enforces strict AD-151 x402 v2 + browser CORS).

`wallet init` defaults to `--client claude-code` and `--network celo-mainnet` (Celo Mainnet `42220`, matching the default production MCP endpoint `https://mcp.aigora.org/mcp`). Pass `--network celo-sepolia-rc` to create a Celo Sepolia RC (`11142220`) wallet instead (next-step commands include `--url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp`). Keep the burner balance `<= 5 USDC` and fund only what you are willing to spend; use `wallet sweep --to <0xAddress>` (strict EIP-55 checksum check on mixed-case addresses; native CELO gas or Mainnet CIP-64 USDC fee currency; prints checksummed recipient, amount, network, and any pre-prompt `inFlightWarning` before confirmation, plus `status: "confirmed" | "submitted"`, `ledgerLogged`, and `txHash` on revert/timeout when available) to recover remaining USDC, `wallet caps` to adjust caps within v1 hard ceilings (`$0.10`/`$1`/`$5`, `1..7` days), or `wallet retire [--force]` (verifies BOTH zero USDC and zero native CELO balances via raw `eth_getBalance` hex validation before prompting unless `--force`, failing closed on `rpc_unavailable` or `balance_nonzero`; clean zero-balance retire removes file/DPAPI keystores and archives `~/.aigora/pay`; `--force` warns on non-zero/unverified balances and archives while keeping the keystore with `keystorePreserved: true` for file/DPAPI or OS keychain until funds are swept/verified).

For wallet-enabled setups, pin the exact release (`@aigora/mcp@0.4.2`) rather than `@latest` so key-handling code does not auto-update silently (if you previously ran `init --client=claude-code` or configured `@aigora/mcp@latest`, replace it with `@aigora/mcp@0.4.2` before restarting):
- **Claude Code:** `claude mcp add --scope user aigora -- npx -y @aigora/mcp@0.4.2 run`
- **Codex:** `codex mcp add aigora -- npx -y @aigora/mcp@0.4.2 run`, then add `tool_timeout_sec = 330` under the existing `[mcp_servers.aigora]` section in `~/.codex/config.toml` (do not add a duplicate table header).
- **OpenClaw:** add `aigora` under `mcp.servers` in `~/.openclaw/openclaw.json` (`{ "aigora": { "command": "npx", "args": ["-y", "@aigora/mcp@0.4.2", "run"] } }`), then restart OpenClaw.

All human wallet setup disclosures, terminal confirmations (`yes`; legacy `evet` is still accepted), and local `127.0.0.1` browser approval/passphrase screens are in English. Both OS keystores (macOS Keychain, Linux `secret-tool`, Windows DPAPI) and `--keystore file` unlock lazily on the first `buy_service` call (zero prompts at client startup) and retry cleanly on subsequent calls after refusal, cancel, timeout, wrong passphrase, or signer restart without restarting your client.

**Troubleshooting `runtime_unsafe` in wallet mode:** for AD-15 key isolation, wallet-enabled `run` and key-touching `wallet` subcommands (`init`, `create`, `unfreeze`, `caps`, `retire`, `sweep`) strictly reject any non-empty `NODE_OPTIONS` or unexpected Node runtime flags. In `run`, `runtime_unsafe` logs the recovery hint to stderr and degrades cleanly to the read-only walletless bridge (never loading key/pay code and keeping local payment tools blocked) so read-only editors (Cursor, Claude Desktop) never crash; to enable local payments, clear `NODE_OPTIONS` on the `aigora` MCP server entry (`"env": { "NODE_OPTIONS": "" }`) or run terminal wallet commands with `NODE_OPTIONS=`.

Environment:

| Variable | Meaning |
|---|---|
| `AIGORA_MCP_URL` | Server URL override (defaults to `https://mcp.aigora.org/mcp`; `--url` wins over both) |
| `AIGORA_API_KEY` | Optional Tier-1 key — raises the read rate ceiling (PRD M6.5). Tx-intent tools need only a connected wallet, never a key. |

`init` preserves existing servers and atomically adds or updates only the `aigora` entry, keeping any `env`, pinned `@aigora/mcp@x.y.z` package version, and custom `--url` override you already configured (and automatically pinning `@aigora/mcp@0.4.2` when a local wallet exists). Existing hosted HTTP/SSE `aigora` entries and invalid JSON are refused and never overwritten. Tier 0 needs no key; add `env.AIGORA_API_KEY` to the entry only when using a real Tier-1 key.

For Claude Code, `init` uses top-level `mcpServers` in `~/.claude.json`, the default
[user configuration](https://code.claude.com/docs/en/mcp#mcp-installation-scopes). It retains unrelated
settings, servers and any existing `aigora.env` entries, including an optional key you configured.
Malformed server or environment maps are refused. The obsolete `~/.claude/mcp.json` is left untouched.
Quit Claude Code before running `init`: a running Claude Code can rewrite `~/.claude.json` and drop the new entry.
`claude mcp add` (below) avoids that.

For a project-specific Claude Code entry (read/intent-only without a local wallet), use:

```bash
claude mcp add aigora -- npx @aigora/mcp@latest run
```

## How it works

`run` opens a bidirectional bridge between a stdio server transport (your client's side) and a
streamable-http client transport (Aigora's side). When no local burner wallet exists, read and intent
tools pass through with zero payment overhead, while the 4 reserved local payment tool names
(`wallet_status`, `quote_service`, `buy_service`, `get_purchase`) remain fail-closed: any remote `tools/list`
attempting to shadow them is rejected and `tools/call` for those names is never forwarded to remote.

When a local burner wallet exists (`~/.aigora/pay`), `run` lazy-loads the unified in-process payment host
(`dist/pay-server.js` + isolated `dist/pay-signer.js` subprocess) and exposes local `wallet_status`,
`quote_service`, `buy_service`, and `get_purchase` tools to admitted paying clients (`claude-code`, `codex`,
`openclaw`) while hard-rejecting any remote tool attempting to shadow those names. Keys never leave the
isolated signer subprocess and never reach the remote MCP server. The npm artifact uses Node 24 static
`esbuild` chunks with single-copy third-party bundling and zero runtime npm dependencies; exact bundled
versions and third-party license texts ship in `dist/THIRD_PARTY_LICENSES.txt`.

The deploy-ready documentation source is [`docs/index.md`](docs/index.md). Release verification refuses
README/docs/client-snippet drift, unexpected tarball files, likely secrets, oversized artifacts, unsafe
config writes or a broken installed-binary roundtrip.

## Versioning & deprecation policy (PRD M6.12)

- **Semver**: a **major** bump = a breaking tool-schema change; **minor** = additive tools/fields only
  (AD-022 additive-only discipline); **patch** = fixes. The default server URL baked into the bridge only
  changes in a minor+ (`0.3.0` switches the default URL to `https://mcp.aigora.org/mcp`).
- **Deprecation**: a tool slated for removal first serves `Deprecation: true` + `Sunset: <date>` response
  headers and keeps working until the sunset date; the migration note lives in this README's changelog
  section when it happens.
- **Old clients**: the server answers schema-version mismatches with its current schema and the hint to
  upgrade via `npx @aigora/mcp@latest` (PRD M6.10).

## Release verification

```bash
npm run verify:release
```

This creates the actual tarball in an isolated temporary directory, enforces the package allowlist and
3 MB target, installs it into a clean project, runs `npx aigora-mcp help`, installs all three client
configs, proves invalid JSON is untouched, and drives `initialize` + `tools/list` through the installed
bridge against a local MCP server. The final JSON contains the publish candidate’s SHA-256 and npm
integrity values and checks that `release/<version>.json` records them and the bundled default MCP URL.
Full release verification and integration roundtrips require a full workspace checkout with the web
snippets and local MCP server present. The public `github.com/trionlabs/agent-search-mcp-aigora`
repository is the open-source home of this package; publishing requires repository and npm maintainer
permissions. See [`RELEASE_NOTES.md`](RELEASE_NOTES.md) for the `0.4.2` wallet-safety, cancellation, hostname-consent, validator, Tier 2 catalog on-chain `payTo` verification, universal Celo x402, unified host bridge, and wallet lifecycle notes.
