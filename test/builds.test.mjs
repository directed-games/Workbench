// Build jobs, the editor's side: a session takes one, says where it is, and hands over a GLB. The editor checks its size
// and origin, saves it with its references and its source, and scores it. Whatever the job's file says, every path
// comes from a slug checked here, and a refusal leaves everything as it was.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProject } from '../src/project.mjs';
import { sendJob, stopJob } from '../src/inbox.mjs';
import { checkGlb, startBuild, buildStatus, finishBuild, failBuild } from '../src/builds.mjs';
import { createMatcher } from '../src/match.mjs';
import { findBlender } from '../src/blender.mjs';
import { sampleCopy, glbOf, boxScene, dataBytes, PNG_1PX, REPO } from './helpers.mjs';
import { boxesGlb, linear, refPng } from './match-fixtures.mjs';

const PNG = dataBytes(PNG_1PX), VIEWS = ['front', 'back', 'left', 'right'];
const plainView = (v) => Buffer.concat([PNG, Buffer.from(v)]), viewBytes = plainView;   // four files that differ
const sha = (b) => createHash('sha256').update(b).digest('hex');
const box = (min, max) => glbOf(boxScene([{ min, max }]));
const UNIT = box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]);                    // 1 m on every side, its middle on the origin
const scored = (extra = {}) => ({ start: (path) => ({ done: Promise.resolve({ dir: '/tmp/x', result: { mean: { silhouette: 0.83, colour: 0.75, combined: 0.8 }, views: { front: { silhouette: 0.9, colour: 0.8, combined: 0.86 }, back: { silhouette: 0.8, colour: 0.65, combined: 0.74 } }, orientation: { up: '+Y', turn: 0 },
  shape: { triangles: 12, pieces: 1, floating: 0, longest: 1, origin: [0.5, 0.5, 0.5] }, warnings: [], ...extra }, path }) }) });
const noBlender = { start: () => { throw new Error('Blender was not found'); } };
const message = async (fn) => { try { await fn(); } catch (e) { return `${e.code}: ${e.message}`; } return 'no error'; };

/** A sample project with a draft "crate" whose views are approved, and a build job for it that a session has taken (unless `take` is false). */
async function fresh({ draft = 'crate', replace = false, length = 1, take = true, viewBytes = plainView } = {}) {
  const copy = sampleCopy(), project = await loadProject({ root: copy.root }), views = {};
  mkdirSync(join(copy.root, '.nfgames', 'drafts', 'crate', 'views'), { recursive: true });
  for (const v of VIEWS) { writeFileSync(join(copy.root, '.nfgames', 'drafts', 'crate', 'views', `${v}.png`), viewBytes(v)); views[v] = sha(viewBytes(v)); }
  const { id } = sendJob(project, { kind: 'build', by: 'nfgames.code-model', title: 'New model: Crate', name: 'crate', workflow: { id: 'code', label: 'Built in code', instructions: () => 'build it' },
    data: { draft, name: 'Crate', length, replace, views, python: '/usr/bin/python3', skill: '/src/img2threejs' },
    files: { 'concept.png': PNG, ...Object.fromEntries(VIEWS.map((v) => [`views/${v}.png`, viewBytes(v)])) } });
  const work = join(copy.root, '.nfgames', 'builds', 'crate'); mkdirSync(work, { recursive: true });
  const file = (name, data) => { const f = join(work, name); writeFileSync(f, data); return f; };
  if (take) startBuild(project, id);
  const at = (...p) => join(copy.root, ...p);
  return { copy, project, id, at, file, glb: file('model.glb', UNIT), spec: file('spec.json', '{"components":[]}'), factory: file('createCrateModel.ts', 'export function createCrateModel() {}'),
    status: () => JSON.parse(readFileSync(at('.review', id, 'status.json'), 'utf8')) };
}

describe('build jobs', () => {
  it('checkGlb: the longest side and the origin are held to the job, with the numbers in the refusal', async () => {
    const t = await fresh(), limits = { size: 0.02, pivot: 0.02 };
    try {
      assert.deepEqual(checkGlb(t.glb, { length: 1, limits }), { longest: 1, origin: [0.5, 0.5, 0.5], meshes: 1 });
      assert.equal(checkGlb(t.glb, { length: 1.015, limits }).longest, 1);                                      // within 2%
      assert.match(await message(() => checkGlb(t.glb, { length: 1.1, limits })), /^400: .*longest side is 1 m, the job says 1\.1 m/);
      assert.match(await message(() => checkGlb(t.glb, { length: 1.1, limits: { size: null, pivot: null } })), /longest side is 1 m/);   // a limit turned off still holds here
      assert.match(await message(() => checkGlb(t.file('off.glb', box([-0.4, -0.5, -0.5], [0.6, 0.5, 0.5])), { length: 1, limits })), /^400: .*origin.*x/);
      assert.match(await message(() => checkGlb(t.file('off.glb', box([-0.4, -0.5, -0.5], [0.6, 0.5, 0.5])), { length: 1, limits: { size: null, pivot: null } })), /origin/);
      assert.equal(checkGlb(t.file('flat.glb', box([-0.5, 0, -0.5], [0.5, 0, 0.5])), { length: 1, limits }).origin[1], 0.5);   // no height: nothing to be off in
      assert.match(await message(() => checkGlb(t.file('text.glb', 'not a model'), { length: 1, limits })), /^400: .*not a GLB/);
      assert.match(await message(() => checkGlb(t.file('empty.glb', glbOf(boxScene([]))), { length: 1, limits })), /^400: .*no mesh/);
      assert.match(await message(() => checkGlb(t.at('nowhere.glb'), { length: 1, limits })), /^400: /);
    } finally { t.copy.done(); }
  });

  it('finishBuild saves the model, its references and its source, and the status carries the editor\'s score', async () => {
    const t = await fresh();
    try {
      const status = await finishBuild(t.project, t.id, { glb: t.glb, sources: [t.spec, t.factory], summary: 'built in eight passes', matcher: scored() });
      assert.deepEqual(readFileSync(t.at('models', 'crate', 'crate.glb')), UNIT);
      assert.deepEqual(readdirSync(t.at('models', 'crate', 'crate.refs')).sort(), ['back.png', 'concept.png', 'front.png', 'left.png', 'right.png']);
      assert.deepEqual(readFileSync(t.at('models', 'crate', 'crate.refs', 'left.png')), viewBytes('left'));
      assert.deepEqual(readdirSync(t.at('models', 'crate', 'crate.src')).sort(), ['createCrateModel.ts', 'spec.json']);
      assert.ok(!existsSync(t.at('models', 'crate', 'crate.glb.tmp')));
      assert.deepEqual([status.state, status.summary, status.step], ['done', 'built in eight passes', '']);
      assert.deepEqual(status.build, { model: 'models/crate/crate.glb', length: 1, shape: { triangles: 12, pieces: 1, floating: 0, longest: 1, origin: [0.5, 0.5, 0.5] },
        score: { mean: 0.8, means: { silhouette: 0.83, colour: 0.75, combined: 0.8 }, views: { front: 0.86, back: 0.74 } }, scoreError: null, warnings: [] });
      assert.deepEqual(status.changedFiles, ['models/crate/crate.glb', 'models/crate/crate.src/spec.json', 'models/crate/crate.src/createCrateModel.ts']);
      assert.deepEqual(t.status(), status);
    } finally { t.copy.done(); }
  });
  it('finishBuild with a scorer that throws keeps the model and says why it was not scored', async () => {
    const t = await fresh();
    try {
      const status = await finishBuild(t.project, t.id, { glb: t.glb, matcher: noBlender });
      assert.equal(status.state, 'done'); assert.equal(status.build.score, null); assert.match(status.build.scoreError, /Blender was not found/);
      assert.deepEqual(status.build.shape, { longest: 1, origin: [0.5, 0.5, 0.5] });                           // what the file's own bounds say
      assert.ok(existsSync(t.at('models', 'crate', 'crate.glb')));
      const late = await fresh();
      try { assert.match((await finishBuild(late.project, late.id, { glb: late.glb, matcher: { start: () => ({ done: Promise.reject(new Error('the scorer stopped')) }) } })).build.scoreError, /the scorer stopped/); } finally { late.copy.done(); }
    } finally { t.copy.done(); }
  });
  it('a model the scorer had to turn is saved, with a warning that its front is not toward +Z', async () => {
    const t = await fresh();
    try {
      const status = await finishBuild(t.project, t.id, { glb: t.glb, matcher: scored({ orientation: { up: '+Y', turn: 90 } }) });
      assert.equal(status.state, 'done'); assert.match(status.build.warnings[0], /not toward \+Z .*90/);
    } finally { t.copy.done(); }
  });

  it('finishBuild refuses, and leaves everything as it was: changed views, a model in the way, a model as a source, a job nobody took', async () => {
    let t = await fresh();
    try {
      writeFileSync(t.at('.nfgames', 'drafts', 'crate', 'views', 'left.png'), viewBytes('another'));
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, matcher: scored() })), /^400: the views changed after this was sent/);
      assert.ok(!existsSync(t.at('models'))); assert.equal(t.status().state, 'working');
    } finally { t.copy.done(); }
    t = await fresh();
    try {
      mkdirSync(t.at('.nfgames', 'drafts', 'crate', 'gone')); for (const v of VIEWS) writeFileSync(t.at('.nfgames', 'drafts', 'crate', 'views', `${v}.png`), '');   // as when a view is made again
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, matcher: scored() })), /the views changed after this was sent/);
    } finally { t.copy.done(); }
    t = await fresh();
    try {
      mkdirSync(t.at('models', 'crate'), { recursive: true }); writeFileSync(t.at('models', 'crate', 'crate.glb'), 'the earlier model');
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, matcher: scored() })), /^400: models\/crate\/crate\.glb is already there/);
      assert.equal(readFileSync(t.at('models', 'crate', 'crate.glb'), 'utf8'), 'the earlier model'); assert.ok(!existsSync(t.at('models', 'crate', 'crate.refs')));
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.file('long.glb', box([-1, -0.5, -0.5], [1, 0.5, 0.5])), matcher: scored() })), /already there/);
    } finally { t.copy.done(); }
    t = await fresh({ replace: true });
    try {
      mkdirSync(t.at('models', 'crate', 'crate.src'), { recursive: true }); writeFileSync(t.at('models', 'crate', 'crate.glb'), 'the earlier model'); writeFileSync(t.at('models', 'crate', 'crate.src', 'old.ts'), 'old');
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.file('long.glb', box([-1, -0.5, -0.5], [1, 0.5, 0.5])), matcher: scored() })), /longest side is 2 m, the job says 1 m/);
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, sources: [t.spec, t.file('copy.GLB', UNIT)], matcher: scored() })), /^400: copy\.GLB: a model is not a source/);
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, sources: [t.at('nowhere.ts')], matcher: scored() })), /^400: .*nowhere\.ts/);
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, sources: [t.file('big.json', Buffer.alloc(2 * 1024 * 1024 + 1))], matcher: scored() })), /^400: big\.json: larger than 2 MB/);
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, sources: Array.from({ length: 21 }, (_, i) => t.file(`s${i}.ts`, 'x')), matcher: scored() })), /^400: at most 20 source files/);
      assert.equal(readFileSync(t.at('models', 'crate', 'crate.glb'), 'utf8'), 'the earlier model'); assert.deepEqual(readdirSync(t.at('models', 'crate', 'crate.src')), ['old.ts']);
      await finishBuild(t.project, t.id, { glb: t.glb, sources: [t.spec], matcher: scored() });           // replace: the old model and its old source go
      assert.deepEqual(readFileSync(t.at('models', 'crate', 'crate.glb')), UNIT); assert.deepEqual(readdirSync(t.at('models', 'crate', 'crate.src')), ['spec.json']);
    } finally { t.copy.done(); }
    t = await fresh({ take: false });
    try {
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, matcher: scored() })), /^400: .*take the job first/);
      assert.ok(!existsSync(t.at('models'))); assert.ok(!existsSync(t.at('.review', t.id, 'status.json')));
    } finally { t.copy.done(); }
  });
  it('a source handed over from the model\'s own .src folder is kept, not removed with the old ones', async () => {
    const t = await fresh({ replace: true });
    try {
      mkdirSync(t.at('models', 'crate', 'crate.src'), { recursive: true }); writeFileSync(t.at('models', 'crate', 'crate.glb'), 'the earlier model');
      writeFileSync(t.at('models', 'crate', 'crate.src', 'spec.json'), '{"kept":true}'); writeFileSync(t.at('models', 'crate', 'crate.src', 'old.ts'), 'old');
      await finishBuild(t.project, t.id, { glb: t.glb, sources: [t.at('models', 'crate', 'crate.src', 'spec.json')], matcher: scored() });
      assert.deepEqual(readdirSync(t.at('models', 'crate', 'crate.src')), ['spec.json']); assert.equal(readFileSync(t.at('models', 'crate', 'crate.src', 'spec.json'), 'utf8'), '{"kept":true}');
    } finally { t.copy.done(); }
  });
  it('finishBuild a second time is refused and changes nothing', async () => {
    const t = await fresh({ replace: true });
    try {
      await finishBuild(t.project, t.id, { glb: t.glb, sources: [t.spec], matcher: scored() });
      const seen = () => [statSync(t.at('models', 'crate', 'crate.glb')).mtimeMs, statSync(t.at('models', 'crate', 'crate.refs', 'front.png')).mtimeMs, statSync(t.at('models', 'crate', 'crate.src', 'spec.json')).mtimeMs, readFileSync(t.at('.review', t.id, 'status.json'), 'utf8')];
      const before = seen();
      await new Promise((r) => setTimeout(r, 20));
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.file('other.glb', box([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5])), sources: [t.factory], matcher: scored() })), /^400: this job is done/);
      assert.match(await message(() => buildStatus(t.project, t.id, { step: 'pass 9' })), /^400: this job is done/);
      assert.match(await message(() => failBuild(t.project, t.id, { summary: 'no' })), /^400: this job is done/);
      assert.deepEqual(seen(), before);
    } finally { t.copy.done(); }
  });
  it('a job that was stopped: reporting a pass and finishing are refused with the reason, and nothing is saved', async () => {
    const t = await fresh();
    try {
      stopJob(t.project, t.id, 'nfgames.code-model', 'the views were changed');
      for (const fn of [() => buildStatus(t.project, t.id, { step: 'pass 4 of 8: material' }), () => finishBuild(t.project, t.id, { glb: t.glb, matcher: scored() }), () => startBuild(t.project, t.id)])
        assert.equal(await message(fn), '400: this job was stopped: the views were changed. Stop working on it.');
      assert.ok(!existsSync(t.at('models'))); assert.equal(t.status().summary, 'the views were changed');
    } finally { t.copy.done(); }
  });
  it('a job whose draft is not a plain name is refused, and nothing is written outside models/', async () => {
    for (const draft of ['../../escaped-build', 'crate/../../escaped-build', '/tmp/escaped-build', 'Crate', '', 7]) {   // (macOS keeps a folder X two levels above its temporary folders: not a name to test with)
      const t = await fresh({ draft });
      try {
        assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, sources: [t.spec], matcher: scored() })), /^400: this job names no draft/, String(draft));
        assert.ok(!existsSync(t.at('models'))); assert.ok(!existsSync(join(t.copy.root, '..', 'escaped-build'))); assert.ok(!existsSync(join(t.copy.root, '..', '..', 'escaped-build'))); assert.ok(!existsSync('/tmp/escaped-build'));
      } finally { t.copy.done(); }
    }
    const t = await fresh();
    try {   // a view named as a path: the job's own file was edited after it was sent
      const file = t.at('.review', t.id, 'job.json'), job = JSON.parse(readFileSync(file, 'utf8'));
      job.build.views = { '../../../concept': sha(PNG) }; writeFileSync(file, JSON.stringify(job));
      assert.match(await message(() => finishBuild(t.project, t.id, { glb: t.glb, matcher: scored() })), /^400: the views changed after this was sent/);
      assert.ok(!existsSync(t.at('models')));
    } finally { t.copy.done(); }
  });

  it('startBuild takes a waiting job, or one a session marked working by hand; buildStatus keeps the step and a question', async () => {
    const t = await fresh({ take: false });
    try {
      writeFileSync(t.at('.review', t.id, 'status.json'), '{"state":"working","summary":"","changedFiles":[]}');      // as both skills tell a session to do first
      assert.equal(startBuild(t.project, t.id).state, 'working');
      assert.deepEqual([buildStatus(t.project, t.id, { step: 'pass 3 of 8: form' }).step, t.status().state], ['pass 3 of 8: form', 'working']);
      assert.match(await message(() => startBuild(t.project, t.id)), /^400: a session is already working on this job/);
      const asked = buildStatus(t.project, t.id, { state: 'needs-input', question: 'Which side is the front?' });
      assert.deepEqual([asked.state, asked.question, asked.step], ['needs-input', 'Which side is the front?', 'pass 3 of 8: form']);
      assert.equal(buildStatus(t.project, t.id, { state: 'working' }).question, undefined);
      assert.equal(buildStatus(t.project, t.id, { step: 'x'.repeat(300) }).step.length, 200);
      assert.match(await message(() => buildStatus(t.project, t.id, { state: 'done' })), /^400: state: working or needs-input/);
      const failed = failBuild(t.project, t.id, { summary: 'no browser to render in' });
      assert.deepEqual([failed.state, failed.summary], ['failed', 'no browser to render in']); assert.ok(!existsSync(t.at('models')));
      assert.match(await message(() => startBuild(t.project, t.id)), /^400: this job is failed/);
    } finally { t.copy.done(); }
  });
  it('none of it takes a job that is not a build job', async () => {
    const t = await fresh();
    try {
      mkdirSync(t.at('.review', '2026-01-01T000000-ship')); writeFileSync(t.at('.review', '2026-01-01T000000-ship', 'job.json'), JSON.stringify({ id: '2026-01-01T000000-ship', model: { path: 'ship.glb' }, pins: [] }));
      for (const fn of [() => startBuild(t.project, '2026-01-01T000000-ship'), () => buildStatus(t.project, '2026-01-01T000000-ship', { step: 'x' }), () => failBuild(t.project, '2026-01-01T000000-ship', { summary: 'x' }), () => finishBuild(t.project, '2026-01-01T000000-ship', { glb: t.glb, matcher: scored() })])
        assert.match(await message(fn), /^400: not a build job/);
      assert.ok(!existsSync(t.at('.review', '2026-01-01T000000-ship', 'status.json')));
      assert.match(await message(() => startBuild(t.project, 'no-such-job')), /^404: /);
    } finally { t.copy.done(); }
  });

  it('with Blender: the model is scored against the job\'s views by the editor\'s scorer', { skip: findBlender('') ? false : 'Blender is not installed here' }, async () => {
    const RED = [200, 30, 30], CUBE = [{ min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }];
    const t = await fresh({ viewBytes: (v) => refPng({ boxes: CUBE }, v, { colour: RED }) });
    try {
      const status = await finishBuild(t.project, t.id, { glb: t.file('cube.glb', boxesGlb(CUBE, linear(RED))), sources: [t.spec], matcher: createMatcher(t.project) });
      assert.equal(status.build.scoreError, null);
      assert.deepEqual(Object.keys(status.build.score.views).sort(), ['back', 'front', 'left', 'right']);
      for (const v of VIEWS) assert.ok(status.build.score.views[v] > 0.9, `${v}: ${status.build.score.views[v]}`);
      assert.ok(status.build.score.mean > 0.9); assert.equal(status.build.score.mean, status.build.score.means.combined);
      assert.equal(status.build.shape.triangles, 12); assert.equal(status.build.shape.longest, 1); assert.deepEqual(status.build.warnings, []);
    } finally { t.copy.done(); }
  });

  it('the command line: start, status and fail print the status; bad usage exits 2', async () => {
    const t = await fresh({ take: false });
    try {
      const run = (...args) => spawnSync(process.execPath, [join(REPO, 'bin', 'build.mjs'), ...args], { encoding: 'utf8' });
      let r = run('start', '--project', t.copy.root, t.id);
      assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).state, 'working');
      r = run('status', '--project', t.copy.root, t.id, '--step', 'pass 3 of 8: form');
      assert.equal(JSON.parse(r.stdout).step, 'pass 3 of 8: form'); assert.equal(t.status().step, 'pass 3 of 8: form');
      r = run('finish', '--project', t.copy.root, t.id);
      assert.equal(r.status, 2); assert.match(r.stderr, /^build: finish needs --glb/);
      r = run('finish', '--project', t.copy.root, t.id, '--glb', t.at('nowhere.glb'));
      assert.equal(r.status, 1); assert.match(r.stderr, /^build: /); assert.ok(!existsSync(t.at('models')));
      assert.equal(run('polish', '--project', t.copy.root, t.id).status, 2);
      assert.equal(run('start', '--project', t.copy.root).status, 2);
      r = run('fail', '--project', t.copy.root, t.id, '--summary', 'no browser to render in');
      assert.equal(JSON.parse(r.stdout).state, 'failed'); assert.equal(t.status().summary, 'no browser to render in');
    } finally { t.copy.done(); }
  });
});
