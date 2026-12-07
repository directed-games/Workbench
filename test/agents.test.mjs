import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ADAPTERS, findProgram } from '../src/agents.mjs';

const run = (o = {}) => ({ briefFile: 'B', workdir: 'W', addDirs: ['D 1'], mcpServers: { forma: { command: 'F', args: ['a b'] } }, jobDir: 'J', ...o });

test('claude adapter passes the brief on stdin and the MCP config as a file', () => {
  const c = ADAPTERS.claude.command(run());
  assert.equal(c.stdin, 'brief'); assert.ok(c.args.includes('-p'));
  assert.deepEqual(c.args.slice(c.args.indexOf('--mcp-config'), c.args.indexOf('--mcp-config') + 2), ['--mcp-config', join('J', 'mcp.json')]);
  assert.deepEqual(JSON.parse(c.files[join('J', 'mcp.json')]), { mcpServers: { forma: { command: 'F', args: ['a b'] } } });
  assert.equal(c.args[c.args.indexOf('--add-dir') + 1], 'D 1');   // a path with a space is one argument
  assert.ok(c.args.includes('--strict-mcp-config')); assert.equal(ADAPTERS.claude.confined, false);   // its Bash tool can write anywhere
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

// --- Task 2: the saved list and the Test ---
import { readFileSync } from 'node:fs';
import { createAgents } from '../src/agents.mjs';
import { fakeCommand } from './helpers.mjs';

test('gemini adapter omits --include-directories when there are no extra folders', () => {
  const c = ADAPTERS.gemini.command(run({ addDirs: [] }));
  assert.ok(!c.args.includes('--include-directories')); assert.ok(c.args.every((a) => a !== ''));
});
test('codex adapter passes each MCP server env value as a -c override', () => {
  const c = ADAPTERS.codex.command(run({ mcpServers: { forma: { command: 'F', args: [], env: { KEY: 'v "q"' } } } }));
  const i = c.args.indexOf(`mcp_servers.forma.env.KEY=${JSON.stringify('v "q"')}`);
  assert.ok(i > 0); assert.equal(c.args[i - 1], '-c');
});

// A stand-in agent: --version prints 1.2.3; otherwise it reads the brief on stdin and runs `body`.
const STAND_IN = (body, version = '1.2.3') => `let a = process.argv.slice(2);
if (a.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }
let s = ''; process.stdin.on('data', (d) => s += d); process.stdin.on('end', () => { ${body} });`;
function setup(body, version) {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')), stateDir = join(dir, 'state');
  const undo = fakeCommand(join(dir, 'bin'), 'claude', STAND_IN(body, version));
  return { dir, stateDir, done: () => { undo(); rmSync(dir, { recursive: true, force: true }); } };
}
// The environment as the test sees it, with only the stand-ins' folders on PATH and the install places (home, AppData) in an empty folder: a real agent CLI is never found or run.
const isolated = (dir) => () => ({ ...process.env, PATH: process.env.PATH.split(delimiter).filter((p) => p.startsWith(dir)).join(delimiter), USERPROFILE: dir, HOME: dir, APPDATA: dir, LOCALAPPDATA: dir });
const only = async (agents, id) => (await agents.list()).find((a) => a.id === id);

test('test passes for a stand-in that prints READY and is remembered with its version', async () => {
  const t = setup("if (!s.includes('READY')) process.exit(2); console.log('READY');");
  try {
    const agents = createAgents({ env: isolated(t.dir), stateDir: t.stateDir });
    const r = await agents.test('claude');
    assert.equal(r.ok, true); assert.match(r.answer, /READY/);
    const a = (await only(agents, 'claude'));
    assert.equal(a.found, true); assert.equal(a.version, '1.2.3'); assert.equal(a.ready, true); assert.equal(a.tested.ok, true); assert.equal(a.confined, false);
    const saved = JSON.parse(readFileSync(join(t.stateDir, 'agents.json'), 'utf8'));
    assert.equal(saved.tested.claude.version, '1.2.3'); assert.equal(saved.tested.claude.ok, true);
  } finally { t.done(); }
});
test('test fails with the program\'s own words when it exits 1', async () => {
  const t = setup("console.error('Please run /login'); process.exit(1);");
  try {
    const agents = createAgents({ env: isolated(t.dir), stateDir: t.stateDir });
    const r = await agents.test('claude');
    assert.equal(r.ok, false); assert.match(r.error, /login/);
    assert.equal((await only(agents, 'claude')).ready, false);
  } finally { t.done(); }
});
test('a tested agent is no longer ready once its version changes', async () => {
  const t = setup("console.log('READY');");
  try {
    const agents = createAgents({ env: isolated(t.dir), stateDir: t.stateDir });
    await agents.test('claude'); assert.equal((await only(agents, 'claude')).ready, true);
    const undo = fakeCommand(join(t.dir, 'bin2'), 'claude', STAND_IN("console.log('READY');", '2.0.0'));
    try { const a = (await only(agents, 'claude')); assert.equal(a.version, '2.0.0'); assert.equal(a.ready, false); assert.equal(a.tested.ok, true); } finally { undo(); }
  } finally { t.done(); }
});
test('default is the first ready agent when none is chosen; setDefault keeps the choice', async () => {
  const t = setup("console.log('READY');");
  try {
    const agents = createAgents({ env: isolated(t.dir), stateDir: t.stateDir });
    assert.equal(await agents.defaultAgent(), null);
    await agents.test('claude'); assert.equal(await agents.defaultAgent(), 'claude');
    agents.addCustom({ id: 'mine', label: 'Mine', command: ['mine-tool', '{brief}'] });
    agents.setDefault('mine'); assert.equal(await agents.defaultAgent(), 'mine'); assert.equal((await only(agents, 'mine')).isDefault, true);
    assert.equal(await createAgents({ env: isolated(t.dir), stateDir: t.stateDir }).defaultAgent(), 'mine');   // saved
    agents.remove('mine'); assert.equal(await agents.defaultAgent(), 'claude');
    assert.throws(() => agents.setDefault('nope'));
  } finally { t.done(); }
});
test('addCustom refuses a built-in id and a command that is not a list of strings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: dir });
    assert.throws(() => agents.addCustom({ id: 'claude', label: 'x', command: ['x'] }), /built-in|id/i);
    assert.throws(() => agents.addCustom({ id: 'Bad Id', label: 'x', command: ['x'] }), /id/i);
    assert.throws(() => agents.addCustom({ id: 'ok', label: 'x', command: 'x --brief' }), /command/i);
    assert.throws(() => agents.addCustom({ id: 'ok', label: 'x', command: [] }), /command/i);
    assert.throws(() => agents.addCustom({ id: 'ok', label: 'x', command: ['x', 3] }), /command/i);
    assert.throws(() => agents.remove('claude'));
    agents.addCustom({ id: 'ok', label: 'Ok', command: ['x', '{brief}'] });
    assert.deepEqual((await only(agents, 'ok')), { id: 'ok', label: 'Ok', found: false, file: null, version: null, confined: false, tested: null, ready: false, isDefault: false, custom: true, help: (await only(agents, 'ok')).help });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('a custom agent substitutes whole-argument placeholders, is never confined, and gets an adapter by id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: dir });
    agents.addCustom({ id: 'mine', label: 'Mine', command: ['mine-tool', '--cfg', '{mcpConfig}', '--in={brief}', '{brief}', '{workdir}'] });
    const a = agents.adapterFor('mine'), c = a.command(run());
    assert.deepEqual(c.args, ['--cfg', join('J', 'mcp.json'), '--in={brief}', 'B', 'W']); assert.equal(c.stdin, null);
    assert.deepEqual(JSON.parse(c.files[join('J', 'mcp.json')]), { mcpServers: run().mcpServers }); assert.equal(a.confined, false);
    agents.addCustom({ id: 'plain', label: 'P', command: ['plain-tool', '-x'] });
    const p = agents.adapterFor('plain').command(run()); assert.equal(p.stdin, 'brief'); assert.deepEqual(p.files, {});
    assert.equal(agents.adapterFor('claude'), ADAPTERS.claude); assert.equal(agents.adapterFor('zzz'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('a test that runs past its limit fails with "did not answer"', async () => {
  const t = setup('setTimeout(() => console.log("READY"), 5000);');
  try {
    const agents = createAgents({ env: isolated(t.dir), stateDir: t.stateDir, testTimeoutMs: 200 });
    const r = await agents.test('claude');
    assert.equal(r.ok, false); assert.match(r.error, /did not answer/);
  } finally { t.done(); }
});
