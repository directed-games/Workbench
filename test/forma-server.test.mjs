// Build in Forma over HTTP (plugins/forma-workflow/server.mjs): a build starts the agent, each cycle runs in the workbench,
// checkpoints wait for the user. Never a real agent or engine: the agent is a custom agent (a Node script) that runs the real
// bin/forma-cycle.mjs against the real request loop, as its brief says; forma, forma-ref and python are stand-ins found by
// findEngines in a model-workflow folder made here; jolteon, bonedry and hullyeah are only files there (nothing runs them).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHost } from '../src/host.mjs';
import { createAgents } from '../src/agents.mjs';
import { newDraft, startRound, settleRound, pickConcept, approveConcept, viewPrompt, pickView, approveViews } from '../plugins/model-maker/draft.mjs';
import { REPO, WINDOWS, fakeCommand, removeWhenFree, sampleCopy } from './helpers.mjs';

const X = WINDOWS ? '.exe' : '';
const FORMA = `#!/usr/bin/env node
;(function () {
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), out = a[a.indexOf('--out') + 1], file = a[a.length - 1];
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['forma', ...a]) + '\\n');
const src = fs.readFileSync(file, 'utf8');
if (src.includes('SLOW')) { fs.writeFileSync(path.join(path.dirname(process.env.FAKE_LOG), 'slow.pid'), String(process.pid)); setInterval(() => {}, 1000); return; }
fs.writeFileSync(out, 'GLB:' + src); process.stdout.write('OK parts=1\\n');
})();
`;
const FORMA_REF = `#!/usr/bin/env node
;(function () {
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), out = a[a.indexOf('--out') + 1];
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['forma-ref', ...a]) + '\\n');
if (a[0] === 'measure') { process.stdout.write(JSON.stringify({ pairs: [{ a: 'front', b: 'back', mirrored_iou: 0.97 }], warnings: ['top: a test warning'] })); return; }
const refs = a[1], said = fs.existsSync(path.join(refs, 'front.png')) ? Number(fs.readFileSync(path.join(refs, 'front.png'), 'utf8')) : NaN;
fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'sheet.png'), 'png');
process.stdout.write(JSON.stringify({ views: [{ name: 'front', iou: Number.isFinite(said) ? said : 0.8, missing_at: [], extra_at: [] }, { name: 'left', iou: 0.6, missing_at: [], extra_at: [] }], mean_iou: 0.7 }));
})();
`;
const PYTHON = `#!/usr/bin/env node
;(function () {
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
if (a[0] === '-c') return;                                            // the numpy and Pillow probe
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['python', ...a]) + '\\n');
const i = a.findIndex((x) => /\\.glb$/.test(x)), out = a[i + 1]; fs.mkdirSync(out, { recursive: true });
for (const v of ['front', 'back', 'left', 'right', 'hero']) fs.writeFileSync(path.join(out, v + '.png'), 'png');
})();
`;
// The agent: READY for the agent test; otherwise it takes the next list of steps from plan.json and does them with the
// commands its brief gives (write the script, a round, finish, or hold until it is stopped), stopping where NEXT says so
// (or, with linger, staying alive there as a misbehaving agent would).
const AGENT = `
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
(function () {
const [planFile, briefFile] = process.argv.slice(2), brief = fs.readFileSync(briefFile, 'utf8');
if (brief.includes('Reply with the single word')) { console.log('READY'); return; }
const log = (t) => fs.appendFileSync(path.join(path.dirname(planFile), 'agent-out.log'), t + '\\n');
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8')), steps = plan.queue.shift() || []; fs.writeFileSync(planFile, JSON.stringify(plan));
log('START in ' + process.cwd());
const hold = () => setInterval(() => {}, 1000);
if (steps[0] && steps[0].hold) return hold();
const m = /"([^"]+forma-cycle\\.mjs)" round (\\S+) --stage <stage>[^\\n]*--project "([^"]+)"/.exec(brief), script = /Your script is "([^"]+)"/.exec(brief);
if (!m || !script) { log('the brief has no round command'); process.exit(9); }
for (const s of steps) {
  if (s.write !== undefined) { fs.writeFileSync(script[1], s.write); continue; }
  if (s.waitFor) { const f = path.join(path.dirname(planFile), s.waitFor), t = new Int32Array(new SharedArrayBuffer(4)); while (!fs.existsSync(f)) Atomics.wait(t, 0, 0, 50); continue; }
  if (s.hold) return hold();
  const args = s.finish ? ['finish', m[2], '--summary', s.finish] : ['round', m[2], '--stage', s.round, '--note', s.note || 'a change'];
  const r = spawnSync(process.execPath, [m[1], ...args, '--project', m[3]], { encoding: 'utf8', windowsHide: true });
  log(r.stdout + r.stderr); console.log(r.stdout.trim().split('\\n').at(-1));
  if (s.finish || /NEXT: (checkpoint|out of cycles)/.test(r.stdout)) { if (s.linger) return hold(); break; }
}
})();
`;
const PNG = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
const SHOT = (tag) => `data:image/png;base64,${PNG(tag).toString('base64')}`;
/** A pin as the viewer sends it. */
const PIN = (note, tag = 'shot') => ({ note, position: [0.1, -0.2, 0.3], normal: [0, -1, 0], mesh: 'door__brass', material: 'brass', uv: null, camera: { position: [1, -2, 1], target: [0, 0, 0.3], fov: 45 }, screenshot: SHOT(tag), refs: [] });
const ENDED_PINS = 'The build has ended: pins go to a review instead.';
const FORM = { kind: 'object', length: 0.6, moves: 'the door hinges on its left side', notes: 'keep the glass clear', cycles: 12, checkpoints: true, agent: 'fake' };
const GRANTS = ['nfgames.forma-workflow/forma#cycle', 'nfgames.forma-workflow/forma#finish'];
const CHANGING = 'The build is changing: try again in a moment.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A draft with an approved concept and views, as the New model step leaves it. */
function fakeDraft(root, slug = 'lantern', name = 'Brass lantern') {
  const img = (folder) => `.nfgames/images/${folder}/image-1.png`;
  let d = newDraft({ slug, name, description: `a small ${name}` });
  ({ draft: d } = startRound(d, 'concept', { prompt: 'p', count: 1, folder: 'c1', at: 1 }));
  d = approveConcept(pickConcept(settleRound(d, 'concept', d.concept.rounds[0].id, { images: [img('c1')] }), img('c1')));
  for (const v of d.views.list) {
    let r; ({ draft: d, round: r } = startRound(d, v, { prompt: viewPrompt(d, v), count: 1, folder: `v-${v}`, at: 2 }));
    d = pickView(settleRound(d, v, r.id, { images: [img(`v-${v}`)] }), v, img(`v-${v}`));
  }
  d = approveViews(d);
  const dir = join(root, '.nfgames', 'drafts', slug);
  mkdirSync(join(dir, 'views'), { recursive: true });
  writeFileSync(join(dir, 'draft.json'), `${JSON.stringify(d, null, 2)}\n`);
  writeFileSync(join(dir, 'concept.png'), PNG('concept'));
  for (const v of d.views.list) writeFileSync(join(dir, 'views', `${v}.png`), PNG(v));
}

describe('Build in Forma', () => {
  const port = 25393 + (process.pid % 500), origin = `http://127.0.0.1:${port}`, P = '/api/p/nfgames.forma-workflow';
  const launches = [], touches = [], undo = [], env = {};
  let top, copy, host, real, root, reviews, slowLaunch = 0;
  const json = async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) });
  const get = (p) => fetch(`${origin}${P}${p}`).then(json);
  const post = (p, body, base = P) => fetch(`${origin}${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) }).then(json);
  const call = (action, input = {}) => post('/services/call', { key: 'nfgames.forma-workflow/forma', action, input, confirmed: true }, '/api');
  async function until(fn, what, ms = 40000) {
    for (const end = Date.now() + ms; ;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(50); }
  }
  const build = async (id) => { const r = await get(`/build?id=${id}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  /** The build once its agent has gone and it no longer works. */
  const settled = (id) => until(async () => { const b = await build(id); return !b.running && b.status.state !== 'working' ? b : null; }, `build ${id} to settle`);
  const stopped = (id) => until(async () => !(await build(id)).running, `the agent of ${id} to stop`);
  const said = () => (existsSync(join(top, 'agent-out.log')) ? readFileSync(join(top, 'agent-out.log'), 'utf8') : '');
  const calls = () => readFileSync(join(top, 'calls.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const plan = (queue) => writeFileSync(join(top, 'plan.json'), JSON.stringify({ queue }));
  /** A new build of a draft (the lantern), in a fresh model folder unless `keep`; `queue` is what the agent does at each launch. */
  async function start(form, queue, { slug = 'lantern', keep = false } = {}) {
    if (!keep) await removeWhenFree(join(root, 'models'));   // Windows lets go of a stopped agent's folder a moment after it ends
    rmSync(join(top, 'agent-out.log'), { force: true }); plan(queue);
    const r = await post('/build', { slug, form });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.runId);
    return r.body;
  }
  /** Writes a request in job `id`'s requests folder as forma-cycle does, and waits for an answer `done` accepts (by default, a final one). */
  async function request(id, action, input, done = (a) => typeof a.ok === 'boolean') {
    const token = JSON.parse(readFileSync(join(reviews, '.session.json'), 'utf8')).token, dir = join(reviews, id, 'requests');
    mkdirSync(dir, { recursive: true });
    const name = `${action}-t-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`, answer = join(dir, `${name}.answer.json`);
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ token, service: 'nfgames.forma-workflow/forma', action, input }));
    return until(() => { try { const a = JSON.parse(readFileSync(answer, 'utf8')); return done(a) ? a : null; } catch { return null; } }, `the answer to ${action}`);
  }

  before(async () => {
    top = realpathSync(mkdtempSync(join(tmpdir(), 'nfgames-forma-srv-'))); copy = sampleCopy(); root = copy.root;
    for (const k of ['FAKE_LOG', 'FORMA_CYCLE_POLL_MS', 'FORMA_PROGRESS_MS']) env[k] = process.env[k];
    process.env.FORMA_PROGRESS_MS = '100';   // a running round rewrites its waiting answer this often
    process.env.FAKE_LOG = join(top, 'calls.log'); process.env.FORMA_CYCLE_POLL_MS = '50';
    // the model-workflow folder findEngines reads: forma and forma-ref are stand-ins, the rest only need to be there
    const wf = join(top, 'workflow'), release = join(wf, 'forma-directed', 'target', 'release');
    undo.push(fakeCommand(release, 'forma', FORMA), fakeCommand(release, 'forma-ref', FORMA_REF), fakeCommand(join(top, 'py'), 'python', PYTHON));
    for (const n of ['jolteon', 'bonedry', 'hullyeah']) { mkdirSync(join(wf, n, 'target', 'release'), { recursive: true }); writeFileSync(join(wf, n, 'target', 'release', `${n}${X}`), ''); }
    mkdirSync(join(wf, 'forma-directed', 'workflow'), { recursive: true });
    for (const s of ['lit_review.py', 'glb_components.py', 'glb_yaw.py', 'gltf_motion.py']) writeFileSync(join(wf, 'forma-directed', 'workflow', s), '');
    const state = join(top, 'state'); mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'plugin-settings.json'), JSON.stringify({ 'nfgames.forma-workflow': { workflowDir: wf, python: join(top, 'py', `python${X}`) } }));
    fakeDraft(root); fakeDraft(root, 'teapot', 'Teapot');
    // the agents, with every launch's options and every touch kept for the tests to read, and a launch slowed when a test asks
    real = createAgents({ stateDir: state });
    const agents = { ...real, launch: async (o) => { launches.push(o); if (slowLaunch) await sleep(slowLaunch); return real.launch(o); }, touch: (runId) => { touches.push(runId); return real.touch(runId); } };
    writeFileSync(join(top, 'agent.cjs'), AGENT);
    real.addCustom({ id: 'fake', label: 'Fake agent', command: [process.execPath, join(top, 'agent.cjs'), join(top, 'plan.json'), '{brief}'] });
    assert.equal((await real.test('fake')).ok, true); real.setDefault('fake');
    host = await createHost({ root, port, agents, requestInterval: 50, pluginDirs: { builtinDir: join(REPO, 'plugins'), userDir: join(top, 'user'), packagesDir: join(top, 'packages') }, stateDir: state, home: top, securityBin: null });
    await host.listen(); reviews = host.project.reviewsDir;
  });
  after(async () => {
    await new Promise((d) => host.server.close(d));
    for (const u of undo.reverse()) u();
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await removeWhenFree(copy.root); await removeWhenFree(top);
  });

  it('status says the engines are ready', async () => {
    const r = await call('status');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.ready, true); assert.equal(r.body.result.gpu, false);
    assert.ok(['forma', 'formaRef', 'jolteon', 'python', 'scripts'].every((id) => r.body.result.checks.some((c) => c.id === id && c.ok)), JSON.stringify(r.body.result.checks));
    assert.equal(typeof r.body.result.dir, 'string', 'status names the model-workflow folder it looked in');
  });

  it('POST /build launches the agent and two cycles are recorded', async () => {
    const { id } = await start({ ...FORM, checkpoints: false }, [[{ round: 'blockout', note: 'first masses' }, { round: 'blockout', note: 'second pass' }]]);
    const jobDir = join(reviews, id), own = join(root, '.nfgames', 'builds', id), l = launches.at(-1);
    // the agent gets the job folder and works in the model's folder; never the workbench's own copy of the references
    assert.equal(l.jobDir, jobDir); assert.equal(l.workdir, join(root, 'models', 'lantern')); assert.deepEqual(l.addDirs, [jobDir]);
    assert.deepEqual(l.grants, GRANTS); assert.equal(l.label, 'Build: Brass lantern'); assert.equal(l.agent, 'fake');
    assert.ok(!l.brief.includes(own), 'the brief does not name the workbench\'s own folder');
    assert.equal(l.brief, JSON.parse(readFileSync(join(own, 'job.json'), 'utf8')).brief);
    assert.match(l.brief, /top: a test warning/, 'the reference check ran and its warnings are in the brief');
    const b = await settled(id);
    assert.equal(b.status.cycles.length, 2); assert.deepEqual(b.status.cycles.map((c) => c.note), ['first masses', 'second pass']);
    assert.equal(b.status.state, 'failed', 'an agent that exits while working leaves the build failed'); assert.match(b.status.summary, /stopped before finishing/);
    assert.equal(JSON.parse(readFileSync(join(own, 'cycles.json'), 'utf8')).length, 2);
    assert.equal(JSON.parse(readFileSync(join(jobDir, 'status.json'), 'utf8')).cycles.length, 2, 'status.json mirrors the cycles');
    assert.match(said(), /cycle 1 of 12, stage blockout, note: first masses/); assert.match(said(), /cycle 2 of 12/); assert.match(said(), /NEXT: continue/);
    assert.match(said(), new RegExp(`START in ${join(root, 'models', 'lantern').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`));
    assert.ok(existsSync(join(root, 'models', 'lantern', 'lantern.cycles', '2', 'cycle.json')));
    // the round names the folder it kept the cycle in, and the sheet, the hero and the script by their whole paths
    const kept = join(root, 'models', 'lantern', 'lantern.cycles', '1');
    for (const s of [`kept in "${kept}"`, `sheet "${join(kept, 'compare', 'sheet.png')}"`, `hero "${join(kept, 'lit', 'hero.png')}"`, `script "${join(kept, 'lantern.forma')}"`]) assert.ok(said().includes(s), s);
    assert.equal(b.status.cycles[0].folder, kept);
    assert.deepEqual(Object.keys(b.status.cycles[0].times), ['build', 'score', 'render'], 'the record says how long each step took');

    // the files of the build, by cycle and view, from the workbench's own copies; nothing else
    const file = (q) => fetch(`${origin}${P}/build/file?id=${encodeURIComponent(id)}&${q}`);
    const render = await file('cycle=1&view=front');
    assert.equal(render.status, 200); assert.equal(render.headers.get('content-type'), 'image/png'); assert.equal(await render.text(), 'png');
    assert.deepEqual(Buffer.from(await (await file('ref=front')).arrayBuffer()), PNG('front'));
    assert.deepEqual(Buffer.from(await (await file('ref=concept')).arrayBuffer()), PNG('concept'));
    assert.equal(await (await file('cycle=2&view=sheet')).text(), 'png');
    assert.equal((await file('cycle=2&view=script')).status, 200);
    for (const q of ['cycle=1&view=top', 'cycle=9&view=front', 'cycle=0&view=front', 'cycle=1.5&view=front', 'cycle=x&view=front', 'cycle=1&view=cycle.json', 'cycle=1&view=../../job', 'cycle=1',
      'ref=refs', 'ref=../job', 'ref=three-quarter', 'path=models/lantern/lantern.cycles/1/lit/front.png', 'path=models/lantern/lantern.refs/front.png', ''])
      assert.equal((await file(q)).status, 404, q);
    assert.equal((await fetch(`${origin}${P}/build/file?id=nobody&ref=front`)).status, 404);

    // builds are listed by the plugin, and left out of the review jobs
    const list = (await get('/builds')).body;
    assert.ok(Array.isArray(list)); const row = list.find((x) => x.id === id);
    assert.deepEqual({ ...row }, { id, name: 'Brass lantern', slug: 'lantern', draft: 'lantern', dir: 'models/lantern', state: 'failed', cycles: 2, max: 12, stage: 'blockout', mean: 0.7, changed: null });
    assert.ok(!(await (await fetch(`${origin}/api/reviews`)).json()).reviews.some((r) => r.id === id));
  });

  it('a new build of a model whose build has ended keeps the old cycle folders and numbers its own after them', async () => {
    const first = await start({ ...FORM, checkpoints: false }, [[{ round: 'blockout', note: 'from the first build' }]]);
    await settled(first.id);
    const second = await start({ ...FORM, checkpoints: false }, [[{ round: 'blockout', note: 'from the second build' }]], { keep: true });
    const b = await settled(second.id);
    assert.equal(b.status.cycles.length, 1); assert.equal(b.status.cycles[0].n, 1); assert.match(said(), /cycle 1 of 12/);
    assert.equal(b.status.cycles[0].script, 'models/lantern/lantern.cycles/2/lantern.forma'); assert.equal(b.job.cycles.offset, 1);
    const note = (n) => JSON.parse(readFileSync(join(root, 'models', 'lantern', 'lantern.cycles', String(n), 'cycle.json'), 'utf8')).note;
    assert.equal(note(1), 'from the first build'); assert.equal(note(2), 'from the second build');
    // the agent is told the real folder of its cycle 1, which is the model's folder 2, never the earlier build's 1
    const real2 = join(root, 'models', 'lantern', 'lantern.cycles', '2');
    assert.equal(b.status.cycles[0].folder, real2);
    assert.ok(said().includes(`kept in "${real2}"`), said()); assert.ok(said().includes(`sheet "${join(real2, 'compare', 'sheet.png')}"`));
    assert.ok(!said().includes(join(root, 'models', 'lantern', 'lantern.cycles', '1')), 'nothing points at the earlier build\'s folder');
    // the Build tab shows this build's cycle 1 from its own copy
    assert.equal((await fetch(`${origin}${P}/build/file?id=${second.id}&cycle=1&view=front`)).status, 200);
  });

  it('the pictures the user judges are the workbench\'s own copies: an agent that rewrites them after the round changes nothing', async () => {
    const { id } = await start({ ...FORM, checkpoints: false }, [[{ write: 'a = box(1,1,1)\n' }, { round: 'blockout', note: 'one' }]]);
    const b = await settled(id), c = b.status.cycles[0], at = join(root, 'models', 'lantern', 'lantern.cycles', '1'), m = join(root, 'models', 'lantern');
    assert.match(c.glbSha256, /^[0-9a-f]{64}$/);
    for (const f of [join(at, 'lit', 'front.png'), join(at, 'compare', 'sheet.png'), join(at, 'lantern.forma'), join(m, 'lantern.refs', 'front.png')]) writeFileSync(f, 'doctored');
    const file = (q) => fetch(`${origin}${P}/build/file?id=${id}&${q}`).then((r) => r.text());
    assert.equal(await file('cycle=1&view=front'), 'png'); assert.equal(await file('cycle=1&view=sheet'), 'png');
    assert.equal(await file('cycle=1&view=script'), 'a = box(1,1,1)\n'); assert.equal(await file('ref=front'), PNG('front').toString());
    // the model file: the build says when it is no longer what the last cycle made
    const row = async () => (await get('/builds')).body.find((x) => x.id === id);
    assert.equal((await row()).changed, null);
    writeFileSync(join(m, 'lantern.glb'), 'GLB: made by hand');
    assert.equal((await row()).changed, 1);
  });

  it('a planted folder with a huge number in .cycles does not push the numbering past 1e6', async () => {
    const first = await start({ ...FORM, checkpoints: false }, [[{ round: 'blockout', note: 'from the first build' }]]);
    await settled(first.id);
    mkdirSync(join(root, 'models', 'lantern', 'lantern.cycles', '99999999999999999999'), { recursive: true });
    mkdirSync(join(root, 'models', 'lantern', 'lantern.cycles', '1000001'));
    const second = await start({ ...FORM, checkpoints: false }, [[{ hold: true }]], { keep: true });
    assert.equal((await build(second.id)).job.cycles.offset, 1, 'folders numbered above 1e6 are not counted');
    assert.equal((await post('/build/stop', { id: second.id })).status, 200); await stopped(second.id);
  });

  it('a cycle after blockout with a new stage sets needs-input and approve resumes the agent with the history', async () => {
    const { id } = await start(FORM, [[{ round: 'blockout', note: 'first masses' }, { round: 'parts', note: 'door split off' }], [{ finish: 'matched the outline' }]]);
    const jobDir = join(reviews, id);
    let b = await settled(id);
    assert.equal(b.status.state, 'needs-input'); assert.equal(b.status.question, 'Checkpoint after blockout: approve to go on, or send back with notes.');
    assert.equal(b.status.stage, 'parts'); assert.equal(b.status.cycles.length, 2);
    assert.match(said(), /NEXT: checkpoint, write nothing more and exit/);
    const waiting = await call('cycle', { job: id, stage: 'parts', note: 'x' });
    assert.equal(waiting.status, 409); assert.equal(waiting.body.error, 'The build is waiting for the user.');
    writeFileSync(join(jobDir, 'pins.json'), JSON.stringify([{ n: 1, note: 'the hinge is on the wrong side', point: [0.1, 0, 0.3], mesh: 'door__brass', screenshot: 'pin-1.png' }]));
    // the old agent may never have shown an answer (it was killed): the new one is told the history in its brief instead, so
    // every answered request is marked delivered before it starts, and its first round sends a new request
    const req = join(jobDir, 'requests'), answered = () => readdirSync(req).filter((f) => f.endsWith('.answer.json') && typeof JSON.parse(readFileSync(join(req, f), 'utf8')).ok === 'boolean');
    for (const f of readdirSync(req).filter((x) => x.endsWith('.delivered'))) rmSync(join(req, f));
    const had = answered(); assert.ok(had.length >= 2);

    const ap = await post('/build/approve', { id, notes: 'raise the roof a little' });
    assert.equal(ap.status, 200, JSON.stringify(ap.body)); assert.ok(ap.body.runId);
    for (const f of had) assert.ok(existsSync(join(req, f.replace(/\.answer\.json$/, '.delivered'))), `${f} is marked delivered`);
    const brief = readFileSync(join(jobDir, 'brief.md'), 'utf8');
    for (const s of [`round ${id} --stage <stage>`, 'Cycles so far (2 of 12)', 'first masses', 'door split off', 'Approved: go on to the next stage', 'raise the roof a little', 'the hinge is on the wrong side', 'door__brass'])
      assert.ok(brief.includes(s), s);
    assert.ok(brief.indexOf('Cycles so far') > brief.indexOf(`round ${id}`), 'the brief again, then what happened');
    assert.deepEqual(launches.at(-1).addDirs, [jobDir]); assert.deepEqual(launches.at(-1).grants, GRANTS);
    assert.ok(JSON.parse(readFileSync(join(jobDir, 'pins.json'), 'utf8')).every((p) => p.read === true), 'the pins handed on are marked read');

    b = await settled(id);
    assert.equal(b.status.state, 'needs-input', 'finish with checkpoints on waits for the user'); assert.match(b.status.question, /approve to finish/);
    assert.equal(b.status.summary, 'matched the outline');
    const done = await post('/build/approve', { id });
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.state, 'done');
    b = await build(id); assert.equal(b.status.state, 'done'); assert.equal(b.running, false);
    assert.equal(JSON.parse(readFileSync(join(jobDir, 'status.json'), 'utf8')).state, 'done');
    const ended = await post('/build/settings', { id, max: 20 });
    assert.equal(ended.status, 409); assert.equal(ended.body.error, 'The build has ended.');
  });

  it('two approves at once start one agent, and the build ends up working', async () => {
    const { id } = await start(FORM, [[{ round: 'blockout' }, { round: 'parts' }], [{ hold: true }]]);
    assert.equal((await settled(id)).status.state, 'needs-input');
    const before = launches.length;
    slowLaunch = 1000;                                                  // the first approve holds the build while the second arrives
    const both = await Promise.all([post('/build/approve', { id }), post('/build/approve', { id })]).finally(() => { slowLaunch = 0; });
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.body)));
    assert.equal(both.find((r) => r.status === 409).body.error, CHANGING, 'the second is refused while the first holds the build');
    const b = await until(async () => { const x = await build(id); return x.running ? x : null; }, 'the agent to run');
    assert.equal(b.status.state, 'working'); assert.equal(launches.length, before + 1);
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
  });

  it('an agent that lingers after its checkpoint is replaced on approve, and the build does not fail', async () => {
    const { id } = await start(FORM, [[{ round: 'blockout' }, { round: 'parts', linger: true }], [{ finish: 'done after the one that lingered' }]]);
    await until(async () => { const x = await build(id); return x.status.state === 'needs-input' && x.running ? x : null; }, 'the checkpoint, with the agent still there');
    const before = launches.length;
    const ap = await post('/build/approve', { id, notes: 'go on' });
    assert.equal(ap.status, 200, JSON.stringify(ap.body)); assert.deepEqual(ap.body, { ok: true, id, resuming: true });
    await until(() => launches.length === before + 1, 'the new agent');
    const b = await settled(id);
    assert.equal(b.status.state, 'needs-input'); assert.match(b.status.question, /approve to finish/); assert.equal(b.status.summary, 'done after the one that lingered');
    assert.match(readFileSync(join(reviews, id, 'brief.md'), 'utf8'), /go on/);
    assert.equal((await post('/build/approve', { id })).body.state, 'done');
  });

  it('turning checkpoints off while waiting resumes the build', async () => {
    const { id } = await start(FORM, [[{ round: 'blockout' }, { round: 'parts' }], [{ round: 'parts', note: 'after the checkpoint' }, { finish: 'all of it' }]]);
    assert.equal((await settled(id)).status.state, 'needs-input');
    const s = await post('/build/settings', { id, checkpoints: false });
    assert.equal(s.status, 200, JSON.stringify(s.body)); assert.ok(s.body.runId);
    for (const f of [join(reviews, id, 'job.json'), join(root, '.nfgames', 'builds', id, 'job.json')]) assert.equal(JSON.parse(readFileSync(f, 'utf8')).checkpoints, false, f);
    const b = await settled(id);
    assert.equal(b.status.state, 'done'); assert.equal(b.status.cycles.length, 3); assert.equal(b.status.summary, 'all of it');
  });

  it('out of cycles asks; more cycles carry on with the stage; approve finishes the job done', async () => {
    const { id } = await start({ ...FORM, cycles: 2 }, [[{ round: 'blockout' }, { round: 'blockout' }, { round: 'blockout', note: 'never sent' }], [{ round: 'blockout', note: 'the added one' }], [{ round: 'blockout' }, { round: 'blockout' }]]);
    let b = await settled(id);
    assert.equal(b.status.state, 'needs-input'); assert.equal(b.status.question, 'Out of cycles: approve to finish, or add cycles.'); assert.equal(b.status.cycles.length, 2);
    assert.match(said(), /cycle 2 of 2/); assert.match(said(), /NEXT: out of cycles, write nothing more and exit/); assert.doesNotMatch(said(), /never sent/);
    const back = await post('/build/send-back', { id, notes: 'more' });
    assert.equal(back.status, 409, 'nothing to send back to with no cycles left');
    const more = await post('/build/approve', { id, addCycles: 1 });
    assert.equal(more.status, 200, JSON.stringify(more.body)); assert.ok(more.body.runId);
    assert.match(readFileSync(join(reviews, id, 'brief.md'), 'utf8'), /Approved: carry on with blockout, 1 more cycle\./);
    b = await settled(id);
    assert.equal(b.status.question, 'Out of cycles: approve to finish, or add cycles.'); assert.equal(b.status.cycles.length, 3); assert.match(said(), /cycle 3 of 3/);
    // Max cycles raised first, then approve with none added: it carries on with the cycles there now are
    assert.equal((await post('/build/settings', { id, max: 5 })).status, 200);
    const raised = await post('/build/approve', { id });
    assert.equal(raised.status, 200, JSON.stringify(raised.body)); assert.ok(raised.body.runId);
    assert.match(readFileSync(join(reviews, id, 'brief.md'), 'utf8'), /Approved: carry on with blockout, 2 more cycles\./);
    b = await settled(id); assert.equal(b.status.cycles.length, 5); assert.equal(b.status.question, 'Out of cycles: approve to finish, or add cycles.');
    const ap = await post('/build/approve', { id });
    assert.equal(ap.status, 200, JSON.stringify(ap.body)); assert.equal(ap.body.state, 'done');
    const after = await build(id); assert.equal(after.status.state, 'done'); assert.equal(after.running, false);
  });

  it('the cycle count and the scores come from the workbench\'s own record, never the agent\'s files', async () => {
    const { id } = await start(FORM, [[{ hold: true }]]);
    const jobDir = join(reviews, id), own = join(root, '.nfgames', 'builds', id);
    await until(async () => (await build(id)).running, 'the agent to run'); writeFileSync(join(top, 'calls.log'), '');
    writeFileSync(join(jobDir, 'pins.json'), JSON.stringify([{ n: 1, note: 'nose too long', point: [0, -0.3, 0.2], mesh: 'body__brass', screenshot: 'pin-1.png' }]));
    const one = await call('cycle', { job: id, stage: 'parts', note: 'one' });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.result.record.n, 1); assert.equal(one.body.result.left, 11); assert.equal(one.body.result.decision.next, 'continue');
    assert.deepEqual(one.body.result.pins.map((p) => p.note), ['nose too long']);
    // the agent rewrites its copies: a bigger budget, more cycles, a better state, better references
    const job = JSON.parse(readFileSync(join(jobDir, 'job.json'), 'utf8'));
    writeFileSync(join(jobDir, 'job.json'), JSON.stringify({ ...job, cycles: { max: 60 }, checkpoints: false }));
    writeFileSync(join(jobDir, 'status.json'), JSON.stringify({ state: 'working', stage: 'detail', cycles: Array.from({ length: 9 }, (_, i) => ({ n: i + 1, stage: 'detail' })) }));
    writeFileSync(join(root, 'models', 'lantern', 'lantern.refs', 'front.png'), '0.99');
    // a stage that goes backwards (parts, then blockout) is only recorded
    const two = await call('cycle', { job: id, stage: 'blockout', note: 'two' });
    assert.equal(two.status, 200, JSON.stringify(two.body));
    assert.equal(two.body.result.record.n, 2); assert.equal(two.body.result.left, 10); assert.deepEqual(two.body.result.pins, []); assert.equal(two.body.result.decision.next, 'continue');
    assert.equal(two.body.result.record.scores.front, 0.8, 'scored against the workbench\'s copy of the references');
    assert.ok(calls().filter((c) => c[0] === 'forma-ref' && c[1] === 'compare').every((c) => c[2] === join(own, 'refs')));
    const status = JSON.parse(readFileSync(join(jobDir, 'status.json'), 'utf8'));
    assert.deepEqual(status.cycles.map((c) => c.note), ['one', 'two']); assert.equal(status.stage, 'blockout');
    assert.ok(JSON.parse(readFileSync(join(jobDir, 'pins.json'), 'utf8'))[0].read);
    // while it works, Max cycles cannot come down to the cycles used (that would leave it working with none left); and a
    // build with none left (its record changed by hand) refuses a round in words
    const low = await post('/build/settings', { id, max: 2 });
    assert.equal(low.status, 400); assert.equal(low.body.error, 'While the build works, Max cycles must be more than the 2 cycles already used.');
    const ownJob = JSON.parse(readFileSync(join(own, 'job.json'), 'utf8'));
    writeFileSync(join(own, 'job.json'), JSON.stringify({ ...ownJob, cycles: { ...ownJob.cycles, max: 2 } }));
    const none = await call('cycle', { job: id, stage: 'parts', note: 'none left' });
    assert.equal(none.status, 409); assert.equal(none.body.error, 'No cycles are left: write nothing more and exit.');
    writeFileSync(join(own, 'job.json'), JSON.stringify(ownJob));
    // a pins.json over 4 MB has no pins; the workbench's checkpoints hold though the agent's copy says off
    writeFileSync(join(jobDir, 'pins.json'), JSON.stringify([{ n: 2, note: 'x'.repeat(5 * 1024 * 1024) }]));
    const three = await call('cycle', { job: id, stage: 'parts', note: 'three' });
    assert.deepEqual(three.body.result.pins, []); assert.equal(three.body.result.decision.next, 'checkpoint');
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
  });

  it('a cycle waiting for the job slot keeps its agent from being idle', async () => {
    const { id, runId } = await start(FORM, [[{ hold: true }]]);
    await until(async () => (await build(id)).running, 'the agent to run');
    let release; const blocker = host.server.jobs.runSteps({ kind: 'test', label: 'something else', steps: [{ label: 'hold the slot', run: () => new Promise((r) => { release = r; }) }] });
    touches.length = 0;
    const pending = call('cycle', { job: id, stage: 'blockout', note: 'after a wait' });
    await sleep(3600);                                                  // past one busy retry (every 3 s)
    assert.ok(touches.filter((t) => t === runId).length >= 3, `touched at the start, when refused and at the retry: ${JSON.stringify(touches)}`);
    release(); await blocker.done;
    const r = await pending;
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.result.record.n, 1);
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
  });

  it('an agent\'s request is about its own build: naming another is refused, and only cycle and finish are granted', async () => {
    const holds = [[{ hold: true }], [{ hold: true }]];                  // either agent may read the plan first
    const a = await start(FORM, holds);
    const twice = await post('/build', { slug: 'lantern', form: FORM });
    assert.equal(twice.status, 409); assert.equal(twice.body.error, 'This model is already being built: open its build.');
    const b = await start(FORM, holds, { slug: 'teapot', keep: true });
    await until(async () => (await build(a.id)).running && (await build(b.id)).running, 'both agents to run');
    const ownB = join(root, '.nfgames', 'builds', b.id), was = ['cycles.json', 'state.json'].map((f) => readFileSync(join(ownB, f), 'utf8'));
    for (const [action, input] of [['cycle', { job: b.id, stage: 'blockout' }], ['finish', { job: b.id, summary: 'it is done' }]]) {
      const answer = await request(a.id, action, input);
      assert.equal(answer.ok, false, action); assert.equal(answer.error, `This round is for build ${a.id}, not ${b.id}.`, action);
    }
    assert.deepEqual(['cycles.json', 'state.json'].map((f) => readFileSync(join(ownB, f), 'utf8')), was, 'build B is as it was');
    const mine = await request(a.id, 'cycle', { stage: 'blockout', note: 'its own' });   // no job named: its own build
    assert.equal(mine.ok, true, JSON.stringify(mine)); assert.equal(mine.result.record.n, 1);
    // status is not granted: the user is asked
    const asked = await request(a.id, 'status', {}, (x) => x.waiting !== undefined);
    assert.match(asked.waiting, /waiting for the user/);
    const pend = (await (await fetch(`${origin}/api/services/requests`)).json()).requests;
    assert.deepEqual(pend.map((x) => x.action), ['status']);
    assert.equal((await post('/services/requests/answer', { id: pend[0].id, approve: false }, '/api')).status, 200);
    // setup is no service action: even allowed, a request cannot reach it
    await request(a.id, 'setup', {}, (x) => x.waiting !== undefined);
    const ask = (await (await fetch(`${origin}/api/services/requests`)).json()).requests.find((x) => x.action === 'setup');
    await post('/services/requests/answer', { id: ask.id, approve: true }, '/api');
    const refused = await request(a.id, 'setup', {}, (x) => x.ok === false);
    assert.match(refused.error, /no action setup/);
    for (const x of [a, b]) { assert.equal((await post('/build/stop', { id: x.id })).status, 200); await stopped(x.id); }
  });

  it('stop ends the agent, aborts its round and fails the job; a second round meanwhile is refused', async () => {
    rmSync(join(top, 'slow.pid'), { force: true });
    const { id } = await start(FORM, [[{ write: 'SLOW\n' }, { round: 'blockout' }]]);
    const jobDir = join(reviews, id), pidFile = join(top, 'slow.pid');
    await until(() => existsSync(pidFile), 'the round to be building');
    const second = await call('cycle', { job: id, stage: 'blockout' });
    assert.equal(second.status, 409); assert.equal(second.body.error, 'A round is already running for this build.');
    // the running round keeps rewriting its waiting answer (its words, again), so the agent's wait counts from the newest
    const mine = () => readdirSync(join(jobDir, 'requests')).filter((f) => /^cycle-.*\.answer\.json$/.test(f)).map((f) => join(jobDir, 'requests', f))[0];
    const said = await until(() => { const f = mine(); try { const a = JSON.parse(readFileSync(f, 'utf8')); return /^Cycle 1: building, scoring and rendering lit/.test(a.waiting) ? { f, t: statSync(f).mtimeMs } : null; } catch { return null; } }, 'the round to say it is building');
    await until(() => statSync(said.f).mtimeMs > said.t, 'the waiting answer to be written again', 5000);
    // a round asked for through a request meanwhile is answered as one to try again later
    const busyAnswer = await request(id, 'cycle', { stage: 'blockout' });
    assert.deepEqual(busyAnswer, { ok: false, error: 'A round is already running for this build.', retry: true });
    const st = await post('/build/stop', { id });
    assert.equal(st.status, 200, JSON.stringify(st.body));
    const b = await until(async () => { const x = await build(id); return x.running ? null : x; }, 'the agent to stop');
    assert.equal(b.status.state, 'failed'); assert.equal(b.status.summary, 'Stopped by you.'); assert.deepEqual(b.status.cycles, []);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the build program to be killed', 10000);
    assert.ok(!existsSync(join(root, 'models', 'lantern', 'lantern.cycles')), 'nothing was recorded');
    // the agent's request was answered as stopped
    const req = join(jobDir, 'requests');
    await until(() => existsSync(req) && readdirSync(req).some((f) => f.endsWith('.answer.json') && JSON.parse(readFileSync(join(req, f), 'utf8')).error === 'Stopped by the user.'), 'the stopped answer');
    const ended = await call('cycle', { job: id, stage: 'blockout' });
    assert.equal(ended.status, 409); assert.equal(ended.body.error, 'The build has ended.');
    const again = await post('/build/stop', { id });
    assert.equal(again.status, 409); assert.equal(again.body.error, 'The build has ended.');
  });

  it('pins posted to a live build are kept unread and printed by the next cycle', async () => {
    rmSync(join(top, 'go'), { force: true });
    const { id } = await start({ ...FORM, checkpoints: false }, [[{ waitFor: 'go' }, { round: 'blockout', note: 'after the pins' }]]);
    const jobDir = join(reviews, id);
    await until(async () => (await build(id)).running, 'the agent to run');
    writeFileSync(join(jobDir, 'pins.json'), JSON.stringify([{ n: 5, note: 'an old one', read: true }]));   // new pins are numbered after the highest there
    // the viewer's checks: a screenshot that is not an image, too many pins, no pin and no note
    assert.equal((await post('/build/pins', { id, pins: [{ ...PIN('x'), screenshot: 'data:image/png;base64,AAAA' }] })).status, 400);
    assert.equal((await post('/build/pins', { id, pins: Array.from({ length: 41 }, () => PIN('x')) })).status, 400);
    assert.equal((await post('/build/pins', { id, pins: [], note: ' ' })).status, 400);
    assert.equal((await post('/build/pins', { id: 'nobody', pins: [PIN('x')] })).status, 404);
    // a body over the plugin routes' usual 2 MB is taken: this route's limit is the reviews' 24 MB
    const big = `data:image/png;base64,${Buffer.concat([PNG('big'), Buffer.alloc(3 * 1024 * 1024, 7)]).toString('base64')}`;
    const r = await post('/build/pins', { id, pins: [PIN('the door is too thin'), { ...PIN('the handle is round'), screenshot: big }], note: 'the whole thing leans left' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body, { ok: true, id, added: [6, 7, 8] });
    const kept = JSON.parse(readFileSync(join(jobDir, 'pins.json'), 'utf8'));
    assert.deepEqual(kept.map((p) => [p.n, p.note, p.read]), [[5, 'an old one', true], [6, 'the door is too thin', false], [7, 'the handle is round', false], [8, 'the whole thing leans left', false]]);
    assert.equal(kept[1].screenshot, 'pin-6.png'); assert.deepEqual(kept[1].position, [0.1, -0.2, 0.3]); assert.equal(kept[1].mesh, 'door__brass');
    assert.deepEqual(readFileSync(join(jobDir, 'pin-6.png')), PNG('shot')); assert.equal(readFileSync(join(jobDir, 'pin-7.png')).length, PNG('big').length + 3 * 1024 * 1024);
    assert.equal(kept[3].screenshot, undefined, 'the note is a pin without a point');
    writeFileSync(join(top, 'go'), '');
    await until(() => /cycle 1 of 12/.test(said()), 'the round');
    assert.match(said(), /unread pins from the user:/); assert.match(said(), /6\. the door is too thin \| mesh door__brass/); assert.match(said(), /8\. the whole thing leans left/);
    assert.ok(said().includes(join(jobDir, 'pin-6.png')), 'the screenshot is named by its whole path');
    assert.doesNotMatch(said(), /an old one/);
    assert.ok(JSON.parse(readFileSync(join(jobDir, 'pins.json'), 'utf8')).every((p) => p.read === true), 'printed pins are marked read');
    rmSync(join(top, 'go'), { force: true });
    await settled(id);
  });

  it('a body over 24 MB gets 413 on /build/pins, and the other plugin routes keep their 2 MB limit', async () => {
    const { id } = await start(FORM, [[{ hold: true }]]);
    await until(async () => (await build(id)).running, 'the agent to run');
    assert.equal((await post('/build/pins', { id, note: 'x', padding: 'y'.repeat(25 * 1024 * 1024) })).status, 413);
    assert.equal((await post('/build/settings', { id, padding: 'y'.repeat(3 * 1024 * 1024) })).status, 413);
    assert.ok(!existsSync(join(reviews, id, 'pins.json')), 'nothing is written');
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
  });

  it('pins on an ended build get 409', async () => {
    const { id } = await start(FORM, [[{ hold: true }]]);
    await until(async () => (await build(id)).running, 'the agent to run');
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
    const r = await post('/build/pins', { id, pins: [PIN('too late')] });
    assert.equal(r.status, 409); assert.equal(r.body.error, ENDED_PINS);
    assert.ok(!existsSync(join(reviews, id, 'pins.json')) && !existsSync(join(reviews, id, 'pin-1.png')), 'nothing is written');
  });

  it('a pin added while a resume waits for the old agent is not lost: it stays unread for the next round', async () => {
    const { id } = await start(FORM, [[{ round: 'blockout' }, { round: 'parts', linger: true }], [{ hold: true }]]);
    await until(async () => { const x = await build(id); return x.status.state === 'needs-input' && x.running ? x : null; }, 'the checkpoint, with the agent still there');
    const before = launches.length;
    slowLaunch = 1500;                                                  // the new agent takes a moment to start: a pin arrives meanwhile
    try {
      const ap = await post('/build/approve', { id, notes: 'go on' });
      assert.equal(ap.status, 200, JSON.stringify(ap.body)); assert.equal(ap.body.resuming, true);
      await until(() => launches.length === before + 1, 'the new agent to be starting');
      const p = await post('/build/pins', { id, pins: [], note: 'added while it restarts' });
      assert.equal(p.status, 200, JSON.stringify(p.body));
      await until(async () => (await build(id)).running, 'the new agent');
    } finally { slowLaunch = 0; }
    await until(() => existsSync(join(reviews, id, 'brief.md')), 'the brief');
    const brief = readFileSync(join(reviews, id, 'brief.md'), 'utf8'), pin = JSON.parse(readFileSync(join(reviews, id, 'pins.json'), 'utf8')).find((x) => x.note === 'added while it restarts');
    assert.ok(brief.includes('go on'));
    assert.ok(!brief.includes('added while it restarts'), 'the brief was written before the pin came');
    assert.notEqual(pin.read, true, 'a pin that is not in the brief is not marked read');
    const next = await call('cycle', { job: id, stage: 'parts', note: 'x' });
    assert.equal(next.status, 200, JSON.stringify(next.body)); assert.deepEqual(next.body.result.pins.map((x) => x.note), ['added while it restarts']);
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
  });

  it('a build failed by a restart resumes; one whose agent died with the workbench is failed on start, not left starting forever', async () => {
    const { id, runId } = await start(FORM, [[{ round: 'blockout', note: 'before the restart' }, { hold: true }], [{ round: 'blockout', note: 'after the restart' }]]);
    const jobDir = join(reviews, id);
    await until(async () => (await build(id)).status.cycles.length === 1, 'the first round');
    // the workbench goes away and its agent with it, and nothing hears the run end; a crash leaves run.json naming a dead process
    await host.server.plugins.deactivate('nfgames.forma-workflow');
    real.stop(runId); await until(() => !real.running().some((r) => r.runId === runId), 'the agent to end');
    writeFileSync(join(jobDir, 'run.json'), JSON.stringify({ runId: 'gone', agent: 'fake', pid: 2147483646, startedAt: 1 }));
    const b = await build(id);                                          // the plugin starts again
    assert.equal(b.status.state, 'failed'); assert.match(b.status.summary, /restarted/); assert.equal(b.running, false); assert.equal(b.resumable, true);
    const before = launches.length;
    const r = await post('/build/resume', { id });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.runId); assert.equal(launches.length, before + 1);
    const again = await post('/build/resume', { id });
    assert.equal(again.status, 409, 'a build whose agent runs is not resumed'); assert.equal((await build(id)).resumable, false);
    const brief = readFileSync(join(jobDir, 'brief.md'), 'utf8');
    assert.ok(brief.includes(`round ${id} --stage <stage>`), 'the brief again');
    assert.match(brief, /The last run stopped \(The agent stopped before finishing: the workbench restarted while it ran\.\)\. Carry on with blockout from the files\./);
    assert.ok(brief.includes(`1  blockout  mean 0.700  before the restart  (in "${join(root, 'models', 'lantern', 'lantern.cycles', '1')}")`), 'each cycle with its folder');
    const after = await settled(id);
    assert.deepEqual(after.status.cycles.map((c) => c.note), ['before the restart', 'after the restart']);
  });

  it('a round in flight at a hard restart is answered as one to run again, so the resumed agent\'s first round runs at once', async () => {
    const { id, runId } = await start(FORM, [[{ round: 'blockout', note: 'before the restart' }, { hold: true }], [{ round: 'blockout', note: 'after the restart' }]]);
    const req = join(reviews, id, 'requests'), session = JSON.parse(readFileSync(join(reviews, '.session.json'), 'utf8'));
    await until(async () => (await build(id)).status.cycles.length === 1, 'the first round');
    await host.server.plugins.deactivate('nfgames.forma-workflow');
    real.stop(runId); await until(() => !real.running().some((r) => r.runId === runId), 'the agent to end');
    // what a crash leaves of the round in flight: its request with no answer, or with only a { waiting } one (fresh, so the
    // agent's CLI would wait on it for 45 minutes); the request loop runs neither (one has an answer, the other is too old)
    const ask = (name, waiting) => {
      if (waiting) writeFileSync(join(req, `${name}.answer.json`), JSON.stringify({ waiting }));
      const tmp = join(req, `${name}.tmp`), old = new Date(session.startedAt - 1000);   // given its time before the request loop can see it
      writeFileSync(tmp, JSON.stringify({ token: session.token, service: 'nfgames.forma-workflow/forma', action: 'cycle', input: { job: id, stage: 'blockout' } }));
      if (!waiting) utimesSync(tmp, old, old);
      renameSync(tmp, join(req, `${name}.json`));
      return name;
    };
    const RESTARTED = { ok: false, retry: true, error: 'The workbench restarted before this round ran: run it again.' };
    const final = (name) => JSON.parse(readFileSync(join(req, `${name}.answer.json`), 'utf8'));
    const unanswered = ask(`cycle-2-${session.startedAt - 1000}-aaaaaaaa`), waited = ask(`cycle-2-${Date.now()}-bbbbbbbb`, 'Cycle 2: building, scoring and rendering lit.');
    const b = await build(id);                                          // the plugin starts again: both are answered, and marked delivered
    assert.equal(b.status.state, 'failed');
    for (const n of [unanswered, waited]) { assert.deepEqual(final(n), RESTARTED, n); assert.ok(existsSync(join(req, `${n}.delivered`)), `${n} is marked delivered`); }
    // one left by an agent that outlived the restart, found only at the launch
    const late = ask(`cycle-3-${Date.now()}-cccccccc`, 'Cycle 3: getting ready.');
    const r = await post('/build/resume', { id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(final(late), RESTARTED); assert.ok(existsSync(join(req, `${late}.delivered`)));
    // the new agent's round is not held by any of them: it runs, and nothing tells it to wait
    const after = await settled(id);
    assert.deepEqual(after.status.cycles.map((c) => c.note), ['before the restart', 'after the restart']);
    assert.doesNotMatch(said(), /still running|The last round's result was never shown/);
  });

  it('an older build of a model is not resumed over a later one, and no folder of the later one changes', async () => {
    const older = await start({ ...FORM, checkpoints: false }, [[{ round: 'blockout', note: 'from the older build' }]]);
    assert.equal((await settled(older.id)).resumable, true, 'failed with cycles left, and the newest build of its model');
    const newer = await start({ ...FORM, checkpoints: false }, [[{ round: 'blockout', note: 'from the newer build' }]], { keep: true });
    await settled(newer.id);
    const cycles = join(root, 'models', 'lantern', 'lantern.cycles');
    const files = (d) => readdirSync(d, { recursive: true }).sort().map((f) => [f, statSync(join(d, f)).isFile() ? readFileSync(join(d, f), 'utf8') : null]);
    const was = files(join(cycles, '2'));
    const b = await build(older.id);
    assert.equal(b.resumable, false); assert.equal(b.whyNot, 'Another build of this model came after this one: resume that one instead.', 'the tab says why');
    const r = await post('/build/resume', { id: older.id });
    assert.equal(r.status, 409, JSON.stringify(r.body)); assert.equal(r.body.error, 'Another build of this model came after this one: resume that one instead.');
    assert.deepEqual(readdirSync(cycles).sort(), ['1', '2']); assert.deepEqual(files(join(cycles, '2')), was);
    assert.equal(JSON.parse(readFileSync(join(cycles, '2', 'cycle.json'), 'utf8')).note, 'from the newer build');
    assert.equal((await build(newer.id)).resumable, true, 'the later build is the one to resume');
  });

  it('an approve whose run.json cannot be written is a 409 in plain words, and the build still waits for the user', async () => {
    const { id } = await start(FORM, [[{ round: 'blockout' }, { round: 'parts' }], []]);   // the agent started (and killed at once) has nothing to do
    assert.equal((await settled(id)).status.state, 'needs-input');
    const jobDir = join(reviews, id); mkdirSync(join(jobDir, 'run.json'));
    const r = await post('/build/approve', { id, notes: 'go on' });
    assert.equal(r.status, 409, JSON.stringify(r.body)); assert.equal(r.body.error, 'Something is in the way in the job folder (run.json is a folder): remove it and try again.');
    const b = await build(id);
    assert.equal(b.status.state, 'needs-input', 'the build is as it was'); assert.match(b.status.question, /^Checkpoint after blockout/); assert.equal(b.running, false);
    assert.equal(JSON.parse(readFileSync(join(jobDir, 'status.json'), 'utf8')).state, 'needs-input');
    rmSync(join(jobDir, 'run.json'), { recursive: true });
    assert.equal((await post('/build/stop', { id })).status, 200);
  });

  it('a build held by a live pid that is not its agent is cleared from its tab, and then resumes', async () => {
    const { id, runId } = await start(FORM, [[{ round: 'blockout', note: 'before the restart' }, { hold: true }], [{ hold: true }]]);
    const jobDir = join(reviews, id);
    await until(async () => (await build(id)).status.cycles.length === 1, 'the first round');
    const live = await post('/build/clear-run', { id });
    assert.equal(live.status, 409); assert.equal(live.body.error, 'The agent of this build is running: stop it instead.');
    await host.server.plugins.deactivate('nfgames.forma-workflow');
    real.stop(runId); await until(() => !real.running().some((r) => r.runId === runId), 'the agent to end');
    // after the restart run.json names a live process that is no agent of ours (a reused pid): this test's own
    writeFileSync(join(jobDir, 'run.json'), JSON.stringify({ runId: 'gone', agent: 'fake', pid: process.pid, startedAt: 1 }));
    let b = await build(id);
    assert.equal(b.status.state, 'working'); assert.equal(b.stale, process.pid); assert.equal(b.resumable, false);
    const r = await post('/build/clear-run', { id });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body, { ok: true, id, cleared: true });
    assert.ok(!existsSync(join(jobDir, 'run.json')), 'run.json is removed');
    b = await build(id); assert.equal(b.stale, null); assert.equal(b.resumable, true);
    assert.deepEqual((await post('/build/clear-run', { id })).body, { ok: true, id, cleared: false }, 'nothing left to clear');
    const go = await post('/build/resume', { id });
    assert.equal(go.status, 200, JSON.stringify(go.body));
    await until(async () => (await build(id)).running, 'the agent to run');
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
  });

  it('something in the way in the job folder is a 409 in plain words, and the plugin stays on', async () => {
    const { id } = await start(FORM, [[{ round: 'blockout' }, { round: 'parts' }]]);
    assert.equal((await settled(id)).status.state, 'needs-input');
    const jobDir = join(reviews, id);
    rmSync(join(jobDir, 'brief.md'), { force: true }); mkdirSync(join(jobDir, 'brief.md'));
    const r = await post('/build/approve', { id });
    assert.equal(r.status, 409, JSON.stringify(r.body)); assert.match(r.body.error, /^Something is in the way in the job folder \(brief\.md is a folder\): remove it and try again\.$/);
    assert.equal((await build(id)).status.state, 'needs-input', 'nothing was changed');
    mkdirSync(join(jobDir, 'pin-1.png'));
    const p = await post('/build/pins', { id, pins: [PIN('x')] });
    assert.equal(p.status, 409, JSON.stringify(p.body)); assert.match(p.body.error, /pin-1\.png is a folder/);
    const plugin = (await (await fetch(`${origin}/api/plugins`)).json()).plugins.find((x) => x.id === 'nfgames.forma-workflow');
    assert.equal(plugin.state, 'active', 'the plugin is still on');
    rmSync(join(jobDir, 'brief.md'), { recursive: true });
    assert.equal((await post('/build/stop', { id })).status, 200);
  });

  it('another project is not opened while a build\'s agent runs; a build waiting for the user does not hold it', async () => {
    const other = join(top, 'other-project'); mkdirSync(other, { recursive: true }); writeFileSync(join(other, 'map-editor.config.mjs'), 'export default {};\n');   // not trusted yet: asked, not opened
    const { id } = await start(FORM, [[{ hold: true }]]);
    await until(async () => (await build(id)).running, 'the agent to run');
    await assert.rejects(host.server.switchProject(other), (e) => e.code === 409 && e.message === 'A build is running in this project: wait for its checkpoint or stop it first.');
    assert.equal((await post('/build/stop', { id })).status, 200); await stopped(id);
    const w = await start(FORM, [[{ round: 'blockout' }, { round: 'parts' }]]);
    const waiting = await settled(w.id); assert.equal(waiting.status.state, 'needs-input');
    assert.deepEqual(await host.server.switchProject(other), { needsTrust: true, config: join(other, 'map-editor.config.mjs') });
  });

  it('setup is a page route: the default agent gets FOR-AGENTS.md in the model-workflow folder, one run at a time', async () => {
    // the instructions are read from FORMA_SETUP_FILE when it is set (the tests' own file), never the workbench's own FOR-AGENTS.md
    const was = process.env.FORMA_SETUP_FILE, file = join(top, 'FOR-AGENTS.md'), words = '# Setting up the engines (the test\'s own instructions)\n';
    process.env.FORMA_SETUP_FILE = file;
    try {
      const none = await post('/setup', {}), jobs = () => readdirSync(reviews).filter((n) => n.includes('setup'));   // none there: refused in plain words, and no job folder is made
      assert.equal(none.status, 400); assert.match(none.body.error, /FOR-AGENTS\.md/); assert.deepEqual(jobs(), []);
      assert.deepEqual((await get('/setup/instructions')).body, { text: null, missing: 'Setup instructions are not installed yet.' });
      writeFileSync(file, words);
      assert.deepEqual((await get('/setup/instructions')).body, { text: words });
      plan([[{ hold: true }]]);
      const r = await post('/setup', {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const l = launches.at(-1);
      assert.equal(l.workdir, dirname(REPO)); assert.deepEqual(l.grants, []); assert.equal(dirname(l.jobDir), reviews); assert.equal(l.agent, null);
      assert.ok(l.brief.startsWith(words));
      assert.ok(l.brief.includes(`Use this Python (the workbench's python setting): "${join(top, 'py', `python${X}`)}".`), 'the python setting is passed on');
      assert.equal(JSON.parse(readFileSync(join(l.jobDir, 'job.json'), 'utf8')).kind, 'setup');
      const again = await post('/setup', {});
      assert.equal(again.status, 409, 'one setup at a time');
      assert.ok(!(await (await fetch(`${origin}/api/reviews`)).json()).reviews.some((x) => x.id === r.body.id));
      real.stop(r.body.runId);
      await until(() => !real.running().length, 'the setup run to end');
    } finally { if (was === undefined) delete process.env.FORMA_SETUP_FILE; else process.env.FORMA_SETUP_FILE = was; }
  });
});
