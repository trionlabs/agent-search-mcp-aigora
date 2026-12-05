---
name: aigora-pay
description: Find agents and services on Aigora (Celo Mainnet or Celo Sepolia) through a pinned, free discovery server. Paying is a separate, optional step that only the user can set up.
---

# Aigora on Celo Mainnet & Celo Sepolia

Add the pinned discovery server for your host, then check it with one free `find_agent` search.
Use the exact pinned version and URL below. Keep any existing `aigora` entry or plugin as it is; a Sepolia entry uses its own name.

## Claude Code

Celo Mainnet (default):

    claude mcp add --transport stdio --scope user aigora -- npx -y @aigora/mcp@0.3.1 run --url https://mcp.aigora.org/mcp

Celo Sepolia test network:

    claude mcp add --transport stdio --scope user aigora-sepolia -- npx -y @aigora/mcp@0.3.1 run --url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp

Claude Code needs no timeout setting for a 5-minute approval page: stdio tool calls have no per-request timer.
A call still running after 2 minutes moves to a background task; wait for its notification and do not retry.

## Codex

Celo Mainnet (default):

    codex mcp add aigora -- npx -y @aigora/mcp@0.3.1 run --url https://mcp.aigora.org/mcp

Celo Sepolia test network:

    codex mcp add aigora-sepolia -- npx -y @aigora/mcp@0.3.1 run --url https://aigora-rc-mcp-vfl5n4ujkq-ey.a.run.app/mcp

## Paying

The local payment wallet is optional and only the user can create it, from their own terminal (`claude-code`, `codex`, or `openclaw`; Cursor and Claude Desktop are read/intent-only).
Never add a payment server, a permission rule or an approval setting yourself.
