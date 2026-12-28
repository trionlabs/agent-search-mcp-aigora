// Local TOML inspection and minimal table-level edits for Codex (~/.codex/config.toml).
// Avoids invoking `codex plugin list --json`, which queries remote marketplaces and can hang.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { conflict, safeLabel } from './onboardFiles.js';

const ALLOWED_CODEX_STRIP_KEYS = new Set(['command', 'args', 'url', 'type', 'tool_timeout_sec', 'enabled']);

/**
 * Parse a dotted TOML key path (bare keys, basic `"..."` keys, or literal `'...'` keys).
 * Returns decoded segments or `null` if malformed.
 * @param {string} raw
 * @returns {string[] | null}
 */
function parseDottedKey(raw) {
  const segments = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
    if (i >= len) return null;
    if (raw[i] === '"') {
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const ch = raw[i];
        if (ch === '\\') {
          i += 1;
          if (i >= len) return null;
          const esc = raw[i];
          if (esc === '"' || esc === '\\') { val += esc; i += 1; }
          else if (esc === 'n') { val += '\n'; i += 1; }
          else if (esc === 'r') { val += '\r'; i += 1; }
          else if (esc === 't') { val += '\t'; i += 1; }
          else if (esc === 'b') { val += '\b'; i += 1; }
          else if (esc === 'f') { val += '\f'; i += 1; }
          else if (esc === 'u' || esc === 'U') {
            const hexLen = esc === 'u' ? 4 : 8;
            const hex = raw.slice(i + 1, i + 1 + hexLen);
            if (hex.length !== hexLen || !/^[0-9a-fA-F]+$/.test(hex)) return null;
            const cp = Number.parseInt(hex, 16);
            if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
            val += String.fromCodePoint(cp);
            i += 1 + hexLen;
          } else return null;
          continue;
        }
        if (ch === '"') {
          i += 1;
          closed = true;
          break;
        }
        val += ch;
        i += 1;
      }
      if (!closed) return null;
      segments.push(val);
    } else if (raw[i] === "'") {
      i += 1;
      const start = i;
      while (i < len && raw[i] !== "'") i += 1;
      if (i >= len) return null;
      segments.push(raw.slice(start, i));
      i += 1;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(raw[i])) i += 1;
      if (i === start) return null;
      segments.push(raw.slice(start, i));
    }
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
    if (i === len) break;
    if (raw[i] !== '.') return null;
    i += 1;
    if (i >= len) return null;
  }
  return segments.length ? segments : null;
}

/**
 * Strip a trailing TOML `# comment` outside quotes while tracking multiline strings and
 * multiline array bracket nesting so array continuation lines starting with `[` are never
 * confused with TOML table headers.
 * @param {string} line
 * @param {null | '"""' | "'''"} mlState
 * @param {number} arrayDepth
 * @returns {{ code: string, nextState: null | '"""' | "'''", nextArrayDepth: number }}
 */
function scanTomlLine(line, mlState, arrayDepth) {
  let state = mlState;
  let depth = arrayDepth;
  let inBasic = false;
  let inLiteral = false;
  let codeEnd = line.length;
  const startsHeader = mlState === null && arrayDepth === 0 && line.trimStart().startsWith('[');
  for (let i = 0; i < line.length; i += 1) {
    if (state === '"""') {
      if (line[i] === '\\') { i += 1; continue; }
      if (line.startsWith('"""', i)) { state = null; i += 2; }
      continue;
    }
    if (state === "'''") {
      if (line.startsWith("'''", i)) { state = null; i += 2; }
      continue;
    }
    if (inBasic) {
      if (line[i] === '\\') { i += 1; continue; }
      if (line[i] === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (line[i] === "'") inLiteral = false;
      continue;
    }
    if (line[i] === '#') {
      codeEnd = i;
      break;
    }
    if (line.startsWith('"""', i)) { state = '"""'; i += 2; continue; }
    if (line.startsWith("'''", i)) { state = "'''"; i += 2; continue; }
    if (line[i] === '"') { inBasic = true; continue; }
    if (line[i] === "'") { inLiteral = true; continue; }
    if (!startsHeader) {
      if (line[i] === '[') depth += 1;
      else if (line[i] === ']' && depth > 0) depth -= 1;
    }
  }
  return { code: mlState ? '' : line.slice(0, codeEnd), nextState: state, nextArrayDepth: depth };
}

/**
 * Parse a TOML `[table]` or `[[array]]` header line (already comment-stripped).
 * @param {string} trimmed
 * @returns {{ segments: string[], isArray: boolean } | null}
 */
function parseTableHeader(trimmed) {
  if (!trimmed.startsWith('[')) return null;
  const isArray = trimmed.startsWith('[[');
  const close = isArray ? ']]' : ']';
  if (!trimmed.endsWith(close)) throw conflict('Malformed TOML table header in Codex config.toml.');
  const inner = trimmed.slice(isArray ? 2 : 1, trimmed.length - close.length).trim();
  const segments = parseDottedKey(inner);
  if (!segments) throw conflict('Malformed TOML table header in Codex config.toml.');
  return { segments, isArray };
}

/**
 * Split a key = value line at the first `=` outside quotes.
 * @param {string} trimmed
 * @returns {{ key: string[], value: string } | null}
 */
function parseAssignment(trimmed) {
  let inBasic = false;
  let inLiteral = false;
  let eq = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inBasic) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') { inBasic = true; continue; }
    if (ch === "'") { inLiteral = true; continue; }
    if (ch === '=') { eq = i; break; }
  }
  if (eq <= 0) return null;
  const key = parseDottedKey(trimmed.slice(0, eq).trim());
  if (!key) return null;
  return { key, value: trimmed.slice(eq + 1).trim() };
}

function isAigoraPluginId(id) {
  return typeof id === 'string' && (id === 'aigora' || id.startsWith('aigora@'));
}

function parseInlineEnabled(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.startsWith('{') && value.endsWith('}')) {
    const body = value.slice(1, -1).trim();
    const match = /(?:^|,)\s*enabled\s*=\s*(true|false)\s*(?:,|$)/.exec(body);
    if (match) return match[1] === 'true';
  }
  return null;
}

/**
 * Inspect local Codex `config.toml` for any `[plugins.*]` Aigora entry without running
 * `codex plugin list`. Fails closed on disabled, duplicate, foreign, or unparseable Aigora plugins.
 * @param {string | null} tomlText
 * @returns {{ pluginId: 'aigora@aigora', name: 'aigora', enabled: true } | null}
 */
export function parseCodexAigoraPlugin(tomlText) {
  if (!tomlText) return null;
  const lines = tomlText.split(/\r?\n/);
  /** @type {null | '"""' | "'''"} */
  let mlState = null;
  let arrayDepth = 0;
  /** @type {string[]} */
  let currentTable = [];
  /** @type {Array<{ id: string, enabled: boolean | null, parentHeader: boolean }>} */
  const matches = [];
  /** @type {{ id: string, enabled: boolean | null, parentHeader: boolean } | null} */
  let activePlugin = null;

  for (const line of lines) {
    const wasTopLevel = mlState === null && arrayDepth === 0;
    const { code, nextState, nextArrayDepth } = scanTomlLine(line, mlState, arrayDepth);
    mlState = nextState;
    arrayDepth = nextArrayDepth;
    const trimmed = code.trim();
    if (!wasTopLevel || !trimmed) continue;

    if (trimmed.startsWith('[')) {
      const header = parseTableHeader(trimmed);
      if (!header) continue;
      currentTable = header.segments;
      activePlugin = null;
      if (currentTable[0] === 'plugins' && currentTable.length >= 2 && isAigoraPluginId(currentTable[1])) {
        if (header.isArray) throw conflict('Invalid array table for Aigora plugin in Codex config.toml.');
        const id = currentTable[1];
        const existing = matches.find(m => m.id === id);
        if (currentTable.length === 2) {
          if (existing) {
            if (existing.parentHeader) throw conflict(`Duplicate Aigora plugin entry (${safeLabel(id)}) in Codex config.toml.`);
            existing.parentHeader = true;
            activePlugin = existing;
          } else {
            activePlugin = { id, enabled: null, parentHeader: true };
            matches.push(activePlugin);
          }
        } else if (!existing) {
          matches.push({ id, enabled: null, parentHeader: false });
        }
      }
      continue;
    }

    const assigned = parseAssignment(trimmed);
    if (!assigned) continue;

    if (activePlugin) {
      if (assigned.key.length === 1 && assigned.key[0] === 'enabled') {
        if (activePlugin.enabled !== null) throw conflict('Duplicate enabled key in Codex Aigora plugin entry.');
        activePlugin.enabled = parseInlineEnabled(assigned.value);
      }
      continue;
    }

    const fullPath = [...currentTable, ...assigned.key];
    // Root-level inline `plugins = { ... }` table: fail closed if it mentions any Aigora plugin.
    if (fullPath.length === 1 && fullPath[0] === 'plugins') {
      if (/(?:^|[{,\s'"])aigora(?:@|[\s'"=])/i.test(assigned.value)) {
        throw conflict('Unsupported inline "plugins" table referencing Aigora in Codex config.toml.');
      }
      continue;
    }
    if (fullPath[0] === 'plugins' && fullPath.length >= 2 && isAigoraPluginId(fullPath[1])) {
      const id = fullPath[1];
      let entry = matches.find(m => m.id === id);
      if (!entry) {
        entry = { id, enabled: null, parentHeader: false };
        matches.push(entry);
      } else if (fullPath.length === 2) {
        throw conflict(`Duplicate Aigora plugin entry (${safeLabel(id)}) in Codex config.toml.`);
      }
      if (fullPath.length === 2) {
        entry.enabled = parseInlineEnabled(assigned.value);
      } else if (fullPath.length === 3 && fullPath[2] === 'enabled') {
        if (entry.enabled !== null) throw conflict('Duplicate enabled key in Codex Aigora plugin entry.');
        entry.enabled = parseInlineEnabled(assigned.value);
      }
    }
  }

  if (mlState !== null) {
    throw conflict('Malformed multiline string in Codex config.toml.');
  }
  if (!matches.length) return null;
  if (matches.length > 1) {
    throw conflict('Multiple Aigora plugin entries found in Codex config.toml.');
  }
  const [found] = matches;
  if (found.id !== 'aigora@aigora') {
    throw conflict(`Unrecognized Aigora plugin (${safeLabel(found.id)}) in Codex config.toml.`);
  }
  if (found.enabled !== true) {
    throw conflict('Codex plugin aigora@aigora is disabled or incomplete in config.toml.');
  }
  return { pluginId: 'aigora@aigora', name: 'aigora', enabled: true };
}

/**
 * Read `~/.codex/config.toml` locally (read-only, following symlinks for dotfile managers)
 * and validate any Aigora plugin declaration. Write paths continue using symlink-refusing `optionalText`.
 * @param {string} codexHome
 */
export async function readCodexAigoraPlugin(codexHome) {
  const path = join(codexHome, 'config.toml');
  let text = null;
  try {
    if (!(await stat(path)).isFile()) throw conflict('Expected Codex config.toml to be a regular file.');
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return parseCodexAigoraPlugin(text);
}

/**
 * Check whether `config.toml` explicitly defines a `[mcp_servers.<name>]` table.
 * Distinguishes plugin-provided discovery from user-owned TOML tables.
 * @param {string | null} tomlText
 * @param {string} serverName
 * @returns {boolean}
 */
export function hasCodexMcpServerTable(tomlText, serverName) {
  if (!tomlText) return false;
  const lines = tomlText.split(/\r?\n/);
  /** @type {null | '"""' | "'''"} */
  let mlState = null;
  let arrayDepth = 0;
  for (const line of lines) {
    const wasTopLevel = mlState === null && arrayDepth === 0;
    const { code, nextState, nextArrayDepth } = scanTomlLine(line, mlState, arrayDepth);
    mlState = nextState;
    arrayDepth = nextArrayDepth;
    const trimmed = code.trim();
    if (!wasTopLevel || !trimmed.startsWith('[')) continue;
    try {
      const header = parseTableHeader(trimmed);
      if (header && header.segments[0] === 'mcp_servers' && header.segments[1] === serverName) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Remove only clean standard `[mcp_servers.<name>]` tables for the given server names,
 * preserving unrelated tables, standalone comments above subsequent tables, and file line endings.
 * Fails closed on inline/dotted definitions, subtables, custom keys (e.g. `startup_timeout_sec`,
 * `required`, per-tool rules), or `tool_timeout_sec > 330`.
 * @param {string} tomlText
 * @param {string[]} namesToRemove
 * @returns {{ ok: boolean, text: string, removed: string[], eol: string, reason?: string }}
 */
export function stripCodexMcpServerTables(tomlText, namesToRemove) {
  const eol = tomlText.includes('\r\n') ? '\r\n' : '\n';
  const targets = new Set(namesToRemove);
  if (!targets.size) return { ok: true, text: tomlText, removed: [], eol };
  const rawLines = tomlText.split(/\r?\n/);
  /** @type {null | '"""' | "'''"} */
  let mlState = null;
  let arrayDepth = 0;
  /** @type {string[]} */
  let currentTable = [];
  let skipping = false;
  const removedSet = new Set();
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  let skippedTrailingTrivia = [];

  for (const line of rawLines) {
    const wasTopLevel = mlState === null && arrayDepth === 0;
    const { code, nextState, nextArrayDepth } = scanTomlLine(line, mlState, arrayDepth);
    mlState = nextState;
    arrayDepth = nextArrayDepth;
    const trimmed = code.trim();

    if (wasTopLevel && trimmed.startsWith('[')) {
      let header;
      try {
        header = parseTableHeader(trimmed);
      } catch {
        return { ok: false, text: '', removed: [], eol, reason: 'Codex config.toml contains a malformed table header.' };
      }
      if (header) {
        currentTable = header.segments;
        if (currentTable[0] === 'mcp_servers' && currentTable.length >= 2 && targets.has(currentTable[1])) {
          if (header.isArray) {
            return { ok: false, text: '', removed: [], eol, reason: `Codex config.toml uses array table syntax for "${safeLabel(currentTable[1])}".` };
          }
          if (currentTable.length > 2) {
            return {
              ok: false,
              text: '',
              removed: [],
              eol,
              reason: `Codex entry "${safeLabel(currentTable[1])}" has custom subtable settings; update it manually.`,
            };
          }
          skipping = true;
          skippedTrailingTrivia = [];
          removedSet.add(currentTable[1]);
          continue;
        }
        if (skipping) {
          // Preserve standalone comment/blank blocks introducing the next unrelated table.
          if (skippedTrailingTrivia.some(l => l.trim().startsWith('#'))) {
            kept.push(...skippedTrailingTrivia);
          } else if (kept.length && kept.at(-1) !== '' && skippedTrailingTrivia.length) {
            kept.push('');
          }
          skippedTrailingTrivia = [];
        }
        skipping = false;
        kept.push(line);
        continue;
      }
    }

    if (skipping) {
      if (wasTopLevel && !trimmed) {
        skippedTrailingTrivia.push(line);
        continue;
      }
      // Non-trivia line inside the skipped table means prior comments belonged to the skipped table.
      skippedTrailingTrivia = [];
      if (wasTopLevel && trimmed) {
        const assigned = parseAssignment(trimmed);
        if (assigned) {
          const topKey = assigned.key[0];
          if (assigned.key.length > 1 || !ALLOWED_CODEX_STRIP_KEYS.has(topKey)) {
            return {
              ok: false,
              text: '',
              removed: [],
              eol,
              reason: `Codex entry "${safeLabel(currentTable[1])}" includes custom setting "${safeLabel(assigned.key.join('.'))}"; update it manually.`,
            };
          }
          if (topKey === 'tool_timeout_sec') {
            const parsedNum = Number(assigned.value);
            if (Number.isFinite(parsedNum) && parsedNum > 330) {
              return {
                ok: false,
                text: '',
                removed: [],
                eol,
                reason: `Codex entry "${safeLabel(currentTable[1])}" has a custom tool_timeout_sec > 330; update it manually.`,
              };
            }
          }
        }
      }
      continue;
    }

    if (wasTopLevel && trimmed) {
      const assigned = parseAssignment(trimmed);
      if (assigned) {
        const fullPath = [...currentTable, ...assigned.key];
        if (fullPath[0] === 'mcp_servers' && fullPath.length >= 2 && targets.has(fullPath[1])) {
          return {
            ok: false,
            text: '',
            removed: [],
            eol,
            reason: `Codex config.toml defines "${safeLabel(fullPath[1])}" inline instead of a [mcp_servers.${safeLabel(fullPath[1])}] table.`,
          };
        }
        if (fullPath.length === 1 && fullPath[0] === 'mcp_servers') {
          for (const target of targets) {
            if (assigned.value.includes(target)) {
              return {
                ok: false,
                text: '',
                removed: [],
                eol,
                reason: `Codex config.toml defines "${safeLabel(target)}" inside an inline mcp_servers table.`,
              };
            }
          }
        }
      }
    }

    kept.push(line);
  }

  if (mlState !== null) {
    return { ok: false, text: '', removed: [], eol, reason: 'Codex config.toml has an unclosed multiline string.' };
  }
  for (const name of targets) {
    if (!removedSet.has(name)) {
      return {
        ok: false,
        text: '',
        removed: [],
        eol,
        reason: `Could not locate [mcp_servers.${safeLabel(name)}] table in Codex config.toml.`,
      };
    }
  }

  const trimmedOut = kept.join(eol).replace(/(?:\r?\n){3,}$/g, eol + eol);
  return { ok: true, text: trimmedOut, removed: [...removedSet], eol };
}
