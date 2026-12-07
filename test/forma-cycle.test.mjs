// One build cycle (plugins/forma-workflow/cycle.mjs): build strict, score against the references, render the reference views lit, record.
// The stand-ins write what the real tools write: forma picks the format from the --out extension and says "ERR: ..." on stderr;
// forma-ref compare prints { views: [{ name, iou, missing_at, extra_at }], mean_iou, sheet } and exits 2 with no reference views;
// lit_review.py writes <view>.png and sheet.png into the folder it is given.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STAGES, cycleSteps, decide, runCycle } from '../plugins/forma-workflow/cycle.mjs';
import { createJobs } from '../src/jobs.mjs';
import { WINDOWS, fakeCommand } from './helpers.mjs';

const X = WINDOWS ? '.exe' : '';
const FORMA = `
;(function () {
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), at = (f) => a[a.indexOf(f) + 1], file = a[a.length - 1];
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['forma', ...a]) + '\\n');
const out = at('--out');
if (!/\\.(glb|obj|stl)$/.test(out)) { process.stderr.write("ERR: scene export failed: operation failed: unsupported scene export extension '.tmp' (supported: .glb, .obj)\\n"); process.exit(1); }
const src = fs.readFileSync(file, 'utf8');
if (src.includes('SLOW')) { fs.writeFileSync(path.join(path.dirname(process.env.FAKE_LOG), 'slow.pid'), String(process.pid)); setInterval(() => {}, 1000); return; }
if (src.includes('BAD')) { for (let i = 1; i <= 60; i++) process.stderr.write('line ' + i + '\\n'); process.stderr.write("ERR: invariant violation on 'hull': WT=no NM=2\\n"); process.exit(3); }
fs.writeFileSync(out, 'GLB:' + src); process.stdout.write('OK [0.6ms] parts=1\\n');
})();
`;
const FORMA_REF = `
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), at = (f) => a[a.indexOf(f) + 1];
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['forma-ref', ...a]) + '\\n');
const refs = a[1], out = at('--out');
if (!fs.readdirSync(refs).some((f) => /^(front|back|left|right|top|bottom)\\.png$/.test(f))) { process.stderr.write('ERR: no reference views in ' + refs + ': expected front.png, back.png, left.png, right.png, top.png or bottom.png, or a refs.json\\n'); process.exit(2); }
fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'sheet.png'), 'png');
const at1 = (share, lo, hi) => ({ share, axes: ['x', 'z'], lo, hi });
const said = fs.existsSync(path.join(refs, 'front.png')) ? Number(fs.readFileSync(path.join(refs, 'front.png'), 'utf8')) : NaN;   // a number in front.png is the front score it gets
process.stdout.write(JSON.stringify({ views: [
  { name: 'front', iou: Number.isFinite(said) ? said : 0.8, missing: 0.1, extra: 0.1, missing_at: [at1(0.1, [-1, 0.5], [0.5, 1.5]), at1(0.02, [0, 0], [1, 1])], extra_at: [at1(0.05, [0.6, 1.4], [1, 1.5])], hint: null },
  { name: 'top', iou: 0.6, missing: 0.3, extra: 0, missing_at: [at1(0.3, [-1, -2], [1, 2]), ...Array.from({ length: 12 }, (_, i) => at1(0.001 * (i + 1), [0, 0], [1, 1]))], extra_at: [], hint: null }],
  mean_iou: 0.7, min_iou: 0.6, sheet: out + '/sheet.png' }));
`;
const PYTHON = `
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['python', ...a]) + '\\n');
const [glb, out] = a.slice(a.findIndex((x) => /\\.glb$/.test(x))); // glb then out dir
fs.readFileSync(glb); fs.mkdirSync(out, { recursive: true });
for (const v of ['front', 'back', 'left', 'right', 'top', 'bottom', 'hero', 'sheet']) fs.writeFileSync(path.join(out, v + '.png'), 'png');
`;

describe('a forma build cycle', () => {
  let top, root, bin, undo = [], engines, dir;
  const calls = () => (existsSync(join(top, 'calls.log')) ? readFileSync(join(top, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const model = (d = 'models/ship') => { dir = d; mkdirSync(join(root, d, 'ship.refs'), { recursive: true }); writeFileSync(join(root, d, 'ship.refs', 'front.png'), 'png'); writeFileSync(join(root, d, 'ship.forma'), 'a = box(1,1,1)\n'); return { dir: d, slug: 'ship' }; };
  beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), 'nfgames-forma-cycle-')); root = join(top, 'my project'); bin = join(top, 'bin'); mkdirSync(root);
    process.env.FAKE_LOG = join(top, 'calls.log');
    undo = [fakeCommand(bin, 'forma', FORMA), fakeCommand(bin, 'forma-ref', FORMA_REF), fakeCommand(bin, 'python', PYTHON)];
    engines = { forma: join(bin, `forma${X}`), formaRef: join(bin, `forma-ref${X}`), python: join(bin, `python${X}`), pythonArgs: [], jolteon: 'C:/engines/jolteon.exe', jolteonGpu: false, scripts: { litReview: join(top, 'lit review.py') } };
  });
  afterEach(() => { for (const u of undo.reverse()) u(); delete process.env.FAKE_LOG; rmSync(top, { recursive: true, force: true }); });

  it('a cycle builds, scores, renders and records', async () => {
    const m = model(); writeFileSync(join(root, m.dir, 'ship.glb'), 'OLD');
    const r = await runCycle({ engines, root, model: m, n: 3, stage: 'blockout', note: 'first masses', log: () => {} });
    const c = `models/ship/ship.cycles/3`;
    assert.equal(r.built, true); assert.equal(r.error, null); assert.equal(r.n, 3); assert.equal(r.stage, 'blockout'); assert.equal(r.note, 'first masses');
    assert.deepEqual(r.scores, { front: 0.8, top: 0.6 }); assert.equal(r.mean, 0.7);
    assert.equal(r.places.length, 12); assert.equal(r.places[0].share, 0.3); assert.equal(r.places[0].view, 'top'); assert.equal(r.places[0].kind, 'missing');
    assert.ok(r.places.every((p, i, all) => i === 0 || all[i - 1].share >= p.share));
    assert.equal(readFileSync(join(root, m.dir, 'ship.glb'), 'utf8'), 'GLB:a = box(1,1,1)\n');          // replaced
    assert.equal(r.script, `${c}/ship.forma`); assert.equal(readFileSync(join(root, r.script), 'utf8'), 'a = box(1,1,1)\n');
    assert.equal(r.sheet, `${c}/compare/sheet.png`); assert.ok(r.renders.includes(`${c}/lit/front.png`) && r.renders.includes(`${c}/lit/hero.png`));
    assert.ok(r.renders.every((p) => existsSync(join(root, p)))); assert.ok(r.seconds >= 0); assert.ok(!Number.isNaN(Date.parse(r.at)));
    assert.deepEqual(JSON.parse(readFileSync(join(root, c, 'cycle.json'), 'utf8')), r);
    const [f, ref, py] = calls();
    assert.deepEqual(f.slice(0, 4), ['forma', 'eval', '--scene', '--strict']); assert.ok(f.some((x) => /ship.glb$/.test(x) && x.startsWith(tmpdir())) && !f.includes(join(root, m.dir, 'ship.forma')));   // built from a snapshot in a private folder
    assert.equal(ref[1], 'compare'); assert.ok(ref.includes('--json'));
    assert.deepEqual(py.slice(1, 2), [engines.scripts.litReview]); assert.ok(py.includes('--views') && py.includes('refs') && py.includes('C:/engines/jolteon.exe')); assert.ok(!py.includes('--gpu'));
  });

  it('with a store, the sheet, the lit renders and the script are copied there too, from what the cycle made', async () => {
    const m = model(), store = join(top, 'own', 'cycles', '1');
    mkdirSync(store, { recursive: true }); writeFileSync(join(store, 'planted.png'), 'x');   // made fresh
    const r = await runCycle({ engines, root, model: m, n: 1, folder: 4, stage: 'blockout', store, log: () => {} });
    assert.equal(r.folder, join(root, 'models', 'ship', 'ship.cycles', '4'));
    assert.match(r.glbSha256, /^[0-9a-f]{64}$/); assert.deepEqual(Object.keys(r.times), ['build', 'score', 'render']);
    assert.deepEqual(readdirSync(store).sort(), ['compare', 'lit', 'ship.forma']); assert.equal(readFileSync(join(store, 'ship.forma'), 'utf8'), 'a = box(1,1,1)\n');
    assert.equal(readFileSync(join(store, 'compare', 'sheet.png'), 'utf8'), 'png'); assert.ok(readdirSync(join(store, 'lit')).includes('hero.png'));
    // the references' background warning goes into the record, as given; none given, it is null
    assert.equal(r.background, null);
    const w = await runCycle({ engines, root, model: m, n: 2, stage: 'blockout', background: 'The backgrounds are not plain.', log: () => {} });
    assert.equal(w.background, 'The backgrounds are not plain.');
  });

  it('gpu is passed only when Jolteon has a GPU build, and py gets its -3', async () => {
    const m = model(); engines.jolteonGpu = true; engines.pythonArgs = ['-3'];
    await runCycle({ engines, root, model: m, n: 1, stage: 'blockout', log: () => {} });
    const py = calls()[2]; assert.deepEqual(py.slice(1, 3), ['-3', engines.scripts.litReview]); assert.ok(py.includes('--gpu'));
  });

  it('a strict failure keeps the last good model and records the error', async () => {
    const m = model(); writeFileSync(join(root, m.dir, 'ship.glb'), 'OLD'); writeFileSync(join(root, m.dir, 'ship.forma'), 'BAD\n');
    const r = await runCycle({ engines, root, model: m, n: 2, stage: 'parts', log: () => {} });
    assert.equal(r.built, false); assert.deepEqual(r.scores, {}); assert.equal(r.mean, null); assert.deepEqual(r.places, []); assert.deepEqual(r.renders, []);
    const lines = r.error.split('\n'); assert.equal(lines.length, 40); assert.match(lines.at(-1), /invariant violation on 'hull'/); assert.ok(!r.error.includes('line 1\n'));
    assert.equal(readFileSync(join(root, m.dir, 'ship.glb'), 'utf8'), 'OLD'); assert.equal(calls().length, 1);                                                                      // steps 2 and 3 never ran
    const c = join(root, m.dir, 'ship.cycles', '2');
    assert.equal(JSON.parse(readFileSync(join(c, 'cycle.json'), 'utf8')).built, false); assert.equal(readFileSync(join(c, 'ship.forma'), 'utf8'), 'BAD\n');
  });

  it('no scoreable references: scores {} and the note, renders still made', async () => {
    const m = model(); rmSync(join(root, m.dir, 'ship.refs', 'front.png')); writeFileSync(join(root, m.dir, 'ship.refs', 'hero.png'), 'png');
    const r = await runCycle({ engines, root, model: m, n: 1, stage: 'blockout', log: () => {} });
    assert.equal(r.built, true); assert.deepEqual(r.scores, {}); assert.equal(r.mean, null); assert.deepEqual(r.places, []);
    assert.equal(r.note, 'no front/back/left/right/top/bottom references to score'); assert.equal(r.sheet, null);
    assert.ok(r.renders.length > 0); assert.ok(calls().every((c) => c[0] !== 'forma-ref'));
  });

  it('with refsDir, the cycle scores against that folder: references changed in the model folder change nothing', async () => {
    const m = model(), own = join(top, 'own refs'); mkdirSync(own); writeFileSync(join(own, 'front.png'), '0.8');
    const first = await runCycle({ engines, root, model: m, n: 1, stage: 'blockout', refsDir: own, log: () => {} });
    writeFileSync(join(root, m.dir, 'ship.refs', 'front.png'), '0.99');                              // the agent "improves" its copy
    const second = await runCycle({ engines, root, model: m, n: 2, stage: 'blockout', refsDir: own, log: () => {} });
    assert.equal(first.scores.front, 0.8); assert.deepEqual(second.scores, first.scores); assert.equal(second.mean, first.mean);
    assert.ok(calls().filter((c) => c[0] === 'forma-ref').every((c) => c[2] === own), 'forma-ref compared against the given folder');
    // without it, the model folder's copy is what is scored (as before)
    assert.equal((await runCycle({ engines, root, model: m, n: 3, stage: 'blockout', log: () => {} })).scores.front, 0.99);
    // a refsDir with no views is answered as no references, whatever the model folder holds
    const empty = join(top, 'empty'); mkdirSync(empty);
    const none = await runCycle({ engines, root, model: m, n: 4, stage: 'blockout', refsDir: empty, log: () => {} });
    assert.deepEqual(none.scores, {}); assert.equal(none.note, 'no front/back/left/right/top/bottom references to score');
  });

  it('paths with spaces', async () => {
    const m = model('models/my ship'); engines.scripts.litReview = join(top, 'a b', 'lit_review.py');
    const r = await runCycle({ engines, root, model: m, n: 1, stage: 'blockout', log: () => {} });
    assert.equal(r.built, true); assert.equal(r.mean, 0.7); assert.ok(r.renders.length > 0);
    assert.ok(existsSync(join(root, 'models/my ship/ship.glb'))); assert.ok(existsSync(join(root, 'models/my ship/ship.cycles/1/cycle.json')));
  });

  it('files planted in the cycle folder are not renders or sheet', async () => {
    const m = model(); rmSync(join(root, m.dir, 'ship.refs', 'front.png')); writeFileSync(join(root, m.dir, 'ship.refs', 'hero.png'), 'png');
    mkdirSync(join(root, m.dir, 'ship.cycles/1/lit'), { recursive: true }); mkdirSync(join(root, m.dir, 'ship.cycles/1/compare'), { recursive: true });
    writeFileSync(join(root, m.dir, 'ship.cycles/1/lit/fake.png'), 'x'); writeFileSync(join(root, m.dir, 'ship.cycles/1/compare/sheet.png'), 'x');
    const r = await runCycle({ engines, root, model: m, n: 1, stage: 'blockout', log: () => {} });
    assert.ok(!r.renders.some((p) => p.endsWith('fake.png'))); assert.ok(r.renders.length > 0); assert.equal(r.sheet, null);
    assert.ok(!existsSync(join(root, m.dir, 'ship.cycles/1/lit/fake.png')));
  });

  it('a cycle folder another build recorded is never replaced; the same build\'s own is made again', async () => {
    const m = model(), at = join(root, m.dir, 'ship.cycles', '1'), run = (build) => runCycle({ engines, root, model: m, n: 1, stage: 'blockout', build, log: () => {} });
    assert.equal((await run('build-a')).build, 'build-a');
    const kept = readFileSync(join(at, 'cycle.json'), 'utf8');
    writeFileSync(join(root, m.dir, 'ship.forma'), 'b = box(2,2,2)\n');
    await assert.rejects(run('build-b'), { message: 'Cycle 1 could not be kept: models/ship/ship.cycles/1 belongs to another build, so it was not replaced.' });
    assert.equal(readFileSync(join(at, 'cycle.json'), 'utf8'), kept); assert.equal(readFileSync(join(at, 'ship.forma'), 'utf8'), 'a = box(1,1,1)\n');
    assert.equal(readFileSync(join(root, m.dir, 'ship.glb'), 'utf8'), 'GLB:a = box(1,1,1)\n', 'the model is not replaced either');
    // a folder whose record names no build (made before builds were named) is not this build's either
    writeFileSync(join(at, 'cycle.json'), JSON.stringify({ ...JSON.parse(kept), build: undefined }));
    await assert.rejects(run('build-a'), /belongs to another build/);
    writeFileSync(join(at, 'cycle.json'), kept);
    // its own (a cycle recorded, then cut off before the workbench kept it) is made again
    assert.equal((await run('build-a')).build, 'build-a'); assert.equal(readFileSync(join(at, 'ship.forma'), 'utf8'), 'b = box(2,2,2)\n');
  });

  it('a script that is a link is refused', async (t) => {
    const m = model(); const real = join(top, 'elsewhere.forma'); writeFileSync(real, 'a = box(2,2,2)\n'); rmSync(join(root, m.dir, 'ship.forma'));
    try { symlinkSync(real, join(root, m.dir, 'ship.forma')); } catch { return t.skip('links cannot be made here'); }
    await assert.rejects(runCycle({ engines, root, model: m, n: 1, stage: 'blockout', log: () => {} }), /regular file/);
    assert.equal(calls().length, 0); assert.ok(!existsSync(join(root, m.dir, 'ship.cycles/1/cycle.json')));
  });

  it('a cycles folder that is a link is refused and nothing is written through it', async () => {
    const m = model(); const out = join(top, 'outside'); mkdirSync(out);
    try { symlinkSync(out, join(root, m.dir, 'ship.cycles'), 'junction'); } catch { return; }
    await assert.rejects(runCycle({ engines, root, model: m, n: 1, stage: 'blockout', log: () => {} }), /link/);
    assert.deepEqual(readdirSync(out), []);
  });

  it('an abort kills the program and records nothing', async () => {
    const m = model(); writeFileSync(join(root, m.dir, 'ship.glb'), 'OLD'); writeFileSync(join(root, m.dir, 'ship.forma'), 'SLOW\n');
    const ac = new AbortController(), pidFile = join(top, 'slow.pid');
    const run = runCycle({ engines, root, model: m, n: 1, stage: 'blockout', signal: ac.signal, log: () => {} });
    const bad = run.then(() => null, (e) => e);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(pidFile)); const pid = Number(readFileSync(pidFile, 'utf8')); ac.abort();
    assert.equal((await bad)?.name, 'AbortError');
    let alive = true; for (let i = 0; i < 60 && alive; i++) { try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 50)); } catch { alive = false; } }
    assert.equal(alive, false);
    assert.equal(readFileSync(join(root, m.dir, 'ship.glb'), 'utf8'), 'OLD'); assert.ok(!existsSync(join(root, m.dir, 'ship.cycles')));
  });

  it('the same steps run as one job on the shared job slot', async () => {
    const m = model(); let rec;
    const steps = cycleSteps({ engines, root, model: m, n: 1, stage: 'blockout' }, (r) => { rec = r; });
    assert.ok(steps.length >= 3 && steps.every((s) => s.label && (typeof s.run === 'function' || Array.isArray(s.command))));
    const { job, done } = createJobs({ root, actions: {} }).runSteps({ kind: 'cycle', label: 'cycle 1', steps });
    assert.equal((await done).state, 'done'); assert.equal(rec.mean, 0.7); assert.ok(job.log.includes('OK [0.6ms]'));
  });

  it('a failed build still ends the job as done, with the failure recorded', async () => {
    const m = model(); writeFileSync(join(root, m.dir, 'ship.forma'), 'BAD'); let rec;
    const { done } = createJobs({ root, actions: {} }).runSteps({ kind: 'cycle', label: 'cycle 1', steps: cycleSteps({ engines, root, model: m, n: 1, stage: 'blockout' }, (r) => { rec = r; }) });
    assert.equal((await done).state, 'done'); assert.equal(rec.built, false);
  });
});

describe('deciding what comes after a cycle', () => {
  const c = (...stages) => stages.map((stage) => ({ stage }));
  it('checkpoint after blockout and after detail, not after parts; out of cycles at max; only the count stops with checkpoints off', () => {
    assert.deepEqual(STAGES, ['blockout', 'parts', 'detail', 'materials']);
    assert.equal(decide({ cycles: c('blockout', 'blockout'), max: 15, checkpoints: true }).next, 'continue');
    assert.equal(decide({ cycles: c('blockout'), max: 15, checkpoints: true }).next, 'continue');
    assert.equal(decide({ cycles: c('blockout', 'parts'), max: 15, checkpoints: true }).next, 'checkpoint');
    assert.equal(decide({ cycles: c('blockout', 'parts', 'parts', 'detail'), max: 15, checkpoints: true }).next, 'continue');   // after parts: none
    assert.equal(decide({ cycles: c('parts', 'detail', 'detail', 'materials'), max: 15, checkpoints: true }).next, 'checkpoint');
    assert.equal(decide({ cycles: c('blockout', 'parts'), max: 15, checkpoints: false }).next, 'continue');
    assert.equal(decide({ cycles: c('parts', 'parts'), max: 15, checkpoints: true, final: true }).next, 'checkpoint');
    assert.equal(decide({ cycles: c('parts', 'parts'), max: 15, checkpoints: false, final: true }).next, 'continue');
    const out = decide({ cycles: c('blockout', 'parts'), max: 2, checkpoints: true });
    assert.equal(out.next, 'out-of-cycles'); assert.equal(decide({ cycles: c('a', 'b', 'c'), max: 2, checkpoints: false }).next, 'out-of-cycles');
    for (const d of [out, decide({ cycles: [], max: 3, checkpoints: true })]) assert.match(d.why, /^[A-Z][^\n]*\.$/);
  });
});
