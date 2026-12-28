import { createHash } from 'node:crypto';
import { lstat, link, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { restrictToOwnerOnWindows } from './initConfig.js';

export function safeLabel(value, maxLen = 48) {
  const cleaned = String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!cleaned) return 'unknown';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) + '...' : cleaned;
}

export const conflict = (detail = undefined) => Object.assign(
  new Error('Check the existing Aigora configuration.'),
  { code: 'client_conflict', ...(typeof detail === 'string' && detail ? { detail } : {}) },
);

export async function optionalText(path) {
  try {
    if (!(await lstat(path)).isFile()) throw conflict('Expected a regular configuration file, not a symlink or directory.');
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Never truncate a user file. For new files, link fails if another writer won the race.
export async function installText(path, before, text, env) {
  const parent = dirname(path);
  await mkdir(parent, { recursive:true, mode:0o700 });
  if (!(await lstat(parent)).isDirectory()) throw conflict();
  const stage = await mkdtemp(join(parent, '.aigora-'));
  const temp = join(stage, 'new');
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      if (process.platform === 'win32') await restrictToOwnerOnWindows(temp, env);
      await file.writeFile(text, 'utf8');
    } finally { await file.close(); }
    if (before === null) await link(temp, path);
    else {
      if (await optionalText(path) !== before) throw conflict();
      await rename(temp, path);
    }
    if (await optionalText(path) !== text) throw conflict();
  } finally { await rm(stage, { recursive:true, force:true }); }
}

export const codeDir = (env, home) => join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
const digest = text => createHash('sha256').update(text).digest('hex');

export async function installSkill(client, env) {
  const home = env.HOME || env.USERPROFILE;
  const roots = {
    'claude-code': env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    codex: env.CODEX_HOME || join(home, '.codex'),
    opencode: codeDir(env, home),
    openclaw: env.OPENCLAW_STATE_DIR || join(home, '.openclaw'),
    antigravity: env.ANTIGRAVITY_CONFIG_DIR || join(home, '.gemini', 'config'),
  };
  const path = resolve(roots[client], 'skills', 'aigora-mcp', 'SKILL.md');
  const source = await readFile(new URL('../skills/aigora-mcp.md', import.meta.url), 'utf8');
  const content = source + '\n<!-- aigora-onboard sha256=' + digest(source) + ' -->\n';
  const before = await optionalText(path);
  if (before === content || before === source) return 'current';
  if (before !== null) {
    const managed = /^([\s\S]*)\n<!-- aigora-onboard sha256=([a-f0-9]{64}) -->\n$/.exec(before);
    if (!managed || digest(managed[1]) !== managed[2]) return 'custom';
  }
  await installText(path, before, content, env);
  return before === null ? 'installed' : 'updated';
}
