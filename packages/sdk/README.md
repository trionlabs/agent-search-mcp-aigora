# Aigora SDK

The SDK builds unsigned transactions and provides the shared direct HTTP/x402 buyer. The client owns its external wallet. The SDK holds no signing key and the public MCP server never pays for a client.

This package is open-source (`Apache-2.0`, workspace-internal `private: true` for `@aigora/mcp` and `@aigora/pay`). Local exports and tests do not establish standalone npm publication, a configured wallet in an MCP host, or live purchase acceptance.

| Entry | Purpose |
| --- | --- |
| `@aigora/sdk` | Existing unsigned transaction builders, money math and x402 primitives |
| `@aigora/sdk/direct` | The single buyer engine, reviewed operation codecs, existing Org result-use guard and strict client-side service selection |
| `@aigora/sdk/direct/node` | Private SQLite continuation, process-death locks and guarded public document reading on Node 24 |

The browser entry imports no Node storage or networking. This SDK-only source adoption leaves Org's existing web buyer, IndexedDB/Web Locks wiring, database name, owner keys and records unchanged. Moving that web path onto this shared SDK factory is a separate, reviewed integration slice.

## Host integration

Review the direct-client consumption contract and host isolation requirements below before integrating. A host must supply its own trusted wallet, human confirmation, current owner/epoch, funding policy, read-only chain client and private execution boundary. An agent's model arguments cannot supply those capabilities. No default RPC, provider account, key, spending budget or payment approval is created.

1. Use Aigora MCP's existing discovery/reputation tools to obtain an agent document ID and service document ID.
2. Compose `createDirectSelectionResolver` with the existing MCP profile reader, `createDirectRegistrationReader`, `createNodeDirectDocumentReader` and human-controlled reviewed schema/profile pins. It returns a **candidate**, not approval.
3. Have the trusted host compare and approve the exact candidate identity, origin, schemas, terms, delivery/recovery profile and payee association. Unverified payee association must be visible in that decision. Do not treat a model-writable file as trusted configuration.
4. Create `createNodeDirectStore` in a canonical local directory with a private `0700` parent. Compose `createDirectContinuation` with the approved bindings and host capabilities.
5. Call `prepare({serviceKey,input})`. It records a stable private intent before requesting a quote. Call `pay` only through the trusted host's human-interactive wallet flow. `get` and `recover` return bounded public status without exposing saved authority.
6. After delivery, `disclose` requires separate target-bound human approval. It consumes permission before returning at most 8192 UTF-8 bytes, labels provider content untrusted, and rechecks expiry. Large output is explicitly a JSON excerpt; it is not a complete JSON result.

Do not substitute `confirm: () => true`, a model-provided approval flag, a raw signer accessible to the model, or a wallet key in an environment variable. The host integration is unavailable until its real trust/confirmation boundary is qualified. File mode `0600` protects against other users; it does **not** isolate data from an unrestricted shell running as the same user.

`createSigner` must return an already-paired external signer within four seconds. Interactive
wallet pairing belongs to the host's setup flow. Human payment/result confirmation itself has
no automatic deadline; owner, terms and expiry are checked again after it returns.

## Continue the same intent

The continuation API accepts only `{serviceKey,input}`. It does not accept a model-selected purchase ID, binding, signer or approval. Repeated calls with the same owner, canonical agent, reviewed operation and business input use the same private purchase until an explicitly approved `buyAgain` advances its generation. The first business bytes are retained, including nested JSON schema order.

Keep each unresolved purchase's original canonical agent/version, `serviceKey`, private store and
controller. Replacing a registration/version under the same alias creates a different namespace;
renaming the alias also changes the digest. The replacement controller cannot discover the old
intent. Recover through its original controller or the qualified lower buyer using the retained ID;
never reset the store or relabel old purchases to move them to a new binding.

| Method | Behavior |
| --- | --- |
| `prepare` | Obtain or refresh an unsigned quote under the existing ID; never replace signed uncertainty |
| `get` | Read private continuation as a public status/terms view; no seller request or signer |
| `pay` | Validate binding/owner/typed data; human confirmation; bounded funding check and owner/binding/expiry recheck; durable marker before one signing call |
| `recover` | Use the retained same-ID private GET; never obtain a signer |
| `refreshTerms` | Human-approved terms change for the same expired unsigned purchase; preserve old signed records |
| `buyAgain` | A fresh human-approved generation after finalized delivered/expired payment, or terminal signed unpaid closure plus exact finalized expired-and-unused proof |
| `disclose` | One bounded, target/hash-approved result disclosure, consumed durably before return |
| `reconcileUnsent` | Clear a lost-signature marker only after trusted finalized expired-and-unused nonce proof and fresh human approval |

The facade never automatically replays a paid POST. The lower-level buyer retains its existing explicitly gated retry behavior for qualified host integrations. A timeout, a lost signature, an HTTP error or a local deadline is not proof of nonpayment. Missing or contradictory state requires reconciliation, not a fresh ID.

An error envelope contains only the sanitized error and any last-known intent references; it does not assert payment, authorization, terms or current state. Read `get` or `recover` successfully to establish those facts.

Unsigned closed-unpaid quotes still reuse their ID. A signed terminal `closed_unpaid` purchase needs
the trusted host's `readAuthorization` capability to prove the exact canonical USDC nonce unused at
a coherent finalized checkpoint after `validBefore + 30s`, plus fresh human `buy_again` consent and
current owner/registration checks. The allocation never signs, quotes or sends. Unknown/used/canceled
or missing proof stays blocked; seller text alone is insufficient. Old authority remains under normal
retention. The intent's nonrecursive `previousUnpaid` holds the latest qualified transition, not an
indefinite archive. `reconcileUnsent` cannot clear a saved or retained authorization.

## Local storage and support limits

Node 24.21's built-in SQLite is release candidate. The adapter uses separate fixed pools of 64 intent and 64 purchase lock databases, plus short committed transactions in `data.sqlite`. Hash collisions serialize; they never grant concurrent ownership. Only the buyer's two lock namespaces are supported. There is no time lease, lock-file deletion or model-exhaustible name admission. Data operations use bounded contention waiting; exhaustion fails closed. Record revisions use CAS and monotonic tombstones. Removing a resolved indexed record atomically retains its terminal outcome on the intent. Existing results are not restored after expiry.

Support is limited to checked durable local POSIX filesystems on macOS/Linux. Synced/network, tmpfs and overlay filesystems are unsupported. All cooperating clients must use the same canonical private store directory and protocol. This private source adapter uses schema/lock protocol v2; it rejects the unreleased per-name v1 store without altering it. Only a zero-length store may initialize; every nonempty store must already carry this application ID and protocol. Concurrent first-time initialization can fail closed until the winning initializer finishes; retry the same path without deleting or resetting it. No automatic conversion, cleanup or record reset is supplied. An encountered older store needs a separately qualified offline migration. Browser IndexedDB is unaffected. Darwin uses `fullfsync`; process-crash tests do not prove power-loss durability on every filesystem/device.

Locks remain held through human confirmation. Other work mapped to the same stripe can time out;
continue the same intent after the holder finishes. The three-second data budget includes time
in this connection's queue, so saturation can fail closed before a SQL attempt. This bounds total
waiting; it does not guarantee payload persistence under every storage failure. Preserve an
uncertain signing attempt for reconciliation and never turn a timeout into a fresh purchase.

The document reader uses HTTPS with public-address DNS/connection pinning, no redirects or forwarded credentials, absolute deadlines and byte caps. It supports HTTPS, bounded inline JSON and authenticated raw/canonical single-block UnixFS IPFS roots. Other DAG/path forms are unsupported; gateway text is never silently promoted to CID-authenticated content.

The reviewed operation set is Extract v1/v2, JSON Extract v1, X search v1, X user posts v1, Tube summary v2, Site Brief v1 and Celo Explain v1. Codecs do not guarantee source quality, current service availability, economic finality or operator ownership. Schema pins, current registration/origin, actual host consent and the chosen network still require qualification.

Extract v2 additionally requires the reviewed version `2` and the exact string `aigoraContentVersion: '2'` in the original accepted payment terms. Its Firecrawl result carries `source_authority: 'provider_reported'`; `final_url: null` stays unknown. `createDirectBuyer.recover(purchaseId)` uses the retained purchase's original binding and accepted terms, even when the application profile changes. The continuation identifies intents using the binding version: retain the original profile and service key for earlier intents instead of replacing them during an upgrade. V1's absent, `1` and `dummy-v1.1` content markers keep their existing delivery semantics. This source compatibility does not enable a seller, add a wallet adapter, migrate records or qualify a live purchase.

V2 input must satisfy the same codec before a quote is requested and after delivery. Private v2 result use goes through the continuation's separately approved, target-bound `disclose` action, which preserves provider provenance before bounded content. The historical Sepolia chat-sharing helper remains v1-only and refuses v2 before payment; it never relabels a v2 result as v1.

The Codex rejection-only reference host design describes the first owner-approved host isolation model. It has not established real host isolation or wallet acceptance. The facade also rejects inconsistent retained display terms before signer lookup/confirmation; that guard protects invalid local state and does not replace isolation or authenticate arbitrary hostile files.
