// Stories 1.2 (US-M6-LW-002) and 1.3 (US-M6-LW-003): the skill's pinned discovery entries.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAINNET, ROW } from '../src/chain.js';

const skill = readFileSync(new URL('../skill.md', import.meta.url), 'utf8');
const mcpVersion = JSON.parse(readFileSync(new URL('../../mcp/package.json', import.meta.url), 'utf8')).version;
const section = name => skill.split(/^## /m).find(part => part.startsWith(name)) ?? '';
const commands = text => [...text.matchAll(/^\s*(claude|codex) mcp add .*$/gm)].map(match => match[0].trim());

describe('skill.md', () => {
  it('has frontmatter with a name and a description (Codex requires both)', () => {
    expect(skill).toMatch(/^---\nname: aigora-pay\ndescription: \S.*\n---\n/);
  });
  it('hands Mainnet payments to the same pinned human-only setup as the MCP package', () => {
    const paying = section('Paying');
    expect(paying).toContain(`npx -y @aigora/mcp@${mcpVersion} onboard`);
    expect(paying).toContain('wallet_status');
    expect(paying).toContain('quote_service');
  });
  it.each([
    ['Claude Code', [
      `claude mcp add --transport stdio --scope user aigora -- npx -y @aigora/mcp@${mcpVersion} run --url ${MAINNET.mcpUrl}`,
      `claude mcp add --transport stdio --scope user aigora-sepolia -- npx -y @aigora/mcp@${mcpVersion} run --url ${ROW.mcpUrl}`,
    ]],
    ['Codex', [
      `codex mcp add aigora -- npx -y @aigora/mcp@${mcpVersion} run --url ${MAINNET.mcpUrl}`,
      `codex mcp add aigora-sepolia -- npx -y @aigora/mcp@${mcpVersion} run --url ${ROW.mcpUrl}`,
    ]],
  ])('gives the assistant pinned %s discovery lines for Mainnet and Sepolia', (host, lines) => {
    expect(commands(section(host))).toEqual(lines);
  });
  it('never floats or drops the explicit URL, and never carries a pay entry or a permission rule', () => {
    expect(skill).not.toMatch(/@latest|@\^|@~|@aigora\/mcp(?!@\d+\.\d+\.\d+ )|--auto-update|@aigora\/pay/);
    for (const line of commands(skill)) {
      expect(line.includes(`--url ${MAINNET.mcpUrl}`) || line.includes(`--url ${ROW.mcpUrl}`)).toBe(true);
      expect(line).not.toMatch(/aigora-pay|aigora-mcp-bundle|--approval|approval_mode|--allowedTools|permission/);
    }
    expect(skill).not.toMatch(/mcp__|allowedTools|approval_mode|bypassPermissions/);
  });
  it('names the Claude Code timeout behaviour for a 5-minute page, and leaves host config edits to the human', () => {
    expect(section('Claude Code')).toMatch(/no timeout setting/i);
    expect(skill).not.toMatch(/tool_timeout_sec|config\.toml|settings\.json/);
  });
});
