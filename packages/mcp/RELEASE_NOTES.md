# @aigora/mcp 0.2.1 — security, UX & OSS hygiene hardening

Builds on `0.2.0` (`Provisional AD-403`..`AD-406`, `#1308`) with zero runtime npm dependencies and preserves
`src/clientConfig.js`, `release/0.1.0.json`, `release/0.2.0.json`, and `apps/web` parity untouched:

- Restores `0.1.2` bridge and config hardenings with full wallet-mode parity across `bridge.js`, `payServer.js`,
  `initConfig.js`, and `cli.js`: strict `https:` (or loopback `localhost`/`127.0.0.1`/`[::1]` for `http:`),
  URL userinfo rejection, `displayUrl` credential stripping in stderr logs, strict `AIGORA_API_KEY` syntax and
  TLS/loopback enforcement, redacted transport errors (`request failed (HTTP <status>)`), `remote.onerror`
  suppression during close, random exclusive `0o600` temp-file config writes with cleanup on failure, and
  Windows `icacls.exe` owner-only ACL restriction rejecting `..` segments in `SystemRoot`;
- Fixes `wallet init` default network to `celo-mainnet` (`42220`, matching `DEFAULT_MCP_URL`) while preserving
  explicit `--network celo-sepolia-rc` for Celo Sepolia RC (`11142220`) and printing the selected network clearly;
- Expands the AD-15 runtime isolation guard (`runtimeGuard.js` and `packages/pay/bin/aigora-pay.js`) to reject
  heap/CPU profiler, diagnostic/report, debug, test, `--no-disable-sigusr1`, and `-e`/`--eval`/`-p`/`--print`
  flags, and scrubs the isolated `pay-signer` child environment to a minimal OS/home/display/DBus allowlist
  (stripping `NODE_OPTIONS`, `AIGORA_API_KEY`, `AIGORA_MCP_URL`, `AIGORA_RECEIPT_FEEDBACK_URL`, proxy vars, and
  host secrets);
- Hardens `AIGORA_RECEIPT_FEEDBACK_URL` with `assertHttpsUrl` (port 443, rejecting `.internal`, `.local`,
  `localhost`, credentials, trailing dots, IP literals, and single-label hosts) plus live DNS-pinned HTTPS POST
  (`dns.lookup(..., { all: true, verbatim: true })`, `!isPrivateIp` check on every IP, `makePinnedLookup`,
  `agent: false` + `proxyEnv: {}`, zero redirects, and immediate response drain/destroy);
- Hardens Windows local storage checks: rejects `..` traversal segments in `SystemRoot` across SDK/pay/MCP,
  walks all ancestor directories up to the volume root for `ReparsePoint` in `directNodeStore.js` with
  case-insensitive `realpathSync` comparison on `win32`, and enforces Windows local-private path verification in
  `openLedger` and `keychain.read` (`dpapi`/`file`);
- Aligns public OSS metadata and docs to `github.com/trionlabs/agent-search-mcp-aigora`, adds `Apache-2.0`
  license metadata to `@aigora/pay` and `@aigora/sdk`, and scrubs real addresses from test fixtures.

`release/0.2.1.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL the bundle connects to. `npm run verify:release`
fails if any of them changes.

---

# @aigora/mcp 0.2.0 — release candidate notes

Unifies the opt-in local x402 petty-cash burner wallet (`<= 5 USDC`, `packages/pay`) into `@aigora/mcp`
under `Provisional AD-403`..`AD-406` (`#1308`) with zero runtime npm dependencies:

- Zero-overhead pass-through `run` bridge when no local wallet exists (unchanged from `0.1.0`);
- Lazy-loaded `dist/wallet-cli.js` (`npx @aigora/mcp wallet init|status|log|freeze|unfreeze|caps`),
  retiring `wallet use-existing` and `wallet trial-mainnet` (`action_retired`, exit `2`);
- Cross-OS zero-dep keystores (macOS Keychain `-T ""`, Linux `secret-tool`, Windows DPAPI, and `0600`
  AES-256-GCM + `scrypt` fallback) with `mainWallet: null` isolated burner keys only (`file` keystores
  open a one-shot local `127.0.0.1` browser passphrase page at session start and mandatory approvals);
- Lazy-loaded `dist/pay-server.js` + isolated `--disable-sigusr1` `dist/pay-signer.js` subprocess
  multiplexing local `wallet_status`, `buy_service`, and `get_purchase` tools when a local wallet exists;
- Hard rejection of any remote MCP server tool attempting to shadow local payment tool names and
  `OA-485` (`8192` UTF-8 bytes + `untrusted_provider_data`) response clamping;
- Receipt-bound `0 CELO`-gas EIP-712 off-chain feedback attestation (`Provisional AD-406`, opt-in via
  HTTPS `AIGORA_RECEIPT_FEEDBACK_URL`, `AD-079` C1 parity, isolated from canonical `AD-076` on-chain
  counts, with exception-only `> $0.50` / failure Layer B prompt using user-funded CELO per `AD-188`);
- Preserves `src/clientConfig.js`, `release/0.1.0.json`, and `apps/web` parity intact.

`release/0.2.0.json` qualifies this Node 24 tarball: its SHA-256, npm integrity, file allowlist, `< 3 MB`
unpacked size, `dependencies: {}`, and the default MCP URL the bundle connects to. `npm run verify:release`
fails if any of them changes.
