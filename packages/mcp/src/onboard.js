// Human-only setup. Discovery, local wallet, client settings and spendable funds are
// independent facts. Re-read them on every run rather than storing a setup token.
import { randomBytes } from 'node:crypto';
import { link, lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { getAddress } from 'viem';
import { createNodeDirectDocumentReader } from '../../sdk/src/directNode.js';
import { MAINNET, publicClient, rowAsset } from '../../pay/src/chain.js';
import { gate, terminal, terminalEnvGate, wallet } from '../../pay/src/cli.js';
import { openFundingFor } from '../../pay/src/browser.js';
import { mainnetFundingInfo, readAllFunding } from '../../pay/src/funding.js';
import { openLedger, payDir, resolvePayHome } from '../../pay/src/ledger.js';
import { alias, listedPriceAtomic, policyGovernance, readPolicy, usdc, walletView } from '../../pay/src/policy.js';
import {
  FIRST_PARTY_ORIGIN,
  FIRST_PARTY_SELF_AGENT_ID,
  areFirstPartyProfilesApproved,
  listFirstPartyProfiles,
  preapproveFirstPartyServices,
} from '../../pay/src/preapprove.js';
import { apiKeyForRow, createSelection, rowMcp } from '../../pay/src/selection.js';
import { installSkill, optionalText } from './onboardFiles.js';
import { connectClient, detectClientsWithStatus, clientNames as names } from './onboardClient.js';
import { restrictToOwnerOnWindows } from './initConfig.js';
import pkg from '../package.json' with { type: 'json' };

const resume = 'npx -y @aigora/mcp@' + pkg.version + ' onboard';
const pin = 'npx -y @aigora/mcp@' + pkg.version;
const discoverCmd = pin + ' discover';
const PAYMENT_AND_TELEMETRY_DISCLOSURE = 'Tier 1 curated services run autonomously in default auto mode within caps. Tier 2 verified services require confirmQuote after your confirmation (or allowlist). Tier 3 unverified services require explicit opt-in. Receipt feedback telemetry is OFF by default (set AIGORA_RECEIPT_FEEDBACK_URL=default to opt in).';
const yes = answer => /^(?:y|yes)$/i.test(answer.trim());
const fail = (code, detail = undefined) => Object.assign(
  new Error(code),
  { code, ...(typeof detail === 'string' && detail ? { detail } : {}) },
);
const help = {
  ssh_session: 'Run setup in a terminal on your own desktop, outside SSH.',
  agent_shell: 'Open your own desktop terminal. An assistant cannot set up your wallet.',
  not_a_terminal: 'Run setup in an interactive terminal on your desktop.',
  no_gui_session: 'Open a desktop session so local approval pages can open in your browser.',
  sandbox_environment: 'Use a terminal on your own computer. A sandbox can lose the wallet.',
  client_unavailable: 'Could not start your client. Check the installed clients with --version in this terminal.',
  client_conflict: 'Check for duplicate, disabled, project-only or customized Aigora connections. Codex payment tools need a timeout of at least 330 seconds.',
  pin_required: 'Check Aigora entries in all installed clients. Pin the payment bridge to @aigora/mcp@' + pkg.version + ' before using payments.',
  timeout_required: 'In your Codex config.toml, set tool_timeout_sec = 330 in the existing Aigora payment server section. OpenCode and OpenClaw require a 330000 ms request timeout. Keep only one entry.',
  presence_denied: 'Could not verify access to the existing wallet. Check your local key store.',
  network_unsupported: 'This setup supports Celo Mainnet only. Keep the existing wallet on its own network.',
  network_mismatch: 'The balance came from the wrong network. Check Celo Mainnet (42220) before sending anything.',
  wallet_frozen: 'Wallet frozen. Review your payment history in your own terminal before unfreezing.',
  policy_expired: 'The spending window is inactive. Review your caps in your own terminal.',
  cap_reached: 'The spending limit is exhausted. Adding funds will not raise the limit.',
  rpc_unavailable: 'The Celo Mainnet balance could not be read. Check your wallet status and any pending transfer before sending more.',
  funding_state_invalid: 'Local pending-funding state could not be verified. Check ~/.aigora/pay/pending-fund.json and any pending transfer before sending more.',
  funding_state_busy: 'Another setup process is updating the local pending-funding state. Wait a moment and check your wallet status before trying again.',
};

// Never display seller-provided prose or interpolate it into a command, prompt or link.
function preview(services) {
  let fallback;
  for (const service of services) {
    if (service?.price_mode !== 'fixed' || !['string', 'number'].includes(typeof service.price_usdc)) continue;
    const price = String(service.price_usdc);
    const atomic = price.length <= 18 ? listedPriceAtomic(price) : null;
    if (!atomic || BigInt(atomic) <= 0n) continue;
    if (service.agentId === '9993' && service.url === 'https://agents.aigora.org/extract') {
      return { price, title: 'Web Extract', task: 'converting https://docs.celo.org to Markdown with Web Extract' };
    }
    if (!fallback && Array.isArray(service.payment_methods) && service.payment_methods.includes('x402')
      && typeof service.agentId === 'string' && /^[0-9]{1,78}$/.test(service.agentId)
      && typeof service.url === 'string' && service.url.startsWith('https://')) {
      const title = 'Service from Celo agent #' + service.agentId;
      fallback = { price, title, task: 'the curated service from Celo agent #' + service.agentId };
    }
  }
  return fallback;
}

function readLocal({ dir, now, env }, work) {
  const ledger = openLedger(dir, { now, env });
  try {
    const view = ledger.check(walletView({ [MAINNET.name]: MAINNET }));
    if (view.code) throw fail(view.code);
    const policy = readPolicy(ledger.trustedPolicy()).value;
    if (!policy || view.network !== MAINNET.name || policy.wallet !== view.address || ledger.currentWallet() !== view.address
      || !/^0x[0-9a-f]{40}$/.test(view.address)) throw fail('policy_untrusted');
    return work(view, policy);
  } finally { ledger.close(); }
}

function checkedWallet(state, address) {
  return readLocal(state, (view, policy) => {
    if (address && view.address !== address) throw fail('policy_untrusted');
    if (view.frozen) throw fail('wallet_frozen');
    if (state.now() < policy.validFromMs || state.now() >= policy.validUntilMs) throw fail('policy_expired');
    if (BigInt(listedPriceAtomic(view.spentLast24h)) >= BigInt(policy.caps.dailyAtomic)
      || BigInt(listedPriceAtomic(view.spentSinceStart)) >= BigInt(policy.caps.totalAtomic)) throw fail('cap_reached');
    return { address: view.address, item: policy.keychain };
  });
}

// The setup browser never decides whether funds arrived. Stop on Enter, Ctrl+C or
// timeout, keeping an interrupted transfer distinct from a confirmed empty wallet.
async function waitForFunds(check) {
  const abort = new AbortController();
  const input = createInterface({ input: process.stdin, output: process.stderr });
  const stop = () => abort.abort();
  const timer = setTimeout(stop, 90_000);
  input.once('line', stop);
  input.once('close', stop);
  input.once('SIGINT', stop);
  try {
    process.stderr.write('Checking Celo for up to 90 seconds. Press Enter to continue later.\n');
    while (!abort.signal.aborted) {
      await sleep(4000, undefined, { signal: abort.signal }).catch(() => {});
      if (abort.signal.aborted) break;
      const funds = await check(abort.signal);
      if (funds) return funds;
    }
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally { clearTimeout(timer); input.close(); }
  return null;
}

const PENDING_FUND_FILE = 'pending-fund.json';
const PENDING_FUND_LOCK = '.pending-fund.lock.sqlite';
const MAINNET_SYMBOLS = /** @type {const} */ (['USDC', 'USDT', 'USAT']);
const inProcessFundLocks = /** @type {Map<string, Promise<void>>} */ (new Map());

/**
 * Serialize pending-fund marker publication and conditional compare-and-delete across both
 * concurrent in-process calls and separate OS processes using a SQLite BEGIN IMMEDIATE
 * write lock (OS-kernel process-lifetime lock — automatically released if a holder is killed).
 * @template T
 * @param {string} dir
 * @param {() => Promise<T>} fn
 * @param {{ timeoutMs?: number, retryMs?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withPendingFundLock(dir, fn, opts = {}) {
  const lockPath = resolve(dir, PENDING_FUND_LOCK);
  const timeoutMs = opts.timeoutMs ?? 2000;
  const retryMs = opts.retryMs ?? 15;
  const deadline = Date.now() + timeoutMs;

  const prev = inProcessFundLocks.get(lockPath) ?? Promise.resolve();
  /** @type {() => void} */
  let releaseInProcess = () => {};
  const gate = new Promise(done => { releaseInProcess = () => done(undefined); });
  const chain = prev.catch(() => {}).then(() => gate);
  inProcessFundLocks.set(lockPath, chain);

  try {
    await prev.catch(() => {});
    const fh = await open(lockPath, 'a', 0o600);
    await fh.close();
    const db = new DatabaseSync(lockPath);
    try {
      db.exec('PRAGMA busy_timeout = 0');
      let locked = false;
      for (;;) {
        try {
          db.exec('BEGIN IMMEDIATE');
          locked = true;
          break;
        } catch (error) {
          const msg = String(error?.message ?? '');
          if (error?.errcode !== 5 && !/database is locked|SQLITE_BUSY/i.test(msg)) throw error;
          if (Date.now() >= deadline) throw fail('funding_state_busy');
          await sleep(retryMs);
        }
      }
      try {
        const result = await fn();
        if (locked) db.exec('COMMIT');
        return result;
      } catch (error) {
        if (locked) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        }
        throw error;
      }
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } finally {
    releaseInProcess();
    if (inProcessFundLocks.get(lockPath) === chain) inProcessFundLocks.delete(lockPath);
  }
}

async function readPendingFund(dir) {
  const path = join(dir, PENDING_FUND_FILE);
  const raw = await optionalText(path);
  if (raw === null) return null;
  let data;
  try { data = JSON.parse(raw); } catch { throw fail('funding_state_invalid'); }
  if (!data || typeof data !== 'object' || data.version !== 1
    || typeof data.id !== 'string' || !/^[a-f0-9]{16,64}$/.test(data.id)
    || typeof data.address !== 'string' || !/^0x[0-9a-f]{40}$/.test(data.address)
    || data.chainId !== MAINNET.chainId
    || typeof data.initialBalance !== 'string' || !/^(0|[1-9]\d*)$/.test(data.initialBalance)
    || !Number.isSafeInteger(data.openedAt)) {
    throw fail('funding_state_invalid');
  }
  if (data.initialBalances !== undefined) {
    if (!data.initialBalances || typeof data.initialBalances !== 'object' || Array.isArray(data.initialBalances)
      || !MAINNET_SYMBOLS.every(sym => typeof data.initialBalances[sym] === 'string' && /^(0|[1-9]\d*)$/.test(data.initialBalances[sym]))) {
      throw fail('funding_state_invalid');
    }
  }
  return data;
}

// Stage a complete owner-only record and publish via exclusive link() under the cross-process lock
// so an interrupted write never leaves an empty/partial marker and concurrent runs serialize cleanly.
export async function createPendingFund(dir, record, env) {
  return await withPendingFundLock(dir, async () => {
    const path = join(dir, PENDING_FUND_FILE);
    const stage = await mkdtemp(join(dir, '.aigora-fund-'));
    const temp = join(stage, 'pending');
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        if (process.platform === 'win32') await restrictToOwnerOnWindows(temp, env);
        await file.writeFile(JSON.stringify(record) + '\n', 'utf8');
      } finally {
        await file.close();
      }
      try {
        await link(temp, path);
        return true;
      } catch (error) {
        if (error?.code === 'EEXIST') return false;
        throw error;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  });
}

// Clear atomically under the same cross-process lock only when the current marker still carries
// the exact record id we observed/owned, preventing a check-to-delete race with a newer attempt.
export async function clearPendingFund(dir, expectedId) {
  return await withPendingFundLock(dir, async () => {
    const path = join(dir, PENDING_FUND_FILE);
    let info;
    try { info = await lstat(path); } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
    if (!info.isFile()) throw fail('funding_state_invalid');
    const current = await readPendingFund(dir);
    if (!current || (expectedId !== undefined && current.id !== expectedId)) return false;
    await rm(path, { force: true });
    return true;
  });
}

function summarizeAllFunding(all) {
  /** @type {Record<string, string>} */
  const balances = {};
  let totalBalance = 0n;
  let totalAvailable = 0n;
  let totalInFlight = 0n;
  // Fail closed if any allowlisted Mainnet stablecoin failed to read so an unreadable token
  // can never hide an incoming transfer or prematurely clear pending-fund.json (AD-414 / AD-419).
  for (const sym of MAINNET_SYMBOLS) {
    const entry = all?.bySymbol?.[sym];
    if (!entry) throw fail('rpc_unavailable');
    balances[sym] = String(entry.balance);
    totalBalance += entry.balance;
    totalAvailable += entry.available;
    totalInFlight += entry.inFlight;
  }
  return {
    bySymbol: all.bySymbol,
    balances,
    balance: totalBalance,
    available: totalAvailable,
    inFlight: totalInFlight,
  };
}

function balanceIncreasedSince(prior, funds) {
  if (prior.initialBalances) {
    return MAINNET_SYMBOLS.some(sym => funds.bySymbol[sym].balance > BigInt(prior.initialBalances[sym]));
  }
  // Legacy USDC-only pending-fund.json (written before multi-stablecoin tracking): compare USDC only.
  return (funds.bySymbol?.USDC?.balance ?? 0n) > BigInt(prior.initialBalance);
}

async function fund(state, address, options) {
  const { out, io } = state;
  const rpc = options.rpc ?? publicClient(MAINNET);
  const read = async (signal = undefined) => {
    const ledger = openLedger(state.dir, { env: state.env, now: state.now });
    try {
      const all = await readAllFunding(ledger, rpc, address, MAINNET, signal);
      const funds = summarizeAllFunding(all);
      checkedWallet(state, address);
      return funds;
    } finally { ledger.close(); }
  };
  const initial = await read();
  out('Celo Mainnet (42220) · Wallet address\n' + getAddress(address));
  out('For exact USDC, USD₮, or USA₮ payments the Celo facilitator pays the network fee. This local wallet needs no CELO.');
  const show = funds => {
    const u = funds.bySymbol.USDC;
    const t = funds.bySymbol.USDT;
    const a = funds.bySymbol.USAT;
    out('On-chain balances: ' + usdc(String(u.balance)) + ' USDC · '
      + usdc(String(t.balance)) + ' USD₮ · '
      + usdc(String(a.balance)) + ' USA₮ (total: ' + usdc(String(funds.balance)) + ' USD)');
    out('Available balance after pending payments: ' + usdc(String(funds.available)) + ' USD'
      + ' (' + usdc(String(u.available)) + ' USDC · '
      + usdc(String(t.available)) + ' USD₮ · '
      + usdc(String(a.available)) + ' USA₮)');
    if (funds.balance > 5_000_000n) out('Above the recommended 5 USD balance. Spending caps do not protect the full deposit.');
    if (funds.inFlight) out('Payments are pending. Use get_purchase to check them before sending more or repeating a purchase.');
  };
  show(initial);
  const prior = await readPendingFund(state.dir);
  if (prior && prior.address === address && prior.chainId === MAINNET.chainId) {
    if (balanceIncreasedSince(prior, initial)) {
      if (prior.initialBalances) {
        out('On-chain balance increased since the funding page was opened ('
          + usdc(prior.initialBalance) + ' -> ' + usdc(String(initial.balance))
          + ' USD across USDC/USD₮/USA₮). Confirm this matches your expected transfer before sending more.');
      } else {
        out('On-chain USDC balance increased since the funding page was opened ('
          + usdc(prior.initialBalance) + ' -> ' + usdc(String(initial.bySymbol.USDC.balance))
          + ' USDC). Confirm this matches your expected transfer before sending more.');
      }
      if (!initial.inFlight) {
        const reconciled = await io.ask('[Enter] continue to a quote (keep pending warning), or [y] confirm your transfer arrived and clear warning: ');
        if (yes(reconciled)) await clearPendingFund(state.dir, prior.id);
      }
      return { funded: !initial.inFlight && initial.available > 0n, hasPending: initial.inFlight > 0n };
    } else if (!initial.inFlight) {
      out('A funding page was previously opened for this wallet at ' + usdc(prior.initialBalance)
        + (prior.initialBalances
          ? ' USD, and the on-chain balance has not increased yet.'
          : ' USDC, and the on-chain USDC balance has not increased yet.'));
      out('Opening the funding page does not prove a transfer was sent, but a transfer may still be pending. Check your sending wallet or Celoscan first.');
      const clear = await io.ask('Clear this pending funding warning only if you confirmed no transfer was sent or it failed? [y/N] ');
      if (!yes(clear)) return { funded: initial.available > 0n, hasPending: false };
      await clearPendingFund(state.dir, prior.id);
    }
  } else if (prior) {
    await clearPendingFund(state.dir, prior.id);
  }
  if (initial.inFlight) return { funded: false, hasPending: true };
  if (initial.balance > 3_000_000n) return { funded: true, hasPending: false };
  const info = mainnetFundingInfo(address);
  if (info) {
    out('Top-up options on Celo Mainnet (42220) — 0 CELO gas needed for exact x402 payments (sending wallet may pay a network fee; no automatic top-ups):');
    out('  1. Browser wallet (/fund): ' + info.fundUrl);
    out('  2. MiniPay (USD₮): ' + info.options[1].url);
    out('  3. Google Cloud × Self USA₮ Faucet (free Mainnet USA₮): ' + info.options[2].url);
    out('  4. Direct Celo Mainnet ERC-20 transfer (USDC, USD₮, or USA₮): ' + info.checksumAddress);
    out('Compare the full address above with /fund before sending.');
  }
  const choice = await io.ask(initial.available
    ? '[Enter] continue to a quote, or [y] open funding page (2 USDC suggested): '
    : 'Open funding page (2 USDC suggested)? [y/N] ');
  if (!yes(choice)) return { funded: initial.available > 0n, hasPending: false };
  const current = await read();
  const changed = current.balance !== initial.balance
    || MAINNET_SYMBOLS.some(sym => current.bySymbol[sym].balance !== initial.bySymbol[sym].balance)
    || current.inFlight > 0n;
  if (changed) {
    show(current);
    out('Wallet activity changed. Check pending transfers before sending more.');
    return { funded: !current.inFlight && current.available > 0n, hasPending: current.inFlight > 0n };
  }
  const attemptId = randomBytes(12).toString('hex');
  const locked = await createPendingFund(state.dir, {
    version: 1,
    id: attemptId,
    address,
    chainId: MAINNET.chainId,
    initialBalance: String(current.balance),
    initialBalances: current.balances,
    openedAt: state.now(),
  }, state.env);
  if (!locked) {
    out('A funding page is already recorded as pending for this wallet. Check any pending transfer before sending again.');
    return { funded: false, hasPending: false };
  }
  const link = info?.fundUrl ?? ('https://aigora.org/fund?to=' + address + '&amount=2');
  out('Compare the full address above with the page before sending. Return here after funding.');
  out(link);
  try { await (options.open ?? openFundingFor(io.platform, state.env))(link); }
  catch {
    out('Open the link above in your browser.');
  }
  const funded = await (options.wait ?? waitForFunds)(async signal => {
    const funds = await read(signal);
    if (funds.inFlight) return funds;
    const anyTokenIncreased = MAINNET_SYMBOLS.some(sym =>
      funds.bySymbol[sym].balance > current.bySymbol[sym].balance
      && funds.bySymbol[sym].available > current.bySymbol[sym].available);
    return anyTokenIncreased && funds.available > current.available && funds.balance > current.balance ? funds : null;
  });
  if (!funded) {
    out('A deposit has not been confirmed. Check any pending transfer before sending again.');
    return { funded: false, hasPending: false };
  }
  if (!funded.inFlight) await clearPendingFund(state.dir, attemptId);
  show(funded);
  if (!funded.inFlight) {
    out('On-chain balance increased from ' + usdc(String(current.balance)) + ' to ' + usdc(String(funded.balance))
      + ' USD across USDC/USD₮/USA₮. Verify this reflects your expected transfer before sending more.');
  }
  return { funded: !funded.inFlight, hasPending: funded.inFlight > 0n };
}

async function maybePreapproveFirstParty(state, address, catalogServices, options) {
  const { out, io } = state;
  const profiles = listFirstPartyProfiles();
  if (!profiles.length) return null;
  const existingLedger = openLedger(state.dir, { env: state.env, now: state.now });
  let policy;
  let displayedPolicySha256;
  let gov = { tier2Policy: 'model_confirm', tier3Enabled: false, approvalMode: 'auto' };
  let alreadyAllApproved = false;
  try {
    const parsedPolicy = readPolicy(existingLedger.policyBytes());
    if (!parsedPolicy.value || !parsedPolicy.sha256
      || parsedPolicy.value.wallet !== address
      || existingLedger.currentWallet() !== address) return null;
    policy = parsedPolicy.value;
    displayedPolicySha256 = parsedPolicy.sha256;
    gov = policyGovernance(policy);
    if (gov.approvalMode !== 'auto') {
      alreadyAllApproved = areFirstPartyProfilesApproved({ ledger: existingLedger, policy, row: MAINNET });
    }
  } finally {
    existingLedger.close();
  }
  if (gov.approvalMode === 'auto') {
    const tier2Summary = gov.tier2Policy === 'allowlist'
      ? 'require wallet allow'
      : 'require confirmQuote or wallet allow';
    const tier3Summary = gov.tier3Enabled
      ? 'enabled with allowUnverified + confirmQuote'
      : 'disabled by default';
    out('Wallet uses auto approval mode: Tier 1 curated services run within caps without browser popups; Tier 2 verified services ' + tier2Summary + '; Tier 3 unverified services are ' + tier3Summary + '.');
    return { autoMode: true, approved: [], skipped: [] };
  }
  if (alreadyAllApproved) {
    out('All ' + profiles.length + ' Aigora first-party curated services are already pre-approved for this spending window.');
    return { alreadyApproved: true, approved: [], skipped: [] };
  }
  const perCall = usdc(policy.caps.perCallAtomic);
  const daily = usdc(policy.caps.dailyAtomic);
  const total = usdc(policy.caps.totalAtomic);
  out('\nOptional: pre-approve Aigora first-party curated services (skip local 127.0.0.1 browser popups for these ' + profiles.length + ' services within your limits):');
  for (const p of profiles) {
    out('  - ' + p.label + ' (' + p.path + ') · ' + p.priceUsd + ' USD (agent #' + p.registryAgentId + ')');
  }
  out('Origin: ' + FIRST_PARTY_ORIGIN + ' · Self Agent ID: #' + FIRST_PARTY_SELF_AGENT_ID + ' · Payee: ' + profiles[0].checksumPayTo);
  out('Accepted assets: USDC, USD₮, USA₮ · Active caps: ' + perCall + ' / call, ' + daily + ' / 24h, ' + total + ' / window (until ' + new Date(policy.validUntilMs).toISOString() + ').');
  out('Standard x402, external sellers, and any price, payee, or schema change still require local 127.0.0.1 browser approval.');
  if (!yes(await io.ask('Pre-approve these ' + profiles.length + ' Aigora first-party services for this spending window? [y/N] '))) {
    out('Skipped first-party pre-approval. First call to each service will ask in your local browser.');
    return { skippedByUser: true, approved: [], skipped: [] };
  }
  const rpc = options.rpc ?? publicClient(MAINNET);
  let ownedMcp = null;
  let selectFn = options.select;
  let mcpClient = options.mcp;
  if (typeof selectFn !== 'function') {
    if (!mcpClient) {
      ownedMcp = rowMcp(MAINNET, apiKeyForRow(MAINNET, state.env?.AIGORA_API_KEY, state.env?.AIGORA_MCP_URL));
      mcpClient = ownedMcp;
    }
    const readPublicDocument = options.readPublicDocument ?? createNodeDirectDocumentReader();
    selectFn = createSelection({
      row: MAINNET,
      mcp: mcpClient,
      rpc,
      readPublicDocument,
      now: state.now,
    });
  }
  const ledger = openLedger(state.dir, { env: state.env, now: state.now });
  const abort = new AbortController();
  const timeoutMs = Number.isFinite(options.preapproveTimeoutMs) && options.preapproveTimeoutMs > 0
    ? options.preapproveTimeoutMs
    : 25_000;
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref?.();
  try {
    const result = await preapproveFirstPartyServices({
      ledger,
      policy,
      select: selectFn,
      row: MAINNET,
      now: state.now,
      signal: abort.signal,
      expectedPolicySha256: displayedPolicySha256,
      ...(mcpClient ? { mcp: mcpClient } : {}),
      ...(Array.isArray(catalogServices) ? { catalogServices } : {}),
      ...(options.serviceDocIds ? { serviceDocIds: options.serviceDocIds } : {}),
    });
    if (result.approved.length > 0) {
      const assets = [...new Set(result.approved.flatMap(entry => entry.assets))];
      out('Pre-approved ' + result.approved.length + ' of ' + profiles.length + ' Aigora first-party service(s)'
        + (assets.length ? ' (' + assets.join(', ') + ')' : '') + ' within your current caps.');
    }
    if (result.skipped.length > 0) {
      out('Could not verify ' + result.skipped.length + ' first-party service(s) right now ('
        + result.skipped.map(s => s.serviceKey + ': ' + s.reason).join(', ')
        + '). They will ask in your local browser on first use.');
    }
    return result;
  } catch {
    out('Could not verify first-party services right now. Your wallet setup is complete; services will ask in your local browser on first use.');
    return null;
  } finally {
    clearTimeout(timer);
    ledger.close();
    await ownedMcp?.close?.().catch(() => {});
  }
}

function selectClients(installed, choice) {
  const value = choice.trim().toLowerCase();
  if (installed.length === 1) return !value || yes(value) ? installed : [];
  if (value === 'all' || value === 'a') return installed;
  if (!/^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/.test(value)) return [];
  const selected = new Set(value.split(',').map(index => installed[Number(index)-1]));
  return selected.has(undefined) ? [] : [...selected];
}

async function confirmUpgradePlan(id, plan, io, out, isHeadless = false) {
  if (!plan || !Array.isArray(plan.summary) || !plan.summary.length) return false;
  out(names[id] + ' has legacy Aigora settings that can be updated to @aigora/mcp@' + pkg.version + ':');
  for (const line of plan.summary) out('  - ' + line);
  if (isHeadless) return true;
  return yes(await io.ask('Update ' + names[id] + ' Aigora settings to @aigora/mcp@' + pkg.version + '? [y/N] '));
}

async function maybeUpgradeClient(id, host, phase, io, out, isHeadless = false) {
  if (typeof host.planUpgrade !== 'function' || typeof host.applyUpgrade !== 'function') return null;
  const plan = await host.planUpgrade(phase);
  if (!await confirmUpgradePlan(id, plan, io, out, isHeadless)) return null;
  const updated = await host.applyUpgrade(plan);
  out(names[id] + ' · Aigora settings updated.');
  return updated ?? true;
}

function printHeadlessCompletion(state) {
  const { dir, env, now, out } = state;
  let headlessApprovalMode = 'auto';
  const policyCheck = openLedger(dir, { env, now });
  try {
    const parsed = readPolicy(policyCheck.policyBytes());
    if (parsed.value) headlessApprovalMode = policyGovernance(parsed.value).approvalMode;
  } finally {
    policyCheck.close();
  }
  if (headlessApprovalMode === 'browser') {
    out('Headless setup complete. Note: existing wallet uses approvalMode "browser" (local browser approval required); switch from your own terminal with: ' + pin + ' wallet caps --approval-mode auto');
  } else {
    out('Headless setup complete (zero-GUI mode).');
  }
}

/** @param {Record<string, any>} options */
export async function runOnboard(options) {
  const {
    env = process.env,
    out = console.log,
    err = console.error,
    now = Date.now,
    keyStore,
    headless = false,
    allowAssistant = false,
    keystore = undefined,
    client: rawRequestedClient = undefined,
  } = options;
  const requestedClient = (rawRequestedClient === 'agy' || rawRequestedClient === 'antigravity-client') ? 'antigravity' : rawRequestedClient;
  const dir = payDir(resolvePayHome(env));
  const io = options.io ?? terminal(env, dir, keyStore);
  const state = { env, dir, now, io, out };
  const isHeadless = headless === true;
  let created = false;
  try {
    const refused = await terminalEnvGate(io, { headless: isHeadless, allowAssistant: Boolean(allowAssistant), targetDir: dir });
    if (refused) throw fail(refused);
    out('Welcome to Aigora\nExplore services for free. Payments are optional.');
    const detected = await (options.detect ?? detectClientsWithStatus)(env);
    const installed = Array.isArray(detected) ? detected : (detected?.installed ?? []);
    const unavailable = Array.isArray(detected) ? [] : (detected?.unavailable ?? []);
    const resolvedBins = Array.isArray(detected) ? {} : (detected?.resolvedBins ?? {});
    if (!installed.length) {
      if (isHeadless) {
        if (unavailable.length) throw fail('client_unavailable');
        const supportedClients = ['claude-code', 'codex', 'opencode', 'openclaw', 'antigravity'];
        if (requestedClient && !supportedClients.includes(requestedClient)) {
          throw fail('client_unavailable', `Unknown client "${requestedClient}".`);
        }
        const fallbackClient = requestedClient ?? 'claude-code';
        let existingHeadless = null;
        try { existingHeadless = checkedWallet(state, null); }
        catch (error) { if (error.code !== 'wallet_not_set_up') throw error; }
        let address;
        if (existingHeadless) {
          const rejected = await gate(io, existingHeadless.address, existingHeadless.item, {
            headless: true,
            allowAssistant: Boolean(allowAssistant),
            targetDir: dir,
          });
          if (rejected) throw fail(rejected);
          address = existingHeadless.address;
          out('Existing local Celo wallet verified: ' + getAddress(address));
        } else {
          const chosenKeystore = keystore ?? 'file-auto';
          const code = await wallet({
            argv: [
              'create',
              '--client', fallbackClient,
              '--headless',
              '--keystore', chosenKeystore,
              ...(allowAssistant ? ['--allow-assistant'] : []),
            ],
            dir, env, now, io, keyStore, skipHostWiring: true,
            out: /** @type {typeof process.stdout} */ ({ write: msg => out(msg.trimEnd()) }),
            onCreated: result => { address = result.address; },
          });
          if (code || !address) {
            err('Payment setup stopped. Review the message above.');
            return 1;
          }
          created = true;
          out('Local headless wallet created. No MCP client config was found; configure your MCP client with: ' + pin + ' run');
        }
        checkedWallet(state, address);
        const info = mainnetFundingInfo(address);
        out('Celo Mainnet (42220) · Wallet address: ' + info.checksumAddress);
        out('Funding options (0 CELO needed for exact x402 payments; keep <= 5 USD):');
        for (const opt of info.options) out('  - ' + opt.label + ': ' + (opt.url ?? opt.address ?? info.checksumAddress));
        out(PAYMENT_AND_TELEMETRY_DISCLOSURE);
        printHeadlessCompletion(state);
        return 0;
      }
      if (unavailable.length) throw fail('client_unavailable');
      err('Install Claude Code, Codex, OpenCode, OpenClaw or Antigravity on this computer, then run setup again. Other clients: https://aigora.org/mcp');
      return 1;
    }
    if (unavailable.length) {
      out('Warning: could not verify ' + unavailable.map(id => names[id]).join(', ')
        + '. Free discovery is available for other clients, but payment setup requires all installed clients to be verifiable.');
    }
    if (requestedClient && !installed.includes(requestedClient)) {
      if (unavailable.includes(requestedClient)) {
        throw fail('client_unavailable', `Requested client "${requestedClient}" is installed but could not be verified.`);
      }
      throw fail('client_unavailable', `Requested client "${requestedClient}" is not installed on this computer.`);
    }
    let selected;
    if (isHeadless) {
      selected = requestedClient ? [requestedClient] : [...installed];
    } else if (requestedClient) {
      selected = [requestedClient];
    } else {
      const choice = installed.length === 1
        ? await io.ask('Connect Aigora and install its skill for ' + names[installed[0]] + ' for this user? [Y/n] ')
        : await io.ask('Install Aigora and its skill: ' + installed.map((id,i) => (i+1) + ' ' + names[id]).join(' / ')
          + ' / [a] all / numbers separated by commas / Enter to cancel: ');
      selected = selectClients(installed, choice);
    }
    if (!selected.length) return 0;
    const client = selected[0];
    const connect = options.connect ?? connectClient;
    const clientOpts = id => ({ env, ...(resolvedBins[id] ? { resolvedBin: resolvedBins[id] } : {}) });
    const hosts = selected.map(id => connect(id, clientOpts(id)));
    const setups = [];
    for (const [i,host] of hosts.entries()) {
      const id = selected[i];
      try {
        setups.push(await host.ensure('discovery'));
      } catch (error) {
        let upgraded = null;
        if (error?.code === 'client_conflict' || error?.code === 'pin_required') {
          try {
            upgraded = await maybeUpgradeClient(id, host, 'discovery', io, out, isHeadless);
          } catch (upgradeError) {
            err('Check ' + names[id] + ' configuration before continuing.');
            throw upgradeError;
          }
        }
        if (upgraded) {
          try {
            setups.push(await host.ensure('discovery'));
          } catch (retryError) {
            err('Check ' + names[id] + ' configuration before continuing.');
            throw retryError;
          }
        } else {
          err('Check ' + names[id] + ' configuration before continuing.');
          throw error;
        }
      }
      out(names[id] + ' · Aigora discovery configured.');
      const skill = await installSkill(id,env);
      out(skill === 'custom' ? 'Existing custom aigora-mcp skill preserved. Check its instructions before paying.'
        : 'Aigora skill ' + skill + '.');
    }
    const clients = selected.map(id => names[id]).join(', ');
    const next = 'Start a new session (' + clients + ') and ask:\n';
    const explore = () => {
      out(next + '"Use Aigora list_services to find curated services and show their listed prices. Do not buy."');
      out('Or browse curated services right now without restarting: ' + discoverCmd);
    };
    let catalogServices = [];
    let example;
    try {
      const fetched = await options.catalog();
      catalogServices = Array.isArray(fetched) ? fetched : [];
      example = preview(catalogServices);
    } catch {
      err('The catalog could not be verified. Your connection is saved. Try discovery again later.');
      explore();
      return 1;
    }
    if (!example) out('No current fixed-price listing was found. You can still explore for free.');
    else {
      out(example.title + ' · ' + example.price + ' USDC (listed price)');
      if (example.title === 'Web Extract') out('Turn a public web page into Markdown.');
    }
    let existingPreview = null;
    try { existingPreview = checkedWallet(state, null); } catch { /* validated on opt-in */ }
    const paymentsAlreadyWired = Boolean(existingPreview && setups.every(s => s.payments && !s.paymentIssue));
    if (!isHeadless) {
      if (paymentsAlreadyWired) {
        out('Existing local Celo wallet (' + getAddress(existingPreview.address) + ') and ' + pin + ' payment tools are already configured for ' + clients + '.');
        out('\nPress Enter to finish without changes, or choose y to verify wallet access and check/fund balance.');
        if (!yes(await io.ask('Verify existing wallet and check balance for ' + clients + '? [y/N] '))) {
          explore();
          out('To verify wallet or check funds later: ' + resume);
          return 0;
        }
      } else {
        if (setups.some(s => s.payments)) out('Existing connection settings stay in place. Choosing free discovery does not switch them off.');
        if (setups.some(s => s.paymentIssue === 'pin_required')) out(help.pin_required);
        out('\nExplore for free by pressing Enter, or choose local payments.');
        if (!yes(await io.ask('Set up payments with a local wallet for ' + clients + '? [y/N] '))) {
          explore();
          out('To set up payments later: ' + resume);
          return 0;
        }
      }
    }
    if (unavailable.length) throw fail('client_unavailable');
    // Pre-check selected clients read-only before wallet setup: fail closed immediately on any
    // non-upgradeable issue, and defer applying confirmed upgrades until after wallet verification
    // so cancelling or failing a later gate never disconnects an existing legacy payment bridge.
    /** @type {Map<number, any>} */
    const plannedUpgrades = new Map();
    for (const [i, setup] of setups.entries()) {
      if (setup.paymentIssue) {
        const id = selected[i];
        const host = hosts[i];
        const plan = (setup.paymentIssue === 'pin_required' || setup.paymentIssue === 'timeout_required')
          && typeof host.planUpgrade === 'function' && typeof host.applyUpgrade === 'function'
          ? await host.planUpgrade('payments')
          : null;
        if (!plan || !Array.isArray(plan.summary) || !plan.summary.length) {
          err('Check ' + names[id] + ' configuration before enabling local payments.');
          throw fail(setup.paymentIssue, setup.paymentDetail);
        }
        plannedUpgrades.set(i, plan);
      }
    }
    const sharedOthers = [];
    /** @type {Array<{ id: string, client: any, plan: any }>} */
    const pendingOtherUpgrades = [];
    for (const other of installed) {
      if (selected.includes(other)) continue;
      const otherClient = connect(other, clientOpts(other));
      const checkOther = async () => {
        if (typeof otherClient.inspectOtherWalletAccess === 'function') {
          const access = await otherClient.inspectOtherWalletAccess();
          if (access?.sharesWallet && !sharedOthers.includes(other)) sharedOthers.push(other);
        } else {
          await otherClient.checkWalletPin();
        }
      };
      try {
        await checkOther();
      } catch (error) {
        let queuedOther = false;
        if ((error?.code === 'pin_required' || error?.code === 'timeout_required')
          && typeof otherClient.planUpgrade === 'function' && typeof otherClient.applyUpgrade === 'function') {
          // Provisional AD-418: inline unselected-client upgrade is restricted strictly to clean,
          // exact-version-pinned `planUpgrade('discovery', { requirePinned: true })` plans (failing
          // closed on floating `@latest` or unpinned entries), and applying the upgrade is deferred
          // until AFTER wallet-sharing consent and wallet verification.
          const otherPlan = await otherClient.planUpgrade('discovery', { requirePinned: true });
          if (otherPlan && Array.isArray(otherPlan.summary) && otherPlan.summary.length) {
            out(names[other] + ' also shares this local wallet and has legacy Aigora settings:');
            if (await confirmUpgradePlan(other, otherPlan, io, out, isHeadless)) {
              pendingOtherUpgrades.push({ id: other, client: otherClient, plan: otherPlan });
              if (!sharedOthers.includes(other)) sharedOthers.push(other);
              queuedOther = true;
            }
          }
        }
        if (!queuedOther) {
          err('Check ' + names[other] + ' configuration before enabling local payments.');
          if (error?.code === 'pin_required' || error?.code === 'timeout_required') {
            err('Run setup again and select ' + names[other] + ' to update its Aigora entry.');
          }
          throw error;
        }
      }
    }
    let existing;
    try { existing = checkedWallet(state, null); }
    catch (error) { if (error.code !== 'wallet_not_set_up') throw error; }
    if (sharedOthers.length) {
      const sharedNames = sharedOthers.map(id => names[id]).join(', ');
      out('Other clients already have a pinned Aigora payment connection and will share this local wallet and its seller approvals when restarted: ' + sharedNames + '.');
      if (!isHeadless) {
        if (existing) out('Declining stops setup without changing existing wallet access.');
        if (!yes(await io.ask('Continue and share this local wallet and seller approvals with ' + sharedNames + '? [y/N] '))) {
          explore();
          out('To set up payments later: ' + resume);
          return 0;
        }
      }
    }
    // Ask confirmation for deferred legacy upgrades before creating a new wallet (declining creates no wallet and makes zero writes).
    if (!isHeadless) {
      for (const [i, plan] of plannedUpgrades.entries()) {
        const id = selected[i];
        if (!await confirmUpgradePlan(id, plan, io, out)) {
          err('Check ' + names[id] + ' configuration before enabling local payments.');
          throw fail(setups[i].paymentIssue, setups[i].paymentDetail);
        }
      }
    }
    out(PAYMENT_AND_TELEMETRY_DISCLOSURE);
    let address;
    if (existing) {
      out('Verify access to the existing Celo wallet on this computer. No new wallet will be created.');
      if (!isHeadless && io.platform === 'darwin') out('After entering the code, confirm the macOS Keychain prompt (click "Allow", not "Always Allow").');
      const rejected = await gate(io, existing.address, existing.item, {
        headless: isHeadless,
        allowAssistant: Boolean(allowAssistant),
        targetDir: dir,
      });
      if (rejected) throw fail(rejected);
      address = existing.address;
    } else {
      const walletArgv = [
        'create', '--client', client,
        ...(isHeadless ? ['--headless', '--keystore', keystore ?? 'file-auto'] : (keystore ? ['--keystore', keystore] : [])),
        ...(allowAssistant ? ['--allow-assistant'] : []),
      ];
      const code = await wallet({
        argv: walletArgv, dir, env, now, io, keyStore, skipHostWiring: true,
        out: /** @type {typeof process.stdout} */ ({ write: msg => out(msg.trimEnd()) }),
        onCreated: result => { address = result.address; },
      });
      if (code || !address) {
        if (io.platform === 'linux') err('If the keyring is unavailable: ' + pin + ' wallet init --client ' + client + ' --keystore file-auto');
        err('Payment setup stopped. Review the message above. Free discovery remains available.');
        return 1;
      }
      created = true;
      out('Local wallet created. Your private key stays on this computer.');
      out('Celo Mainnet (42220) · Wallet address: ' + getAddress(address));
    }
    checkedWallet(state, address);
    for (const { id: other, client: otherClient, plan: otherPlan } of pendingOtherUpgrades) {
      try {
        await otherClient.applyUpgrade(otherPlan);
        out(names[other] + ' · Aigora settings updated.');
        if (typeof otherClient.inspectOtherWalletAccess === 'function') {
          await otherClient.inspectOtherWalletAccess();
        } else {
          await otherClient.checkWalletPin();
        }
      } catch (retryError) {
        err('Check ' + names[other] + ' configuration before enabling local payments.');
        throw retryError;
      }
    }
    for (const [i, host] of hosts.entries()) {
      const id = selected[i];
      try {
        const pendingPlan = plannedUpgrades.get(i);
        if (pendingPlan) {
          await host.applyUpgrade(pendingPlan);
          out(names[id] + ' · Aigora settings updated.');
        }
        await host.ensure('payments');
      } catch (error) {
        err('Check ' + names[id] + ' configuration before enabling local payments.');
        throw error;
      }
    }
    out('Local payment tools configured for ' + clients + '.');
    if (isHeadless) {
      const info = mainnetFundingInfo(address);
      out('Celo Mainnet (42220) · Wallet address: ' + info.checksumAddress);
      out('Funding options (0 CELO needed for exact x402 payments; keep <= 5 USD):');
      for (const opt of info.options) out('  - ' + opt.label + ': ' + (opt.url ?? opt.address ?? info.checksumAddress));
      printHeadlessCompletion(state);
      return 0;
    }
    const fundResult = await fund(state, address, options);
    const preapproveResult = !fundResult.hasPending
      ? await maybePreapproveFirstParty(state, address, catalogServices, options)
      : null;
    if (fundResult.funded) {
      out(next + '"Use Aigora wallet_status and quote_service to find an exact Celo USDC payment. Show the live price and seller for my original task'
        + (example ? ' or, as an example, ' + example.task : '')
        + '. Check the available balance and limits. Wait for my approval."');
      if (preapproveResult?.autoMode) {
        out('If the quote fits, ask to buy once at that price. Tier 1 curated services run within your caps without a browser popup; Tier 2 verified services require confirmQuote or wallet allow (run `' + pin + ' wallet caps --approval-mode browser` to require local browser prompts). Setup made no purchase.');
      } else if ((preapproveResult?.approved?.length ?? 0) > 0 || preapproveResult?.alreadyApproved) {
        out('If the quote fits, ask to buy once at that price. Pre-approved first-party services run within your limits without a browser popup; other sellers still ask in your local browser. Setup made no purchase.');
      } else {
        out('If the quote fits, ask to buy once at that price. Review the seller and amount in your local browser. Setup made no purchase.');
      }
    } else {
      explore();
      out('To check funds and continue later: ' + resume);
    }
    return 0;
  } catch (error) {
    if (created) err('Your new local wallet is saved. Setup is incomplete.');
    if (typeof error?.detail === 'string' && error.detail) err('Reason: ' + error.detail);
    err(help[error?.code] ?? 'Setup could not be verified. Check your client settings and local wallet status.');
    err('To resume: ' + resume + '\nWallet status: ' + pin + ' wallet status');
    return 1;
  }
}
