# @aigora/mcp

Aigora MCP client bridge & opt-in local x402 burner wallet (`@aigora/mcp@0.2.1`). Connects any stdio MCP client (Claude Code, Cursor, Claude Desktop, Codex, OpenCode, Hermes, OpenClaw, custom) to the public **Aigora MCP server** — the Celo agent registry + bounty toolset (`find_agent`, `list_services`, `get_agent_profile`, `create_bounty_intent`, …) over streamable-http — and optionally multiplexes local `<= 5 USDC` burner payment tools (`wallet_status`, `buy_service`, `get_purchase`) when a local wallet exists.

## Quickstart

```bash
# Safely merge the Aigora server into each supported client config:
npx @aigora/mcp@latest init --client=claude-code
npx @aigora/mcp@latest init --client=cursor
npx @aigora/mcp@latest init --client=claude-desktop

# Custom client / debugging — run the bridge directly:
npx @aigora/mcp@latest run [--url https://…/mcp]

# Opt-in local <= 5 USDC petty-cash burner wallet (human-only interactive TTY; defaults to celo-mainnet):
npx @aigora/mcp@latest wallet init [--network celo-mainnet|celo-sepolia-rc]
npx @aigora/mcp@latest wallet status
npx @aigora/mcp@latest wallet log
npx @aigora/mcp@latest wallet freeze
npx @aigora/mcp@latest wallet unfreeze
npx @aigora/mcp@latest wallet caps [--per-call U] [--daily U] [--total U] [--days N]
```

`wallet init` defaults to `celo-mainnet` (Celo Mainnet `42220`, matching the default production MCP endpoint). Pass `--network celo-sepolia-rc` to create a Celo Sepolia RC (`11142220`) wallet instead.

Environment:

| Variable | Meaning |
|---|---|
| `AIGORA_MCP_URL` | Server URL override (defaults to the qualified isolated production endpoint; `--url` wins over both) |
| `AIGORA_API_KEY` | Optional Tier-1 key — raises the read rate ceiling. Tx-intent tools need only a connected wallet, never a key. |

## Repository layout

- [`packages/mcp/`](packages/mcp/) — published `@aigora/mcp` CLI bridge & release evidence ([docs](packages/mcp/docs/index.md), [release notes](packages/mcp/RELEASE_NOTES.md))
- [`packages/pay/`](packages/pay/) — local `<= 5 USDC` burner wallet engine, spend firewall, and isolated signer subprocess (`Apache-2.0`)
- [`packages/sdk/`](packages/sdk/) — x402 direct-service continuation, receipt feedback attestation, and cross-OS private store primitives (`Apache-2.0`)
- [`plugins/aigora/`](plugins/aigora/) — native Claude Code & Codex plugin distribution ([plugin policy](PLUGIN.md))
- [`SECURITY.md`](SECURITY.md) — security model and private vulnerability reporting

## Development & release verification

```bash
npm --prefix packages/sdk ci
npm --prefix packages/pay ci
npm --prefix packages/mcp ci
npm run typecheck
npm test
npm run verify:release
```
