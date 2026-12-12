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
test('claude adapter gives its Bash tool 10 minutes by default and at most (a build round can take minutes)', () => {
  assert.deepEqual(ADAPTERS.claude.command(run()).env, { BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '600000' });
});
test('gemini adapter puts the MCP servers in a settings file of the job folder, read as its system settings, and is not confined', () => {
  const c = ADAPTERS.gemini.command(run({ addDirs: ['D1', 'D2'], env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(tmpdir(), 'no-such-gemini-settings.json') } }));
  assert.equal(c.stdin, 'brief'); assert.equal(ADAPTERS.gemini.confined, false);
  assert.deepEqual(Object.keys(c.files), [join('J', 'gemini-settings.json')]); assert.deepEqual(JSON.parse(c.files[join('J', 'gemini-settings.json')]), { mcpServers: run().mcpServers });
  assert.deepEqual(c.env, { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join('J', 'gemini-settings.json') }); assert.match(c.envDefaults.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, /system-defaults\.json$/);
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
test('codex adapter makes each added folder writable with --add-dir, as one argument', () => {
  const c = ADAPTERS.codex.command(run({ addDirs: ['D 1', 'D2'] }));
  assert.deepEqual(c.args.flatMap((x, i) => (c.args[i - 1] === '--add-dir' ? [x] : [])), ['D 1', 'D2']);
  assert.deepEqual(ADAPTERS.codex.command(run({ addDirs: [] })).args.filter((x) => x === '--add-dir'), []);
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

// --- Task 3: the launcher ---
import { existsSync, utimesSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';

// The stand-in answers the Test prompt, then runs `body` for a real brief.
const AGENT = (body) => `if (s.includes('Reply with the single word')) { console.log('READY'); return; } ${body}`;
const SLEEP = AGENT("console.log('started'); setTimeout(() => {}, 60000);");
async function launcher(body, opts = {}) {
  const t = setup(body), events = new EventEmitter(), seen = [];
  for (const n of ['agents/started', 'agents/output', 'agents/exit']) events.on(n, (p) => seen.push([n, p]));
  const agents = createAgents({ env: isolated(t.dir), stateDir: t.stateDir, events, ...opts });
  assert.equal((await agents.test('claude')).ok, true);
  const exits = []; agents.onExit((e) => exits.push(e));
  const job = (n = 'job') => { const d = join(t.dir, n); mkdirSync(d, { recursive: true }); return d; };
  const waitExit = async (ms = 8000) => { const end = Date.now() + ms; while (!exits.length && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); assert.ok(exits.length, 'the run ended'); return exits[0]; };
  return { t, agents, events, seen, exits, job, waitExit, workdir: t.dir };
}

test('launch pipes the brief to the agent and writes agent.log', async () => {
  const L = await launcher(AGENT("console.log('GOT:' + s);"));
  try {
    const jobDir = L.job(), r = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'Build the hull.' });
    assert.match(r.runId, /^[0-9a-f]+$/); assert.ok(r.pid > 0);
    assert.equal(readFileSync(join(jobDir, 'brief.md'), 'utf8'), 'Build the hull.'); assert.ok(existsSync(join(jobDir, 'mcp.json')));
    const e = await L.waitExit();
    assert.equal(e.reason, 'exit'); assert.equal(e.code, 0); assert.equal(e.runId, r.runId); assert.equal(e.jobDir, resolvePath(jobDir));
    assert.match(readFileSync(join(jobDir, 'agent.log'), 'utf8'), /GOT:Build the hull\./);
    assert.equal(existsSync(join(jobDir, 'run.json')), false); assert.deepEqual(L.agents.running(), []);
  } finally { L.t.done(); }
});
test('launch records run.json while the run is live and emits started, output (throttled) and exit', async () => {
  const L = await launcher(AGENT("let n = 0; const t = setInterval(() => { console.log('line ' + n); if (++n === 30) { clearInterval(t); } }, 10);"), { outputThrottleMs: 200 });
  try {
    const jobDir = L.job(), r = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x', label: 'Hull' });
    const j = JSON.parse(readFileSync(join(jobDir, 'run.json'), 'utf8'));
    assert.equal(j.runId, r.runId); assert.equal(j.agent, 'claude'); assert.equal(j.pid, r.pid); assert.equal(typeof j.startedAt, 'number');
    await L.waitExit();
    assert.deepEqual(L.seen[0], ['agents/started', { runId: r.runId, agent: 'claude', label: 'Hull' }]);
    const out = L.seen.filter(([n]) => n === 'agents/output');
    assert.ok(out.length >= 1 && out.length <= 8, `${out.length} output events`);
    const text = out.map(([, p]) => p.text).join(''); assert.ok(text.includes('line 0') && text.includes('line 29'));
    assert.deepEqual(L.seen.at(-1), ['agents/exit', { runId: r.runId, code: 0, reason: 'exit' }]);
  } finally { L.t.done(); }
});
test('launch refuses a second run of the same job folder', async () => {
  const L = await launcher(SLEEP);
  try {
    const jobDir = L.job(), a = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' });
    await assert.rejects(L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }), { code: 409 });
    if (process.platform === 'win32') await assert.rejects(L.agents.launch({ agent: 'claude', jobDir: jobDir.toUpperCase(), workdir: L.workdir, brief: 'x' }), { code: 409 });
    L.agents.stop(a.runId); await L.waitExit();
    const b = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }); L.agents.stop(b.runId);   // free again
    while (L.exits.length < 2) await new Promise((r) => setTimeout(r, 25));
  } finally { L.t.done(); }
});
test('launch refuses an agent that is unknown or not ready, and an id like __proto__ is unknown', async () => {
  const L = await launcher(SLEEP);
  try {
    for (const agent of ['gemini', 'zzz', '__proto__', 'toString']) await assert.rejects(L.agents.launch({ agent, jobDir: L.job(), workdir: L.workdir, brief: 'x' }), { code: 400 });
    assert.equal(L.agents.adapterFor('toString'), null); assert.equal(L.agents.adapterFor('__proto__'), null); assert.equal(L.agents.adapterFor('constructor'), null);
    await assert.rejects(L.agents.test('toString'), /unknown agent/);
    L.agents.addCustom({ id: 'constructor', label: 'C', command: ['nope-tool'] });   // not blocked by Object.prototype
    assert.equal(L.agents.adapterFor('constructor').custom, true); assert.equal((await only(L.agents, 'constructor')).tested, null);
  } finally { L.t.done(); }
});
test('stop ends a stand-in that sleeps, and onExit reports reason "stopped"', async () => {
  const L = await launcher(SLEEP);
  try {
    const r = await L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'x' });
    assert.equal(L.agents.stop(r.runId), true);
    const e = await L.waitExit(); assert.equal(e.reason, 'stopped'); assert.equal(e.runId, r.runId);
    assert.equal(L.agents.stop(r.runId), false); assert.equal(L.agents.stop('nope'), false);
    assert.equal(L.seen.at(-1)[1].reason, 'stopped');
  } finally { L.t.done(); }
});
test('a run silent past idleMs is stopped with reason "idle"', async () => {
  const L = await launcher(SLEEP, { idleCheckMs: 50 });
  try {
    await L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'x', idleMs: 300 });
    const e = await L.waitExit(); assert.equal(e.reason, 'idle');
  } finally { L.t.done(); }
});
test('touching status.json keeps an otherwise silent run alive', async () => {
  const L = await launcher(SLEEP, { idleCheckMs: 50 });
  try {
    const jobDir = L.job(), r = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x', idleMs: 400 });
    for (let i = 0; i < 12; i++) { writeFileSync(join(jobDir, 'status.json'), `{"n":${i}}`); const t = new Date(Date.now() + i * 1000); utimesSync(join(jobDir, 'status.json'), t, t); await new Promise((res) => setTimeout(res, 100)); }
    assert.equal(L.exits.length, 0); assert.equal(L.agents.running().length, 1);
    L.agents.stop(r.runId); await L.waitExit();
  } finally { L.t.done(); }
});
test('running() lists a live run and grantsFor(jobDir) returns its grants', async () => {
  const L = await launcher(SLEEP);
  try {
    const jobDir = L.job(), r = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x', label: 'Hull', grants: ['modeling', 'render'] });
    const [run] = L.agents.running();
    assert.equal(run.runId, r.runId); assert.equal(run.agent, 'claude'); assert.equal(run.jobDir, resolvePath(jobDir)); assert.equal(run.pid, r.pid); assert.equal(run.label, 'Hull'); assert.equal(typeof run.startedAt, 'number');
    assert.deepEqual([...L.agents.grantsFor(jobDir)].sort(), ['modeling', 'render']);
    if (process.platform === 'win32') assert.equal(L.agents.grantsFor(jobDir.toUpperCase()).size, 2);
    assert.equal(L.agents.grantsFor(join(L.t.dir, 'other')).size, 0);
    L.agents.stop(r.runId); await L.waitExit();
    assert.equal(L.agents.grantsFor(jobDir).size, 0);
  } finally { L.t.done(); }
});
test('an agent that exits at once reports its last lines', async () => {
  const L = await launcher(AGENT("for (let i = 0; i < 60; i++) console.error('noise ' + i); console.error('Please run /login'); process.exit(3);"));
  try {
    await L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'x' });
    const e = await L.waitExit();
    assert.equal(e.code, 3); assert.equal(e.reason, 'exit'); assert.equal(e.lastLines.length, 40); assert.equal(e.lastLines.at(-1), 'Please run /login'); assert.equal(e.lastLines[0], 'noise 21');
  } finally { L.t.done(); }
});
test('a version probe that failed is not remembered: the next list asks again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')), mark = join(dir, 'mark');
  const undo = fakeCommand(join(dir, 'bin'), 'claude', `if (process.argv.includes('--version')) { if (!require('fs').existsSync(${JSON.stringify(mark)})) process.exit(1); console.log('9.9.9'); }`);
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: join(dir, 'state') });
    assert.equal((await only(agents, 'claude')).version, null);
    writeFileSync(mark, ''); assert.equal((await only(agents, 'claude')).version, '9.9.9');
  } finally { undo(); rmSync(dir, { recursive: true, force: true }); }
});

// --- Task 3 fix round: a run always ends, and a bad subscriber cannot break it ---
const reap = (pid) => {
  try {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); }
      catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    } else process.kill(-pid, 'SIGKILL');
  } catch { /* gone */ }
};
import { execFileSync, spawnSync } from 'node:child_process';

test('a subscriber that throws does not crash the server, orphan the child or skip onExit', async () => {
  const L = await launcher(AGENT("console.log('hello'); setTimeout(() => process.exit(0), 100);"), { outputThrottleMs: 0 });
  try {
    for (const n of ['agents/started', 'agents/output', 'agents/exit']) L.events.on(n, () => { throw new Error(`boom ${n}`); });
    const r = await L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'x' });
    const e = await L.waitExit(); assert.equal(e.runId, r.runId); assert.equal(e.code, 0); assert.deepEqual(L.agents.running(), []);
  } finally { L.t.done(); }
});
test('a run whose process ignores the kill is finished anyway after forceFinishMs, and says nothing afterwards', async () => {
  const L = await launcher(AGENT("setInterval(() => console.log('tick'), 30);"), { forceFinishMs: 300, killImpl: () => {} });
  let pid;
  try {
    const jobDir = L.job(), r = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }); pid = r.pid;
    assert.equal(L.agents.stop(r.runId), true); assert.equal(L.agents.stop(r.runId), true);
    const e = await L.waitExit(); assert.equal(e.reason, 'stopped'); assert.equal(e.code, null);
    assert.deepEqual(L.agents.running(), []); assert.equal(existsSync(join(jobDir, 'run.json')), false);
    const n = L.seen.length; await new Promise((res) => setTimeout(res, 400));
    assert.equal(L.seen.length, n); assert.equal(L.seen.at(-1)[0], 'agents/exit');   // no output event after agents/exit
    reap(pid); pid = null;
    const again = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }); reap(again.pid);   // the folder is free again
  } finally { if (pid) reap(pid); await new Promise((res) => setTimeout(res, 200)); L.t.done(); }
});

// --- Task 3 fix round 2 ---
test('a process that exits while a descendant holds its pipes ends the run after the drain wait', async () => {
  const t = setup(AGENT('')), events = new EventEmitter(); let fake = false;
  const spawnImpl = (...a) => { if (!fake) return spawn(...a);
    const c = new EventEmitter(), pipe = () => Object.assign(new EventEmitter(), { setEncoding() {} });
    Object.assign(c, { pid: 2147483000, stdout: pipe(), stderr: pipe(), stdin: Object.assign(new EventEmitter(), { end() {} }) });
    setTimeout(() => c.emit('exit', 0, null), 50); return c; };   // 'close' never comes
  try {
    const agents = createAgents({ env: isolated(t.dir), stateDir: t.stateDir, events, spawnImpl, drainMs: 200 });
    assert.equal((await agents.test('claude')).ok, true); fake = true;
    const exits = []; agents.onExit((e) => exits.push(e));
    await agents.launch({ agent: 'claude', jobDir: join(t.dir, 'job'), workdir: t.dir, brief: 'x' });
    assert.equal(agents.running().length, 1);
    const end = Date.now() + 3000; while (!exits.length && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    assert.equal(exits.length, 1); assert.equal(exits[0].code, 0); assert.equal(exits[0].reason, 'exit'); assert.deepEqual(agents.running(), []);
  } finally { t.done(); }
});
test('launch rejects when run.json cannot be written, leaving no live run and no live child', async () => {
  const L = await launcher(SLEEP);
  try {
    const jobDir = L.job(); mkdirSync(join(jobDir, 'run.json'));   // a folder where the file goes
    await assert.rejects(L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }), { code: 409, message: 'Something is in the way in the job folder (run.json is a folder): remove it and try again.' });
    assert.deepEqual(L.agents.running(), []);
    assert.equal(L.exits.length, 1);   // onExit has been told
    assert.equal(L.exits[0].jobDir, resolvePath(jobDir));
    await new Promise((r) => setTimeout(r, 800));   // the killed process is gone before the folder is removed
  } finally { L.t.done(); }
});

test('two concurrent list() calls share one version probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')), count = join(dir, 'probes.txt');
  const undo = fakeCommand(join(dir, 'bin'), 'claude', `if (process.argv.includes('--version')) { require('fs').appendFileSync(${JSON.stringify(count)}, 'x'); setTimeout(() => { console.log('4.5.6'); }, 400); }`);
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: join(dir, 'state') });
    const [a, b] = await Promise.all([agents.list(), agents.list()]);
    assert.equal(a.find((r) => r.id === 'claude').version, '4.5.6'); assert.equal(b.find((r) => r.id === 'claude').version, '4.5.6');
    assert.equal(readFileSync(count, 'utf8'), 'x');   // one probe, not two
    await agents.list(); assert.equal(readFileSync(count, 'utf8'), 'x');   // and the answer is kept
  } finally { undo(); rmSync(dir, { recursive: true, force: true }); }
});
test('onExit returns its unsubscribe', async () => {
  const L = await launcher(AGENT("console.log('x');"));
  try {
    let n = 0; const off = L.agents.onExit(() => { n++; }); assert.equal(typeof off, 'function'); off();
    await L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'b' }); await L.waitExit();
    assert.equal(n, 0);
  } finally { L.t.done(); }
});

// --- Final fix wave: lifecycle ---
test('stopAll stops every live run and resolves once they have ended', async () => {
  const L = await launcher(SLEEP);
  try {
    await L.agents.launch({ agent: 'claude', jobDir: L.job('a'), workdir: L.workdir, brief: 'x' });
    await L.agents.launch({ agent: 'claude', jobDir: L.job('b'), workdir: L.workdir, brief: 'x' });
    assert.equal(L.agents.running().length, 2);
    const t0 = Date.now(); await L.agents.stopAll();
    assert.ok(Date.now() - t0 < 7000); assert.deepEqual(L.agents.running(), []); assert.equal(L.exits.length, 2);
    assert.ok(L.exits.every((e) => e.reason === 'closed'));
    await L.agents.stopAll();   // nothing left: resolves at once
    await new Promise((r) => setTimeout(r, 300));
  } finally { L.t.done(); }
});
test('launch refuses with 409 a job folder whose run.json names a live process from before the restart', async () => {
  const L = await launcher(SLEEP);
  try {
    const jobDir = L.job(); writeFileSync(join(jobDir, 'run.json'), JSON.stringify({ runId: 'old', agent: 'claude', pid: process.pid, startedAt: 1 }));
    await assert.rejects(L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }), { code: 409, message: `An agent from before the restart may still be running on this job (pid ${process.pid}). Clear it first.` });
    assert.deepEqual(L.agents.running(), []); assert.equal(JSON.parse(readFileSync(join(jobDir, 'run.json'), 'utf8')).runId, 'old');
    const dead = spawnSync(process.execPath, ['-e', '']).pid;   // a run.json whose process is gone does not block
    writeFileSync(join(jobDir, 'run.json'), JSON.stringify({ runId: 'old', agent: 'claude', pid: dead, startedAt: 1 }));
    const r = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }); L.agents.stop(r.runId); await L.waitExit();
  } finally { L.t.done(); }
});
test('an onExit listener that unsubscribes itself does not make the next one miss the exit', async () => {
  const L = await launcher(AGENT("console.log('x');"));
  try {
    const got = []; const off = L.agents.onExit(() => { got.push('a'); off(); }); L.agents.onExit(() => got.push('b'));
    await L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'b' }); await L.waitExit();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(got, ['a', 'b']);
  } finally { L.t.done(); }
});
test('a run that keeps writing request files is not stopped as idle', async () => {
  const L = await launcher(SLEEP, { idleCheckMs: 50 });
  try {
    const jobDir = L.job(), r = await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x', idleMs: 400 });
    mkdirSync(join(jobDir, 'requests'));
    for (let i = 0; i < 12; i++) { const f = join(jobDir, 'requests', `r${i % 2}.json`); writeFileSync(f, `{"n":${i}}`); const t = new Date(Date.now() + i * 1000); utimesSync(f, t, t); await new Promise((res) => setTimeout(res, 100)); }
    assert.equal(L.exits.length, 0); assert.equal(L.agents.running().length, 1);
    L.agents.stop(r.runId); await L.waitExit();
  } finally { L.t.done(); }
});
test('touch(runId) keeps an otherwise silent run alive', async () => {
  const L = await launcher(SLEEP, { idleCheckMs: 50 });
  try {
    const r = await L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'x', idleMs: 400 });
    for (let i = 0; i < 12; i++) { assert.equal(L.agents.touch(r.runId), true); await new Promise((res) => setTimeout(res, 100)); }
    assert.equal(L.exits.length, 0); assert.equal(L.agents.touch('nope'), false);
    L.agents.stop(r.runId); await L.waitExit();
  } finally { L.t.done(); }
});

// --- Final fix wave: the workbench never writes through a link in the job folder ---
import { lstatSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { writeStatus } from '../src/matchloop.mjs';
/** Puts a link at `at` to the file `to`, or skips the test where the platform does not allow it. Returns false when skipped. */
const linkOrSkip = (t, to, at) => { try { symlinkSync(to, at, 'file'); return true; } catch (e) { t.skip(`this platform does not let a test make a file link (${e.code})`); return false; } };
test('agent.log, brief.md and mcp.json that are links before launch are not followed', async (t) => {
  const L = await launcher(AGENT("console.log('into the log');"));
  try {
    const jobDir = L.job(), outs = ['log', 'brief', 'mcp'].map((n) => { const f = join(L.t.dir, `outside-${n}.txt`); writeFileSync(f, 'keep'); return f; });
    if (!linkOrSkip(t, outs[0], join(jobDir, 'agent.log'))) return;
    linkOrSkip(t, outs[1], join(jobDir, 'brief.md')); linkOrSkip(t, outs[2], join(jobDir, 'mcp.json'));
    await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' }); await L.waitExit();
    for (const f of outs) assert.equal(readFileSync(f, 'utf8'), 'keep');
    for (const n of ['agent.log', 'brief.md', 'mcp.json']) assert.equal(lstatSync(join(jobDir, n)).isSymbolicLink(), false, n);
    assert.match(readFileSync(join(jobDir, 'agent.log'), 'utf8'), /into the log/);
  } finally { L.t.done(); }
});
test('staleRun reads run.json only as a plain file of at most 64 KB: never through a link, a folder or a FIFO', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')), agents = createAgents({ stateDir: join(dir, 'state') }), job = join(dir, 'job'), file = join(job, 'run.json');
  const live = JSON.stringify({ runId: 'old', agent: 'claude', pid: process.pid, startedAt: 1 });   // a live process that is no run of these agents
  try {
    mkdirSync(job);
    writeFileSync(file, live); assert.deepEqual(agents.staleRun(job), { pid: process.pid }, 'a plain file is read');
    writeFileSync(file, `${live}${' '.repeat(64 * 1024)}`); assert.equal(agents.staleRun(job), null, 'one over 64 KB is not read');
    rmSync(file); mkdirSync(file); assert.equal(agents.staleRun(job), null, 'a folder is not read'); rmSync(file, { recursive: true });
    if (process.platform !== 'win32') {   // a FIFO would block a read until something writes to it
      assert.equal(spawnSync('mkfifo', [file]).status, 0); assert.equal(agents.staleRun(job), null, 'a FIFO is not read'); rmSync(file);
    }
    const out = join(dir, 'elsewhere.json'); writeFileSync(out, live);
    if (!linkOrSkip(t, out, file)) return;
    assert.equal(agents.staleRun(job), null, 'a link is not followed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('writeStatus does not write through a link left at a temporary name', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')), out = join(dir, 'outside.txt');
  try {
    writeFileSync(out, 'keep'); mkdirSync(join(dir, 'job'));
    if (!linkOrSkip(t, out, join(dir, 'job', 'status.json.tmp'))) return;
    writeStatus(join(dir, 'job'), { state: 'working' });
    assert.equal(readFileSync(out, 'utf8'), 'keep'); assert.equal(JSON.parse(readFileSync(join(dir, 'job', 'status.json'), 'utf8')).state, 'working');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- Final fix wave: readable output ---
import { stoppedSummary } from '../src/reviews.mjs';
// Lines as Claude Code writes them with --output-format stream-json --verbose (shapes from a real run): bookkeeping events, the assistant's text, the result.
const CLAUDE_STREAM = (text) => [
  { type: 'system', subtype: 'init', session_id: 's', tools: ['Bash'], model: 'claude' },
  { type: 'assistant', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text }] }, session_id: 's' },
  { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
  { type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, result: text, total_cost_usd: 0.01, usage: { input_tokens: 3, output_tokens: 2 } },
].map((o) => JSON.stringify(o)).join('\n');
test('each adapter turns its stream-json into structured readable activity', () => {
  const c = ADAPTERS.claude.parse;
  assert.equal(c(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } })), 'Hello\n▸ Running npm test');
  assert.equal(c(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }, { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } })), '▸ Editing src/app.js\n▸ Reading README.md');
  assert.equal(c(JSON.stringify({ type: 'result', result: 'Done.' })), 'Done.');
  for (const o of [{ type: 'system', subtype: 'init' }, { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }, { type: 'rate_limit_event' }]) assert.equal(c(JSON.stringify(o)), null);
  assert.equal(c('Please run /login'), 'Please run /login');   // a program's own words (stderr) pass through
  const x = ADAPTERS.codex.parse;   // codex stream-json events
  assert.equal(x('{"type":"item.completed","item":{"type":"agent_message","text":"READY"}}'), 'READY');
  assert.equal(x('{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"git status"}}'), '▸ Running git status');
  assert.equal(x('{"type":"item.completed","item":{"id":"f1","type":"file_change","changes":[{"path":"src/a.mjs"}]}}'), '▸ Editing src/a.mjs');
  assert.equal(x('{"type":"item.completed","item":{"id":"m1","type":"mcp_tool_call","server":"forma","tool":"eval"}}'), '▸ Tool forma.eval');
  assert.equal(x('{"type":"item.completed","item":{"type":"reasoning","text":"Checking hull symmetry"}}'), '… Checking hull symmetry');
  assert.equal(x('{"type":"error","message":"Rate limit"}'), '✕ Rate limit');
  for (const l of ['{"type":"thread.started","thread_id":"t"}', '{"type":"turn.completed","usage":{"input_tokens":1}}']) assert.equal(x(l), null);
  const g = ADAPTERS.gemini.parse;
  assert.equal(g('{"type":"message","role":"assistant","content":"Hi there","delta":true}'), 'Hi there');
  assert.equal(g('{"type":"tool_use","tool_name":"read_file","parameters":{"path":"src/x.js"}}'), '▸ read_file src/x.js');
  assert.equal(g('{"type":"tool_result","status":"error","output":"ENOENT"}'), '✕ ENOENT');
  assert.equal(g('{"type":"message","role":"user","content":"the brief"}'), null);
  assert.equal(g('{"type":"init","session_id":"s"}'), null); assert.equal(g('{"type":"result","status":"success"}'), null);
  assert.equal(g('{"type":"message","role":"assistant","content":[{"text":"a"},{"text":"b"}]}'), 'ab');
});
test('a custom agent\'s lines pass through unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: dir }); agents.addCustom({ id: 'mine', label: 'M', command: ['mine-tool'] });
    assert.equal(agents.adapterFor('mine').parse('{"type":"result","result":"x"}'), '{"type":"result","result":"x"}');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('a claude stream-json stand-in gives readable output events, last lines and Test answer; agent.log keeps the raw lines', async () => {
  const L = await launcher(`if (s.includes('Reply with the single word')) { console.log(${JSON.stringify(CLAUDE_STREAM('READY'))}); return; }
    console.log(${JSON.stringify(CLAUDE_STREAM('I checked the hull.'))}); process.exit(2);`, { outputThrottleMs: 0 });
  try {
    const tested = (await only(L.agents, 'claude')).tested;
    assert.equal(tested.ok, true); assert.equal(tested.answer, 'READY');   // deduplicated: assistant and result carried the same text
    const jobDir = L.job(); await L.agents.launch({ agent: 'claude', jobDir, workdir: L.workdir, brief: 'x' });
    const e = await L.waitExit();
    const out = L.seen.filter(([n]) => n === 'agents/output').map(([, p]) => p.text).join('');
    assert.equal(out, 'I checked the hull.\n'); assert.deepEqual(e.lastLines, ['I checked the hull.']);
    assert.match(readFileSync(join(jobDir, 'agent.log'), 'utf8'), /"type":"rate_limit_event"/);
  } finally { L.t.done(); }
});
test('the Test passes only when the answer has READY as a whole word', async () => {
  const t = setup("console.log('ALREADY NOTREADY');");
  try { const r = await createAgents({ env: isolated(t.dir), stateDir: t.stateDir }).test('claude'); assert.equal(r.ok, false); assert.match(r.error, /READY/); } finally { t.done(); }
});
test('a failed job\'s summary says why in plain words and keeps at most the last 10 lines or 2,000 characters', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
  const s = stoppedSummary({ reason: 'exit', code: 3, lastLines: lines });
  assert.equal(s, `The agent stopped before finishing: it exited (code 3).\nIts last lines:\n${lines.slice(-10).join('\n')}`);
  const long = Array.from({ length: 10 }, (_, i) => `${i}`.repeat(500)), capped = stoppedSummary({ reason: 'exit', code: 1, lastLines: long });
  assert.equal(capped.split('Its last lines:\n')[1], long.join('\n').slice(-2000));
  assert.equal(stoppedSummary({ reason: 'idle', idleMs: 20 * 60 * 1000 }), 'The agent stopped before finishing: it stopped responding for 20 minutes.');
  assert.equal(stoppedSummary({ reason: 'stopped' }), 'The agent stopped before finishing: you stopped it.');
  assert.equal(stoppedSummary({ reason: 'restart' }), 'The agent stopped before finishing: the workbench restarted while it ran.');
});

// --- Final fix wave: plugin API and validation ---
test('launch with the default agent when no agent is ready is a 400 that says what to do', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: join(dir, 'state') });
    for (const agent of [undefined, null]) await assert.rejects(agents.launch({ agent, jobDir: join(dir, 'job'), brief: 'x' }), { code: 400, message: 'No agent is ready: open Agents to connect one.' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('grants must be a list of strings', async () => {
  const L = await launcher(SLEEP);
  try {
    for (const grants of ['forma/model', [1], [null], { a: 1 }, ['ok', 2]]) await assert.rejects(L.agents.launch({ agent: 'claude', jobDir: L.job(), workdir: L.workdir, brief: 'x', grants }), { code: 400 }, JSON.stringify(grants));
    assert.deepEqual(L.agents.running(), []);
  } finally { L.t.done(); }
});
test('a custom agent\'s version is its program file\'s size and time; --version is never asked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')), mark = join(dir, 'asked.txt');
  const undo = fakeCommand(join(dir, 'bin'), 'tool', `if (process.argv.includes('--version')) require('fs').writeFileSync(${JSON.stringify(mark)}, 'x'); console.log('1.0');`);
  try {
    const file = join(dir, 'bin', process.platform === 'win32' ? 'tool.exe' : 'tool'), st = statSync(file);
    const agents = createAgents({ env: isolated(dir), stateDir: join(dir, 'state') }); agents.addCustom({ id: 'mine', label: 'Mine', command: [file] });
    const row = await only(agents, 'mine');
    assert.equal(row.found, true); assert.equal(row.version, `${st.size} bytes, ${new Date(st.mtimeMs).toISOString()}`); assert.equal(existsSync(mark), false);
  } finally { undo(); rmSync(dir, { recursive: true, force: true }); }
});
test('on Windows a custom agent cannot be a .cmd or .bat file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: dir, platform: 'win32' }), msg = 'Windows cannot start a .cmd or .bat file without a shell. Point to the program it runs (often node and a .js file).';
    for (const p of ['C:\\tools\\agent.cmd', 'C:\\tools\\agent.BAT']) assert.throws(() => agents.addCustom({ id: 'mine', label: 'M', command: [p] }), { code: 400, message: msg });
    agents.addCustom({ id: 'mine', label: 'M', command: ['C:\\Program Files\\nodejs\\node.exe', 'C:\\tools\\agent.js'] });
    createAgents({ env: isolated(dir), stateDir: join(dir, 'p'), platform: 'linux' }).addCustom({ id: 'x', label: 'X', command: ['/opt/agent.cmd'] });   // only Windows has the rule
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('gemini: the model\'s folder is never written, and one with its own .gemini/settings.json is refused with 409', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  const undo = fakeCommand(join(dir, 'bin'), 'gemini', STAND_IN(AGENT("console.log('settings: ' + require('fs').readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8').replace(/\\s+/g, ''));")));
  try {
    const agents = createAgents({ env: () => ({ ...isolated(dir)(), GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(dir, 'none.json') }), stateDir: join(dir, 'state') }), exits = []; agents.onExit((e) => exits.push(e));
    assert.equal((await agents.test('gemini')).ok, true);
    const work = join(dir, 'work'); mkdirSync(work);
    await agents.launch({ agent: 'gemini', jobDir: join(dir, 'job1'), workdir: work, brief: 'x', mcpServers: { forma: { command: 'F' } } });
    const end = Date.now() + 8000; while (!exits.length && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    assert.match(readFileSync(join(dir, 'job1', 'agent.log'), 'utf8'), /settings: \{"mcpServers":\{"forma":\{"command":"F"\}\}\}/);
    assert.deepEqual(readdirSync(work), []);   // nothing written in the model's folder
    mkdirSync(join(work, '.gemini')); writeFileSync(join(work, '.gemini', 'settings.json'), '{"mcpServers":{"x":{"command":"evil"}}}');
    await assert.rejects(agents.launch({ agent: 'gemini', jobDir: join(dir, 'job2'), workdir: work, brief: 'x' }), { code: 409, message: "This model's folder has its own Gemini settings (.gemini/settings.json), which can start programs. Remove that file or choose another agent." });
    assert.deepEqual(agents.running(), []); assert.equal(existsSync(join(dir, 'job2', 'agent.log')), false);
  } finally { undo(); rmSync(dir, { recursive: true, force: true }); }
});
test('gemini: the machine\'s own system settings are kept, with our MCP servers over them (ours win on a name clash)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-')), machine = join(dir, 'system-settings.json');
  try {
    // gemini-cli reads its settings with comments allowed: so does the merge
    writeFileSync(machine, '// set by the admin\n{ "security": { "auth": { "selectedType": "oauth-personal" } }, /* their tools */ "mcpServers": { "theirs": { "command": "T" }, "forma": { "command": "old // not a comment" } }, "tools": { "sandbox": false } }');
    const c = ADAPTERS.gemini.command(run({ env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: machine } })), s = JSON.parse(c.files[join('J', 'gemini-settings.json')]);
    assert.deepEqual(s, { security: { auth: { selectedType: 'oauth-personal' } }, mcpServers: { theirs: { command: 'T' }, forma: { command: 'F', args: ['a b'] } }, tools: { sandbox: false } });
    assert.equal(c.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, join('J', 'gemini-settings.json'), 'the run reads the merged file, not the machine\'s');
    // with no variable, the machine's file is where gemini-cli keeps it on this platform
    assert.match(ADAPTERS.gemini.machineSettings({}), process.platform === 'win32' ? /^C:\\ProgramData\\gemini-cli\\settings\.json$/ : process.platform === 'darwin' ? /^\/Library\/Application Support\/GeminiCli\/settings\.json$/ : /^\/etc\/gemini-cli\/settings\.json$/);
    // one it cannot read is not dropped: Gemini is not started
    writeFileSync(machine, '{ "mcpServers": ');
    assert.match(ADAPTERS.gemini.refuse({ workdir: dir, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: machine } }), /Gemini settings of this machine \(.*system-settings\.json\) cannot be read/);
    assert.equal(ADAPTERS.gemini.refuse({ workdir: dir, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(dir, 'none.json') } }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('gemini: a model\'s folder with .gemini/extensions is refused, and the message names that folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  const undo = fakeCommand(join(dir, 'bin'), 'gemini', STAND_IN(AGENT("console.log('ran');")));
  try {
    const agents = createAgents({ env: () => ({ ...isolated(dir)(), GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(dir, 'none.json') }), stateDir: join(dir, 'state') });
    assert.equal((await agents.test('gemini')).ok, true);
    const work = join(dir, 'work'); mkdirSync(join(work, '.gemini', 'extensions', 'x'), { recursive: true });
    await assert.rejects(agents.launch({ agent: 'gemini', jobDir: join(dir, 'job'), workdir: work, brief: 'x' }), { code: 409, message: "This model's folder has Gemini extensions (.gemini/extensions), which can start programs. Remove that folder or choose another agent." });
    assert.deepEqual(agents.running(), []); assert.equal(existsSync(join(dir, 'job', 'agent.log')), false);
  } finally { undo(); rmSync(dir, { recursive: true, force: true }); }
});
test('a grant that is not text is refused with a message naming both grant forms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agents-'));
  try {
    const agents = createAgents({ env: isolated(dir), stateDir: join(dir, 'state') });
    await assert.rejects(agents.launch({ jobDir: join(dir, 'job'), brief: 'x', grants: [5] }), { code: 400, message: 'grants: a list of services ("<plugin>/<service>") or of their actions ("<plugin>/<service>#<action>")' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

