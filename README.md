# @aigora/mcp

Aigora MCP client bridge & opt-in local x402 burner wallet (`@aigora/mcp@0.3.2`). Connects any stdio MCP client (Claude Code, Codex, OpenClaw, Cursor, Claude Desktop, OpenCode, Hermes, custom) to the public **Aigora MCP server** (`https://mcp.aigora.org/mcp`) — the Celo agent registry, service catalog, and bounty toolset (`find_agent`, `list_services`, `rank_agent`, `get_agent_profile`, `list_tasks`, `create_bounty_intent`, …) over streamable-http — and optionally multiplexes local `<= 5 USDC` burner payment tools (`wallet_status`, `buy_service`, `get_purchase`) on supported paying clients when a local wallet exists.

## Quickstart

```bash
# Safely merge the Aigora server into each supported client config:
npx @aigora/mcp@latest init --client=claude-code
npx @aigora/mcp@latest init --client=cursor
npx @aigora/mcp@latest init --client=claude-desktop

# Custom client / debugging — run the bridge directly:
npx @aigora/mcp@latest run [--url https://…/mcp]

# Opt-in local <= 5 USDC petty-cash burner wallet (human-only interactive TTY; defaults to celo-mainnet):
npx -y @aigora/mcp@0.3.2 wallet init [--client claude-code|codex|openclaw] [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file]
npx -y @aigora/mcp@0.3.2 wallet status
npx -y @aigora/mcp@0.3.2 wallet log
npx -y @aigora/mcp@0.3.2 wallet freeze
npx -y @aigora/mcp@0.3.2 wallet unfreeze
npx -y @aigora/mcp@0.3.2 wallet caps [--per-call U] [--daily U] [--total U] [--days N] [--renew]
```

**Supported paying clients vs read/intent-only clients:**
- **Paying MCP clients** (`wallet_status`, `buy_service`, `get_purchase` enabled after `wallet init`): `claude-code`, `codex`, `openclaw`.
- **Read/intent-only MCP clients** (no local payment tools, even if a local burner wallet exists): `cursor`, `claude-desktop`, `claude-ai`.

`wallet init` defaults to `--client claude-code` and `--network celo-mainnet` (Celo Mainnet `42220`, matching the default production MCP endpoint `https://mcp.aigora.org/mcp`). Pass `--network celo-sepolia-rc` to create a Celo Sepolia RC (`11142220`) wallet instead (`wallet init` prints the matching Sepolia `--url` override for your client). Keep the burner balance `<= 5 USDC`; there is no wallet export or sweep command — fund only what you are willing to spend. `wallet log` prints a 12-column TSV including `payment_tx_hash`. Re-running `init` preserves existing custom `--url` overrides, pinned `@aigora/mcp@x.y.z` versions, and `aigora.env` entries, automatically pins `@aigora/mcp@0.3.2` when a local wallet exists, and refuses to silently overwrite existing hosted HTTP/SSE `aigora` entries.

For wallet-enabled setups, pin the exact release (`@aigora/mcp@0.3.2`) rather than `@latest` so key-handling code does not auto-update silently:
- **Claude Code:** `claude mcp add --scope user aigora -- npx -y @aigora/mcp@0.3.2 run`
- **Codex:** `codex mcp add aigora -- npx -y @aigora/mcp@0.3.2 run`, then add `tool_timeout_sec = 330` under the existing `[mcp_servers.aigora]` table in `~/.codex/config.toml`.
- **OpenClaw:** add `aigora` under `mcp.servers` in `~/.openclaw/openclaw.json` (`{ "aigora": { "command": "npx", "args": ["-y", "@aigora/mcp@0.3.2", "run"] } }`), then restart OpenClaw.

All local burner setup disclosures (`wallet init`), terminal confirmations (`yes`; legacy `evet` is still accepted), and local `127.0.0.1` browser approval/passphrase screens render in English. Both `--keystore file` (lazy unlock on first `buy_service`, never popping open a tab on `initialize`) and OS keystores (`macOS Keychain`, Linux `secret-tool`, Windows DPAPI) recover cleanly on subsequent `buy_service` calls after cancel, refusal, timeout, or signer restart without restarting your MCP client, and cancel immediately via `pagehide` if an approval/passphrase tab is closed. Local storage verification supports macOS APFS/HFS+ (macOS 13–15+), Linux ext4/xfs/btrfs/ZFS/F2FS/bcachefs & Fedora Silverblue (`/home -> /var/home`), and Windows local-private paths; `get_purchase` recovers `paid_pending` deliveries (replaying saved authorizations on `404`/`409` without re-signing) and finalized on-chain `USDC.authorizationState` unblocks expired `closed_unpaid` repeats. If your shell or IDE exports `NODE_OPTIONS`, wallet-mode `run` logs the recovery hint and degrades cleanly to the read-only walletless bridge (never loading key/pay code) instead of crashing read-only editors; clear `NODE_OPTIONS` on the `aigora` MCP server entry (`"env": { "NODE_OPTIONS": "" }`) to enable local payments.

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

`@aigora/mcp@0.3.2` targets `.github/workflows/release.yml` npm OIDC trusted publishing with SLSA `--provenance` (gated by the `npm-publish` environment approval); earlier releases (`0.1.0`, `0.1.2`, `0.2.1`, `0.3.0`, and `0.3.1`) were published from the maintainer's machine with npm 2FA (`owner-2fa-no-provenance`, without SLSA provenance attestation). Automated CI and release workflows enforce `npm audit --audit-level=high`, while manual pre-release verification checks `npm audit --audit-level=low` (`0` vulnerabilities). Reproducing the exact `0.3.2` tarball integrity (with 100% `checkJs` typechecking across `sdk`, `pay`, and `mcp`) requires installing all three workspace lockfiles under Node `24.21.0`:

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
