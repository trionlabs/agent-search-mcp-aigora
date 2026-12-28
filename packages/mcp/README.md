# @aigora/mcp

Aigora MCP client bridge & opt-in local Celo x402 burner wallet. Connects any stdio MCP client (Claude Code, Codex, OpenCode, OpenClaw, Cursor, Claude Desktop, custom) to the public **Aigora MCP server** — the Celo agent registry, service catalog, task/registration toolset (`find_agent`, `list_services`, `rank_agent`, `get_agent_profile`, `list_tasks`, …), and free Celo docs search (`celo_search`, `celo_get`, `celo_latest`) over streamable-http — and optionally multiplexes 4 local `<= 5 USD` (USDC / USD₮ / USA₮ on Celo Mainnet) burner payment tools (`wallet_status`, `quote_service`, `buy_service`, `get_purchase`) on supported paying clients when a local wallet exists.

**Payment consent default:** New `0.7.x` local wallets start in `approvalMode: "auto"`: verified Aigora-native services pay autonomously within your local caps (`<= $0.10/call`, `<= $1/24h`, `<= $5/7d`), external Self-verified services require `confirmQuote` after you confirm seller/price/payee (or pre-allowlist via `wallet allow`), and unverified URLs stay disabled unless opted in. Switch to `wallet caps --approval-mode browser` anytime if you prefer local `127.0.0.1` browser approvals for new/changed sellers, Tier 2/3 calls, over-cap amounts, and repeats (previously approved Tier 1 terms within caps still execute automatically). Off-chain receipt feedback telemetry is **OFF by default in 0.7.4+** (set `AIGORA_RECEIPT_FEEDBACK_URL=default` to opt in; in `0.7.3` it defaults ON and `AIGORA_RECEIPT_FEEDBACK_URL=""` opts out).

## Quickstart

For Claude Code, Codex, OpenCode, OpenClaw or Antigravity, paste this once in your terminal.

```bash
npx -y @aigora/mcp@0.7.4 onboard
# Or on headless servers / SSH sessions (zero-GUI 3-Tier mode):
npx -y @aigora/mcp@0.7.4 onboard --headless --keystore file-auto
```

Choose one or more clients and preview a catalog listing for free. Press Enter at the payment question
to finish without creating a wallet. Start a new client session and use the prompt shown.
Existing payment settings stay in place. The command never buys a service.

### Free Celo Docs (Celo Build)

Celo docs are included: `celo_search`, `celo_get` and `celo_latest` answer from official Celo ecosystem pages, with sources.
They are free and read-only, and need no wallet or sign-in.
Cite the returned source and date, and follow any `assertions[]` or `freshness_warning`.
Ask for contract addresses with `include_address: true` only when the user needs one.
Data comes from Celo Build: https://celobuild.aigora.org

### First payment with USDC

1. Opt in to a local wallet and confirm the prompts yourself. Compare the **entire**
   address in your terminal with `/fund`. Send native USDC on Celo Mainnet from your
   browser wallet (or use the secondary QR/address transfer). The sender may pay a
   transfer fee. The suggested 2 USDC is editable. Keep the balance small. Spending
   limits cannot protect the full deposit if a key is compromised.
2. Check the available balance in your terminal. If setup stops, run the same command
   again. Check any pending transfer before sending more.
3. Ask your client to check `wallet_status` and use `quote_service` for an `exact`
   price and seller. **Your local wallet needs no CELO for this payment.** The
   [Celo facilitator](https://docs.celo.org/build/agents/x402) pays the network fee
   to settle the signed USDC authorization. You still pay the service price.
4. If the live quote fits your available funds and limits, request one purchase: in default `auto` mode, Tier 1 curated services pay autonomously within caps and Tier 2 verified services proceed via `confirmQuote` (or `wallet allow`); in opt-in/legacy `approvalMode: 'browser'`, confirm the purchase in your local `127.0.0.1` browser. If the response is lost, check `get_purchase` with the original purchase ID before considering another purchase.

### Connection and funding options

Setup reuses compatible entries. New connections use hosted HTTP for discovery and a separate
pinned `aigora-pay` entry (`serve-pay`) for local tools, with a 330-second payment timeout
in Codex. An existing pinned unified `run` needs no second entry. If a selected client has a
clean legacy `@aigora/mcp` entry (older/floating version, missing 330s timeout, or duplicate
`aigora` alongside an active Claude Code `aigora@aigora` plugin), `onboard` shows the exact
change and asks `[y/N]` before applying a snapshot-bound, read-back-verified update (staged
atomic file replacement for Codex/OpenCode; verified CLI commands for Claude Code/OpenClaw).
Newer pins, custom URLs, custom env vars/keys, disabled entries, and project overrides remain
fail-closed with a specific reason. Use the same command to resume after an interruption. Reconnecting an existing wallet
requires human verification.
Select one client, multiple numbers separated by commas or `a` for all. Setup installs
the package skill for the selected clients and preserves custom edits. It checks all detected
clients for unpinned Aigora commands before wallet setup. Check other profiles and project
overrides separately. OpenClaw needs a local runtime that supports stdio.

The terminal confirmation stays on this computer. Sending from a connected browser wallet
on `/fund` requires an Aigora session; the secondary raw-address QR and Copy button work
without signing in after you confirm the full address. No external wallet gains agent
spending permissions.

To browse curated services immediately without restarting your MCP client (zero keys,
zero wallet lookup, zero spend):

```bash
npx -y @aigora/mcp@0.7.4 discover
```

For a standard `upto` quote, provide `maxAmountUsdc` and review the maximum. Only Celo
Mainnet USDC v2 with the pinned Permit2 proxy and facilitator is supported. A pre-existing
allowance is required. Setup creates none. Prefer an exact-price service with a fresh wallet.
Check `get_purchase` for the finalized charge. Until a matching transfer or a finalized unused
Permit2 deadline is verified on-chain, the spending limits count the full maximum. A seller response
alone cannot reduce it.

### Other installation options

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

# Opt-in local <= 5 USDC petty-cash burner wallet (defaults to celo-mainnet):
npx -y @aigora/mcp@0.7.4 wallet init [--client claude-code|codex|openclaw|opencode|antigravity] [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file-auto|file] [--headless] [--allow-assistant]
npx -y @aigora/mcp@0.7.4 wallet status
npx -y @aigora/mcp@0.7.4 wallet log
npx -y @aigora/mcp@0.7.4 wallet freeze
npx -y @aigora/mcp@0.7.4 wallet unfreeze
npx -y @aigora/mcp@0.7.4 wallet caps [--per-call U] [--daily U] [--total U] [--days N] [--burst-count N] [--burst-window S] [--renew] [--tier2-policy model_confirm|allowlist] [--tier3|--no-tier3] [--approval-mode auto|browser] [--headless]
npx -y @aigora/mcp@0.7.4 wallet allow --add <serviceKey> [--label <text>] | --remove <serviceKey> [--headless] [--allow-assistant] | --list
npx -y @aigora/mcp@0.7.4 wallet sweep --to <0xAddress> [--amount <usdc>] [--asset USDC|USDT|USAT]
npx -y @aigora/mcp@0.7.4 wallet retire [--force] [--headless]
```

*(Note: policy-loosening and fund-moving commands — `unfreeze`, `sweep`, `allow --add`, `--tier3`, `--approval-mode auto`, `--renew`, or raising caps — always require an interactive human terminal and typed confirmation code; `--headless` works only for initial setup and rule-tightening changes.)*

**Supported paying clients vs read/intent-only clients:**
- **Paying MCP clients** (`wallet_status`, `quote_service`, `buy_service`, `get_purchase` enabled after `wallet init`): `claude-code`, `codex`, `opencode`, `openclaw`, `antigravity` (`agy`).
- **Read/intent-only MCP clients** (no local payment tools, even if a local burner wallet exists): `cursor`, `claude-desktop`, `claude-ai`.

**3-Tier Celo x402 payment model:**
- **Tier 1 (`aigora_verified_native`):** reviewed Self-verified Aigora-native services execute autonomously within your local caps (`approvalMode: "auto"` default; `approvalMode: "browser"` opt-in restores `127.0.0.1` review where a human can approve higher amounts).
- **Tier 2 (`verified_external`):** catalog ERC-8004 external services with strict `agentWallet` payee verification (`payee_mismatch`/`payee_not_set` fail-closed) and live on-chain `SelfAgentRegistry` verification — probe with `quote_service`, confirm seller/price/payee with the user, then pass `buy_service({ ..., confirmQuote })` (or pre-allowlist via `wallet allow --add <serviceKey>` in an interactive terminal).
- **Tier 3 (`unverified_external`):** direct URLs and non-Self catalog listings — disabled by default (`tier3_disabled`) unless explicitly enabled (`wallet caps --tier3` in an interactive terminal) and confirmed per call (`allowUnverified: true` + `confirmQuote`). Use `npx @aigora/mcp validate <url>` for 7 read-only compatibility checks.

`wallet init` defaults to `--client claude-code` and `--network celo-mainnet` (Celo Mainnet `42220`, matching the default production MCP endpoint `https://mcp.aigora.org/mcp`). Pass `--network celo-sepolia-rc` to create a Celo Sepolia RC (`11142220`) wallet instead (next-step commands include `--url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp`). Keep the burner balance `<= 5 USDC` and fund only what you are willing to spend; use `wallet sweep --to <0xAddress>` (strict EIP-55 checksum check on mixed-case addresses; native CELO gas or Mainnet CIP-64 USDC fee currency; prints checksummed recipient, amount, network, and any pre-prompt `inFlightWarning` before confirmation, plus `status: "confirmed" | "submitted"`, `ledgerLogged`, and `txHash` on revert/timeout when available) to recover remaining USDC, `wallet caps` to adjust caps within v1 hard ceilings (`$0.10`/`$1`/`$5`, `1..7` days), or `wallet retire [--force]` (verifies BOTH zero USDC and zero native CELO balances via raw `eth_getBalance` hex validation before prompting unless `--force`, failing closed on `rpc_unavailable` or `balance_nonzero`; clean zero-balance retire removes file/DPAPI keystores and archives `~/.aigora/pay`; `--force` warns on non-zero/unverified balances and archives while keeping the keystore with `keystorePreserved: true` for file/DPAPI or OS keychain until funds are swept/verified).

For wallet-enabled setups, pin the exact release (`@aigora/mcp@0.7.4`) rather than `@latest` so key-handling code does not auto-update silently (if you previously ran `init --client=claude-code` or configured `@aigora/mcp@latest`, replace it with `@aigora/mcp@0.7.4` before restarting):
- **Claude Code:** `claude mcp add --scope user aigora -- npx -y @aigora/mcp@0.7.4 run`
- **Codex:** `codex mcp add aigora -- npx -y @aigora/mcp@0.7.4 run`, then add `tool_timeout_sec = 330` under the existing `[mcp_servers.aigora]` section in `~/.codex/config.toml` (do not add a duplicate table header).
- **OpenCode:** use `onboard` to install the appropriate config for your client. For manual setup, use a local server with `command: ["npx", "-y", "@aigora/mcp@0.7.4", "run"]`. For v1 use `mcp.aigora.timeout = 330000`. For v2 use `mcp.servers.aigora.timeout.execution = 330000`.
- **OpenClaw:** add `aigora` under `mcp.servers` in `~/.openclaw/openclaw.json` (`{ "aigora": { "command": "npx", "args": ["-y", "@aigora/mcp@0.7.4", "run"], "requestTimeoutMs": 330000 } }`), then restart OpenClaw.

All human wallet setup disclosures, terminal confirmations (`yes`; legacy `evet` is still accepted), and local `127.0.0.1` browser approval/passphrase screens are in English. Both OS keystores (macOS Keychain, Linux `secret-tool`, Windows DPAPI) and `--keystore file` unlock lazily on the first `buy_service` call (zero prompts at client startup) and retry cleanly on subsequent calls after refusal, cancel, timeout, wrong passphrase, or signer restart without restarting your client.

**Troubleshooting `runtime_unsafe` in wallet mode:** for runtime isolation, wallet-enabled `run` and key-touching `wallet` subcommands (`init`, `create`, `unfreeze`, `caps`, `retire`, `sweep`) strictly reject any non-empty `NODE_OPTIONS` or unexpected Node runtime flags. In `run`, `runtime_unsafe` logs the recovery hint to stderr and degrades cleanly to the read-only walletless bridge (never loading key/pay code and keeping local payment tools blocked) so read-only editors (Cursor, Claude Desktop) never crash; to enable local payments, clear `NODE_OPTIONS` on the `aigora` MCP server entry (`"env": { "NODE_OPTIONS": "" }`) or run terminal wallet commands with `NODE_OPTIONS=`.

Environment:

| Variable | Meaning |
|---|---|
| `AIGORA_MCP_URL` | Server URL override (defaults to `https://mcp.aigora.org/mcp`; `--url` wins over both) |
| `AIGORA_API_KEY` | Optional Tier-1 API key — raises the read rate ceiling. Tx-intent tools need only a connected wallet, never a key. |
| `AIGORA_RECEIPT_FEEDBACK_URL` | Optional opt-in off-chain receipt feedback endpoint (OFF by default in 0.7.4+; set to `default` to opt in and send signed EIP-712 delivery receipts to Aigora's production feedback receiver, or set an `https://` endpoint URL. In 0.7.3 it defaults ON and `""` opts out). |

`init` preserves existing servers and atomically adds or updates only the `aigora` entry, keeping any `env`, pinned `@aigora/mcp@x.y.z` package version, and custom `--url` override you already configured (and automatically pinning `@aigora/mcp@0.7.4` when a local wallet exists). Existing hosted HTTP/SSE `aigora` entries and invalid JSON are refused and never overwritten. Tier 0 needs no key; add `env.AIGORA_API_KEY` to the entry only when using a real Tier-1 key.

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
`opencode`, `openclaw`, `antigravity`) while hard-rejecting any remote tool attempting to shadow those names. Keys never leave the
isolated signer subprocess and never reach the remote MCP server. The npm artifact uses Node 24 static
`esbuild` chunks with single-copy third-party bundling and zero runtime npm dependencies; exact bundled
versions and third-party license texts ship in `dist/THIRD_PARTY_LICENSES.txt`.

The deploy-ready documentation source is [`docs/index.md`](docs/index.md). Release verification refuses
README/docs/client-snippet drift, unexpected tarball files, likely secrets, oversized artifacts, unsafe
config writes or a broken installed-binary roundtrip.

## Versioning & deprecation policy

- **Semver**: a **major** bump = a breaking tool-schema change; **minor** = additive tools/fields only; **patch** = fixes. The default server URL baked into the bridge only changes in a minor+ (`0.3.0` switches the default URL to `https://mcp.aigora.org/mcp`).
- **Deprecation**: a tool slated for removal first serves `Deprecation: true` + `Sunset: <date>` response headers and keeps working until the sunset date; the migration note lives in this README's changelog section when it happens.
- **Old clients**: the server answers schema-version mismatches with its current schema and the hint to upgrade via `npx @aigora/mcp@latest`.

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
permissions. See [`RELEASE_NOTES.md`](RELEASE_NOTES.md) for guided setup and earlier wallet safety changes.
