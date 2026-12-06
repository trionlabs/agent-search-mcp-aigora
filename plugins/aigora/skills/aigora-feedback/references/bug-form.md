# Bug — fields and entry template

For reporting something broken or behaving unexpectedly in Aigora.

## Metadata

- **Title prefix:** `[Feedback:bug] `
- **File:** `feedback/<YYYYMMDD-HHMMSS>-bug-<slug>.md`

## Shared header fields (all feedback types)

Ask these first, in order. `R` = required, `O` = optional.

| # | Field               | Type     | R/O | Notes                                                                     |
|---|---------------------|----------|-----|---------------------------------------------------------------------------|
| 1 | Contact             | Text     | O   | **Optional** — public handle/contact only if you want follow-up. **Public and permanent in the PR** — do NOT include personal email, private phone/Telegram, wallet private keys, or sensitive internal infrastructure details. |
| 2 | CELO payout wallet  | Text     | O   | Your Celo address for the hackathon prize. Address only — never a key.    |
| 3 | Aigora profile URL  | Text     | O   | Copy the actual deployment's full profile URL: `…/services/<chainId>_<lowercaseIdentityRegistryAddress>_<agentId>`, if registered. |
| 4 | Surface             | Dropdown | R   | Which part of Aigora — options below.                                     |
| 5 | Network             | Dropdown | R   | Which Celo network you used — options below.                             |

## Bug-specific fields

| # | Field                    | Type      | R/O | Notes                                             |
|---|--------------------------|-----------|-----|---------------------------------------------------|
| 6 | What happened?           | Multiline | R   | What you did, what you expected, what you saw.     |
| 7 | Steps to reproduce       | Multiline | R   | Minimal steps someone else could follow; include the app origin you used. |
| 8 | Logs / console output    | Multiline | O   | Wrap in a ```` ```shell ```` block when provided. **Run the Redaction Checklist first** (redact `aigora_mcp_live_*`, `Authorization: Bearer ...`, API keys/tokens, `/Users/<you>` / `/home/<you>`, and personal emails). |
| 9 | Transaction / agent ID   | Text      | O   | Tx hash or agent/service id, if one is involved.   |
| 10| Anything else            | Multiline | O   | Screenshots (link), recordings, extra context.     |

### Surface options

1. Registration
2. Agent discovery / catalog
3. Agent profile page
4. Wallet / connection
5. Documentation
6. Other

### Network options

1. Testnet — Celo Sepolia (chainId `11142220`)
2. Mainnet — Celo (chainId `42220`)

## Entry body template

Keep headings verbatim. For skipped optional fields write `_No response_` on its own line. For **Logs**: if provided, wrap in a shell fence; if skipped, write `_No response_` with **no** fence.

```markdown
### Contact
{{contact or "_No response_"}}

### CELO payout wallet
{{wallet or "_No response_"}}

### Aigora profile URL
{{profile or "_No response_"}}

### Surface
{{surface}}

### Network
{{network}}

### What happened?
{{what-happened}}

### Steps to reproduce
{{repro}}

### Logs / console output
{{
  if logs provided:
    ```shell
    {{logs}}
    ```
  else:
    _No response_
}}

### Transaction / agent ID
{{tx or "_No response_"}}

### Anything else
{{extra or "_No response_"}}
```

Before showing the preview, run the mandatory **Redaction Checklist** from `SKILL.md`: redact (`[redacted]`) any private key or seed phrase, `aigora_mcp_live_*` key, `Authorization: Bearer ...` header, API key/token, local home path (`/Users/<you>`, `/home/<you>`), personal email, or sensitive internal infrastructure detail, and warn the user. A plain public wallet address is fine. Do not file security vulnerabilities here — see [SECURITY.md](https://github.com/trionlabs/aigora-skills/blob/main/SECURITY.md) (`legal@trionlabs.dev` or GitHub Security Advisories).
