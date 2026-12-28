import { dirname, join, resolve } from 'node:path';
import { applyEdits, modify, parse, visit } from 'jsonc-parser';
import { codeDir, conflict, installText, optionalText, safeLabel } from './onboardFiles.js';

function config(text, label = 'OpenCode configuration') {
  const keys = [];
  visit(text, {
    onObjectBegin() { keys.push(new Set()); },
    onObjectProperty(key) {
      const current = keys.at(-1);
      if (current.has(key) || key === '__proto__') throw conflict(`${label} contains duplicate or invalid key "${safeLabel(key)}".`);
      current.add(key);
    },
    onObjectEnd() { keys.pop(); },
  }, { allowTrailingComma:true });
  const errors = [];
  const data = parse(text, errors, { allowTrailingComma:true });
  if (errors.length || !record(data) || ('mcp' in data && !record(data.mcp))) {
    throw conflict(`${label} is invalid JSONC or has a non-object "mcp" field.`);
  }
  return data;
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// OpenCode 1 uses mcp.<name> and milliseconds. Version 2 uses mcp.servers.<name>
// and separate execution, catalog and startup timeouts. Never migrate between them.
function servers(data, v2) {
  const mcp = data.mcp ?? {};
  if (v2 && (Object.keys(mcp).some(k => !['servers','timeout'].includes(k))
    || ('servers' in mcp && !record(mcp.servers)))) {
    throw conflict('OpenCode v2 configuration mixes v1 and v2 "mcp" fields.');
  }
  if (!v2 && mcp.servers && !mcp.servers.type) {
    throw conflict('OpenCode v1 configuration contains a v2 "mcp.servers" block.');
  }
  const result = Object.create(null);
  for (const [name, server] of Object.entries(v2 ? mcp.servers ?? {} : mcp)) {
    if (!record(server)) throw conflict(`OpenCode MCP entry "${safeLabel(name)}" is not an object.`);
    const local = server.type === 'local' && Array.isArray(server.command);
    const timeout = v2 ? server.timeout?.execution ?? mcp.timeout?.execution : server.timeout;
    result[name] = {
      ...server,
      type:local ? 'stdio' : server.type === 'remote' ? 'http' : 'unknown',
      ...(local ? { command: server.command[0], args: server.command.slice(1), env:server.environment,
        tool_timeout_sec: Number.isSafeInteger(timeout) ? timeout / 1000 : null } : {}),
    };
  }
  return result;
}

export async function inspectOpenCode({ home, env, cwd, exec, relevant, floatingBridge, classifySetup }) {
  if (env.OPENCODE_CONFIG || env.OPENCODE_CONFIG_CONTENT || env.OPENCODE_CONFIG_DIR) {
    throw conflict('OpenCode config override environment variable (OPENCODE_CONFIG*) is set.');
  }
  const version = await exec('opencode', ['--version'], { env, cwd, timeout:5000, windowsHide:true });
  const major = /^([12])\.\d+\.\d+/.exec(version.stdout.trim())?.[1];
  if (!major) throw conflict('Unsupported OpenCode version (expected 1.x or 2.x).');
  const v2 = major === '2';
  const root = resolve(codeDir(env, home));
  const names = ['opencode.jsonc','opencode.json','config.json'];
  const files = [];
  for (const name of names) {
    const path = join(root, name);
    const before = await optionalText(path);
    if (before !== null) files.push({path, before, name});
  }
  if (files.length > 1) {
    throw conflict(`Multiple OpenCode config files exist (${files.map(f => f.name).join(', ')}). Keep only one.`);
  }
  const { path, before } = files[0] ?? { path:join(root, names[0]), before:null };
  const text = before ?? '{}';
  const data = config(text);
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    for (const name of names.slice(0,2)) {
      for (const file of [join(dir,name), join(dir,'.opencode',name)]) {
        if (file === path) continue;
        const project = await optionalText(file);
        if (project !== null && Object.entries(servers(config(project, `Project OpenCode ${name}`),v2)).some(([key,item]) => relevant(key,item))) {
          throw conflict(`Project-level OpenCode config (${name}) already defines an Aigora entry.`);
        }
      }
    }
    if (dir === dirname(dir)) break;
  }
  const entries = servers(data,v2);
  const formatEntry = value => (value.url ? { type:'remote', url:value.url } : {
    type:'local', command:[value.command, ...value.args], timeout:v2 ? { execution:330000 } : 330000,
  });
  return {
    entries,
    rawText: before,
    floating: Object.values(entries).some(floatingBridge),
    async add(name, value) {
      const keys = v2 ? ['mcp','servers',name] : ['mcp',name];
      const next = applyEdits(text, modify(text, keys, formatEntry(value), { formattingOptions:{insertSpaces:true, tabSize:2} }));
      classifySetup(servers(config(next),v2), env);
      await installText(path, before, next, env);
    },
    async apply(ops, expectedBefore = undefined) {
      if (expectedBefore !== undefined && before !== expectedBefore) {
        throw conflict('OpenCode configuration changed while waiting for confirmation.');
      }
      let next = text;
      for (const op of ops) {
        const keys = v2 ? ['mcp','servers',op.name] : ['mcp',op.name];
        const value = op.action === 'remove' ? undefined : formatEntry(op.value);
        next = applyEdits(next, modify(next, keys, value, { formattingOptions:{insertSpaces:true, tabSize:2} }));
      }
      classifySetup(servers(config(next),v2), env);
      await installText(path, before, next, env);
    },
  };
}
