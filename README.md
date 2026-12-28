# @aigora/mcp

Aigora MCP client bridge & opt-in local Celo x402 burner wallet (`@aigora/mcp@0.7.4`, Node `24+`). Connects any stdio MCP client (Claude Code, Codex, OpenCode, OpenClaw, Antigravity, Cursor, Claude Desktop, Hermes, custom) to the public **Aigora MCP server** (`https://mcp.aigora.org/mcp`) — the Celo agent registry, service catalog, task/registration toolset (`find_agent`, `list_services`, `rank_agent`, `get_agent_profile`, `list_tasks`, …), and free Celo docs search (`celo_search`, `celo_get`, `celo_latest`) over streamable-http — and optionally exposes 4 local `<= 5 USD` (USDC / USD₮ / USA₮ on Celo Mainnet) burner payment tools (`wallet_status`, `quote_service`, `buy_service`, `get_purchase`) on supported paying clients via a pinned `serve-pay` entry or unified `run` bridge when a local wallet exists.

**Payment consent default:** New `0.7.x` local wallets start in `approvalMode: "auto"`: verified Aigora-native services pay autonomously within your local caps (`<= $0.10/call`, `<= $1/24h`, `<= $5/7d`), external Self-verified services require `confirmQuote` after you confirm seller/price/payee (or pre-allowlist via `wallet allow`), and unverified URLs stay disabled unless opted in. Switch to `wallet caps --approval-mode browser` anytime if you prefer local `127.0.0.1` browser approvals for new/changed sellers, Tier 2/3 calls, over-cap amounts, and repeats (previously approved Tier 1 terms within caps still execute automatically). Off-chain receipt feedback telemetry is **OFF by default in 0.7.4+** (set `AIGORA_RECEIPT_FEEDBACK_URL=default` to opt in; in `0.7.3` it defaults ON and `AIGORA_RECEIPT_FEEDBACK_URL=""` opts out).

## Quickstart

For Claude Code, Codex, OpenCode, OpenClaw or Antigravity, paste this once in your terminal:

```bash
npx -y @aigora/mcp@0.7.4 onboard
# Or on headless servers / SSH sessions (zero-GUI 3-Tier mode):
npx -y @aigora/mcp@0.7.4 onboard --headless --keystore file-auto
```

Choose one or more clients and preview a catalog listing for free. Press Enter at the payment question to finish without creating a wallet. New connections pair hosted HTTP (`https://mcp.aigora.org/mcp`) for discovery with a separate pinned `aigora-pay` (`serve-pay`) entry for local payment tools (with `tool_timeout_sec = 330` in Codex), while existing compatible pinned `run` setups stay in place.

To browse curated services immediately without restarting your MCP client (zero keys, zero wallet lookup, zero spend):

```bash
npx -y @aigora/mcp@0.7.4 discover
```

### Free Celo Docs (Celo Build)

Celo docs are included: `celo_search`, `celo_get`, and `celo_latest` answer from official Celo ecosystem pages, with sources (`https://celobuild.aigora.org`). They are free and read-only, and need no wallet or sign-in.

### Other CLI commands

```bash
# Safely merge the Aigora server into supported read/intent client configs (individually or all at once):
npx @aigora/mcp@latest init --client=claude-code
npx @aigora/mcp@latest init --client=cursor
npx @aigora/mcp@latest init --client=claude-desktop
npx @aigora/mcp@latest init --client=all

# Custom client / debugging — run the unified bridge or local payment server directly:
npx @aigora/mcp@latest run [--url https://…/mcp]
npx -y @aigora/mcp@0.7.4 serve-pay

# Validate any Celo USDC/USD₮/USA₮ x402 endpoint (7 read-only checks; zero keys, zero signing, zero spend):
npx @aigora/mcp@latest validate <url> [--method POST|GET] [--chain 42220|11142220] [--pay-to <0xAddress>] [--origin https://aigora.org] [--require-browser] [--json]

# Opt-in local <= 5 USD petty-cash burner wallet (defaults to celo-mainnet):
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

*(Policy-loosening and fund-moving commands — `unfreeze`, `sweep`, `allow --add`, `--tier3`, `--approval-mode auto`, `--renew`, or raising caps — always require an interactive human terminal and typed confirmation code; `--headless` works only for initial setup and rule-tightening changes.)*

**Supported paying clients vs read/intent-only clients:**
- **Paying MCP clients** (`wallet_status`, `quote_service`, `buy_service`, `get_purchase` enabled after wallet setup): `claude-code`, `codex`, `opencode`, `openclaw`, `antigravity` (`agy`).
- **Read/intent-only MCP clients** (no local payment tools, even if a local burner wallet exists): `cursor`, `claude-desktop`, `claude-ai`.

**3-Tier Celo x402 payment model:**
- **Tier 1 (`aigora_verified_native`):** reviewed Self-verified Aigora-native services execute autonomously within your local caps (`approvalMode: "auto"` default; `approvalMode: "browser"` opt-in restores `127.0.0.1` review where a human can approve higher amounts).
- **Tier 2 (`verified_external`):** catalog ERC-8004 external services with strict `agentWallet` payee verification (`payee_mismatch`/`payee_not_set` fail-closed) and live on-chain `SelfAgentRegistry` verification — probe with `quote_service`, confirm seller/price/payee with the user, then pass `buy_service({ ..., confirmQuote })` (or pre-allowlist via `wallet allow`).
- **Tier 3 (`unverified_external`):** direct URLs or unverified catalog endpoints — disabled by default (`tier3_disabled`); opt in explicitly with `wallet caps --tier3` and use `quote_service` + `confirmQuote` (or `approvalMode: "browser"`).

For wallet-enabled setups, pin the exact release (`@aigora/mcp@0.7.4`) rather than `@latest` so key-handling code does not auto-update silently. See [`packages/mcp/README.md`](packages/mcp/README.md) and [`packages/mcp/docs/index.md`](packages/mcp/docs/index.md) for the complete funding, `upto`, keystore, and recovery guide.

Environment:

| Variable | Meaning |
|---|---|
| `AIGORA_MCP_URL` | Server URL override (defaults to `https://mcp.aigora.org/mcp`; `--url` wins over both) |
| `AIGORA_API_KEY` | Optional Tier-1 key — raises the read rate ceiling (sent only to the matching bridge/row origin). Tx-intent tools need only a connected wallet, never a key. |
| `AIGORA_RECEIPT_FEEDBACK_URL` | Optional opt-in off-chain receipt feedback endpoint (**OFF by default in 0.7.4+**; set to `default` to opt in and send signed EIP-712 delivery receipts to Aigora's production feedback receiver, or set an `https://` endpoint URL). |

## Other clients

`init` does not write these configs (use `onboard` for Claude Code, Codex, OpenCode, OpenClaw, and Antigravity, or add the entry yourself). Keep intent tools (`*_intent`, `refine_bounty_spec`) and local burner payment tools (`wallet_status`, `quote_service`, `buy_service`, `get_purchase`) behind your client's approval prompt.

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.aigora]
command = "npx"
args = ["@aigora/mcp@latest", "run"]
# Optional when using the local burner wallet with browser payment approvals:
# tool_timeout_sec = 330

# Headless `codex exec`, or approval_policy = "never", refuses unapproved MCP calls. Pre-approve the read tools only:
[mcp_servers.aigora.tools.find_agent]
approval_mode = "approve"
[mcp_servers.aigora.tools.list_services]
approval_mode = "approve"
[mcp_servers.aigora.tools.get_agent_profile]
approval_mode = "approve"
[mcp_servers.aigora.tools.rank_agent]
approval_mode = "approve"
[mcp_servers.aigora.tools.list_tasks]
approval_mode = "approve"
```

**OpenCode** (`opencode.json`):

```json
{ "mcp": { "aigora": { "type": "local", "command": ["npx", "@aigora/mcp@latest", "run"], "enabled": true } } }
```

**Hermes Agent** (`~/.hermes/config.yaml`):

```yaml
mcp_servers:
  aigora:
    command: "npx"
    args: ["@aigora/mcp@latest", "run"]
```

**OpenClaw**:

```bash
openclaw mcp add aigora --command npx --arg @aigora/mcp@latest --arg run
```

## Repository layout

- [`packages/mcp/`](packages/mcp/) — published `@aigora/mcp` CLI bridge & release evidence ([docs](packages/mcp/docs/index.md), [release notes](packages/mcp/RELEASE_NOTES.md))
- [`packages/pay/`](packages/pay/) — local `<= 5 USD` burner wallet engine, spend firewall, and isolated signer subprocess (`Apache-2.0`)
- [`packages/sdk/`](packages/sdk/) — x402 direct-service continuation, receipt feedback attestation, and cross-OS private store primitives (`Apache-2.0`)
- [`plugins/aigora/`](plugins/aigora/) — native Claude Code & Codex plugin distribution ([plugin policy](PLUGIN.md))
- [`SECURITY.md`](SECURITY.md) — security model and private vulnerability reporting

## Development & reproducible release verification

`@aigora/mcp@0.7.4` runs on Node `24+` (`>= 24`) and builds deterministically under Node `24.21.0` (`packages/mcp/release/0.7.4.json`). Historical `0.1.0` through `0.7.4` releases were published from the maintainer's machine with npm 2FA (`owner-2fa-no-provenance`, without SLSA provenance); `0.7.5+` targets `.github/workflows/release.yml` npm OIDC trusted publishing with SLSA `--provenance`. Automated CI and release workflows enforce `npm audit --audit-level=high`. Reproducing the exact `0.7.4` tarball integrity (with 100% `checkJs` typechecking across `sdk`, `pay`, and `mcp`) requires installing all three workspace lockfiles under Node `24.21.0`:

```bash
npm --prefix packages/sdk ci --ignore-scripts
npm --prefix packages/pay ci --ignore-scripts
npm --prefix packages/mcp ci --ignore-scripts
npm --prefix packages/sdk audit --audit-level=high
npm --prefix packages/pay audit --audit-level=high
npm --prefix packages/mcp audit --audit-level=high
npm run typecheck
npm test
npm run verify:release
npm run test:plugin
```
