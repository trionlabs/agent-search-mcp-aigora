// Subprocess IPC client for the isolated `aigora-pay signer` child (AD-15).
// Never holds key material, never imports signer.js/keychain.js/cli.js, never reads ambient env/CLI globals.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SIGNER_ENV_ALLOWLIST = new Set([
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'USER', 'USERNAME', 'USERDOMAIN', 'LOGNAME',
  'PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC',
  'TMPDIR', 'TMP', 'TEMP',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM',
]);
const SIGNER_ENV_ALLOWLIST_LOWER = new Set([...SIGNER_ENV_ALLOWLIST].map(k => k.toLowerCase()));

/** Allowlist only minimal OS/home/display/DBus/SystemRoot/PATH/temp/locale vars for the isolated signer subprocess. */
export function scrubSignerEnv(env = {}) {
  const clean = {};
  if (!env || typeof env !== 'object') return clean;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && SIGNER_ENV_ALLOWLIST_LOWER.has(k.toLowerCase())) {
      clean[k] = v;
    }
  }
  return clean;
}

export const SIGNER = [process.execPath, '--disable-sigusr1', fileURLToPath(new URL('../bin/aigora-pay.js', import.meta.url)), 'signer'];

/** The pipe to the `aigora-pay signer` child (AD-15): line-JSON, started on first use. The key never
 * enters this process; replies carry a signature or a code (with `preSignRefused` when `markSigned` refused pre-sign). */
export function signerClient(command = SIGNER, options = {}) {
  let child = null, rl = null, sequence = 0, generation = 0, closed = false;
  const pending = new Map();
  const disconnectListeners = new Set();
  const notifyDisconnect = () => {
    for (const listener of [...disconnectListeners]) {
      try { listener(generation); } catch {}
    }
  };
  const failAll = (proc = child) => {
    if (!proc || proc !== child) return;
    child = null;
    generation += 1;
    const activeRl = rl;
    rl = null;
    try { activeRl?.close(); } catch {}
    try { proc.stdin?.end?.(); } catch {}
    for (const { reject } of pending.values()) {
      reject(Object.assign(new Error('signer_unavailable'), { code: 'signer_unavailable' }));
    }
    pending.clear();
    notifyDisconnect();
  };
  function start() {
    const { env: rawEnv, spawnProc = spawn, ...restOptions } = options;
    const proc = spawnProc(command[0], command.slice(1), {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
      ...restOptions,
      env: scrubSignerEnv(rawEnv),
    });
    child = proc;
    const reader = createInterface({ input: proc.stdout });
    rl = reader;
    // Handle readline-forwarded stream errors before they surface as uncaught exceptions on Node 24.
    reader.on('error', () => failAll(proc));
    reader.on('line', line => {
      if (proc !== child) return;
      let reply; try { reply = JSON.parse(line); } catch { return; }
      const waiting = pending.get(reply?.id);
      if (!waiting) return;
      pending.delete(reply.id);
      if (reply.ok === true) waiting.resolve(reply);
      else waiting.reject(Object.assign(new Error(String(reply.code)), {
        code: String(reply.code),
        ...(reply.preSignRefused === true ? { preSignRefused: true } : {}),
      }));
    });
    proc.stdin?.on?.('error', () => failAll(proc));
    proc.stdout?.on?.('error', () => failAll(proc));
    proc.on('exit', () => failAll(proc)).on('error', () => failAll(proc));
    return proc;
  }
  const request = (op, body = {}) => new Promise((resolve, reject) => {
    if (closed) {
      reject(Object.assign(new Error('signer_unavailable'), { code: 'signer_unavailable' }));
      return;
    }
    let proc;
    try { proc = child ?? start(); }
    catch { reject(Object.assign(new Error('signer_unavailable'), { code: 'signer_unavailable' })); return; }
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    const line = `${JSON.stringify({ id, op, ...body }, (_key, value) => typeof value === 'bigint' ? value.toString() : value)}\n`;
    try {
      if (!proc?.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) {
        failAll(proc);
        return;
      }
      proc.stdin.write(line, err => { if (err) failAll(proc); });
    } catch {
      failAll(proc);
    }
  });
  return {
    unlock: (passphrase = undefined) => request('unlock', passphrase !== undefined ? { passphrase } : {}).then(() => undefined),
    presence: (passphrase = undefined) => request('presence', passphrase !== undefined ? { passphrase } : {}).then(reply => reply.present === true),
    sign: (typedData, rowId, opts = undefined) => request('sign', {
      typedData,
      rowId,
      ...(opts?.recordApproval === false ? { recordApproval: false } : {}),
    }).then(reply => reply.signature),
    attestReceipt: (typedData, rowId) => request('attestReceipt', { typedData, rowId }).then(reply => reply.signature),
    generation: () => generation,
    onDisconnect(listener) {
      if (typeof listener !== 'function') return () => {};
      disconnectListeners.add(listener);
      return () => { disconnectListeners.delete(listener); };
    },
    close() {
      closed = true;
      const proc = child;
      if (proc) {
        failAll(proc);
      } else {
        generation += 1;
        notifyDisconnect();
      }
    },
  };
}
