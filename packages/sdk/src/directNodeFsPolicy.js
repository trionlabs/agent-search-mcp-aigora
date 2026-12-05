// Node-only local private filesystem verification policy (darwin, linux, win32).
// Kept free of node:sqlite and x402 imports so CLI, keychain, and ledger paths stay lightweight.
import { execFile, execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

function failure(code) { return Object.assign(new Error(code), { code }); }
function fail(code) { throw failure(code); }

/** Resolve an absolute Windows System32 executable from env.SystemRoot; returns null if invalid/absent (never a bare exe name).
 * @param {string} relativePath
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function win32SystemBin(relativePath, env = {}) {
  const root = env?.SystemRoot ?? env?.SYSTEMROOT;
  if (typeof root !== 'string' || !/^[A-Za-z]:\\/.test(root) || /[\0\r\n]/.test(root) || root.split(/[\\/]+/).includes('..')) {
    return null;
  }
  return `${root.replace(/\\+$/, '')}\\System32\\${relativePath}`;
}

const WIN32_LOCAL_FS_PS = [
  "$ErrorActionPreference = 'Stop';",
  'try {',
  '  $paths = @();',
  '  while ($null -ne ($line = [Console]::In.ReadLine())) {',
  '    $t = $line.Trim();',
  '    if ($t.Length -gt 0) { $paths += [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($t)) }',
  '  };',
  '  if ($paths.Count -eq 0) { exit 2 };',
  '  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;',
  "  $allowed = @($me, 'S-1-5-18', 'S-1-5-32-544');",
  '  foreach ($p in $paths) {',
  '    $root = $null; $drive = $null; $attrs = $null; $acl = $null; $ownerSid = $null;',
  '    $root = [System.IO.Path]::GetPathRoot($p);',
  "    if ([string]::IsNullOrWhiteSpace($root) -or $root.StartsWith('\\\\')) { exit 3 };",
  '    $drive = [System.IO.DriveInfo]::new($root);',
  '    if (-not $drive.IsReady -or $drive.DriveType -ne [System.IO.DriveType]::Fixed) { exit 4 };',
  "    if ($drive.DriveFormat -ne 'NTFS' -and $drive.DriveFormat -ne 'ReFS') { exit 5 };",
  '    $cur = $p;',
  "    if ($cur.Length -gt $root.Length) { $cur = $cur.TrimEnd('\\', '/') };",
  '    while (-not [string]::IsNullOrWhiteSpace($cur)) {',
  '      $attrs = [System.IO.File]::GetAttributes($cur);',
  '      if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { exit 6 };',
  '      if ($cur.Equals($root, [System.StringComparison]::OrdinalIgnoreCase)) { break };',
  '      $next = [System.IO.Path]::GetDirectoryName($cur);',
  '      if ([string]::IsNullOrWhiteSpace($next) -or $next.Equals($cur, [System.StringComparison]::OrdinalIgnoreCase)) { break };',
  '      $cur = $next;',
  '    };',
  '    $acl = Get-Acl -LiteralPath $p;',
  '    $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;',
  '    if ([string]::IsNullOrEmpty($ownerSid) -or ($allowed -notcontains $ownerSid)) { exit 7 };',
  '    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {',
  '      if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and ($allowed -notcontains $rule.IdentityReference.Value)) { exit 8 }',
  '    }',
  '  };',
  "  [Console]::Out.WriteLine('OK')",
  '} catch { exit 9 }',
].join(' ');

function prepareWin32CheckInput(paths, env = process.env) {
  if (!Array.isArray(paths) || !paths.length
    || paths.some((p) => typeof p !== 'string' || !p || /[\0\r\n]/.test(p) || p.startsWith('\\\\') || p.startsWith('//'))) {
    fail('storage_path_unsafe');
  }
  const psBin = win32SystemBin('WindowsPowerShell\\v1.0\\powershell.exe', env);
  if (!psBin) fail('storage_path_unsafe');
  const encodedLines = paths.map((p) => Buffer.from(p, 'utf8').toString('base64'));
  return { psBin, input: `${encodedLines.join('\n')}\n` };
}

/** Verify Windows paths sit on a private local fixed NTFS/ReFS volume with no ancestor/target reparse points and no non-owner/admin Allow ACEs.
 * Fails closed (`storage_path_unsafe`) when SystemRoot is invalid, PowerShell errors, or any check fails.
 * @param {string[]} paths
 * @param {Record<string, string | undefined>} [env]
 */
export function assertWin32LocalPrivatePaths(paths, env = process.env) {
  const { psBin, input } = prepareWin32CheckInput(paths, env);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      psBin,
      ['-NoProfile', '-NonInteractive', '-Command', WIN32_LOCAL_FS_PS],
      { timeout: 10_000, maxBuffer: 4096, encoding: 'utf8', windowsHide: true },
      (error, stdout) => {
        if (error || String(stdout ?? '').trim() !== 'OK') rejectPromise(failure('storage_path_unsafe'));
        else resolvePromise(undefined);
      },
    );
    child.stdin?.on?.('error', () => {});
    child.stdin?.end(input);
  });
}

/** Synchronous variant of `assertWin32LocalPrivatePaths` for synchronous open paths (e.g., ledger open).
 * Fails closed (`storage_path_unsafe`) when SystemRoot is invalid, PowerShell errors, or any check fails.
 * @param {string[]} paths
 * @param {Record<string, string | undefined>} [env]
 */
export function assertWin32LocalPrivatePathsSync(paths, env = process.env) {
  const { psBin, input } = prepareWin32CheckInput(paths, env);
  let stdout;
  try {
    stdout = execFileSync(
      psBin,
      ['-NoProfile', '-NonInteractive', '-Command', WIN32_LOCAL_FS_PS],
      { input, timeout: 10_000, maxBuffer: 4096, encoding: 'utf8', windowsHide: true },
    );
  } catch {
    fail('storage_path_unsafe');
  }
  if (String(stdout ?? '').trim() !== 'OK') fail('storage_path_unsafe');
}

// ext2/3/4, XFS, Btrfs, ZFS, F2FS, bcachefs
export const LINUX_LOCAL_FS_TYPES = Object.freeze([0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1, 0xf2f52010, 0xca451a4e]);

/** Canonicalize an OS-level symlink strictly ABOVE the user's home root (e.g. Fedora Silverblue/Atomic `/home -> /var/home`).
 * Never canonicalizes symlinks at or beneath `homeDir` (e.g. `~/.aigora/**`). */
export function canonicalizeHomePrefix(targetPath, { lstat = lstatSync, realpath = realpathSync, homeDir = homedir() } = {}) {
  if (typeof homeDir !== 'string' || !homeDir || !isAbsolute(homeDir)) return targetPath;
  const normalizedHome = resolve(homeDir);
  if (targetPath !== normalizedHome && !targetPath.startsWith(`${normalizedHome}/`)) return targetPath;
  try {
    const homeInfo = lstat(normalizedHome);
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) return targetPath;
    const realHome = realpath(normalizedHome);
    if (realHome === normalizedHome) return targetPath;
    const parentReal = realpath(dirname(normalizedHome));
    if (realHome !== join(parentReal, basename(normalizedHome))) return targetPath;
    return targetPath === normalizedHome ? realHome : `${realHome}${targetPath.slice(normalizedHome.length)}`;
  } catch {
    return targetPath;
  }
}

/** Verify a non-win32 path resides on an allowed local filesystem:
 * - macOS: `/bin/df -T apfs,hfs -- <path>` with sanitized minimal env (XNU `statfs.f_type` is dynamic `vfc_typenum`,
 *   never hardcoded constants; `-T apfs,hfs` avoids macOS 13 `-l`/`-T` mutual exclusion and excludes exFAT/network mounts).
 * - Linux: `statfsSync` magic in `LINUX_LOCAL_FS_TYPES` (ext2/3/4, XFS, Btrfs, ZFS, F2FS, bcachefs).
 * Fails closed (`storage_path_unsafe`) on unsupported/network/container filesystems or unreadable paths.
 * @param {string} path
 * @param {NodeJS.Platform} [platform]
 * @param {{execFileSync?: typeof execFileSync, statfsSync?: typeof statfsSync}} [deps]
 */
export function assertLocalFilesystemSync(path, platform = process.platform, deps = {}) {
  if (platform === 'win32') return;
  if (typeof path !== 'string' || !path || /[\0\r\n]/.test(path)) fail('storage_path_unsafe');
  if (platform === 'darwin') {
    const runExecSync = deps?.execFileSync ?? execFileSync;
    let stdout;
    try {
      stdout = runExecSync('/bin/df', ['-T', 'apfs,hfs', '--', path], {
        timeout: 5_000,
        maxBuffer: 8192,
        encoding: 'utf8',
        env: { PATH: '/bin:/usr/bin', LC_ALL: 'C' },
      });
    } catch {
      fail('storage_path_unsafe');
    }
    const lines = String(stdout ?? '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length < 2 || !/^Filesystem\b/i.test(lines[0]) || !/^\/\S+\s+\d+/.test(lines[1])) {
      fail('storage_path_unsafe');
    }
    return;
  }
  if (platform === 'linux') {
    const runStatfs = deps?.statfsSync ?? statfsSync;
    let fsType;
    try { fsType = Number(runStatfs(path).type); } catch { fail('storage_path_unsafe'); }
    if (!LINUX_LOCAL_FS_TYPES.includes(fsType)) fail('storage_path_unsafe');
    return;
  }
  fail('storage_path_unsafe');
}

/** Verify a Linux target path's deepest existing ancestor is a non-symlink directory on an allowed
 * local filesystem (ext4/xfs/btrfs/zfs/f2fs/bcachefs), with no symlink components at or below the home root
 * (allowing OS-level canonicalized home roots such as Fedora Silverblue `/home -> /var/home`).
 * Fails closed (`storage_path_unsafe`) on tmpfs, overlayfs, NFS, FUSE, symlinks, or statfs errors.
 * @param {string} targetPath
 * @param {{statfs?: typeof statfsSync, lstat?: typeof lstatSync, realpath?: typeof realpathSync, homeDir?: string}} [deps]
 */
export function assertLinuxLocalPrivatePathSync(targetPath, { statfs = statfsSync, lstat = lstatSync, realpath = realpathSync, homeDir = homedir() } = {}) {
  if (typeof targetPath !== 'string' || !targetPath || !isAbsolute(targetPath) || /[\0\r\n]/.test(targetPath)
    || resolve(targetPath) !== targetPath) {
    fail('storage_path_unsafe');
  }
  const canonicalTarget = canonicalizeHomePrefix(targetPath, { lstat, realpath, homeDir });
  let cur = canonicalTarget;
  let info = null;
  for (;;) {
    try {
      info = lstat(cur);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') fail('storage_path_unsafe');
      const up = dirname(cur);
      if (up === cur) fail('storage_path_unsafe');
      cur = up;
    }
  }
  if (!info || info.isSymbolicLink() || !info.isDirectory()) fail('storage_path_unsafe');
  let real;
  try { real = realpath(cur); } catch { fail('storage_path_unsafe'); }
  if (real !== cur) fail('storage_path_unsafe');
  let fsType;
  try { fsType = Number(statfs(cur).type); } catch { fail('storage_path_unsafe'); }
  if (!LINUX_LOCAL_FS_TYPES.includes(fsType)) fail('storage_path_unsafe');
  return cur;
}
