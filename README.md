# @aigora/mcp

Aigora MCP client bridge & opt-in local x402 burner wallet (`@aigora/mcp@0.3.0`). Connects any stdio MCP client (Claude Code, Codex, OpenClaw, Cursor, Claude Desktop, OpenCode, Hermes, custom) to the public **Aigora MCP server** (`https://mcp.aigora.org/mcp`) — the Celo agent registry, service catalog, and bounty toolset (`find_agent`, `list_services`, `rank_agent`, `get_agent_profile`, `list_tasks`, `create_bounty_intent`, …) over streamable-http — and optionally multiplexes local `<= 5 USDC` burner payment tools (`wallet_status`, `buy_service`, `get_purchase`) on supported paying clients when a local wallet exists.

## Quickstart

```bash
# Safely merge the Aigora server into each supported client config:
npx @aigora/mcp@latest init --client=claude-code
npx @aigora/mcp@latest init --client=cursor
npx @aigora/mcp@latest init --client=claude-desktop

# Custom client / debugging — run the bridge directly:
npx @aigora/mcp@latest run [--url https://…/mcp]

# Opt-in local <= 5 USDC petty-cash burner wallet (human-only interactive TTY; defaults to celo-mainnet):
npx @aigora/mcp@0.3.0 wallet init [--client claude-code|codex|openclaw] [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file]
npx @aigora/mcp@0.3.0 wallet status
npx @aigora/mcp@0.3.0 wallet log
npx @aigora/mcp@0.3.0 wallet freeze
npx @aigora/mcp@0.3.0 wallet unfreeze
npx @aigora/mcp@0.3.0 wallet caps [--per-call U] [--daily U] [--total U] [--days N]
```

**Supported paying clients vs read/intent-only clients:**
- **Paying MCP clients** (`wallet_status`, `buy_service`, `get_purchase` enabled after `wallet init`): `claude-code`, `codex`, `openclaw`.
- **Read/intent-only MCP clients** (no local payment tools, even if a local burner wallet exists): `cursor`, `claude-desktop`, `claude-ai`.

`wallet init` defaults to `--client claude-code` and `--network celo-mainnet` (Celo Mainnet `42220`, matching the default production MCP endpoint `https://mcp.aigora.org/mcp`). Pass `--network celo-sepolia-rc` to create a Celo Sepolia RC (`11142220`) wallet instead. Keep the burner balance `<= 5 USDC`; there is no wallet export or sweep command — fund only what you are willing to spend.

For wallet-enabled setups, pin the exact release (`@aigora/mcp@0.3.0`) rather than `@latest` so key-handling code does not auto-update silently:
- **Claude Code:** `claude mcp add --scope user aigora -- npx @aigora/mcp@0.3.0 run`
- **Codex:** `codex mcp add aigora -- npx @aigora/mcp@0.3.0 run`, then add `tool_timeout_sec = 330` under the existing `[mcp_servers.aigora]` table in `~/.codex/config.toml`.
- **OpenClaw:** add `aigora` under `mcp.servers` in `~/.openclaw/openclaw.json` (`{ "aigora": { "command": "npx", "args": ["@aigora/mcp@0.3.0", "run"] } }`), then restart OpenClaw.

All local burner setup disclosures (`wallet init`), terminal confirmations (`yes`; legacy `evet` is still accepted), and local `127.0.0.1` browser approval/passphrase screens render in English. With `--keystore file` (Linux/Windows passphrase fallback), the bridge does **not** pop open a passphrase tab at client startup (`initialize`): it opens the local passphrase page lazily on the first `buy_service` call, cancels cleanly via `pagehide` if closed, and retries on the next call without restarting your client.

Environment:

| Variable | Meaning |
|---|---|
| `AIGORA_MCP_URL` | Server URL override (defaults to `https://mcp.aigora.org/mcp`; `--url` wins over both) |
| `AIGORA_API_KEY` | Optional Tier-1 key — raises the read rate ceiling (sent only to the matching bridge/row origin). Tx-intent tools need only a connected wallet, never a key. |
| `AIGORA_RECEIPT_FEEDBACK_URL` | Optional HTTPS receiver for best-effort 0-gas EIP-712 receipt attestations after settled x402 purchases (non-blocking background POST; DNS-pinned public HTTPS only). |

## Other clients

`init` does not write these configs. Add the entry yourself, then reload MCP or restart the client. Keep intent tools (`*_intent`, `refine_bounty_spec`) and local burner payment tools (`wallet_status`, `buy_service`, `get_purchase`) behind your client's approval prompt.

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
- [`packages/pay/`](packages/pay/) — local `<= 5 USDC` burner wallet engine, spend firewall, and isolated signer subprocess (`Apache-2.0`)
- [`packages/sdk/`](packages/sdk/) — x402 direct-service continuation, receipt feedback attestation, and cross-OS private store primitives (`Apache-2.0`)
- [`plugins/aigora/`](plugins/aigora/) — native Claude Code & Codex plugin distribution ([plugin policy](PLUGIN.md))
- [`SECURITY.md`](SECURITY.md) — security model and private vulnerability reporting

## Development & reproducible release verification

`@aigora/mcp@0.3.0` (like `0.1.0`, `0.1.2`, and `0.2.1`) was published from the maintainer's machine with npm 2FA (without SLSA provenance attestation); future versions (`0.3.1+`) target `.github/workflows/release.yml` npm OIDC trusted publishing with SLSA `--provenance` (gated by the `npm-publish` environment approval). Reproducing the exact `0.3.0` tarball integrity requires installing all three workspace lockfiles under Node `24.21.0`:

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
