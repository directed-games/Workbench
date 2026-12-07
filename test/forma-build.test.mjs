// The forma-build job (plugins/forma-workflow/build.mjs): where the model goes, the job and the two copies of the
// references, the form's checks, the reference check, and what the agent is told when it starts and when it resumes.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newDraft, startRound, settleRound, pickConcept, approveConcept, viewPrompt, pickView, approveViews } from '../plugins/model-maker/draft.mjs';
import { briefText, buildState, createBuild, measure, modelsElsewhere, resumeText, targetFolder } from '../plugins/forma-workflow/build.mjs';
import { REPO, WINDOWS, fakeCommand } from './helpers.mjs';
import { png } from './match-fixtures.mjs';
import { BACKGROUND } from '../plugins/forma-workflow/background.mjs';

const PNG = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
const SKILL = () => readFileSync(join(REPO, 'skills', 'forma-build', 'SKILL.md'), 'utf8');
const FORM = { kind: 'object', length: 0.6, moves: 'the door hinges on its left side\nthe top lifts off', notes: 'keep the glass clear', cycles: 12, checkpoints: true, agent: null };

/** A draft made the way the New model step makes one: a concept, then every view, approved; and its files where the step keeps them.
 *  `concept: false` is a draft with no approved concept (own images), with a stale concept.png left in its folder. */
function fakeDraft(root, { concept = true, name = 'Brass lantern' } = {}) {
  const img = (folder) => `.nfgames/images/${folder}/image-1.png`;
  let d = newDraft({ slug: 'lantern', name, description: 'a small brass street lantern' });
  ({ draft: d } = startRound(d, 'concept', { prompt: 'p', count: 1, folder: 'c1', at: 1 }));
  d = approveConcept(pickConcept(settleRound(d, 'concept', d.concept.rounds[0].id, { images: [img('c1')] }), img('c1')));
  for (const v of d.views.list) {
    let r; ({ draft: d, round: r } = startRound(d, v, { prompt: viewPrompt(d, v), count: 1, folder: `v-${v}`, at: 2 }));
    d = pickView(settleRound(d, v, r.id, { images: [img(`v-${v}`)] }), v, img(`v-${v}`));
  }
  d = approveViews(d);
  if (!concept) d = { ...d, concept: { ...d.concept, approved: null } };
  const dir = join(root, '.nfgames', 'drafts', 'lantern');
  mkdirSync(join(dir, 'views'), { recursive: true });
  writeFileSync(join(dir, 'draft.json'), `${JSON.stringify(d, null, 2)}\n`);
  writeFileSync(join(dir, 'concept.png'), PNG('concept'));
  for (const v of d.views.list) writeFileSync(join(dir, 'views', `${v}.png`), PNG(v));
  return d;
}

describe('a forma build job', () => {
  let top, root, project;
  const now = new Date('2026-12-07T10:20:30Z');
  beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), 'nfgames-forma-build-')); root = join(top, 'my project'); mkdirSync(root);
    project = { root, reviewsDir: join(root, '.review'), ctx: { editorRoot: REPO } };
  });
  afterEach(() => rmSync(top, { recursive: true, force: true }));

  it('createBuild writes job.json, status.json, the refs and an empty script', () => {
    fakeDraft(root);
    const m = { agreement: { 'front/back': 0.97 }, contradictions: ['top: shows the subject at x 0.2..0.3, but the front view leaves no room for it'] };
    const { id, dir, model } = createBuild(project, { draft: 'lantern', form: FORM, now, measure: m });
    assert.equal(id, '2026-12-07T102030-lantern'); assert.equal(dir, join(project.reviewsDir, id));
    assert.deepEqual(model, { dir: 'models/lantern', slug: 'lantern' });

    const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
    assert.equal(job.id, id); assert.equal(job.kind, 'forma-build'); assert.equal(job.createdAt, now.toISOString());
    assert.deepEqual(job.model, model); assert.deepEqual(job.cycles, { max: 12 }); assert.equal(job.checkpoints, true);
    assert.deepEqual(job.form, { ...FORM });
    assert.deepEqual(job.measure, m);
    assert.deepEqual(job.references, ['concept', 'front', 'back', 'left', 'right'].map((v) => `models/lantern/lantern.refs/${v}.png`));
    assert.ok(job.brief.includes(SKILL()), 'the brief carries the skill');
    const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
    assert.deepEqual(status, { state: 'working', cycles: [], stage: 'blockout', updatedAt: now.toISOString() });
    assert.ok(!existsSync(`${dir}.tmp`));

    // the agent's copy of the references, in metres; and the workbench's own, which the agent is never given
    const refs = join(root, 'models', 'lantern', 'lantern.refs'), own = buildState(project, id);
    assert.equal(own.dir, join(root, '.nfgames', 'builds', id)); assert.equal(own.refsDir, join(own.dir, 'refs'));
    assert.deepEqual(JSON.parse(readFileSync(join(own.dir, 'job.json'), 'utf8')), job, 'the job as it was made is kept where the agent cannot change it');
    for (const folder of [refs, own.refsDir]) {
      assert.deepEqual(readdirSync(folder).sort(), ['back.png', 'concept.png', 'front.png', 'left.png', 'refs.json', 'right.png']);
      assert.deepEqual(readFileSync(join(folder, 'left.png')), PNG('left'));
      assert.deepEqual(JSON.parse(readFileSync(join(folder, 'refs.json'), 'utf8')), { longest: 0.6, views: { front: 'front.png', back: 'back.png', left: 'left.png', right: 'right.png' } });
    }
    // the script: a header and nothing to build yet
    const script = readFileSync(join(root, 'models', 'lantern', 'lantern.forma'), 'utf8');
    assert.ok(script.trim().split('\n').every((l) => l.startsWith('#')), script);
    assert.match(script, /Brass lantern/); assert.match(script, /0\.6 m/);
  });

  it('the header takes the name on one line; a build folder already there gets a new id; a missing concept is refused', () => {
    fakeDraft(root, { name: 'Brass\n  lantern\r\nx = box(9,9,9)' });
    mkdirSync(join(root, '.nfgames', 'builds', '2026-12-07T102030-lantern'), { recursive: true });   // left from an earlier build
    const { id } = createBuild(project, { draft: 'lantern', form: FORM, now });
    assert.equal(id, '2026-12-07T102030-lantern-2');
    const script = readFileSync(join(root, 'models', 'lantern', 'lantern.forma'), 'utf8');
    assert.ok(script.trim().split('\n').every((l) => l.startsWith('#')), script); assert.match(script, /# Brass lantern x = box\(9,9,9\):/);
    rmSync(join(root, '.nfgames', 'drafts', 'lantern', 'concept.png'));
    assert.throws(() => createBuild(project, { draft: 'lantern', form: FORM, now }), (e) => e.code === 400 && e.message === "The concept is missing from the draft's folder: approve it again.");
    assert.throws(() => createBuild(project, { draft: 'nothing', form: FORM, now }), (e) => e.code === 400 && e.message === 'No such draft.');
  });

  it('a script already in the folder is kept, and a draft with startScript starts from that script', () => {
    const d = fakeDraft(root);
    mkdirSync(join(root, 'old'), { recursive: true }); writeFileSync(join(root, 'old', 'lantern.forma'), 'body__brass = box(1,1,1)\n');
    writeFileSync(join(root, '.nfgames', 'drafts', 'lantern', 'draft.json'), JSON.stringify({ ...d, startScript: 'old/lantern.forma' }));
    createBuild(project, { draft: 'lantern', form: FORM, now });
    assert.equal(readFileSync(join(root, 'models', 'lantern', 'lantern.forma'), 'utf8'), 'body__brass = box(1,1,1)\n');
    writeFileSync(join(root, 'models', 'lantern', 'lantern.forma'), 'body__brass = box(2,2,2)\n');   // the agent's work since
    createBuild(project, { draft: 'lantern', form: FORM, now });
    assert.equal(readFileSync(join(root, 'models', 'lantern', 'lantern.forma'), 'utf8'), 'body__brass = box(2,2,2)\n');
    // a starting script outside the project is refused
    writeFileSync(join(root, '.nfgames', 'drafts', 'lantern', 'draft.json'), JSON.stringify({ ...d, startScript: '../elsewhere.forma' }));
    assert.throws(() => createBuild(project, { draft: 'lantern', form: FORM, now }), (e) => e.code === 400 && /starting script/.test(e.message));
  });

  it('a view name in draft.json that is not a view is skipped: nothing is read or written outside the refs folders', () => {
    const d = fakeDraft(root), drafts = join(root, '.nfgames', 'drafts', 'lantern');
    const evil = { ...d, views: { ...d.views, list: [...d.views.list, '../evil', '../../../../x'], picks: { ...d.views.picks, '../evil': 'a.png', '../../../../x': 'b.png' } } };
    writeFileSync(join(drafts, 'draft.json'), JSON.stringify(evil));
    writeFileSync(join(drafts, 'evil.png'), PNG('evil'));                          // what views/../evil.png would read
    const said = [];
    const { id } = createBuild(project, { draft: 'lantern', form: FORM, now, log: (l) => said.push(l) });
    assert.equal(said.length, 2); assert.match(said[0], /"\.\.\/evil".*skipped/);
    const refs = join(root, 'models', 'lantern', 'lantern.refs'), own = buildState(project, id);
    for (const folder of [refs, own.refsDir]) assert.deepEqual(readdirSync(folder).sort(), ['back.png', 'concept.png', 'front.png', 'left.png', 'refs.json', 'right.png']);
    assert.deepEqual(readdirSync(join(root, 'models', 'lantern')).sort(), ['lantern.forma', 'lantern.refs']);
    assert.deepEqual(readdirSync(own.dir).sort(), ['job.json', 'refs']);
    assert.ok(!existsSync(join(root, 'x.png')) && !existsSync(join(top, 'x.png')));
    const job = JSON.parse(readFileSync(join(project.reviewsDir, id, 'job.json'), 'utf8'));
    assert.ok(job.references.every((r) => !r.includes('..')));
  });

  it('targetFolder uses <slug>-forma when a ComfyUI model holds models/<slug>', () => {
    assert.deepEqual(targetFolder(root, 'lantern'), { dir: 'models/lantern', slug: 'lantern' });
    const folder = join(root, 'models', 'lantern');
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'lantern.glb'), 'glb');
    assert.deepEqual(targetFolder(root, 'lantern'), { dir: 'models/lantern-forma', slug: 'lantern-forma' });
    writeFileSync(join(folder, 'lantern.forma'), '# a forma build');                  // a Forma build of its own: built on again
    assert.deepEqual(targetFolder(root, 'lantern'), { dir: 'models/lantern', slug: 'lantern' });
    writeFileSync(join(folder, 'lantern.comfy.glb'), 'glb');                         // ...unless another model shares it
    assert.deepEqual(targetFolder(root, 'lantern'), { dir: 'models/lantern-forma', slug: 'lantern-forma' });

    rmSync(join(folder, 'lantern.forma')); rmSync(join(folder, 'lantern.comfy.glb'));
    fakeDraft(root);
    const { id, model } = createBuild(project, { draft: 'lantern', form: FORM, now });
    assert.deepEqual(model, { dir: 'models/lantern-forma', slug: 'lantern-forma' });
    assert.equal(id, '2026-12-07T102030-lantern-forma');
    assert.ok(existsSync(join(root, 'models', 'lantern-forma', 'lantern-forma.forma')));
    assert.ok(existsSync(join(root, 'models', 'lantern-forma', 'lantern-forma.refs', 'front.png')));
    assert.deepEqual(readdirSync(folder), ['lantern.glb'], 'the ComfyUI model is left as it was');
  });

  it('form values out of range are refused with plain words', () => {
    fakeDraft(root);
    const refused = (change, words) => assert.throws(() => createBuild(project, { draft: 'lantern', form: { ...FORM, ...change }, now }), (e) => e.code === 400 && e.message === words, JSON.stringify(change));
    for (const length of [0, -1, 'long', Infinity, null]) refused({ length }, 'Longest side must be a number of metres above 0.');
    for (const cycles of [0, 61, 2.5, 'many']) refused({ cycles }, 'Cycles must be between 1 and 60.');
    refused({ kind: 'boat' }, 'What it is must be a vehicle, a character, a creature or an object.');
    refused({ moves: 'x'.repeat(4001) }, 'What moves or opens must be text of at most 4000 characters.');
    refused({ notes: 'x'.repeat(20001) }, 'Notes must be text of at most 20000 characters.');
    refused({ checkpoints: 'yes' }, 'Stop at checkpoints must be on or off.');
    refused({ agent: 'Not An Agent' }, 'Agent must be one of your agents, or none for the default.');
    assert.ok(!existsSync(project.reviewsDir) || readdirSync(project.reviewsDir).length === 0, 'nothing was written');
    assert.ok(!existsSync(join(root, 'models')));
    // the defaults, and numbers typed as text
    const { dir } = createBuild(project, { draft: 'lantern', form: { kind: 'vehicle', length: '25' }, now });
    const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
    assert.deepEqual(job.form, { kind: 'vehicle', length: 25, moves: '', notes: '', cycles: 15, checkpoints: true, agent: null });
    assert.deepEqual(job.cycles, { max: 15 });
  });

  it('briefText contains the length, every "moves" line, the cycle command with the job id, and the skill', () => {
    fakeDraft(root);
    const { id, dir } = createBuild(project, { draft: 'lantern', form: FORM, now, measure: { agreement: { 'left/right': 0.99 }, contradictions: ['top: shows the subject at x 0.2..0.3'] } });
    const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
    const cli = 'node "C:/the editor/bin/forma-cycle.mjs"';
    const brief = briefText(job, { cli, root, editorRoot: REPO, jobDir: dir, engines: { forma: 'C:/e/forma.exe', formaRef: 'C:/e/forma-ref.exe' } });
    assert.match(brief, /0\.6 m/); assert.match(brief, /object/); assert.match(brief, /Brass lantern/); assert.match(brief, /a small brass street lantern/);
    for (const line of FORM.moves.split('\n')) assert.ok(brief.includes(line), line);
    assert.ok(brief.includes('keep the glass clear'));
    assert.ok(brief.includes(`${cli} round ${id} --stage <stage> --note "`), brief);
    assert.ok(brief.includes(`${cli} finish ${id} --summary "`));
    assert.ok(brief.includes(`${cli} wait ${id}`)); assert.match(brief, /NEXT: still running/); assert.match(brief, /600000 ms/);
    assert.ok(brief.includes(`--project "${root}"`), 'the project is named, quoted');
    assert.ok(brief.includes(`"${join(root, 'models', 'lantern', 'lantern.refs', 'left.png')}"`), 'each reference, quoted');
    assert.ok(brief.includes('"C:/e/forma-ref.exe"'));
    assert.match(brief, /top: shows the subject at x 0\.2\.\.0\.3/); assert.match(brief, /12 cycles/); assert.match(brief, /Checkpoints are on/);
    assert.match(brief, /about 4 for blockout, 2 for parts, 4 for detail, 2 for materials/);
    assert.match(brief, /After each batch of changes you have checked locally/); assert.match(brief, /What forma-ref measure warns about/);
    assert.match(brief, /the left and right views set lengths and heights and the front and back views set the cross-section\./);
    assert.doesNotMatch(brief.slice(0, brief.indexOf(SKILL())), /top view/, 'no top view in this set, so the brief names none');
    assert.match(brief, /scores and lit renders that judge the model come only from round/);
    assert.match(brief, /concept[^\n]*sets how surfaces meet[^\n]*and the colours/); assert.match(brief, /an object/);
    assert.ok(brief.includes('Never judge the model yourself: every score and render comes from that command. When it says checkpoint or out of cycles, write nothing more and exit.'));
    assert.ok(brief.endsWith(SKILL()), 'the skill comes last, whole');
    // the filled part is in the brief's order
    const at = (s) => brief.indexOf(s);
    const order = [at('0.6 m'), at('the top lifts off'), at('keep the glass clear'), at('left.png'), at('top: shows the subject'), at('12 cycles'), at(' round '), at('Never judge the model yourself'), at(SKILL())];
    assert.deepEqual([...order].sort((a, b) => a - b), order, order.join(','));
    assert.ok(order.every((n) => n >= 0));
  });

  it('briefText says the views set colour when there is no concept', () => {
    fakeDraft(root, { concept: false });
    const { dir } = createBuild(project, { draft: 'lantern', form: { ...FORM, checkpoints: false }, now });
    const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
    assert.ok(!job.references.some((r) => r.endsWith('concept.png')));
    const brief = briefText(job, { root, editorRoot: REPO, jobDir: dir });
    assert.match(brief, /no concept/i); assert.match(brief, /the views set colour/);
    assert.doesNotMatch(brief, /concept[^\n]*sets how surfaces meet[^\n]*and the colours/);
    assert.match(brief, /Checkpoints are off/);
    assert.match(brief, /not checked/, 'no measure: says the references were not checked');
    assert.ok(brief.includes(`"${process.execPath}" "${join(REPO, 'bin', 'forma-cycle.mjs')}" round ${job.id}`), 'the default command runs this node on the editor\'s forma-cycle, both quoted');
    assert.ok(brief.includes('(PowerShell: put & in front of a command that starts with a quoted path.)'), 'how to run a quoted path in PowerShell');
    assert.match(brief, /NEXT: wait a few minutes, then run round again/); assert.match(brief, /NEXT: stop: /);
    assert.ok(!job.references.includes('models/lantern/lantern.refs/concept.png') && !existsSync(join(root, 'models', 'lantern', 'lantern.refs', 'concept.png')), 'a concept that is not approved is not copied');
  });

  it('resumeText lists the cycles and the unread pins', () => {
    const job = { id: 'b1', model: { dir: 'models/lantern', slug: 'lantern' }, cycles: { max: 15 } };
    const status = { state: 'needs-input', stage: 'parts', cycles: [
      { n: 1, stage: 'blockout', built: true, mean: 0.8123, note: 'outline from the left view' },
      { n: 2, stage: 'blockout', built: false, error: "ERR: invariant violation on 'body__brass'\nmore", mean: null, note: 'cut the door' },
      { n: 3, stage: 'parts', built: true, mean: 0.9411, note: 'door is its own part' }] };
    const pins = [
      { n: 1, note: 'the hinge is on the wrong side', point: [0.1, -0.2, 0.35], mesh: 'door__brass', screenshot: 'pin-1.png' },
      { n: 2, note: 'already read', position: [0, 0, 0], mesh: 'body__brass', screenshot: 'pin-2.png', read: true },
      { n: 3, note: 'glass too dark', position: [0, 0.05, 0.4], mesh: null, screenshot: 'pin-3.png' }];
    const text = resumeText(job, status, { approved: true, notes: 'looks right, go on', pins, jobDir: join('C:', 'jobs', 'b1') });
    for (const s of ['outline from the left view', 'cut the door', 'door is its own part', '0.812', '0.941', 'blockout', 'parts', 'build failed', 'invariant violation']) assert.ok(text.includes(s), s);
    assert.match(text, /3 of 15/);
    assert.match(text, /Approved: go on to the next stage/);
    assert.ok(text.includes('looks right, go on'));
    assert.ok(text.includes('the hinge is on the wrong side') && text.includes('glass too dark'));
    assert.ok(!text.includes('already read'), 'read pins are not repeated');
    assert.match(text, /0\.1, -0\.2, 0\.35/); assert.ok(text.includes('door__brass'));
    assert.ok(text.includes(`"${join('C:', 'jobs', 'b1', 'pin-1.png')}"`), 'the screenshot, by its path');
    // sent back: more of the stage that was being looked at
    const back = resumeText(job, status, { approved: false, notes: 'the roof is too low' });
    assert.match(back, /Sent back: more blockout/); assert.ok(back.includes('the roof is too low'));
    const atEnd = resumeText(job, { ...status, stage: 'detail', cycles: [...status.cycles, { n: 4, stage: 'detail', built: true, mean: 0.95, note: 'n' }, { n: 5, stage: 'detail', built: true, mean: 0.96, note: 'n' }] }, { approved: false });
    assert.match(atEnd, /Sent back: more detail/);
    // after a lost agent: no decision, the stage it was in; each cycle names its folder
    const lost = resumeText(job, { ...status, cycles: status.cycles.map((c) => ({ ...c, folder: join('C:', 'm', 'lantern.cycles', String(c.n + 4)) })) }, { stopped: 'The agent stopped before finishing: the workbench restarted while it ran.' });
    assert.ok(lost.includes('The last run stopped (The agent stopped before finishing: the workbench restarted while it ran.). Carry on with parts from the files.'));
    assert.ok(lost.includes(`(in "${join('C:', 'm', 'lantern.cycles', '7')}")`)); assert.doesNotMatch(lost, /Approved|Sent back|after the user looked|added no notes/);
  });
});

describe('checking the references with forma-ref measure', () => {
  let top, bin, undo = [];
  const X = WINDOWS ? '.exe' : '';
  const REF = `
const a = process.argv.slice(2);
if (a[1].includes('hang')) { setTimeout(() => process.exit(0), 4000); return; }
if (a[1].includes('none')) { process.stderr.write('ERR: no reference views in ' + a[1] + '\\n'); process.exit(2); }
process.stdout.write(JSON.stringify({ longest: a.includes('--longest') ? Number(a[a.indexOf('--longest') + 1]) : 1, size: [0.5, 1, 0.25],
  pairs: [{ a: 'front', b: 'back', mirrored_iou: 0.97123, same_iou: 0.9 }, { a: 'left', b: 'right', mirrored_iou: 0.61, same_iou: 0.6 }],
  contradictions: [{}], warnings: ['left/right: the two outlines disagree (overlap 0.610 after mirroring); the views show different shapes', 'top: shows the subject at x 0.2..0.3, but the front view leaves no room for it', 7] }));
`;
  beforeEach(() => { top = mkdtempSync(join(tmpdir(), 'nfgames-forma-measure-')); bin = join(top, 'bin'); undo = [fakeCommand(bin, 'forma-ref', `;(function () {${REF}})();`)]; });
  afterEach(() => { for (const u of undo.reverse()) u(); rmSync(top, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });   // a stopped stand-in may take a moment to let go of its file

  it('answers the agreement per pair and the contradictions in words; a failure is an error that does not block', async () => {
    const engines = { formaRef: join(bin, `forma-ref${X}`) };
    const ok = await measure(engines, join(top, 'my refs'));
    assert.deepEqual(ok.agreement, { 'front/back': 0.971, 'left/right': 0.61 });
    assert.deepEqual(ok.contradictions, ['left/right: the two outlines disagree (overlap 0.610 after mirroring); the views show different shapes', 'top: shows the subject at x 0.2..0.3, but the front view leaves no room for it']);
    const none = await measure(engines, join(top, 'none'));
    assert.match(none.error, /no reference views/); assert.equal(none.agreement, undefined);
    const slow = await measure(engines, join(top, 'hang'), { timeoutMs: 500 });
    assert.match(slow.error, /stopped/);
    assert.match((await measure({ formaRef: null }, top)).error, /not built/);
    assert.match((await measure({ formaRef: join(top, 'nothing-here.exe') }, top)).error, /could not start/);
  });

  it('says when the views do not stand on a plain background, even when forma-ref cannot run', async () => {
    const engines = { formaRef: join(bin, `forma-ref${X}`) }, refs = join(top, 'studio refs'); mkdirSync(refs);
    const W = 80, H = 60, inBox = (x, y) => x > 24 && x < 56 && y > 18 && y < 42;
    writeFileSync(join(refs, 'front.png'), png(W, H, (x, y) => (inBox(x, y) ? [30, 30, 30] : [235, 235, 235])));
    assert.equal((await measure(engines, refs)).background, null, 'plain: no warning');
    writeFileSync(join(refs, 'left.png'), png(W, H, (x, y) => (inBox(x, y) ? [30, 30, 30] : y > 44 ? [110, 100, 90] : [250 - y, 250 - y, 250 - y])));
    assert.equal((await measure(engines, refs)).background, BACKGROUND);
    assert.equal((await measure({ formaRef: null }, refs)).background, BACKGROUND);
  });
});

describe('the project\'s models folder', () => {
  it('a build writes to models/: a project that keeps its models elsewhere is refused in the ComfyUI step\'s words', () => {
    for (const kept of [undefined, null, '', '.', 'models', './models', 'models/', 'models\\']) assert.equal(modelsElsewhere(kept), null, String(kept));
    assert.equal(modelsElsewhere('assets/models'), 'This project keeps its models in assets/models; the model step writes to models/.');
    assert.equal(modelsElsewhere(false), 'This project keeps its models in no folder; the model step writes to models/.');
  });
});
