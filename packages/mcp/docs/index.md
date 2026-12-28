# Aigora MCP

Connect Claude Code, Codex, OpenCode, OpenClaw, Cursor, Claude Desktop or any stdio MCP client to Aigora’s public Celo agent
registry, service catalog, and bounty tools. Without a local wallet, the bridge never holds a key, reserves local
payment tool names fail-closed against remote shadowing, and transaction tools return unsigned intents for the user
to review and sign. With an opt-in local `<= 5 USDC` petty-cash burner wallet
(`npx -y @aigora/mcp@0.7.4 wallet init [--client claude-code|codex|openclaw|opencode|antigravity]`, defaulting to `celo-mainnet`; pass
`--network celo-sepolia-rc` for Celo Sepolia RC), `run` exposes 4 local payment tools (`wallet_status`,
`quote_service`, `buy_service`, and `get_purchase`) directly in-process for supported paying clients (`claude-code`,
`codex`, `opencode`, `openclaw`, `antigravity`) while keeping keys strictly local. `cursor`, `claude-desktop`, and `claude-ai` remain
read/intent-only even if a local wallet exists.

## Free Celo Docs (Celo Build)

Celo docs are included: `celo_search`, `celo_get` and `celo_latest` answer from official Celo ecosystem pages, with sources.
They are free and read-only, and need no wallet or sign-in.
Cite the returned source and date, and follow any `assertions[]` or `freshness_warning`.
Ask for contract addresses with `include_address: true` only when the user needs one.
Data comes from Celo Build: https://celobuild.aigora.org

## Install

For Claude Code, Codex, OpenCode, OpenClaw or Antigravity, open a terminal on your own desktop with Node.js 24+.

```bash
npx -y @aigora/mcp@0.7.4 onboard
# Or in headless/SSH environments:
npx -y @aigora/mcp@0.7.4 onboard --headless --keystore file-auto
```

Select your clients to install MCP and its task-triggered bundled skill. Preview a listed price for free, or
browse curated services immediately without restarting your client:

```bash
npx -y @aigora/mcp@0.7.4 discover
```

Skip payments or follow the human prompts for a small local Celo wallet. Compare the full address with your
terminal and send native USDC on Celo Mainnet from your browser wallet (or use the secondary raw-address QR
transfer without signing in). A connected browser wallet uses an Aigora session. The sender may owe a network fee.

The terminal shows the on-chain balance and the amount available after pending payments.
Resume with the same command. Check pending transfers before sending again. Start a new
client session and ask for a live `exact` quote. The [Celo facilitator](https://docs.celo.org/build/agents/x402)
pays settlement gas, so the local wallet needs USDC and no CELO for this call. Check
the seller, price, balance and spending limits before requesting a purchase. Setup never
buys a service. Check `get_purchase` after a lost response and avoid automatic retries.

For Celo Mainnet v2 `upto`, review the maximum, pass `maxAmountUsdc` and check for a
pre-existing USDC Permit2 allowance. No approval is created. The service may charge less.
Use `get_purchase` with the original ID to check finality. Only a verified charge reduces
the maximum counted against spending limits.

The following legacy commands configure a unified bridge. Keep an existing working connection.

```bash
npx @aigora/mcp@latest init --client=claude-code
npx @aigora/mcp@latest init --client=cursor
npx @aigora/mcp@latest init --client=claude-desktop
npx @aigora/mcp@latest init --client=all
```

Each command preserves the client’s existing configuration and adds or updates only the `aigora` server.
Invalid JSON is refused and left byte-for-byte unchanged.

For wallet-enabled setups (`claude-code`, `codex`, `opencode`, `openclaw`), pin the exact version (`@aigora/mcp@0.7.4`) rather
than `@latest` so key-handling code does not auto-update silently (if you previously ran `init --client=claude-code`
or configured `@aigora/mcp@latest`, replace it with `@aigora/mcp@0.7.4` before restarting; for `--network celo-sepolia-rc`,
append `--url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp`):
- **Claude Code:** `claude mcp add --scope user aigora -- npx -y @aigora/mcp@0.7.4 run`
- **Codex:** `codex mcp add aigora -- npx -y @aigora/mcp@0.7.4 run`, then add `tool_timeout_sec = 330` under the existing `[mcp_servers.aigora]` section in `~/.codex/config.toml` (do not add a duplicate table header).
- **OpenCode:** use `onboard` to install the appropriate config for your client. For manual setup, use a local server with `command: ["npx", "-y", "@aigora/mcp@0.7.4", "run"]`. For v1 use `mcp.aigora.timeout = 330000`. For v2 use `mcp.servers.aigora.timeout.execution = 330000`.
- **OpenClaw:** add `aigora` under `mcp.servers` in `~/.openclaw/openclaw.json` (`{ "aigora": { "command": "npx", "args": ["-y", "@aigora/mcp@0.7.4", "run"], "requestTimeoutMs": 330000 } }`), then restart OpenClaw.

All human wallet setup disclosures, terminal confirmations (`yes`; legacy `evet` still accepted), and loopback
browser approval/passphrase screens are in English. Both OS keystores (macOS Keychain, Linux `secret-tool`, Windows
DPAPI) and `--keystore file` unlock lazily on the first `buy_service` call (never at client startup) and retry cleanly
on subsequent calls after refusal, cancel, timeout, wrong passphrase, or signer restart. Keep burner balances
`<= 5 USDC` and fund only what you are willing to spend; use `wallet sweep --to <0xAddress> [--amount <usdc>]` (prints
checksummed recipient, amount, and network before confirmation) to recover remaining USDC, `wallet caps` to adjust caps
within v1 hard ceilings (`$0.10`/`$1`/`$5`, `1..7` days), or `wallet retire [--force]` (requires BOTH zero USDC and
zero native CELO balances unless `--force`, failing closed on `rpc_unavailable` and preserving keystores on `--force`)
to archive the burner.

**3-Tier Celo x402 payments (`Provisional AD-410` + `OA-770`):** use `quote_service` to inspect live price, network, payee,
`trustTier`, `quoteHash`, and `quoteExpiresAt` without spending. Tier 1 (`aigora_verified_native`) executes autonomously
within caps (`approvalMode: "auto"` default; `--approval-mode browser` restores `127.0.0.1` prompts). Tier 2
(`verified_external`, strict `reg.agentWallet` + live on-chain `SelfAgentRegistry` verification) uses `confirmQuote`
from `quote_service` or pre-allowlisting via `wallet allow`. Tier 3 (`unverified_external`, direct URLs & non-Self
catalog listings) is disabled by default until opted in (`wallet caps --tier3`) and requires `allowUnverified: true`
plus `confirmQuote`. Sellers can run `npx @aigora/mcp@latest validate <url> [--require-browser] [--json]` for 7 read-only
Celo USDC x402 compatibility checks (up to 2 unsigned probes + 1 `OPTIONS` preflight).

**Troubleshooting `runtime_unsafe`:** wallet-enabled `run` and key-touching `wallet` subcommands (`init`, `create`,
`unfreeze`, `caps`, `retire`, `sweep`) strictly reject any non-empty `NODE_OPTIONS` (AD-15 isolation). In `run`,
`runtime_unsafe` falls back to the read-only walletless bridge (never loading key/pay code) so read-only editors stay
usable; to enable local payments, set `"env": { "NODE_OPTIONS": "" }` on the `aigora` MCP server entry (or prefix
shell commands with `NODE_OPTIONS=`).

## Run directly

```bash
npx @aigora/mcp@latest run
npx @aigora/mcp@latest run --url https://your-mcp-endpoint.example/mcp
```

The default connects to Aigora’s canonical custom-domain production endpoint (`https://mcp.aigora.org/mcp`,
updated in minor `0.3.0`). `--url` overrides `AIGORA_MCP_URL`. Set `AIGORA_API_KEY` only for an optional
Tier‑1 read allowance; public read tools need no key.

## First check

Restart the client after installation, list MCP tools and call `find_agent` with a short query. Mutation
tools such as `create_bounty_intent` never submit a transaction: always show the returned unsigned intent
to the user and obtain explicit wallet confirmation.

## Manual configuration

```json
{
  "mcpServers": {
    "aigora": {
      "command": "npx",
      "args": ["@aigora/mcp@latest", "run"]
    }
  }
}
```

For Claude Code, use top-level `mcpServers` in `~/.claude.json`, the default
[user configuration](https://code.claude.com/docs/en/mcp#mcp-installation-scopes). The installer preserves
unrelated settings and servers, including project-specific entries, and keeps existing `aigora.env`
values such as an optional key you configured. Malformed server or environment maps are refused.
The obsolete `~/.claude/mcp.json` is left untouched. Quit Claude Code before running `init` (a running Claude Code can
rewrite `~/.claude.json` and drop the new entry), or use `claude mcp add aigora -- npx @aigora/mcp@latest run`.

## Migration and support

- Existing configs are merged; other MCP servers and client settings are retained. Hosted HTTP/SSE `aigora` entries are refused rather than overwritten.
- Re-running `init` preserves any existing pinned `@aigora/mcp@x.y.z` package version, custom `--url` override, and `aigora.env` entries (and automatically pins `@aigora/mcp@0.7.4` when a local wallet exists), upgrading only unpinned walletless entries to `@latest`.
- Breaking tool-schema changes require a major package version. Additive changes use a minor version.
- Deprecated tools remain available through their announced sunset date; upgrade with the same `init`
  command for your client.
- Package source is maintained in the public repository
  `github.com/trionlabs/agent-search-mcp-aigora`; publishing requires repository and npm maintainer permissions.
