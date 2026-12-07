import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS, findProgram } from '../src/agents.mjs';

const run = (o = {}) => ({ briefFile: 'B', workdir: 'W', addDirs: ['D 1'], mcpServers: { forma: { command: 'F', args: ['a b'] } }, jobDir: 'J', ...o });

test('claude adapter passes the brief on stdin and the MCP config as a file', () => {
  const c = ADAPTERS.claude.command(run());
  assert.equal(c.stdin, 'brief'); assert.ok(c.args.includes('-p'));
  assert.deepEqual(c.args.slice(c.args.indexOf('--mcp-config'), c.args.indexOf('--mcp-config') + 2), ['--mcp-config', join('J', 'mcp.json')]);
  assert.deepEqual(JSON.parse(c.files[join('J', 'mcp.json')]), { mcpServers: { forma: { command: 'F', args: ['a b'] } } });
  assert.equal(c.args[c.args.indexOf('--add-dir') + 1], 'D 1');   // a path with a space is one argument
  assert.ok(c.args.includes('--strict-mcp-config')); assert.equal(ADAPTERS.claude.confined, true);
});
test('gemini adapter writes .gemini/settings.json in the work folder and is not confined', () => {
  const c = ADAPTERS.gemini.command(run({ addDirs: ['D1', 'D2'] }));
  assert.equal(c.stdin, 'brief'); assert.equal(ADAPTERS.gemini.confined, false);
  assert.deepEqual(JSON.parse(c.files[join('W', '.gemini', 'settings.json')]), { mcpServers: run().mcpServers });
  assert.equal(c.args[c.args.indexOf('--include-directories') + 1], 'D1,D2');
  assert.equal(c.args[c.args.indexOf('-p') + 1], 'Follow the instructions given on standard input.');
});
test('codex adapter names each MCP server with -c overrides and reads the brief from stdin (-)', () => {
  const c = ADAPTERS.codex.command(run());
  assert.equal(c.stdin, 'brief'); assert.deepEqual(c.files, {}); assert.equal(c.args.at(-1), '-');
  assert.deepEqual(c.args.slice(0, 7), ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-C', 'W']);
  assert.ok(c.args.includes('mcp_servers.forma.command="F"')); assert.ok(c.args.includes('mcp_servers.forma.args=["a b"]'));
  assert.equal(c.args[c.args.indexOf('mcp_servers.forma.command="F"') - 1], '-c');
});
test('adapters carry id, label, program and versionArgs', () => {
  for (const [id, a] of Object.entries(ADAPTERS)) { assert.equal(a.id, id); assert.equal(a.program, id); assert.ok(a.label); assert.deepEqual(a.versionArgs, ['--version']); }
});
test('findProgram finds an npm .cmd shim\'s JavaScript entry and runs it with node (win32)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')); 
  try {
    writeFileSync(join(dir, 'gemini.cmd'), '@echo off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n');
    assert.deepEqual(findProgram('gemini', { env: { PATH: dir }, platform: 'win32' }), { file: process.execPath, args: [join(dir, 'node_modules', '@google', 'gemini-cli', 'dist', 'index.js')] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('findProgram prefers a real executable on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    writeFileSync(join(dir, 'tool.exe'), ''); writeFileSync(join(dir, 'tool'), '');
    assert.deepEqual(findProgram('tool', { env: { PATH: dir }, platform: 'win32' }), { file: join(dir, 'tool.exe'), args: [] });
    assert.deepEqual(findProgram('tool', { env: { PATH: dir }, platform: 'linux' }), { file: join(dir, 'tool'), args: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('findProgram looks in the usual install places', () => {
  const home = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    mkdirSync(join(home, '.local', 'bin'), { recursive: true }); writeFileSync(join(home, '.local', 'bin', 'claude.exe'), '');
    assert.equal(findProgram('claude', { env: { PATH: '', USERPROFILE: home }, platform: 'win32' }).file, join(home, '.local', 'bin', 'claude.exe'));
    mkdirSync(join(home, 'npm'), { recursive: true }); writeFileSync(join(home, 'npm', 'x.cmd'), '"%dp0%\\node_modules\\x\\i.js"');
    assert.deepEqual(findProgram('x', { env: { PATH: '', APPDATA: home, USERPROFILE: home }, platform: 'win32' }), { file: process.execPath, args: [join(home, 'npm', 'node_modules', 'x', 'i.js')] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test('findProgram returns null when the program is nowhere', () => { assert.equal(findProgram('nope-agent', { env: { PATH: '' } }), null); });
