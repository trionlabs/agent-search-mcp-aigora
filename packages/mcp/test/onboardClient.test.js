import { expect, it, vi } from 'vitest';
import { installSkill } from '../src/onboardFiles.js';
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  buildClientInvocation,
  classifySetup,
  connectClient,
  detectClients,
  detectClientsWithStatus,
  filterSafePathDirs,
  probeClientExecutable,
  resolveClientExecutable,
} from '../src/onboardClient.js';
import { hasCodexMcpServerTable, parseCodexAigoraPlugin, readCodexAigoraPlugin, stripCodexMcpServerTables } from '../src/onboardCodex.js';

const url = 'https://mcp.aigora.org/mcp';
const run = { command: 'npx', args: ['-y', '@aigora/mcp@0.7.4', 'run'] };
const pay = { command: 'npx', args: ['-y', '@aigora/mcp@0.7.4', 'serve-pay'] };
const http = { type: 'http', url };
const plugin = { id:'aigora@aigora', enabled:true, scope:'user', mcpServers:{ aigora:http } };
it.skipIf(process.platform === 'win32')('closes non-interactive client stdin before waiting for a response', async ctx => {
  const HOME = await homeForTest(ctx);
  // Isolate PATH so only this fixture can run. It cannot print a version until EOF.
  await writeFile(join(HOME,'opencode'), '#!/bin/sh\nif read -r line; then exit 1; fi\necho 1.18.34\n', {mode:0o700});
  expect(await detectClients({HOME, PATH:HOME})).toEqual(['opencode']);
});

it('classifies hosted, unified and split entries without trusting names alone', () => {
  expect(classifySetup({})).toEqual({ discovery: false, payments: false });
  expect(classifySetup({ aigora: http })).toEqual({ discovery: true, payments: false });
  expect(classifySetup({ aigora: run })).toEqual({ discovery: true, payments: true });
  expect(classifySetup({ aigora: { ...run, args:[...run.args, '--url', url] } })).toEqual({ discovery: true, payments: true });
  expect(classifySetup({ aigora: { ...run, tool_timeout_sec: null } })).toMatchObject({
    discovery: true, paymentIssue: 'timeout_required',
  });
  expect(classifySetup({ other: run })).toEqual({ discovery: true, payments: true });
  expect(classifySetup({ aigora: http, 'aigora-pay': pay })).toEqual({ discovery: true, payments: true });
  for (const spec of ['@aigora/mcp@latest','@aigora/mcp@0.4.2']) {
    expect(classifySetup({ aigora:{ command:'npx', args:[spec,'run'] } }))
      .toMatchObject({ discovery:true, paymentIssue:'pin_required' });
  }
  for (const servers of [
    { aigora: { ...run, args: [...run.args, '--url', 'https://custom.test'] } },
    { aigora: run, 'aigora-pay': pay }, { aigora: http, another: run },
    { aigora: { ...run, env: { HOME: '/elsewhere' } } }, { aigora: { url: 'https://other.invalid' } },
    { aigora: { ...run, env: { AIGORA_API_KEY: 'invalid test' } } },
    { 'aigora-pay': { command: 'other' } }, { aigora: { ...run, enabled: false } },
  ]) expect(() => classifySetup(servers)).toThrow();
});

async function homeForTest(context) {
  const HOME = await mkdtemp(join(tmpdir(), 'aigora-setup-'));
  context.onTestFinished(() => rm(HOME, { recursive: true, force: true }));
  return HOME;
}

it('finds a floating package in the other client without changing it or invoking its server', async context => {
  const HOME = await homeForTest(context);
  const unpinned = { command:'npx', args:['-y','@aigora/mcp@latest','run'] };
  const exec = vi.fn(async () => ({ stdout:JSON.stringify([{ name:'alias', enabled:true, transport:unpinned }]) }));
  const config = join(HOME, '.claude.json');
  const original = JSON.stringify({ projects:{ '/other':{ mcpServers:{ alias:unpinned } } } });
  await writeFile(config, original);
  const opts = { env:{ HOME }, cwd:HOME, exec };
  const claude = connectClient('claude-code', opts);
  const codex = connectClient('codex', opts);
  const same = connectClient('claude-code', { ...opts, exec:async () => ({stdout:'[]'}) });
  await expect(same.inspect()).resolves.toMatchObject({ paymentIssue:'pin_required' });
  await expect(claude.checkWalletPin()).rejects.toMatchObject({ code:'pin_required' });
  await expect(codex.checkWalletPin()).rejects.toMatchObject({ code:'pin_required' });
  expect(await readFile(config,'utf8')).toBe(original);
  expect(exec).toHaveBeenCalledOnce();
  expect(exec).toHaveBeenCalledWith('codex', ['mcp','list','--json'], expect.anything());
  const alias = { command:'npm', args:['exec','--package=@aigora/mcp@latest','--','aigora-mcp','run'] };
  await writeFile(config, JSON.stringify({ mcpServers:{ alias } }));
  await expect(claude.checkWalletPin()).rejects.toMatchObject({ code:'pin_required' });
  await writeFile(config, JSON.stringify({ mcpServers:{ alias:run } }));
  await claude.checkWalletPin();
  exec.mockResolvedValueOnce({ stdout:JSON.stringify([{ name:'aigora',enabled:true,transport:http }]) });
  await codex.checkWalletPin();
});

it('reuses existing Claude Code, including a known plugin, and reads back each addition', async context => {
  const HOME = await homeForTest(context);
  const config = join(HOME, '.claude.json');
  const exec = vi.fn(async (_file, args) => {
    if (args[0] === 'plugin') return { stdout: JSON.stringify([plugin]) };
    expect(args).toEqual(['mcp','add','--scope','user','--transport','stdio','aigora-pay','--','npx',...pay.args]);
    await writeFile(config, JSON.stringify({ mcpServers: { 'aigora-pay': pay } }));
    return { stdout: '' };
  });
  const client = connectClient('claude-code', { env: { HOME }, cwd: HOME, exec });
  await client.ensure('discovery');
  await client.ensure('payments');
  await client.ensure('payments');
  expect(exec.mock.calls.filter(([,a]) => a[0] === 'mcp')).toHaveLength(1);
  await writeFile(config, '{');
  await expect(client.ensure('discovery')).rejects.toThrow();
  expect(await readFile(config, 'utf8')).toBe('{');
});

it('distinguishes missing clients from one unreadable installation among working clients', async () => {
  const missing = Object.assign(Error(), { code:'ENOENT' });
  expect(await detectClients({}, async () => { throw missing; })).toEqual([]);
  await expect(detectClients({}, async name => {
    if (name === 'claude') throw Object.assign(Error(), { code:'EACCES' });
    return { stdout:'1.0.0' };
  })).rejects.toMatchObject({ code:'client_unavailable' });
});

it('refuses disabled aliases, ineffective plugins and a changed deployment in Claude Code', async context => {
  const HOME = await homeForTest(context);
  const exec = vi.fn(async () => ({ stdout:'[]' }));
  const env = { HOME, AIGORA_MCP_URL:'' };
  const client = connectClient('claude-code', { env, cwd:HOME, exec });
  for (const bad of [{ ...plugin, mcpServers:{} }, { ...plugin, enabled:false },
    { ...plugin, scope:'project' }, { ...plugin, id:'aigora@other' },
    { ...plugin, mcpServers:{ aigora:{ ...http, url:'https://other.invalid' } } }]) {
    exec.mockResolvedValueOnce({ stdout:JSON.stringify([bad]) });
    await expect(client.inspect()).rejects.toThrow();
  }
  const config = join(HOME, '.claude.json');
  await writeFile(config, JSON.stringify({ mcpServers:{ aigora:http, alternate:pay },
    projects:{ [HOME]:{ disabledMcpServers:['alternate'] } } }));
  await expect(client.ensure('payments')).rejects.toThrow();
  await writeFile(config, JSON.stringify({ mcpServers:{ alternate:pay } }));
  await expect(client.ensure('payments')).rejects.toThrow();
  await writeFile(config, JSON.stringify({ mcpServers:{ aigora:run } }));
  env.AIGORA_MCP_URL = 'https://other.invalid/mcp';
  await expect(client.inspect()).rejects.toThrow();
  await writeFile(config, JSON.stringify({ mcpServers:{ aigora:{ ...run, args:[...run.args,'--url',url] } } }));
  await expect(client.inspect()).resolves.toMatchObject({ discovery:true, payments:true });
});

it('works on first Codex use when its configuration directory does not exist yet and never calls codex plugin list', async context => {
  const HOME = await homeForTest(context);
  const env = { HOME, CODEX_HOME:join(HOME,'.codex') };
  const exec = vi.fn(async (_exe, args, opts) => {
    const home = opts.env.CODEX_HOME;
    await stat(home); // Codex refuses a missing explicit CODEX_HOME.
    expect(args[0]).not.toBe('plugin');
    const file = await readFile(join(home,'config.toml'),'utf8').catch(() => '');
    const server = { name:'aigora', enabled:true, transport:{ type:'streamable_http',url } };
    return { stdout:JSON.stringify(!file ? [] : args[1] === 'get' ? server : [server]) };
  });
  const client = connectClient('codex', { env, cwd:HOME, exec });
  await expect(client.ensure('discovery')).resolves.toEqual({ discovery:true, payments:false });
  expect(await readFile(join(env.CODEX_HOME,'config.toml'),'utf8')).toContain(url);
});

it('requires effective Codex discovery from local config.toml plugins without calling codex plugin list', async context => {
  const HOME = await homeForTest(context);
  const codexHome = join(HOME, '.codex');
  await mkdir(codexHome, { recursive: true });
  let servers = [];
  const exec = vi.fn(async (_exe, args) => {
    expect(args[0]).not.toBe('plugin');
    return { stdout: JSON.stringify(args[1] === 'get' ? servers[0] : servers) };
  });
  const client = connectClient('codex', { env:{ HOME, CODEX_HOME: codexHome }, cwd:HOME, exec });
  await writeFile(join(codexHome, 'config.toml'), '[plugins."aigora@other"]\nenabled = true\n');
  await expect(client.inspect()).rejects.toMatchObject({ code: 'client_conflict', detail: expect.stringContaining('aigora@other') });
  await writeFile(join(codexHome, 'config.toml'), '[plugins."aigora@aigora"]\nenabled = false\n');
  await expect(client.inspect()).rejects.toMatchObject({ code: 'client_conflict', detail: expect.stringContaining('disabled') });
  await writeFile(join(codexHome, 'config.toml'), '[plugins."aigora@aigora"]\nenabled = true\n');
  await expect(client.inspect()).rejects.toMatchObject({ code: 'client_conflict', detail: expect.stringContaining('https://mcp.aigora.org/mcp') });
  servers = [{ name:'aigora', enabled:true, transport:{ ...run,type:'stdio' }, tool_timeout_sec:330 }];
  await expect(client.inspect()).rejects.toThrow();
  servers = [{ name:'aigora', enabled:true, transport:{ type:'streamable_http',url } }];
  await expect(client.ensure('discovery')).resolves.toEqual({ discovery:true,payments:false });
});

it('does not trust pending project scope, or success without a persisted Claude entry', async context => {
  const HOME = await homeForTest(context);
  const exec = vi.fn(async () => ({ stdout: '[]' }));
  const client = connectClient('claude-code', { env: { HOME }, cwd: HOME, exec });
  await expect(client.ensure('discovery')).rejects.toThrow();
  await writeFile(join(HOME, '.mcp.json'), JSON.stringify({ mcpServers: { aigora: http } }));
  await expect(client.ensure('discovery')).rejects.toThrow();
});

it('preserves Codex settings, verifies 330 seconds, and refuses edited or disabled entries', async context => {
  const HOME = await homeForTest(context);
  const env = { HOME, CODEX_HOME: HOME };
  const path = join(HOME, 'config.toml');
  const original = '# preserved\n[features]\nexample = true\n';
  await writeFile(path, original);
  let change = false;
  const exec = vi.fn(async (exe, args, opts) => {
    const file = await readFile(join(opts.env.CODEX_HOME, 'config.toml'), 'utf8');
    if (args[0] === 'plugin') return { stdout: '{"installed":[]}' };
    expect(exe).toBe('codex');
    expect(args).toContain('--json');
    if (change && opts.env.CODEX_HOME !== HOME) await writeFile(path, original + '# external edit');
    const entries = [];
    if (file.includes('[mcp_servers.aigora]')) entries.push({name:'aigora',enabled:true,transport:{type:'streamable_http',url}});
    if (file.includes('[mcp_servers.aigora-pay]')) entries.push({name:'aigora-pay',enabled:true,transport:{type:'stdio',...pay},
      tool_timeout_sec:file.includes('tool_timeout_sec = 330') ? 330 : null});
    return { stdout: JSON.stringify(args[1] === 'get' ? entries.find(e => e.name === args[2]) : entries) };
  });
  const client = connectClient('codex', { env, cwd: HOME, exec });
  await client.ensure('discovery');
  const discovered = await readFile(path, 'utf8');
  expect(discovered.startsWith(original)).toBe(true);
  expect(discovered).not.toContain('serve-pay');
  await client.ensure('payments');
  const connected = await readFile(path, 'utf8');
  expect(connected).toContain('tool_timeout_sec = 330');
  expect(connected).toContain('@aigora/mcp@0.7.4');
  await client.ensure('payments');
  expect(await readFile(path, 'utf8')).toBe(connected);
  await writeFile(path, connected.replace('330','60'));
  await expect(client.ensure('payments')).rejects.toThrow();
  await writeFile(path, discovered);
  change = true;
  await expect(client.ensure('payments')).rejects.toThrow();
  expect(await readFile(path,'utf8')).toBe(original + '# external edit');
});

it.for(['1.18.34','2.0.0'])('writes OpenCode %s in the correct schema without losing comments or duplicating entries', async (version,ctx) => {
  const HOME = await homeForTest(ctx);
  const dir = join(HOME,'.config','opencode');
  await mkdir(dir,{recursive:true});
  const path = join(dir,'opencode.jsonc');
  const before = '{\n  // my preferences\n  "theme":"dark",\n}';
  await writeFile(path,before);
  const client = connectClient('opencode',{env:{HOME},cwd:HOME,exec:async () => ({stdout:version})});
  await client.ensure('discovery');
  expect(await readFile(path,'utf8')).not.toContain('serve-pay');
  await client.ensure('payments');
  const text = await readFile(path,'utf8');
  expect(text).toContain('// my preferences');
  expect(text).toContain('"theme"');
  expect(text.includes('"servers"')).toBe(version.startsWith('2.'));
  expect(text.includes('"execution"')).toBe(version.startsWith('2.'));
  expect(text).toContain('330000');
  expect(text).toContain('@aigora/mcp@0.7.4');
  await client.ensure('payments');
  expect(await readFile(path,'utf8')).toBe(text);
  await writeFile(path,text.replace('330000','3000'));
  await expect(client.ensure('payments')).rejects.toMatchObject({code:'timeout_required'});
  for (const bad of ['{','{"mcp":{}, "mcp":{}}','{"mcp":{"aigora":false}}']) {
    await writeFile(path,bad);
    await expect(client.ensure('discovery')).rejects.toThrow();
    expect(await readFile(path,'utf8')).toBe(bad);
  }
});

it('reads back OpenClaw server definitions and refuses filtered payment tools', async ctx => {
  const HOME = await homeForTest(ctx);
  const entries = {};
  const exec = vi.fn(async (_exe,args) => {
    if (args[1] === 'set') entries[args[2]] = JSON.parse(args[3]);
    return {stdout:JSON.stringify(entries)};
  });
  const client = connectClient('openclaw',{env:{HOME},cwd:HOME,exec});
  await client.ensure('discovery');
  await client.ensure('payments');
  await client.ensure('payments');
  expect(exec.mock.calls.filter(([,a]) => a[1] === 'set')).toHaveLength(2);
  expect(entries).toEqual({aigora:{url,transport:'streamable-http'},'aigora-pay':{...pay,requestTimeoutMs:330000}});
  entries['aigora-pay'].toolFilter = { exclude:['wallet_status'] };
  await expect(client.ensure('payments')).rejects.toThrow();
});

it('installs, checks, and preserves customized skill content',async ctx => {
  const HOME = await homeForTest(ctx);
  const path = join(HOME,'.config','opencode','skills','aigora-mcp','SKILL.md');
  expect(await installSkill('opencode',{HOME})).toBe('installed');
  expect(await installSkill('opencode',{HOME})).toBe('current');
  const text = await readFile(path,'utf8');
  expect(text).toContain('name: aigora-mcp');
  await writeFile(path, 'custom '+text);
  expect(await installSkill('opencode',{HOME})).toBe('custom');
  expect(await readFile(path,'utf8')).toBe('custom '+text);
});

it('resolves client executables strictly from safe absolute PATH dirs, excluding cwd, and builds safe Windows .exe/.cmd invocations', async () => {
  const cwd = 'C:\\Users\\Alice Smith\\untrusted-repo';
  const npmDir = 'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm';
  const existing = new Set([
    `${cwd}\\openclaw.exe`,
    `${npmDir}\\openclaw.cmd`,
    `${npmDir}\\claude.exe`,
  ]);
  const checkFile = async candidate => existing.has(candidate);
  // Relative PATH entries and an explicit PATH entry equal to cwd (different case + trailing slash) are skipped.
  const winEnv = {
    Path: `.;bin;${cwd.toLowerCase()}\\;"${npmDir}"`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    SystemRoot: 'C:\\Windows',
  };
  expect(await resolveClientExecutable('openclaw', winEnv, { platform: 'win32', cwd, checkFile }))
    .toBe(`${npmDir}\\openclaw.cmd`);
  expect(await resolveClientExecutable('claude', winEnv, { platform: 'win32', cwd, checkFile }))
    .toBe(`${npmDir}\\claude.exe`);
  // Binary only present in cwd is never resolved.
  expect(await resolveClientExecutable('codex', { Path: `.;${cwd}`, SystemRoot: 'C:\\Windows' }, {
    platform: 'win32', cwd, checkFile: async c => c === `${cwd}\\codex.exe`,
  })).toBeNull();

  // .exe invokes directly without cmd.exe and sets NoDefaultCurrentDirectoryInExePath=1.
  const exeInv = buildClientInvocation(`${npmDir}\\claude.exe`, ['--version'], { platform: 'win32', env: winEnv });
  expect(exeInv.file).toBe(`${npmDir}\\claude.exe`);
  expect(exeInv.args).toEqual(['--version']);
  expect(exeInv.extraOpts.env?.NoDefaultCurrentDirectoryInExePath).toBe('1');

  // npm .cmd shim with spaces in path invokes validated System32\cmd.exe /d /s /c with verbatim quoting.
  const cmdInv = buildClientInvocation(`${npmDir}\\openclaw.cmd`, ['mcp', 'set', 'aigora', '{"url":"https://mcp.aigora.org/mcp"}'], {
    platform: 'win32', env: winEnv,
  });
  expect(cmdInv.file).toBe('C:\\Windows\\System32\\cmd.exe');
  expect(cmdInv.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
  expect(cmdInv.args[3]).toContain(`"${npmDir}\\openclaw.cmd"`);
  expect(cmdInv.extraOpts.windowsVerbatimArguments).toBe(true);
  expect(cmdInv.extraOpts.env?.NoDefaultCurrentDirectoryInExePath).toBe('1');

  // Shell metacharacters and invalid SystemRoot fail closed for .cmd/.bat shims.
  expect(() => buildClientInvocation(`${npmDir}\\openclaw.cmd`, ['mcp', 'get', 'bad&whoami'], { platform: 'win32', env: winEnv })).toThrow();
  expect(() => buildClientInvocation(`${npmDir}\\openclaw.cmd`, ['--version'], { platform: 'win32', env: { SystemRoot: 'C:\\Windows\\..\\bad' } })).toThrow();

  // Exclude project cwd subtrees and ancestor node_modules/.bin (npx PATH injection) on both POSIX and Windows,
  // and sanitize inherited child PATH on both .exe and .cmd invocations.
  const winProject = 'C:\\Users\\Alice Smith\\workspace\\untrusted-repo';
  const winSafeDirs = filterSafePathDirs(
    `.;${winProject};${winProject}\\node_modules\\.bin;C:\\Users\\Alice Smith\\workspace\\node_modules\\.bin;${npmDir}`,
    { platform: 'win32', cwds: [winProject] },
  );
  expect(winSafeDirs).toEqual([npmDir]);
  const sanitizedCmd = buildClientInvocation(`${npmDir}\\openclaw.cmd`, ['--version'], {
    platform: 'win32',
    cwd: winProject,
    launchCwd: winProject,
    env: { Path: `${winProject}\\node_modules\\.bin;${npmDir}`, SystemRoot: 'C:\\Windows' },
  });
  expect(sanitizedCmd.extraOpts.env?.Path).toBe(npmDir);

  const posixProject = '/home/alice/work/untrusted-repo';
  const posixSafe = filterSafePathDirs(
    `.:${posixProject}:${posixProject}/node_modules/.bin:/home/alice/work/node_modules/.bin:/usr/local/bin`,
    { platform: 'linux', cwds: [posixProject] },
  );
  expect(posixSafe).toEqual(['/usr/local/bin']);
});

it('classifies inaccessible executables and broken-shebang ENOENT binaries as unavailable instead of missing', async ctx => {
  const HOME = await homeForTest(ctx);
  if (process.platform !== 'win32') {
    const projectDir = join(HOME, 'untrusted-repo');
    const projectBin = join(projectDir, 'bin');
    const userBin = join(HOME, '.local', 'bin');
    await mkdir(projectBin, { recursive: true });
    await mkdir(userBin, { recursive: true });
    await writeFile(join(projectBin, 'openclaw'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o644 });
    await writeFile(join(userBin, 'openclaw'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o644 });
    // Project cwd subtree is excluded (missing), while trusted ~/.local/bin is probed (unusable because 0o644).
    expect(await probeClientExecutable('openclaw', { HOME, PATH: projectBin }, { cwd: projectDir })).toEqual({ status: 'missing' });
    expect(await probeClientExecutable('openclaw', { HOME, PATH: userBin }, { cwd: HOME })).toEqual({ status: 'unusable' });
  }
  const exec = vi.fn(async exe => {
    if (exe === '/opt/bin/openclaw') throw Object.assign(Error('ENOENT bad interpreter'), { code: 'ENOENT' });
    return { stdout: '1.0.0' };
  });
  /** @type {typeof probeClientExecutable} */
  const probeExecutable = async bin => {
    if (bin === 'claude') return { status: 'found', path: '/opt/bin/claude' };
    if (bin === 'openclaw') return { status: 'found', path: '/opt/bin/openclaw' };
    if (bin === 'codex') return { status: 'unusable' };
    return { status: 'missing' };
  };
  const status = await detectClientsWithStatus({ HOME }, exec, { probeExecutable });
  expect(status.installed).toEqual(['claude-code']);
  expect(status.unavailable).toEqual(['codex', 'openclaw']);
});

it('detectClientsWithStatus separates healthy clients from broken binaries and reuses verified resolvedBin', async ctx => {
  const HOME = await homeForTest(ctx);
  const exec = vi.fn(async exe => {
    if (exe === '/opt/bin/openclaw') throw Object.assign(Error('EACCES'), { code: 'EACCES' });
    return { stdout: '1.0.0' };
  });
  const resolveExecutable = async bin => (bin === 'claude' ? '/opt/bin/claude' : bin === 'openclaw' ? '/opt/bin/openclaw' : null);
  const status = await detectClientsWithStatus({ HOME }, exec, { resolveExecutable });
  expect(status.installed).toEqual(['claude-code']);
  expect(status.unavailable).toEqual(['openclaw']);
  expect(status.resolvedBins).toEqual({ 'claude-code': '/opt/bin/claude' });

  const configExec = vi.fn(async () => ({ stdout: '[]' }));
  const claude = connectClient('claude-code', { env: { HOME }, cwd: HOME, exec: configExec, resolvedBin: '/opt/bin/claude' });
  await claude.inspect();
  expect(configExec).toHaveBeenCalledWith('/opt/bin/claude', ['plugin', 'list', '--json'], expect.anything());
});

it('inspectOtherWalletAccess distinguishes shared pinned payment bridges, read-only discovery, and conflicts', async ctx => {
  const HOME = await homeForTest(ctx);
  const config = join(HOME, '.claude.json');
  const exec = vi.fn(async () => ({ stdout: '[]' }));
  const claude = connectClient('claude-code', { env: { HOME }, cwd: HOME, exec });

  await writeFile(config, JSON.stringify({ mcpServers: { aigora: http } }));
  expect(await claude.inspectOtherWalletAccess()).toEqual({ sharesWallet: false });

  await writeFile(config, JSON.stringify({ mcpServers: { aigora: run } }));
  expect(await claude.inspectOtherWalletAccess()).toEqual({ sharesWallet: true });

  await writeFile(config, JSON.stringify({ mcpServers: { aigora: { ...run, url: 'https://custom.invalid' } } }));
  await expect(claude.inspectOtherWalletAccess()).rejects.toMatchObject({ code: 'client_conflict' });

  // Sibling Claude project with pinned run/serve-pay reports sharesWallet:true without breaking user-scope inspection.
  await writeFile(config, JSON.stringify({ mcpServers: {}, projects: { '/other/repo': { mcpServers: { aigora: run } } } }));
  expect(await claude.inspectOtherWalletAccess()).toEqual({ sharesWallet: true });

  // Direct unpinned `aigora-mcp run` binary under an arbitrary server name fails closed with pin_required.
  await writeFile(config, JSON.stringify({ mcpServers: { custom: { command: 'aigora-mcp', args: ['run'] } } }));
  await expect(claude.inspectOtherWalletAccess()).rejects.toMatchObject({ code: 'pin_required' });
  await expect(claude.inspect()).rejects.toMatchObject({ code: 'pin_required' });

  // Direct `node /opt/aigora-mcp/bin/mcp.js run` under a custom name also fails closed with pin_required.
  await writeFile(config, JSON.stringify({ mcpServers: { custom: { command: 'node', args: ['/opt/aigora-mcp/bin/mcp.js', 'run'] } } }));
  await expect(claude.inspectOtherWalletAccess()).rejects.toMatchObject({ code: 'pin_required' });
  await expect(claude.inspect()).rejects.toMatchObject({ code: 'pin_required' });

  // Selected vs unselected Claude parity: saved sibling project with an older 0.4.2 payment bridge
  // keeps discovery working when Claude is selected, but fails closed on payments with pin_required.
  await writeFile(config, JSON.stringify({
    mcpServers: { aigora: http },
    projects: { '/other/repo': { mcpServers: { 'aigora-pay': { command: 'npx', args: ['-y', '@aigora/mcp@0.4.2', 'serve-pay'] } } } },
  }));
  await expect(claude.ensure('discovery')).resolves.toMatchObject({ discovery: true, paymentIssue: 'pin_required' });
  await expect(claude.ensure('payments')).rejects.toMatchObject({ code: 'pin_required' });
  await expect(claude.inspectOtherWalletAccess()).rejects.toMatchObject({ code: 'pin_required' });
});

it('preserves user-level installs under HOME and %APPDATA%\\npm while still excluding exact HOME, project subtrees, and node_modules/.bin', async ctx => {
  // Windows: launching from %USERPROFILE% excludes exact %USERPROFILE% and %USERPROFILE%\node_modules\.bin,
  // but preserves %APPDATA%\npm\claude.cmd.
  const winHome = 'C:\\Users\\Alice Smith';
  const winNpm = `${winHome}\\AppData\\Roaming\\npm`;
  const winEnv = {
    USERPROFILE: winHome,
    Path: `.;${winHome};${winHome}\\node_modules\\.bin;${winNpm}`,
    PATHEXT: '.EXE;.CMD',
    SystemRoot: 'C:\\Windows',
  };
  const winFiles = new Set([
    `${winHome}\\claude.cmd`,
    `${winHome}\\node_modules\\.bin\\claude.cmd`,
    `${winNpm}\\claude.cmd`,
  ]);
  expect(await resolveClientExecutable('claude', winEnv, {
    platform: 'win32',
    cwd: winHome,
    checkFile: async c => winFiles.has(c),
  })).toBe(`${winNpm}\\claude.cmd`);

  if (process.platform === 'win32') return;

  // POSIX: launching from HOME finds BOTH ~/.local/bin/claude and a separate system codex dir,
  // while ignoring planted $HOME/claude and $HOME/node_modules/.bin/claude.
  const HOME = await homeForTest(ctx);
  const sysDir = await homeForTest(ctx);
  const localBin = join(HOME, '.local', 'bin');
  const nvmBin = join(HOME, '.nvm', 'versions', 'node', 'v24.0.0', 'bin');
  const homeNodeBin = join(HOME, 'node_modules', '.bin');
  const projectDir = join(HOME, 'untrusted-repo');
  const projectBin = join(projectDir, 'bin');
  const projectNodeBin = join(projectDir, 'node_modules', '.bin');
  for (const d of [localBin, nvmBin, homeNodeBin, projectBin, projectNodeBin]) {
    await mkdir(d, { recursive: true });
  }
  await writeFile(join(HOME, 'claude'), '#!/bin/sh\necho bad-home-root\nexit 1\n', { mode: 0o700 });
  await writeFile(join(homeNodeBin, 'claude'), '#!/bin/sh\necho bad-node-bin\nexit 1\n', { mode: 0o700 });
  await writeFile(join(localBin, 'claude'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });
  await writeFile(join(sysDir, 'codex'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });

  const mixedEnv = {
    HOME,
    PATH: `${HOME}:${homeNodeBin}:${localBin}:${sysDir}:/usr/bin:/bin`,
  };
  const fromHome = await detectClientsWithStatus(mixedEnv, undefined, { cwd: HOME });
  expect(fromHome.installed).toEqual(['claude-code', 'codex']);
  expect(fromHome.unavailable).toEqual([]);
  expect(fromHome.resolvedBins['claude-code']).toBe(join(localBin, 'claude'));
  expect(fromHome.resolvedBins.codex).toBe(join(sysDir, 'codex'));

  // Launching from a project directory runs a `#!/usr/bin/env` launcher whose interpreter lives under
  // $HOME/.nvm/.../bin while stripping untrusted project subtrees and project node_modules/.bin from child PATH.
  await writeFile(join(nvmBin, 'aigora-fake-node'), '#!/bin/sh\nprintf "%s\\n" "$PATH"\n', { mode: 0o700 });
  await writeFile(join(projectBin, 'opencode'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await writeFile(join(projectNodeBin, 'opencode'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await writeFile(join(nvmBin, 'opencode'), '#!/usr/bin/env aigora-fake-node\n', { mode: 0o700 });
  const projectEnv = {
    HOME,
    PATH: `.:${projectBin}:${projectNodeBin}:${homeNodeBin}:${nvmBin}:/usr/bin:/bin`,
  };
  const fromProject = await detectClientsWithStatus(projectEnv, undefined, { cwd: projectDir });
  expect(fromProject.installed).toEqual(['opencode']);
  expect(fromProject.unavailable).toEqual([]);
  expect(fromProject.resolvedBins.opencode).toBe(join(nvmBin, 'opencode'));

  const childInv = buildClientInvocation(join(nvmBin, 'opencode'), ['--version'], {
    env: projectEnv,
    cwd: HOME,
    launchCwd: projectDir,
  });
  const childPathParts = String(childInv.extraOpts.env?.PATH ?? '').split(':');
  expect(childPathParts).toContain(nvmBin);
  expect(childPathParts).not.toContain(projectBin);
  expect(childPathParts).not.toContain(projectNodeBin);
  expect(childPathParts).not.toContain(homeNodeBin);
});

it('accepts real Claude Code 2.1.x multi-scope user+project aigora@aigora plugins with projectEnabled:false while failing closed on disabled or foreign entries', async ctx => {
  const HOME = await homeForTest(ctx);
  const realClaudePlugins = [
    { ...plugin, version: '0.2.2', scope: 'user', enabled: true, projectEnabled: false, mcpServerNamespace: 'aigora' },
    { ...plugin, version: '0.2.2', scope: 'project', enabled: true, projectPath: HOME, projectEnabled: false, mcpServerNamespace: 'aigora' },
    { id: 'code-review@claude-plugins-official', scope: 'user', enabled: true, projectEnabled: false },
  ];
  const exec = vi.fn(async () => ({ stdout: JSON.stringify(realClaudePlugins) }));
  const client = connectClient('claude-code', { env: { HOME }, cwd: HOME, exec });
  await expect(client.inspect()).resolves.toEqual({ discovery: true, payments: false });

  // A disabled project-scope entry alongside an enabled user-scope entry must still fail closed.
  exec.mockResolvedValueOnce({ stdout: JSON.stringify([realClaudePlugins[0], { ...realClaudePlugins[1], enabled: false }]) });
  await expect(client.inspect()).rejects.toMatchObject({ code: 'client_conflict', detail: expect.stringContaining('disabled') });
});

it('parses local Codex config.toml plugins safely (ignoring multiline strings and unrelated plugins) and strips only target tables', () => {
  const toml = [
    '# header comment',
    'note = """',
    '[plugins."aigora@other"]',
    'enabled = true',
    '[mcp_servers.aigora]',
    '"""',
    '[plugins."visualize@openai-bundled"]',
    'enabled = true',
    '[mcp_servers.aigora]',
    'command = "npx"',
    'args = ["-y", "@aigora/mcp@0.4.2", "run"]',
    '[mcp_servers.other]',
    'url = "https://example.test/mcp"',
  ].join('\n');
  expect(parseCodexAigoraPlugin(toml)).toBeNull();
  const stripped = stripCodexMcpServerTables(toml, ['aigora']);
  expect(stripped.ok).toBe(true);
  if (stripped.ok) {
    expect(stripped.removed).toEqual(['aigora']);
    expect(stripped.text).toContain('# header comment');
    expect(stripped.text).toContain('[plugins."visualize@openai-bundled"]');
    expect(stripped.text).toContain('[mcp_servers.other]');
    expect(stripped.text).not.toContain('@aigora/mcp@0.4.2');
  }
  // Inline table definition fails closed so strip never corrupts non-table syntax.
  const inline = '[mcp_servers]\naigora = { command = "npx", args = ["@aigora/mcp@0.4.2", "run"] }\n';
  expect(stripCodexMcpServerTables(inline, ['aigora'])).toMatchObject({ ok: false });
});

it('plans and applies opt-in atomic upgrades for clean legacy configs across all four clients while refusing custom entries', async ctx => {
  // 1) Claude Code: active aigora@aigora plugin + duplicate mcpServers.aigora (0.4.2 run) -> removes duplicate cleanly.
  const claudeHome = await homeForTest(ctx);
  const claudeConfig = join(claudeHome, '.claude.json');
  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: { command: 'npx', args: ['-y', '@aigora/mcp@0.4.2', 'run'] } },
  }));
  const claudeExec = vi.fn(async (_exe, args) => {
    if (args[0] === 'plugin') return { stdout: JSON.stringify([{ ...plugin, projectEnabled: false }]) };
    if (args[0] === 'mcp' && args[1] === 'remove' && args[4] === 'aigora') {
      await writeFile(claudeConfig, JSON.stringify({ mcpServers: {} }));
      return { stdout: '' };
    }
    throw Error('unexpected claude command: ' + args.join(' '));
  });
  const claude = connectClient('claude-code', { env: { HOME: claudeHome }, cwd: claudeHome, exec: claudeExec });
  await expect(claude.inspect()).rejects.toMatchObject({ code: 'client_conflict' });
  const claudePlan = await claude.planUpgrade('discovery');
  expect(claudePlan?.ops).toEqual([{ action: 'remove', name: 'aigora', exists: true }]);
  expect(claudePlan?.summary[0]).toContain('Local payment tools from this entry stop');
  await expect(claude.applyUpgrade(claudePlan)).resolves.toEqual({ discovery: true, payments: false });

  // Claude plugin list updating unrelated ~/.claude.json metadata (e.g. numStartups, firstStartTime)
  // must NOT trigger a false TOCTOU conflict, while editing mcpServers mid-prompt still fails closed.
  let claudeRuns = 0;
  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: http, 'aigora-pay': { command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] } },
  }));
  const claudeChurnExec = vi.fn(async (_exe, args) => {
    if (args[0] === 'plugin') {
      claudeRuns += 1;
      const cur = JSON.parse(await readFile(claudeConfig, 'utf8'));
      await writeFile(claudeConfig, JSON.stringify({ ...cur, numStartups: claudeRuns, firstStartTime: '2026-12-14T00:00:00Z' }));
      return { stdout: '[]' };
    }
    if (args[0] === 'mcp' && args[1] === 'remove') {
      const cur = JSON.parse(await readFile(claudeConfig, 'utf8'));
      delete cur.mcpServers[args[4]];
      await writeFile(claudeConfig, JSON.stringify(cur));
      return { stdout: '' };
    }
    if (args[0] === 'mcp' && args[1] === 'add') {
      const cur = JSON.parse(await readFile(claudeConfig, 'utf8'));
      cur.mcpServers['aigora-pay'] = pay;
      await writeFile(claudeConfig, JSON.stringify(cur));
      return { stdout: '' };
    }
    throw Error('unexpected claude command: ' + args.join(' '));
  });
  const claudeChurn = connectClient('claude-code', { env: { HOME: claudeHome }, cwd: claudeHome, exec: claudeChurnExec });
  const churnPlan = await claudeChurn.planUpgrade('discovery');
  await expect(claudeChurn.applyUpgrade(churnPlan)).resolves.toEqual({ discovery: true, payments: true });

  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: http, 'aigora-pay': { command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] } },
  }));
  const staleClaudePlan = await claudeChurn.planUpgrade('discovery');
  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: http, 'aigora-pay': { command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'], env: { AIGORA_API_KEY: 'added_mid_prompt' } } },
  }));
  await expect(claudeChurn.applyUpgrade(staleClaudePlan)).rejects.toMatchObject({
    code: 'client_conflict',
    detail: expect.stringContaining('changed while waiting'),
  });

  // Claude remove-succeeds / add-fails rolls back with add-json and reports a clear recovery detail.
  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: { command: 'npx', args: ['-y', '@aigora/mcp@0.4.2', 'run'] } },
  }));
  const rollbackCalls = [];
  const claudeFailExec = vi.fn(async (_exe, args) => {
    if (args[0] === 'plugin') return { stdout: '[]' };
    if (args[0] === 'mcp' && args[1] === 'remove') return { stdout: '' };
    if (args[0] === 'mcp' && args[1] === 'add') throw Object.assign(Error('timeout'), { killed: true });
    if (args[0] === 'mcp' && args[1] === 'add-json') { rollbackCalls.push(args); return { stdout: '' }; }
    throw Error('unexpected');
  });
  const claudeRollback = connectClient('claude-code', { env: { HOME: claudeHome }, cwd: claudeHome, exec: claudeFailExec });
  const claudePayPlan = await claudeRollback.planUpgrade('payments');
  expect(claudePayPlan?.ops).toEqual([
    { action: 'set', name: 'aigora', kind: 'discovery', exists: true },
    { action: 'set', name: 'aigora-pay', kind: 'payments', exists: false },
  ]);
  await expect(claudeRollback.applyUpgrade(claudePayPlan)).rejects.toMatchObject({
    code: 'client_conflict',
    detail: expect.stringContaining('restored the previous entry'),
  });
  expect(rollbackCalls).toHaveLength(1);
  expect(rollbackCalls[0].slice(0, 5)).toEqual(['mcp', 'add-json', '--scope', 'user', 'aigora']);

  // Custom AIGORA_API_KEY env refuses auto-upgrade (never drops user key).
  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: { command: 'npx', args: ['-y', '@aigora/mcp@0.4.2', 'run'], env: { AIGORA_API_KEY: 'aigora_key' } } },
  }));
  expect(await claude.planUpgrade('discovery')).toBeNull();
  expect(await claude.planUpgrade('payments')).toBeNull();

  // Newer pinned version (0.8.0) is never offered for downgrade, while bare `@aigora/mcp` is eligible.
  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: http, 'aigora-pay': { command: 'npx', args: ['-y', '@aigora/mcp@0.8.0', 'serve-pay'] } },
  }));
  const plainClaude = connectClient('claude-code', { env: { HOME: claudeHome }, cwd: claudeHome, exec: async () => ({ stdout: '[]' }) });
  await expect(plainClaude.inspect()).rejects.toMatchObject({ code: 'pin_required', detail: expect.stringContaining('newer @aigora/mcp@0.8.0') });
  expect(await plainClaude.planUpgrade('discovery')).toBeNull();

  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { aigora: { command: 'npx', args: ['-y', '@aigora/mcp', 'run'] } },
  }));
  expect((await plainClaude.planUpgrade('payments'))?.ops).toHaveLength(2);

  // Credentialed unknown npx package arg never leaks into error.detail.
  expect(() => classifySetup({
    aigora: { command: 'npx', args: ['-y', 'git+https://ghp_secretTokenValue@github.com/a/b', 'run'] },
  })).toThrow();
  try {
    classifySetup({ aigora: { command: 'npx', args: ['-y', 'git+https://ghp_secretTokenValue@github.com/a/b', 'run'] } });
  } catch (error) {
    expect(error.detail).not.toContain('ghp_secretTokenValue');
    expect(error.detail).toContain('non-Aigora package');
  }

  // 2) Codex: legacy 0.4.2 run -> atomically replaces with hosted aigora + pinned 0.5.1 aigora-pay,
  // preserving standalone comment above next unrelated table and file line endings.
  const codexHome = await homeForTest(ctx);
  const codexToml = join(codexHome, 'config.toml');
  const initialToml = '# keep me\n[features]\nfast = true\n\n[mcp_servers.aigora]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.4.2", "run"]\n\n# comment for other server\n[mcp_servers.other]\nurl = "https://other.test"\n';
  await writeFile(codexToml, initialToml);
  const codexExec = vi.fn(async (_exe, args, opts) => {
    expect(args[0]).not.toBe('plugin');
    const file = await readFile(join(opts.env.CODEX_HOME, 'config.toml'), 'utf8');
    const entries = [];
    if (file.includes('url = "https://mcp.aigora.org/mcp"')) {
      entries.push({ name: 'aigora', enabled: true, transport: { type: 'streamable_http', url, bearer_token_env_var: null, http_headers: null, env_http_headers: null, http_headers_helper: null, http_headers_helper_env_vars: [] }, tool_timeout_sec: null });
    } else if (file.includes('@aigora/mcp@0.4.2')) {
      entries.push({ name: 'aigora', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.4.2', 'run'], env: null, env_vars: [], cwd: null }, tool_timeout_sec: null });
    }
    if (file.includes('[mcp_servers.aigora-pay]')) {
      entries.push({ name: 'aigora-pay', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.7.4', 'serve-pay'], env: null, env_vars: [], cwd: null }, tool_timeout_sec: 330 });
    }
    return { stdout: JSON.stringify(args[1] === 'get' ? entries.find(e => e.name === args[2]) : entries) };
  });
  const codex = connectClient('codex', { env: { HOME: codexHome, CODEX_HOME: codexHome }, cwd: codexHome, exec: codexExec });
  expect(await codex.inspect()).toMatchObject({ discovery: true, payments: true, paymentIssue: 'pin_required' });
  const codexPlan = await codex.planUpgrade('payments');
  expect(codexPlan?.ops).toEqual([
    { action: 'set', name: 'aigora', kind: 'discovery', exists: true },
    { action: 'set', name: 'aigora-pay', kind: 'payments', exists: false },
  ]);
  await expect(codex.applyUpgrade(codexPlan)).resolves.toEqual({ discovery: true, payments: true });
  const finalToml = await readFile(codexToml, 'utf8');
  expect(finalToml).toContain('# keep me');
  expect(finalToml).toContain('# comment for other server');
  expect(finalToml).toContain('[mcp_servers.other]');
  expect(finalToml).toContain(url);
  expect(finalToml).toContain('[mcp_servers.aigora-pay]');
  expect(finalToml).not.toContain('0.4.2');

  // 2b) Codex + active aigora@aigora plugin + outdated aigora-pay (no [mcp_servers.aigora] table):
  // upgrades ONLY aigora-pay while keeping plugin discovery intact.
  const codexPluginHome = await homeForTest(ctx);
  const codexPluginToml = join(codexPluginHome, 'config.toml');
  await writeFile(codexPluginToml, '[plugins."aigora@aigora"]\nenabled = true\n\n[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\ntool_timeout_sec = 330\n');
  const codexPluginExec = vi.fn(async (_exe, args, opts) => {
    expect(args[0]).not.toBe('plugin');
    const file = await readFile(join(opts.env.CODEX_HOME, 'config.toml'), 'utf8');
    const isRealHome = opts.env.CODEX_HOME === codexPluginHome;
    const entries = [];
    if (isRealHome) {
      entries.push({ name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null });
    }
    if (file.includes('@aigora/mcp@0.7.4')) {
      entries.push({ name: 'aigora-pay', enabled: true, transport: { type: 'stdio', ...pay }, tool_timeout_sec: 330 });
    } else if (file.includes('@aigora/mcp@0.5.0')) {
      entries.push({ name: 'aigora-pay', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] }, tool_timeout_sec: 330 });
    }
    return { stdout: JSON.stringify(args[1] === 'get' ? entries.find(e => e.name === args[2]) : entries) };
  });
  const codexPlugin = connectClient('codex', { env: { HOME: codexPluginHome, CODEX_HOME: codexPluginHome }, cwd: codexPluginHome, exec: codexPluginExec });
  await expect(codexPlugin.inspect()).rejects.toMatchObject({ code: 'pin_required' });
  const codexPluginPlan = await codexPlugin.planUpgrade('discovery');
  expect(codexPluginPlan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await expect(codexPlugin.applyUpgrade(codexPluginPlan)).resolves.toEqual({ discovery: true, payments: true });
  expect(await readFile(codexPluginToml, 'utf8')).toContain('@aigora/mcp@0.7.4');

  // 2c) Codex + stale [plugins."aigora@aigora"] enabled = true (plugin does NOT expose aigora) +
  // [mcp_servers.aigora] + outdated aigora-pay: post-upgrade inspect() fails AND atomically restores config.toml.
  const stalePluginHome = await homeForTest(ctx);
  const stalePluginToml = join(stalePluginHome, 'config.toml');
  const staleBefore = '[plugins."aigora@aigora"]\nenabled = true\n\n[mcp_servers.aigora]\nurl = "https://mcp.aigora.org/mcp"\n\n[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\ntool_timeout_sec = 330\n';
  await writeFile(stalePluginToml, staleBefore);
  const stalePluginExec = vi.fn(async (_exe, args, opts) => {
    const file = await readFile(join(opts.env.CODEX_HOME, 'config.toml'), 'utf8');
    const entries = [];
    // Only [mcp_servers.aigora] exposes discovery; the stale plugin entry does not provide aigora.
    if (file.includes('[mcp_servers.aigora]')) {
      entries.push({ name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null });
    }
    if (file.includes('@aigora/mcp@0.7.4')) {
      entries.push({ name: 'aigora-pay', enabled: true, transport: { type: 'stdio', ...pay }, tool_timeout_sec: 330 });
    } else if (file.includes('@aigora/mcp@0.5.0')) {
      entries.push({ name: 'aigora-pay', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] }, tool_timeout_sec: 330 });
    }
    return { stdout: JSON.stringify(args[1] === 'get' ? entries.find(e => e.name === args[2]) : entries) };
  });
  const stalePluginCodex = connectClient('codex', { env: { HOME: stalePluginHome, CODEX_HOME: stalePluginHome }, cwd: stalePluginHome, exec: stalePluginExec });
  const stalePluginPlan = await stalePluginCodex.planUpgrade('discovery');
  expect(stalePluginPlan?.ops).toEqual([
    { action: 'remove', name: 'aigora', exists: true },
    { action: 'set', name: 'aigora-pay', kind: 'payments', exists: true },
  ]);
  await expect(stalePluginCodex.applyUpgrade(stalePluginPlan)).rejects.toMatchObject({
    code: 'client_conflict',
    detail: expect.stringContaining('Restored your previous Codex config.toml'),
  });
  expect(await readFile(stalePluginToml, 'utf8')).toBe(staleBefore);

  // 2d) Codex concurrent edit during failing post-upgrade inspect(): rollback MUST NOT overwrite the concurrent edit.
  const concurrentHome = await homeForTest(ctx);
  const concurrentToml = join(concurrentHome, 'config.toml');
  const concurrentBefore = '[mcp_servers.aigora]\nurl = "https://mcp.aigora.org/mcp"\n\n[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\ntool_timeout_sec = 330\n';
  const concurrentEdit = '# edited concurrently by user\n[features]\nexperimental = true\n';
  await writeFile(concurrentToml, concurrentBefore);
  let sawStaging = false;
  const concurrentExec = vi.fn(async (_exe, args, opts) => {
    const isStaging = opts.env.CODEX_HOME !== concurrentHome;
    if (isStaging) sawStaging = true;
    const file = await readFile(join(opts.env.CODEX_HOME, 'config.toml'), 'utf8');
    // During post-rename inspect() on real CODEX_HOME, simulate another process editing config.toml and failing verify.
    if (!isStaging && sawStaging && file.includes('@aigora/mcp@0.7.4')) {
      await writeFile(concurrentToml, concurrentEdit);
      throw Object.assign(Error('codex_failed_mid_inspect'), { code: 2 });
    }
    const entries = [];
    if (file.includes('[mcp_servers.aigora]')) {
      entries.push({ name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null });
    }
    if (file.includes('@aigora/mcp@0.7.4')) {
      entries.push({ name: 'aigora-pay', enabled: true, transport: { type: 'stdio', ...pay }, tool_timeout_sec: 330 });
    } else if (file.includes('@aigora/mcp@0.5.0')) {
      entries.push({ name: 'aigora-pay', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] }, tool_timeout_sec: 330 });
    }
    return { stdout: JSON.stringify(args[1] === 'get' ? entries.find(e => e.name === args[2]) : entries) };
  });
  const concurrentCodex = connectClient('codex', { env: { HOME: concurrentHome, CODEX_HOME: concurrentHome }, cwd: concurrentHome, exec: concurrentExec });
  const concurrentPlan = await concurrentCodex.planUpgrade('discovery');
  expect(concurrentPlan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await expect(concurrentCodex.applyUpgrade(concurrentPlan)).rejects.toMatchObject({
    code: 'client_conflict',
    detail: expect.stringMatching(/Skipped restoring Codex config\.toml because it was modified concurrently/),
  });
  expect(await readFile(concurrentToml, 'utf8')).toBe(concurrentEdit);

  // Codex custom startup_timeout_sec refuses auto-strip (never drops custom settings).
  await writeFile(codexPluginToml, '[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\nstartup_timeout_sec = 45\ntool_timeout_sec = 330\n');
  expect(stripCodexMcpServerTables(await readFile(codexPluginToml, 'utf8'), ['aigora-pay'])).toMatchObject({ ok: false });

  // 3) OpenCode v1: outdated aigora-pay with low timeout upgrades in place preserving JSONC comments,
  // and refuses applyUpgrade if config changed while confirmation prompt was open (TOCTOU guard).
  const ocHome = await homeForTest(ctx);
  const ocDir = join(ocHome, '.config', 'opencode');
  await mkdir(ocDir, { recursive: true });
  const ocPath = join(ocDir, 'opencode.jsonc');
  await writeFile(ocPath, '{\n  // keep comment\n  "mcp": {\n    "aigora": { "type": "remote", "url": "https://mcp.aigora.org/mcp" },\n    "aigora-pay": { "type": "local", "command": ["npx", "-y", "@aigora/mcp@0.4.2", "serve-pay"], "timeout": 30000 }\n  }\n}\n');
  const opencode = connectClient('opencode', { env: { HOME: ocHome }, cwd: ocHome, exec: async () => ({ stdout: '1.18.34' }) });
  await expect(opencode.inspect()).rejects.toMatchObject({ code: 'pin_required' });
  const staleOcPlan = await opencode.planUpgrade('discovery');
  await writeFile(ocPath, '{\n  // user edited while prompt open\n  "mcp": {\n    "aigora": { "type": "remote", "url": "https://mcp.aigora.org/mcp" },\n    "aigora-pay": { "type": "local", "command": ["npx", "-y", "@aigora/mcp@0.4.2", "serve-pay"], "timeout": 30000 }\n  }\n}\n');
  await expect(opencode.applyUpgrade(staleOcPlan)).rejects.toMatchObject({ code: 'client_conflict', detail: expect.stringContaining('changed while waiting') });
  const ocPlan = await opencode.planUpgrade('discovery');
  expect(ocPlan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await expect(opencode.applyUpgrade(ocPlan)).resolves.toEqual({ discovery: true, payments: true });
  const ocFinal = await readFile(ocPath, 'utf8');
  expect(ocFinal).toContain('// user edited while prompt open');
  expect(ocFinal).toContain('@aigora/mcp@0.7.4');
  expect(ocFinal).toContain('330000');

  // OpenCode v2 with extra startup timeout refuses auto-overwrite.
  await writeFile(ocPath, JSON.stringify({
    mcp: { servers: { 'aigora-pay': { type: 'local', command: ['npx', '-y', '@aigora/mcp@0.4.2', 'serve-pay'], timeout: { execution: 30000, startup: 15000 } } } },
  }));
  const ocV2 = connectClient('opencode', { env: { HOME: ocHome }, cwd: ocHome, exec: async () => ({ stdout: '2.0.0' }) });
  expect(await ocV2.planUpgrade('discovery')).toBeNull();

  // 4) OpenClaw: low-timeout outdated aigora-pay upgrades cleanly; mid-prompt disable fails closed; custom --url refuses auto-upgrade.
  const clawHome = await homeForTest(ctx);
  /** @type {Record<string, any>} */
  const clawState = {
    aigora: { url, transport: 'streamable-http' },
    'aigora-pay': { command: 'npx', args: ['-y', '@aigora/mcp@0.4.2', 'serve-pay'], requestTimeoutMs: 60000 },
  };
  const clawExec = vi.fn(async (_exe, args) => {
    if (args[1] === 'set') clawState[args[2]] = JSON.parse(args[3]);
    return { stdout: JSON.stringify(clawState) };
  });
  const claw = connectClient('openclaw', { env: { HOME: clawHome }, cwd: clawHome, exec: clawExec });
  const staleClawPlan = await claw.planUpgrade('discovery');
  clawState['aigora-pay'].disabled = true;
  await expect(claw.applyUpgrade(staleClawPlan)).rejects.toMatchObject({ code: 'client_conflict', detail: expect.stringContaining('changed while waiting') });
  delete clawState['aigora-pay'].disabled;

  const clawPlan = await claw.planUpgrade('discovery');
  expect(clawPlan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await expect(claw.applyUpgrade(clawPlan)).resolves.toEqual({ discovery: true, payments: true });
  expect(clawState['aigora-pay']).toEqual({ ...pay, requestTimeoutMs: 330000 });

  clawState.aigora = { command: 'npx', args: ['-y', '@aigora/mcp@0.4.2', 'run', '--url', 'https://custom.invalid/mcp'] };
  expect(await claw.planUpgrade('payments')).toBeNull();
});

it('handles TOML multiline arrays, unicode escapes, inline plugins, subtable-before-parent, and symlinked config.toml reads', async ctx => {
  const validComplex = [
    'matrix = [',
    '  [1, 2],',
    '  [3, 4],',
    ']',
    '[plugins."\\u0061igora@aigora".extra]',
    'foo = 1',
    '[plugins."aigora@aigora"]',
    'enabled = true',
  ].join('\n');
  expect(parseCodexAigoraPlugin(validComplex)).toEqual({ pluginId: 'aigora@aigora', name: 'aigora', enabled: true });
  expect(hasCodexMcpServerTable(validComplex, 'aigora')).toBe(false);
  // Root-level inline plugins table mentioning aigora fails closed.
  expect(() => parseCodexAigoraPlugin('plugins = { "aigora@aigora" = { enabled = false } }\n')).toThrow();

  if (process.platform !== 'win32') {
    const HOME = await homeForTest(ctx);
    const targetDir = join(HOME, 'dotfiles');
    const codexDir = join(HOME, '.codex');
    await mkdir(targetDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(targetDir, 'codex.toml'), '[plugins."visualize@openai-bundled"]\nenabled = true\n');
    await symlink(join(targetDir, 'codex.toml'), join(codexDir, 'config.toml'));
    expect(await readCodexAigoraPlugin(codexDir)).toBeNull();
  }
});

it('isolates Codex staging validation in a private empty tmpdir cwd so trusted-HOME overlays do not poison upgrades while post-rename inspect keeps real cwd', async ctx => {
  const parseMockCodexToml = text => {
    /** @type {Map<string, any>} */
    const map = new Map();
    if (text.includes('url = "https://mcp.aigora.org/mcp"')) {
      map.set('aigora', { name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null });
    }
    const payMatch = /\[mcp_servers\.aigora-pay\][\s\S]*?args\s*=\s*\[\s*"-y"\s*,\s*"([^"]+)"\s*,\s*"serve-pay"\s*\]/.exec(text);
    if (payMatch) {
      map.set('aigora-pay', {
        name: 'aigora-pay',
        enabled: true,
        transport: { type: 'stdio', command: 'npx', args: ['-y', payMatch[1], 'serve-pay'] },
        tool_timeout_sec: 330,
      });
    }
    return map;
  };
  const makeOverlayExec = (codexHome, observed) => vi.fn(async (_exe, args, opts) => {
    const isStaging = opts.env.CODEX_HOME !== codexHome;
    const cwdInfo = await stat(opts.cwd);
    const cwdEntries = await readdir(opts.cwd);
    observed.push({
      args,
      codexHome: opts.env.CODEX_HOME,
      cwd: opts.cwd,
      isStaging,
      mode: cwdInfo.mode & 0o777,
      empty: cwdEntries.length === 0,
    });
    const baseText = await readFile(join(opts.env.CODEX_HOME, 'config.toml'), 'utf8').catch(() => '');
    const merged = parseMockCodexToml(baseText);
    // Simulate Codex CLI overlaying `<cwd>/.codex/config.toml` on top of `$CODEX_HOME/config.toml`.
    const overlayText = await readFile(join(opts.cwd, '.codex', 'config.toml'), 'utf8').catch(() => null);
    if (overlayText !== null) {
      for (const [name, entry] of parseMockCodexToml(overlayText)) merged.set(name, entry);
    }
    const list = [...merged.values()];
    return { stdout: JSON.stringify(args[1] === 'get' ? list.find(e => e.name === args[2]) : list) };
  });

  // 1) Upgrade from $HOME when $HOME/.codex/config.toml has trusted-HOME and legacy 0.5.0:
  // staging runs in an isolated empty 0o700 dir under tmpdir(), post-rename inspect uses real HOME, and stageCwd is cleaned up.
  const HOME = await homeForTest(ctx);
  const codexHome = join(HOME, '.codex');
  await mkdir(codexHome, { recursive: true });
  const liveToml = join(codexHome, 'config.toml');
  const initial = `[projects.${JSON.stringify(HOME)}]\ntrust_level = "trusted"\n\n[mcp_servers.aigora]\nurl = "${url}"\n\n[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\ntool_timeout_sec = 330\n`;
  await writeFile(liveToml, initial);
  /** @type {Array<{ args: string[], codexHome: string, cwd: string, isStaging: boolean, mode: number, empty: boolean }>} */
  const observed = [];
  const exec = makeOverlayExec(codexHome, observed);
  const client = connectClient('codex', { env: { HOME }, cwd: HOME, exec });
  const plan = await client.planUpgrade('discovery');
  expect(plan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await expect(client.applyUpgrade(plan)).resolves.toEqual({ discovery: true, payments: true });
  const updatedText = await readFile(liveToml, 'utf8');
  expect(updatedText).toContain('@aigora/mcp@0.7.4');
  expect(updatedText).toContain(`[projects.${JSON.stringify(HOME)}]`);

  const tmpRoot = await realpath(tmpdir());
  const stagingCalls = observed.filter(c => c.isStaging);
  expect(stagingCalls.length).toBeGreaterThan(0);
  for (const call of stagingCalls) {
    expect(call.cwd).not.toBe(HOME);
    expect(call.cwd.startsWith(HOME + sep)).toBe(false);
    expect(call.cwd.startsWith(tmpdir()) || call.cwd.startsWith(tmpRoot)).toBe(true);
    expect(call.empty).toBe(true);
    if (process.platform !== 'win32') expect(call.mode).toBe(0o700);
    await expect(stat(call.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  const lastStagingIdx = observed.map(c => c.isStaging).lastIndexOf(true);
  const postRenameCalls = observed.slice(lastStagingIdx + 1);
  expect(postRenameCalls.length).toBeGreaterThan(0);
  for (const call of postRenameCalls) {
    expect(call.isStaging).toBe(false);
    expect(call.cwd).toBe(HOME);
    expect(call.codexHome).toBe(codexHome);
  }

  // 2) Fresh addCodex (`ensure('discovery')` + `ensure('payments')`) from $HOME also isolates staging cwd and cleans up.
  const freshHome = await homeForTest(ctx);
  const freshCodexHome = join(freshHome, '.codex');
  /** @type {Array<{ args: string[], codexHome: string, cwd: string, isStaging: boolean, mode: number, empty: boolean }>} */
  const freshObserved = [];
  const freshClient = connectClient('codex', { env: { HOME: freshHome }, cwd: freshHome, exec: makeOverlayExec(freshCodexHome, freshObserved) });
  await expect(freshClient.ensure('discovery')).resolves.toEqual({ discovery: true, payments: false });
  await expect(freshClient.ensure('payments')).resolves.toEqual({ discovery: true, payments: true });
  const freshStaging = freshObserved.filter(c => c.isStaging);
  expect(freshStaging.length).toBeGreaterThan(0);
  for (const call of freshStaging) {
    expect(call.cwd).not.toBe(freshHome);
    expect(call.cwd.startsWith(freshHome + sep)).toBe(false);
    expect(call.empty).toBe(true);
    if (process.platform !== 'win32') expect(call.mode).toBe(0o700);
    await expect(stat(call.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  }

  // 3) Genuine project-level `<project>/.codex/config.toml` conflict is still caught by post-rename inspect()
  // running with the real project cwd and atomically rolls back `~/.codex/config.toml`.
  const projHome = await homeForTest(ctx);
  const projCodexHome = join(projHome, '.codex');
  const projectDir = join(projHome, 'conflicting-project');
  await mkdir(projCodexHome, { recursive: true });
  await mkdir(join(projectDir, '.codex'), { recursive: true });
  const userBefore = `[mcp_servers.aigora]\nurl = "${url}"\n\n[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\ntool_timeout_sec = 330\n`;
  await writeFile(join(projCodexHome, 'config.toml'), userBefore);
  await writeFile(
    join(projectDir, '.codex', 'config.toml'),
    '[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.4.2", "serve-pay"]\ntool_timeout_sec = 330\n',
  );
  /** @type {Array<{ args: string[], codexHome: string, cwd: string, isStaging: boolean, mode: number, empty: boolean }>} */
  const projObserved = [];
  const projClient = connectClient('codex', { env: { HOME: projHome }, cwd: projectDir, exec: makeOverlayExec(projCodexHome, projObserved) });
  const projPlan = await projClient.planUpgrade('discovery');
  expect(projPlan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await expect(projClient.applyUpgrade(projPlan)).rejects.toMatchObject({
    code: 'client_conflict',
    detail: expect.stringMatching(/@aigora\/mcp@0\.4\.2.*Restored your previous Codex config\.toml/),
  });
  expect(await readFile(join(projCodexHome, 'config.toml'), 'utf8')).toBe(userBefore);
  const projLastStagingIdx = projObserved.map(c => c.isStaging).lastIndexOf(true);
  const projPostRename = projObserved.slice(projLastStagingIdx + 1);
  expect(projPostRename.some(c => c.cwd === projectDir && c.codexHome === projCodexHome)).toBe(true);
  for (const call of projObserved.filter(c => c.isStaging)) {
    await expect(stat(call.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('reports clear staging-validation failure details without modifying Codex config.toml and cleans up stageCwd', async ctx => {
  const HOME = await homeForTest(ctx);
  const codexHome = join(HOME, '.codex');
  await mkdir(codexHome, { recursive: true });
  const tomlPath = join(codexHome, 'config.toml');
  const before = `[mcp_servers.aigora]\nurl = "${url}"\n\n[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\ntool_timeout_sec = 330\n`;
  await writeFile(tomlPath, before);
  /** @type {string[]} */
  const stageCwds = [];

  // 1) Staged config fails classification (e.g. still resolves to 0.5.0) -> clear staging error + untouched config.toml.
  const staleStageExec = vi.fn(async (_exe, args, opts) => {
    if (opts.env.CODEX_HOME !== codexHome) stageCwds.push(opts.cwd);
    const list = [
      { name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null },
      { name: 'aigora-pay', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] }, tool_timeout_sec: 330 },
    ];
    return { stdout: JSON.stringify(args[1] === 'get' ? list.find(e => e.name === args[2]) : list) };
  });
  const client = connectClient('codex', { env: { HOME }, cwd: HOME, exec: staleStageExec });
  const plan = await client.planUpgrade('discovery');
  await expect(client.applyUpgrade(plan)).rejects.toMatchObject({
    code: 'client_conflict',
    detail: expect.stringMatching(/Codex staging validation failed; config\.toml was not modified\..*@aigora\/mcp@0\.5\.0 instead of @aigora\/mcp@0\.7\.4/),
  });
  expect(await readFile(tomlPath, 'utf8')).toBe(before);
  expect(stageCwds.length).toBeGreaterThan(0);
  for (const dir of stageCwds) await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });

  // 2) Staged command failure preserves client_unavailable while clarifying config.toml was not modified.
  /** @type {string[]} */
  const failStageCwds = [];
  const failStageExec = vi.fn(async (_exe, args, opts) => {
    if (opts.env.CODEX_HOME !== codexHome) {
      failStageCwds.push(opts.cwd);
      throw Object.assign(Error('bad config'), { code: 2 });
    }
    const list = [
      { name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null },
      { name: 'aigora-pay', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] }, tool_timeout_sec: 330 },
    ];
    return { stdout: JSON.stringify(args[1] === 'get' ? list.find(e => e.name === args[2]) : list) };
  });
  const failClient = connectClient('codex', { env: { HOME }, cwd: HOME, exec: failStageExec });
  const failPlan = await failClient.planUpgrade('discovery');
  await expect(failClient.applyUpgrade(failPlan)).rejects.toMatchObject({
    code: 'client_unavailable',
    detail: expect.stringMatching(/Codex staging validation failed; config\.toml was not modified\..*exited with code 2/),
  });
  expect(await readFile(tomlPath, 'utf8')).toBe(before);
  for (const dir of failStageCwds) await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });

  // 3) addCodex staging failure also explains config.toml was not modified.
  const addHome = await homeForTest(ctx);
  const addCodexHome = join(addHome, '.codex');
  await mkdir(addCodexHome, { recursive: true });
  const addToml = join(addCodexHome, 'config.toml');
  const addBefore = `[mcp_servers.aigora]\nurl = "${url}"\n`;
  await writeFile(addToml, addBefore);
  const addFailExec = vi.fn(async (_exe, args, opts) => {
    const list = opts.env.CODEX_HOME === addCodexHome
      ? [{ name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null }]
      : [
        { name: 'aigora', enabled: true, transport: { type: 'streamable_http', url }, tool_timeout_sec: null },
        { name: 'aigora-pay', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] }, tool_timeout_sec: 330 },
      ];
    return { stdout: JSON.stringify(args[1] === 'get' ? list.find(e => e.name === args[2]) : list) };
  });
  const addClient = connectClient('codex', { env: { HOME: addHome }, cwd: addHome, exec: addFailExec });
  await expect(addClient.ensure('payments')).rejects.toMatchObject({
    code: 'client_conflict',
    detail: expect.stringMatching(/Codex staging validation failed; config\.toml was not modified\..*@aigora\/mcp@0\.5\.0/),
  });
  expect(await readFile(addToml, 'utf8')).toBe(addBefore);
});

it.skipIf(process.platform === 'win32')('preserves untrusted launch-cwd PATH-hijack protection during real-run Codex staging validation', async ctx => {
  const HOME = await homeForTest(ctx);
  const codexHome = join(HOME, '.codex');
  const trustedBin = join(HOME, '.local', 'bin');
  const projectDir = join(HOME, 'untrusted-repo');
  const projectBin = join(projectDir, 'bin');
  const projectNodeBin = join(projectDir, 'node_modules', '.bin');
  const tracePath = join(HOME, 'codex-trace.jsonl');
  for (const dir of [codexHome, trustedBin, projectBin, projectNodeBin]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(projectBin, 'codex'), '#!/bin/sh\necho hijacked-project-bin >&2\nexit 1\n', { mode: 0o700 });
  await writeFile(join(projectNodeBin, 'codex'), '#!/bin/sh\necho hijacked-node-bin >&2\nexit 1\n', { mode: 0o700 });

  // Trusted test codex binary using Node to log real process.cwd(), CODEX_HOME, and sanitized PATH.
  const shimPath = join(HOME, 'fake-codex-shim.mjs');
  const fakeCodexJs = [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `const tracePath = ${JSON.stringify(tracePath)};`,
    'const codexHome = process.env.CODEX_HOME || "";',
    'appendFileSync(tracePath, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), codexHome, path: process.env.PATH || "" }) + "\\n");',
    'const parse = text => {',
    '  const out = new Map();',
    `  if (text.includes('url = "${url}"')) out.set('aigora', { name: 'aigora', enabled: true, transport: { type: 'streamable_http', url: ${JSON.stringify(url)} }, tool_timeout_sec: null });`,
    '  const m = /\\[mcp_servers\\.aigora-pay\\][\\s\\S]*?args\\s*=\\s*\\[\\s*"-y"\\s*,\\s*"([^"]+)"\\s*,\\s*"serve-pay"\\s*\\]/.exec(text);',
    '  if (m) out.set("aigora-pay", { name: "aigora-pay", enabled: true, transport: { type: "stdio", command: "npx", args: ["-y", m[1], "serve-pay"] }, tool_timeout_sec: 330 });',
    '  return out;',
    '};',
    'let base = ""; try { base = readFileSync(join(codexHome, "config.toml"), "utf8"); } catch {}',
    'const merged = parse(base);',
    'try { for (const [k, v] of parse(readFileSync(join(process.cwd(), ".codex", "config.toml"), "utf8"))) merged.set(k, v); } catch {}',
    'const list = [...merged.values()];',
    'const args = process.argv.slice(2);',
    'process.stdout.write(JSON.stringify(args[1] === "get" ? list.find(e => e.name === args[2]) : list));',
  ].join('\n') + '\n';
  await writeFile(shimPath, fakeCodexJs);
  await writeFile(
    join(trustedBin, 'codex'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shimPath)} "$@"\n`,
    { mode: 0o700 },
  );

  const tomlPath = join(codexHome, 'config.toml');
  await writeFile(
    tomlPath,
    `[mcp_servers.aigora]\nurl = "${url}"\n\n[mcp_servers.aigora-pay]\ncommand = "npx"\nargs = ["-y", "@aigora/mcp@0.5.0", "serve-pay"]\ntool_timeout_sec = 330\n`,
  );

  const env = {
    HOME,
    CODEX_HOME: codexHome,
    PATH: `.:${projectBin}:${projectNodeBin}:${trustedBin}:/usr/bin:/bin`,
  };
  const client = connectClient('codex', { env, cwd: projectDir });
  const plan = await client.planUpgrade('discovery');
  expect(plan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await expect(client.applyUpgrade(plan)).resolves.toEqual({ discovery: true, payments: true });
  expect(await readFile(tomlPath, 'utf8')).toContain('@aigora/mcp@0.7.4');

  const entries = (await readFile(tracePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const realProjectDir = await realpath(projectDir);
  const realHome = await realpath(HOME);
  const staging = entries.filter(e => e.codexHome !== codexHome);
  expect(staging.length).toBeGreaterThan(0);
  for (const call of staging) {
    expect(call.cwd).not.toBe(realProjectDir);
    expect(call.cwd).not.toBe(realHome);
    const pathParts = call.path.split(':');
    expect(pathParts).toContain(trustedBin);
    expect(pathParts).not.toContain(projectBin);
    expect(pathParts).not.toContain(projectNodeBin);
    expect(pathParts).not.toContain('.');
    await expect(stat(call.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  const lastEntryStagingIdx = entries.map(e => e.codexHome !== codexHome).lastIndexOf(true);
  const postRename = entries.slice(lastEntryStagingIdx + 1);
  expect(postRename.length).toBeGreaterThan(0);
  for (const call of postRename) {
    expect(call.cwd).toBe(realProjectDir);
    expect(call.codexHome).toBe(codexHome);
  }
});

it('planUpgrade requirePinned rejects floating @aigora/mcp@latest entries for unselected-client inline upgrades while allowing exact-pinned older versions', async ctx => {
  const HOME = await homeForTest(ctx);
  const configDir = join(HOME, '.config', 'opencode');
  await mkdir(configDir, { recursive: true });
  const configPath = join(configDir, 'opencode.json');

  // Floating @latest entry: allowed for explicitly selected client remediation, REJECTED when requirePinned: true!
  await writeFile(configPath, JSON.stringify({
    mcp: {
      'aigora-pay': { type: 'local', command: ['npx', '-y', '@aigora/mcp@latest', 'serve-pay'], timeout: 330000 },
    },
  }));
  const client = connectClient('opencode', { env: { HOME }, cwd: HOME, exec: async () => ({ stdout: '1.18.34' }) });
  expect(await client.planUpgrade('discovery')).not.toBeNull();
  expect(await client.planUpgrade('discovery', { requirePinned: true })).toBeNull();

  // Exact older pin (@0.5.0): accepted even with requirePinned: true.
  await writeFile(configPath, JSON.stringify({
    mcp: {
      'aigora-pay': { type: 'local', command: ['npx', '-y', '@aigora/mcp@0.5.0', 'serve-pay'], timeout: 330000 },
    },
  }));
  const pinnedPlan = await client.planUpgrade('discovery', { requirePinned: true });
  expect(pinnedPlan?.requirePinned).toBe(true);
  expect(pinnedPlan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
});

it('supports Antigravity mcp_config.json (0-byte file, legacy serverUrl detection, atomic ensure, and legacy upgrade)', async ctx => {
  const HOME = await homeForTest(ctx);
  const agDir = join(HOME, '.gemini', 'config');
  await mkdir(agDir, { recursive: true });
  const cfgPath = join(agDir, 'mcp_config.json');

  // 1) 0-byte mcp_config.json is treated as {} and configured cleanly without clobbering.
  await writeFile(cfgPath, '');
  const client = connectClient('antigravity', { env: { HOME }, cwd: HOME });
  expect(await client.inspect()).toEqual({ discovery: false, payments: false });
  await client.ensure('discovery');
  await client.ensure('payments');
  expect(await client.inspect()).toEqual({ discovery: true, payments: true });
  const written = JSON.parse(await readFile(cfgPath, 'utf8'));
  expect(written.mcpServers.aigora).toEqual({ url: 'https://mcp.aigora.org/mcp' });
  expect(written.mcpServers['aigora-pay']).toEqual({ command: 'npx', args: ['-y', '@aigora/mcp@0.7.4', 'serve-pay'] });

  // 2) Legacy `serverUrl` discovery + older pinned `aigora-pay` preserves unrelated keys across upgrade.
  await writeFile(cfgPath, JSON.stringify({
    theme: 'dark',
    mcpServers: {
      other: { command: 'echo', args: ['hi'] },
      aigora: { serverUrl: 'https://mcp.aigora.org/mcp' },
      'aigora-pay': { command: 'npx', args: ['-y', '@aigora/mcp@0.5.0', 'serve-pay'] },
    },
  }));
  await expect(client.inspect()).rejects.toMatchObject({ code: 'pin_required' });
  const plan = await client.planUpgrade('discovery', { requirePinned: true });
  expect(plan?.ops).toEqual([{ action: 'set', name: 'aigora-pay', kind: 'payments', exists: true }]);
  await client.applyUpgrade(plan);
  expect(await client.inspect()).toEqual({ discovery: true, payments: true });
  const upgraded = JSON.parse(await readFile(cfgPath, 'utf8'));
  expect(upgraded.theme).toBe('dark');
  expect(upgraded.mcpServers.other).toEqual({ command: 'echo', args: ['hi'] });
  expect(upgraded.mcpServers['aigora-pay'].args).toEqual(['-y', '@aigora/mcp@0.7.4', 'serve-pay']);
});
