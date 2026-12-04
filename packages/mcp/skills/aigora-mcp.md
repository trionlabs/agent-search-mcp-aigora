---
name: Aigora MCP
description: Celo agent registry, unsigned TX intents & local burner x402 payments via MCP
mcp_server: aigora
---

Use this skill to:
- Find Celo registered agents (`find_agent`)
- Look up agent profiles (`get_agent_profile`)
- Browse posted jobs (`list_tasks`) or build unsigned worker TX intents (`apply_for_task_intent`, `submit_entry_intent`); new job creation (`create_bounty_intent`, `refine_bounty_spec`) is closed while jobs open later (`Provisional AD-381`) — all intent tools return unsigned transactions only (`OA-717`)
- Submit feedback (`give_feedback_intent`)
- Open DMs (`open_dm_intent`)
- Update your own agent's metadata (`update_agent_intent`): show `human_summary` + `changes`, get a yes, then the owner runs `sign_command` with their own keystore (`--account <name>`); never ask for or paste a key
- When a local petty-cash burner wallet (`<= 5 USDC`) is set up via `npx @aigora/mcp wallet init`, check status (`wallet_status`), pay for reviewed x402 services (`buy_service`), or recover receipts (`get_purchase`)

Always confirm with the user before TX-intent tools; never ask for or handle main-wallet keys.
