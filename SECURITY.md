# Security policy

Please report a vulnerability privately through this repository's **Security → Report a vulnerability** form
(GitHub private vulnerability reporting). Do not open a public issue for it.

Supported version: the latest published `@aigora/mcp`.

`AIGORA_API_KEY` is read from the environment and sent only as a Bearer header to the configured MCP URL, which must
be `https://` unless it is localhost. When a request fails in transport (network, HTTP status, startup), the bridge's own diagnostics and error replies carry
a fixed message and, when known, the HTTP status, never the upstream or transport error text. Error responses that the
MCP server itself returns in JSON-RPC pass through the bridge unchanged. `init` rewrites
your client config file owner-only (`0600` on macOS and Linux; on Windows the new file's inherited ACL entries are
removed with `icacls` before anything is written, and `init` fails if that does not succeed). It never adds a key, but
keeps an `aigora.env` (including a key) that you configured yourself. A URL with a username or password is refused.

## Opt-in local burner wallet (`@aigora/mcp wallet`)

When you explicitly opt in via `npx @aigora/mcp wallet init` from an interactive local terminal, `@aigora/mcp` creates
a dedicated petty-cash burner EOA (`<= 5 USDC` total window cap, `<= 1 USDC/24h` rolling daily cap, `<= 0.10 USDC/call`
automatic-payment threshold — higher single calls within the daily/total caps require explicit human browser approval;
`wallet caps --renew` starts a new window; `0 CELO` gas) stored in your OS keystore (`macOS Keychain`, Linux
`secret-tool`, Windows DPAPI, or an explicit `0600` AES-256-GCM + `scrypt` passphrase keystore).

**Process & trust boundaries:**
- During setup (`wallet init`), the interactive CLI generates the key, writes it to the keystore, and verifies key derivation.
- At runtime (`run`), private key bytes live only inside the isolated `pay-signer` child process (scrubbed env allowlist,
  AD-15 runtime isolation refusing debugger/preload/config-file flags; the signer code makes no network calls, though no
  OS-level network sandbox is applied). When using `--keystore file`, the parent server collects the passphrase over a
  one-shot `127.0.0.1` loopback page and forwards it to the signer over stdio.
- Keys never leave the local machine and never reach the remote MCP server. Remote tool names attempting to shadow
  `wallet_status`, `buy_service`, or `get_purchase` are hard-rejected in wallet mode.
- Local browser approval and passphrase URLs (`http://127.0.0.1:<port>/#<capability>`) assume a single-user desktop
  environment because the URL is passed to the OS browser launcher in argv; on shared multi-user Linux hosts, use
  `--keystore file` so every approval also requires your passphrase.
- Document/descriptor fetches and optional `AIGORA_RECEIPT_FEEDBACK_URL` attestations use DNS-pinned public HTTPS only
  (refusing private IPs, non-443 ports, redirects, and proxy env vars); x402 seller calls use HTTPS with TLS hostname
  verification and `redirect: 'error'`.

Please include exact OS, Node version, and repro steps when reporting any keystore, signer-isolation, spend-cap,
plugin-distribution, or bridge vulnerability via GitHub private vulnerability reporting.
