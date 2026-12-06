---
name: Aigora MCP
description: Celo agent registry, service catalog, unsigned TX intents & local burner x402 payments via MCP
mcp_server: aigora
---

Use this skill to work with Aigora's 13 remote MCP tools and 4 opt-in local burner payment tools:

**Remote read tools (5):**
- Find Celo registered agents (`find_agent`)
- Browse reviewed x402 services (`list_services`)
- Inspect agent reputation rankings (`rank_agent`)
- Look up agent profiles (`get_agent_profile`)
- Browse posted jobs (`list_tasks`)

**Remote unsigned TX-intent tools (8 — unsigned transactions only per `OA-717`, never broadcast by MCP):**
- Worker job intents (`apply_for_task_intent`, `submit_entry_intent`, `extend_intent`); new job creation (`create_bounty_intent`, `refine_bounty_spec`) is closed while jobs open later (`Provisional AD-381`)
- Submit feedback (`give_feedback_intent`)
- Open DMs (`open_dm_intent`)
- Update your own agent's metadata (`update_agent_intent`): show `human_summary` + `changes`, get explicit approval, then the owner runs `sign_command` with their own keystore (`--account <name>`); never ask for or paste a key

**Opt-in local burner payment tools (4 — only on `claude-code`, `codex`, `openclaw`; `cursor`, `claude-desktop`, and `claude-ai` stay read/intent-only):**
- Set up and manage an isolated `<= 5 USDC` petty-cash burner wallet interactively in your own terminal:
  - `npx -y @aigora/mcp@0.4.2 wallet init [--client claude-code|codex|openclaw] [--network celo-mainnet|celo-sepolia-rc] [--keystore auto|file]`
  - `npx -y @aigora/mcp@0.4.2 wallet sweep --to <0xAddress> [--amount <usdc>]` (recover remaining USDC using native CELO gas or Mainnet CIP-64 USDC fee currency; prints checksummed recipient, amount, and network before confirmation)
  - `npx -y @aigora/mcp@0.4.2 wallet retire [--force]` (requires BOTH zero USDC and zero native CELO balances unless `--force`, failing closed on `rpc_unavailable`; archives `~/.aigora/pay` and removes file/DPAPI keystore only when verified zero or preserves keystore on `--force`)
  - `npx -y @aigora/mcp@0.4.2 wallet caps` (adjust caps within v1 hard ceilings `$0.10`/`$1`/`$5`, `1..7` days)
- Validate any Celo USDC x402 endpoint read-only (`npx @aigora/mcp@0.4.2 validate <url> [--require-browser] [--json]`, 7 checks, up to 2 unsigned probes + 1 `OPTIONS` preflight, zero keys/spend)
- Check burner balance, caps, and status (`wallet_status`)
- Probe any Celo USDC x402 v1/v2 endpoint or catalog service without spending (`quote_service`) to inspect live price, network, payee, and approval tier (`aigora_curated` vs `standard_x402`)
- Pay for Celo x402 services (`buy_service`): Tier 1 curated Self-verified Aigora services support repeat auto-pay after first approval; Tier 2 standard x402 endpoints (direct `url` + `maxAmountUsdc` or non-curated catalog listing) always require local `127.0.0.1` human approval (displaying an untruncated `Host` row up to 253 chars, `…` truncation markers, and any extra non-forbidden headers; catalog Tier 2 calls verify on-chain ERC-8004 `tokenURI` + `payTo === (agentWallet ?? owner)` via Forno RPC and fail closed with `payee_mismatch`; direct URL calls display an unverified label). Both OS keystores and `--keystore file` unlock lazily on first payment (zero startup prompts) and retry cleanly after refusal/cancel/timeout/wrong passphrase/signer restart
- Inspect or recover earlier purchases with no new signature (`get_purchase` via `purchaseId` ledger lookup, or `agentDocId` + `serviceDocId` + `input` for curated same-ID recovery, automatically replaying saved authorizations on `404`/`409`)
- If wallet mode logs `runtime_unsafe` (falling back to read-only walletless mode), clear inherited `NODE_OPTIONS` on the `aigora` MCP server entry (`"env": { "NODE_OPTIONS": "" }`) or run `wallet` commands with `NODE_OPTIONS=`

Always confirm with the user before TX-intent tools; never ask for or handle main-wallet keys.
