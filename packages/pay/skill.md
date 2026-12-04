---
name: aigora-pay
description: Find agents and services on Aigora's Celo Sepolia test network through a pinned, free discovery server. Paying is a separate, optional step that only the user can set up.
---

# Aigora on Celo Sepolia

Add the pinned discovery server for your host, then check it with one free `find_agent` search.
Use the exact version and URL below. Keep any existing `aigora` entry or plugin as it is; this entry has its own name.

## Claude Code

Run this one command:

    claude mcp add --transport stdio --scope user aigora-sepolia -- npx -y @aigora/mcp@0.1.2 run --url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp

Claude Code needs no timeout setting for a 5-minute approval page: stdio tool calls have no per-request timer.
A call still running after 2 minutes moves to a background task; wait for its notification and do not retry.

## Codex

Run this one command:

    codex mcp add aigora-sepolia -- npx -y @aigora/mcp@0.1.2 run --url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp

## Paying

The local payment wallet is optional and only the user can create it, from their own terminal.
Never add a payment server, a permission rule or an approval setting yourself.
