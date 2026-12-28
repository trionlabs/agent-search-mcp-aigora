// Lazy retryable wallet unlock & human-presence verification across ALL keystores
// (Provisional AD-408 P3 + Provisional AD-410 Q4: OS keystores and `--keystore file` both unlock lazily on first buy_service).
import { MIN_PAGE_TIME, PAGE_LIFETIME, passphraseDisplay } from './browser.js';

export const isFileKeystore = service => typeof service === 'string' && service.startsWith('org.aigora.pay.file.');
export const isFileAutoKeystore = service => typeof service === 'string' && service.startsWith('org.aigora.pay.fa.');

/** Signer unlock error codes preserved verbatim instead of mapping to `passphrase_incorrect`. */
const PRESERVED_SIGNER_UNLOCK_CODES = new Set([
  'wallet_not_set_up',
  'signer_unavailable',
  'storage_path_unsafe',
  'keychain_unavailable',
  'policy_untrusted',
  'policy_invalid',
]);

/** Distinct failure codes returned by `ensureKeyReady` on file-keystore unlock failures. */
export const FILE_UNLOCK_CODES = Object.freeze({
  UNAVAILABLE: 'approval_unavailable',
  CANCELLED: 'unlock_cancelled',
  INCORRECT: 'passphrase_incorrect',
});

/** Create unlock state controller bound to the signer's disconnect generation.
 * @param {{ signer: any, openPassphrase: any, showBrowser: (url: string) => unknown, pageLifetimeMs?: number }} opts */
export function createUnlockController({ signer, openPassphrase, showBrowser, pageLifetimeMs = PAGE_LIFETIME }) {
  let osUnlocked = null;
  let osUnlockInFlight = null;
  let fileUnlocked = null;
  let fileUnlockInFlight = null;
  const unlockAbort = new AbortController();

  const signerGen = () => (typeof signer?.generation === 'function' ? signer.generation() : 0);
  const isOsUnlocked = policy => Boolean(
    osUnlocked && osUnlocked.wallet === policy.wallet && osUnlocked.epoch === policy.walletEpoch
    && osUnlocked.generation === signerGen(),
  );
  const isFileUnlocked = policy => Boolean(
    fileUnlocked && fileUnlocked.wallet === policy.wallet && fileUnlocked.epoch === policy.walletEpoch
    && fileUnlocked.generation === signerGen(),
  );
  const clearCache = () => {
    osUnlocked = null;
    fileUnlocked = null;
  };
  const unsubscribeSignerDisconnect = signer?.onDisconnect?.(clearCache);

  function startOsUnlock(policy) {
    if (!policy || isFileKeystore(policy?.keychain?.service)) return null;
    if (unlockAbort.signal.aborted) return Promise.resolve({ ok: false, code: 'wallet_locked' });
    if (isOsUnlocked(policy)) return Promise.resolve({ ok: true, code: null });
    const startGen = signerGen();
    if (osUnlockInFlight && osUnlockInFlight.wallet === policy.wallet
      && osUnlockInFlight.epoch === policy.walletEpoch && osUnlockInFlight.generation === startGen) {
      return osUnlockInFlight.promise;
    }
    const entry = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: startGen, promise: null };
    entry.promise = Promise.resolve()
      .then(() => signer.unlock())
      .then(() => {
        const stillSameGen = signerGen() === startGen;
        if (!unlockAbort.signal.aborted && stillSameGen) {
          osUnlocked = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: startGen };
          return { ok: true, code: null };
        }
        return { ok: false, code: unlockAbort.signal.aborted ? 'wallet_locked' : 'signer_unavailable' };
      }, error => {
        if (osUnlocked && osUnlocked.wallet === policy.wallet && osUnlocked.epoch === policy.walletEpoch) {
          osUnlocked = null;
        }
        const code = typeof error?.code === 'string' && PRESERVED_SIGNER_UNLOCK_CODES.has(error.code)
          ? error.code
          : 'wallet_locked';
        return { ok: false, code };
      })
      .finally(() => {
        if (osUnlockInFlight === entry) osUnlockInFlight = null;
      });
    osUnlockInFlight = entry;
    return entry.promise;
  }

  /** Ensure the key is unlocked for `policy`; returns `null` when ready, or a specific refusal code.
   * Preserves actionable signer/infrastructure codes (`PRESERVED_SIGNER_UNLOCK_CODES`) on both OS and file keystores. */
  async function ensureKeyReady(policy, signal) {
    if (!isFileKeystore(policy?.keychain?.service)) {
      if (signal?.aborted) return 'request_aborted';
      if (unlockAbort.signal.aborted) return 'wallet_locked';
      if (isOsUnlocked(policy)) return null;
      const attempt = startOsUnlock(policy);
      if (!attempt) return 'wallet_locked';
      const outcome = await new Promise(resolve => {
        let done = false;
        const finish = value => {
          if (done) return;
          done = true;
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = () => finish({ aborted: true });
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        attempt.then(v => finish(v), () => finish({ ok: false, code: 'wallet_locked' }));
      });
      if (outcome?.aborted) return 'request_aborted';
      return outcome?.ok ? null : (outcome?.code ?? 'wallet_locked');
    }
    if (signal?.aborted) return 'request_aborted';
    if (unlockAbort.signal.aborted) return 'wallet_locked';
    if (isFileUnlocked(policy)) return null;
    while (fileUnlockInFlight && (
      fileUnlockInFlight.abort.signal.aborted
      || fileUnlockInFlight.wallet !== policy.wallet
      || fileUnlockInFlight.epoch !== policy.walletEpoch
    )) {
      if (!fileUnlockInFlight.abort.signal.aborted) fileUnlockInFlight.abort.abort();
      await fileUnlockInFlight.promise.catch(() => {});
      if (signal?.aborted) return 'request_aborted';
      if (unlockAbort.signal.aborted) return 'wallet_locked';
      if (isFileUnlocked(policy)) return null;
    }
    if (!fileUnlockInFlight) {
      const attemptAbort = new AbortController();
      const combinedSignal = AbortSignal.any([unlockAbort.signal, attemptAbort.signal]);
      const startGen = signerGen();
      const entry = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: startGen, waiters: new Set(), abort: attemptAbort, promise: null };
      entry.promise = (async () => {
        let entered = null;
        try {
          entered = await openPassphrase({
            display: passphraseDisplay({ wallet: policy.wallet, reason: 'unlock wallet for payment' }),
            expiresAtMs: Date.now() + pageLifetimeMs,
            showBrowser,
            signal: combinedSignal,
          });
          if (unlockAbort.signal.aborted) return { ok: false, code: 'wallet_locked' };
          if (attemptAbort.signal.aborted) return { ok: false, code: 'request_aborted' };
          if (!entered?.ok || typeof entered.passphrase !== 'string') {
            const failCode = entered?.ok === false && entered.code === 'unavailable'
              ? FILE_UNLOCK_CODES.UNAVAILABLE
              : FILE_UNLOCK_CODES.CANCELLED;
            return { ok: false, code: failCode };
          }
          const unlockGen = signerGen();
          try {
            await signer.unlock(entered.passphrase);
          } catch (error) {
            if (typeof error?.code === 'string' && PRESERVED_SIGNER_UNLOCK_CODES.has(error.code)) {
              return { ok: false, code: error.code };
            }
            return { ok: false, code: FILE_UNLOCK_CODES.INCORRECT };
          }
          const stillSameGen = signerGen() === unlockGen;
          if (!unlockAbort.signal.aborted && stillSameGen) {
            fileUnlocked = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: unlockGen };
          }
          return !combinedSignal.aborted && stillSameGen
            ? { ok: true, code: null }
            : { ok: false, code: unlockAbort.signal.aborted ? 'wallet_locked' : 'signer_unavailable' };
        } catch {
          return { ok: false, code: FILE_UNLOCK_CODES.UNAVAILABLE };
        } finally {
          entered = null;
          if (fileUnlockInFlight === entry) fileUnlockInFlight = null;
        }
      })();
      fileUnlockInFlight = entry;
    }
    const current = fileUnlockInFlight;
    const token = {};
    current.waiters.add(token);
    try {
      return await new Promise(resolve => {
        let done = false;
        const finish = code => {
          if (done) return;
          done = true;
          signal?.removeEventListener('abort', onAbort);
          resolve(code);
        };
        const onAbort = () => {
          current.waiters.delete(token);
          if (current.waiters.size === 0) current.abort.abort();
          finish('request_aborted');
        };
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        current.promise.then(
          result => finish(result?.ok ? null : (result?.code ?? 'wallet_locked')),
          () => finish('wallet_locked'),
        );
      });
    } finally {
      current.waiters.delete(token);
    }
  }

  /** Verify fresh human presence (file passphrase prompt or OS keychain read) after a human approval page.
   * Returns `null` when confirmed, else the refusal code (`quote_window_too_short`, `approval_unavailable`,
   * `presence_denied`, or `request_aborted`). */
  async function verifyPresence(policy, untilMs, signal, now = Date.now) {
    if (signal?.aborted) return 'request_aborted';
    if (isFileKeystore(policy?.keychain?.service)) {
      const presenceRemaining = Math.min(pageLifetimeMs, untilMs - 60_000 - now());
      if (presenceRemaining < MIN_PAGE_TIME) return 'quote_window_too_short';
      let entered = await openPassphrase({
        display: passphraseDisplay({ wallet: policy.wallet, reason: 'required payment approval' }),
        expiresAtMs: Date.now() + presenceRemaining,
        showBrowser,
        signal,
      });
      if (!entered?.ok || typeof entered.passphrase !== 'string') {
        const isUnavailable = entered?.ok === false && entered.code === 'unavailable';
        return signal?.aborted ? 'request_aborted' : isUnavailable ? 'approval_unavailable' : 'presence_denied';
      }
      try {
        if (await signer.presence(entered.passphrase).catch(() => false) !== true) return 'presence_denied';
      } finally { entered = null; }
    } else if (await signer.presence().catch(() => false) !== true) {
      return 'presence_denied';
    }
    return signal?.aborted ? 'request_aborted' : null;
  }

  return {
    isReady: policy => (isFileKeystore(policy?.keychain?.service) ? isFileUnlocked(policy) : isOsUnlocked(policy)),
    ensureKeyReady,
    verifyPresence,
    clearCache,
    close() {
      try { unsubscribeSignerDisconnect?.(); } catch {}
      unlockAbort.abort();
      clearCache();
    },
  };
}
