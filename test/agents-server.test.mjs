// The agent routes and the plugin api.agents over HTTP, with a stand-in for the claude program (never a real agent).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createHost } from '../src/host.mjs';
import { createAgents } from '../src/agents.mjs';
import { fakeCommand, sampleCopy, writePlugin } from './helpers.mjs';

// --version prints 1.2.3; the Test prompt gets READY; a brief 'sleep' waits; another brief prints a line of stream-json (as Claude Code does) and ends.
const STAND_IN = `let a = process.argv.slice(2);
if (a.includes('--version')) { console.log('1.2.3'); process.exit(0); }
let s = ''; process.stdin.on('data', (d) => s += d); process.stdin.on('end', () => { if (s.includes('Reply with the single word')) console.log('READY'); else if (s === 'sleep') setTimeout(() => {}, 60000); else console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello log' }] } })); });`;
const isolated = (dir) => () => ({ ...process.env, PATH: process.env.PATH.split(delimiter).filter((p) => p.startsWith(dir)).join(delimiter), USERPROFILE: dir, HOME: dir, APPDATA: dir, LOCALAPPDATA: dir });

const settle = async (agents) => { for (let i = 0; i < 200 && agents.running().length; i++) await new Promise((r) => setTimeout(r, 50)); await new Promise((r) => setTimeout(r, 100)); };
describe('agents over HTTP', () => {
  const port = 20893 + (process.pid % 500), origin = `http://127.0.0.1:${port}`;
  let top, copy, host, undo, agents;
  const ask = (p, o) => fetch(`${origin}${p}`, o);
  const post = (p, body = {}, headers = { 'Content-Type': 'application/json', Origin: origin }) => ask(p, { method: 'POST', headers, body: JSON.stringify(body) });
  before(async () => {
    top = realpathSync(mkdtempSync(join(tmpdir(), 'nfgames-asrv-'))); copy = sampleCopy();
    undo = fakeCommand(join(top, 'bin'), 'claude', STAND_IN);
    agents = createAgents({ env: isolated(top), stateDir: join(top, 'state') });
    const builtinDir = join(top, 'builtin');
    writePlugin(join(builtinDir, 'runner'), { id: 'nfgames.runner', server: 'server.mjs', activation: ['onRoute'] }, { 'server.mjs': `
export function activate(api) {
  api.routes.post('/go', async ({ body }) => { try { return await api.agents.launch({ jobDir: body.jobDir, brief: body.brief || 'x' }); } catch (e) { throw Object.assign(e, { code: e.code }); } });
  api.routes.get('/mine', () => ({ runs: api.agents.running() }));
  api.routes.post('/touch', ({ body }) => ({ touched: api.agents.touch(body.runId) }));
  api.routes.get('/listen', () => { api.agents.onExit(() => { globalThis.__agentExits = (globalThis.__agentExits || 0) + 1; }); return { ok: true }; });
  api.routes.get('/has', async () => ({ keys: Object.keys(api.agents).sort() }));
}` });
    host = await createHost({ root: copy.root, port, agents, pluginDirs: { builtinDir, userDir: join(top, 'user'), packagesDir: join(top, 'packages') }, stateDir: join(top, 'state'), home: top });
    await host.listen();
  });
  after(async () => { await new Promise((d) => host.server.close(d)); undo(); copy.done(); rmSync(top, { recursive: true, force: true }); });

  it('GET /api/agents lists the stand-in as found', async () => {
    const j = await (await ask('/api/agents')).json();
    const c = j.agents.find((a) => a.id === 'claude');
    assert.equal(c.found, true); assert.equal(c.version, '1.2.3'); assert.equal(c.confined, false); assert.deepEqual(j.running, []);
  });
  it('POST /api/agents/test needs Origin and JSON', async () => {
    assert.equal((await post('/api/agents/test', { id: 'claude' }, { 'Content-Type': 'application/json', Origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/api/agents/test', { id: 'claude' }, { Origin: origin })).status, 403);
    const r = await post('/api/agents/test', { id: 'claude' });
    assert.equal(r.status, 200); const j = await r.json();
    assert.equal(j.result.ok, true); assert.equal(j.agents.find((a) => a.id === 'claude').ready, true);
    assert.equal((await (await ask('/api/agent')).json()).default, 'claude');
  });
  it('add, default and remove answer the list; a bad one answers 400 with { error }', async () => {
    const added = await post('/api/agents/add', { id: 'mine', label: 'Mine', command: ['node', '-v'] });
    assert.equal(added.status, 200); assert.ok((await added.json()).agents.some((a) => a.id === 'mine' && a.custom));
    const bad = await post('/api/agents/add', { id: 'Bad Id', label: 'x', command: ['node'] });
    assert.equal(bad.status, 400); assert.match((await bad.json()).error, /lowercase/);
    assert.equal((await post('/api/agents/default', { id: 'nope' })).status, 400);
    assert.equal((await post('/api/agents/default', { id: 'mine' })).status, 200);
    const gone = await (await post('/api/agents/remove', { id: 'mine' })).json();
    assert.ok(!gone.agents.some((a) => a.id === 'mine'));
    assert.deepEqual(await (await post('/api/agents/stop', { runId: 'nothing' })).json(), { stopped: false });
  });
  it('a plugin\'s api.agents.launch refuses a job folder outside the reviews folder', async () => {
    assert.deepEqual(Object.keys(await (await ask('/api/p/nfgames.runner/has')).json()).length, 1);
    assert.deepEqual((await (await ask('/api/p/nfgames.runner/has')).json()).keys, ['defaultAgent', 'launch', 'list', 'onExit', 'running', 'staleRun', 'stop', 'touch']);
    const r = await post('/api/p/nfgames.runner/go', { jobDir: join(top, 'elsewhere') });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /reviews folder/);
    const sneaky = await post('/api/p/nfgames.runner/go', { jobDir: `${host.project.reviewsDir}-other` });   // a sibling that shares the prefix
    assert.equal(sneaky.status, 400);
  });
  it('GET /api/agents/log returns the run\'s readable words from a byte offset of agent.log, also after the run has ended', async () => {
    const jobDir = join(top, 'job1'); mkdirSync(jobDir, { recursive: true });
    const { runId } = await agents.launch({ agent: 'claude', jobDir, brief: 'go' });
    for (let i = 0; i < 200 && agents.running().length; i++) await new Promise((r) => setTimeout(r, 50));
    const raw = readFileSync(join(jobDir, 'agent.log'), 'utf8'); assert.match(raw, /"type":"assistant"/);   // the log keeps the raw stream
    const all = await (await ask(`/api/agents/log?runId=${runId}&from=0`)).json();
    assert.equal(all.text, 'hello log\n'); assert.equal(all.next, Buffer.byteLength(raw));
    assert.deepEqual(await (await ask(`/api/agents/log?runId=${runId}&from=${all.next}`)).json(), { text: '', next: all.next });
    assert.equal((await ask('/api/agents/log?runId=unknown&from=0')).status, 404);
    assert.equal((await ask('/api/agents/log?from=0')).status, 404);
  });
  it('a plugin\'s api.agents.running() lists only its own live runs, and touch(runId) marks a run as active', async () => {
    const mine = join(host.project.reviewsDir, 'plugin-job'), other = join(top, 'other-job'); mkdirSync(other, { recursive: true });
    const theirs = await agents.launch({ agent: 'claude', jobDir: other, brief: 'sleep' });
    const r = await post('/api/p/nfgames.runner/go', { jobDir: mine, brief: 'sleep' }); assert.equal(r.status, 200); const { runId } = await r.json();
    try {
      const listed = (await (await ask('/api/p/nfgames.runner/mine')).json()).runs;
      assert.deepEqual(listed.map((x) => x.runId), [runId]); assert.equal(listed[0].label, 'nfgames.runner');
      assert.deepEqual(await (await post('/api/p/nfgames.runner/touch', { runId })).json(), { touched: true });
      assert.deepEqual(await (await post('/api/p/nfgames.runner/touch', { runId: 'nope' })).json(), { touched: false });
    } finally { agents.stop(theirs.runId); agents.stop(runId); await settle(agents); }
    assert.deepEqual((await (await ask('/api/p/nfgames.runner/mine')).json()).runs, []);
  });
  it('a plugin onExit listener is removed when the plugin is turned off', async () => {
    await ask('/api/p/nfgames.runner/listen'); globalThis.__agentExits = 0;
    const run = async (n) => { const jobDir = join(top, n); mkdirSync(jobDir, { recursive: true }); await agents.launch({ agent: 'claude', jobDir, brief: 'go' }); await settle(agents); };
    await run('job2'); assert.equal(globalThis.__agentExits, 1);
    assert.equal((await post('/api/plugins/nfgames.runner/disable')).status, 200);
    await run('job3'); assert.equal(globalThis.__agentExits, 1);
  });
  it('testing an unknown agent answers 400', async () => {
    assert.equal((await post('/api/agents/test', { id: 'nope' })).status, 400);
  });
});
