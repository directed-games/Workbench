// A forma-build job: the folder the model is built in, the job folder the agent reports through, the references it reads,
// the form's checks, the reference check, and what the agent is told when it starts and when it is started again.
//
// The references are kept twice. The agent reads <model>/<slug>.refs/, in the model's folder it can write; the cycles are
// scored against the workbench's own copy in <project>/.nfgames/builds/<id>/refs/, a folder no agent is given, so an
// agent cannot make its model score better by editing the pictures. Both carry a refs.json with the longest side, so
// forma-ref reads them in metres.
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { EXTRA_VIEWS, VIEWS, filesToKeep } from '../model-maker/draft.mjs';
import { DRAFTS, readDraft } from '../model-maker/server.mjs';
import { jobId } from '../../src/reviews.mjs';
import { writeStatus } from '../../src/matchloop.mjs';
import { writeSafely } from '../../src/requests.mjs';
import { STAGES, checkedDir, killTree } from './cycle.mjs';
import { backgroundWarning } from './background.mjs';

export const KINDS = ['vehicle', 'character', 'creature', 'object'];
const REF_VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];   // the views forma-ref reads; others (three-quarter) are for the eye
const DRAFT_VIEWS = [...VIEWS, ...EXTRA_VIEWS];                          // the only view names a draft may hold: draft.json is a file, not a promise
const SLUG = /^[a-z0-9][a-z0-9-]{0,45}$/, AGENT = /^[a-z][a-z0-9-]{0,30}$/, ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const MEASURE_MS = 60000;
const bad = (text) => { throw Object.assign(new Error(text), { code: 400 }); };
const q = (p) => `"${p}"`;
const tail = (text, n) => String(text).replace(/\r/g, '').trimEnd().split('\n').slice(-n).join('\n');

/** A file's bytes, refusing a link at the file itself. */
function readPlain(file) {
  const s = lstatSync(file);
  if (s.isSymbolicLink() || !s.isFile()) throw new Error(`${file} is a link or not a file.`);
  return readFileSync(file);
}
const isThere = (file) => { try { lstatSync(file); return true; } catch { return false; } };
/** `folder`/`name`, which must be a file directly in `folder` (no separator, no `..`). */
function child(folder, name) {
  const p = join(folder, name);
  if (basename(name) !== name || resolve(dirname(p)) !== resolve(folder)) throw new Error(`${name} is not a file name in ${folder}, so it was refused.`);
  return p;
}

/** The form, checked and with its defaults: { kind, length, moves, notes, cycles, checkpoints, agent }. A bad value throws 400 with a plain sentence. */
export function checkForm(form) {
  if (!form || typeof form !== 'object' || Array.isArray(form)) bad('The form is missing.');
  const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);
  const text = (v, max, what) => { if (v === undefined || v === null) return ''; if (typeof v !== 'string' || v.length > max) bad(`${what} must be text of at most ${max} characters.`); return v; };
  if (!KINDS.includes(form.kind)) bad('What it is must be a vehicle, a character, a creature or an object.');
  const length = num(form.length);
  if (!Number.isFinite(length) || !(length > 0)) bad('Longest side must be a number of metres above 0.');
  const moves = text(form.moves, 4000, 'What moves or opens'), notes = text(form.notes, 20000, 'Notes');
  const cycles = form.cycles === undefined || form.cycles === null || form.cycles === '' ? 15 : num(form.cycles);
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 60) bad('Cycles must be between 1 and 60.');
  const checkpoints = form.checkpoints === undefined || form.checkpoints === null ? true : form.checkpoints;
  if (typeof checkpoints !== 'boolean') bad('Stop at checkpoints must be on or off.');
  const agent = form.agent === undefined || form.agent === null || form.agent === '' ? null : form.agent;
  if (agent !== null && (typeof agent !== 'string' || !AGENT.test(agent))) bad('Agent must be one of your agents, or none for the default.');
  return { kind: form.kind, length, moves, notes, cycles, checkpoints, agent };
}

/** Why a build cannot go in this project, as the ComfyUI step says it: its models setting (project options.models) names a
 *  folder other than models/, where a build writes. null when it is models/ (or not set). */
export function modelsElsewhere(kept) {
  if (kept === undefined || kept === null) return null;
  if (kept !== false && (typeof kept !== 'string' || ['', '.', 'models'].includes(kept.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')))) return null;
  return `This project keeps its models in ${kept === false ? 'no folder' : kept}; the model step writes to models/.`;
}

/**
 * Where a build of draft `slug` goes, from the project root: models/<slug> when that folder is not there, or is a Forma
 * build already (<slug>.forma in it, and no .glb but <slug>.glb); else models/<slug>-forma, so another method's model is
 * never replaced.
 */
export function targetFolder(root, slug) {
  const own = { dir: `models/${slug}`, slug };
  let names;
  try { names = readdirSync(join(root, 'models', slug)); } catch (e) { if (e.code === 'ENOENT') return own; names = null; }
  const ours = names && names.includes(`${slug}.forma`) && names.every((n) => !/\.glb$/i.test(n) || n === `${slug}.glb`);
  return ours ? own : { dir: `models/${slug}-forma`, slug: `${slug}-forma` };
}

/** The workbench's own folder for build `id` (never given to an agent): { dir, refsDir }. refsDir is what the cycles score against. */
export function buildState(project, id) {
  if (typeof id !== 'string' || !ID.test(id)) bad('No such build.');
  const dir = join(project.root, '.nfgames', 'builds', id);
  return { dir, refsDir: join(dir, 'refs') };
}

/**
 * Makes a build of draft `draft` (its slug, or the draft): checks the form, copies the draft's concept.png (when there is
 * one) and views/*.png into <model>/<slug>.refs/ and into the workbench's own copy, starts <slug>.forma (a header, or the
 * draft's startScript; a script already there is kept), and writes the job folder: job.json and status.json, made in
 * <id>.tmp and renamed into place. `measure` is the reference check's result, if it ran. A view name that is not a
 * draft view (draft.json may come from anywhere) is skipped with one line to `log`. Returns { id, dir, model }.
 */
export function createBuild(project, { draft, form, now = new Date(), measure = null, cli, engines = null, log = (line) => console.warn(line) } = {}) {
  const f = checkForm(form), root = project.root;
  const slug = typeof draft === 'string' ? draft : draft && draft.slug;
  if (typeof slug !== 'string' || !SLUG.test(slug)) bad('No such draft.');
  // the draft's folders are real folders inside the project (no link), or the draft is refused
  const draftDir = (...more) => { try { return checkedDir(root, [...DRAFTS.split('/'), slug, ...more], false); } catch { return bad("This draft's folder is a link or leads outside the project; refusing to read it."); } };
  const from = draftDir();
  if (!from) bad('No such draft.');
  const d = readDraft({ read: (p) => readPlain(join(root, ...p.split('/'))).toString('utf8') }, slug), keep = filesToKeep(d);

  // what is copied: the approved concept (when there is one) and the approved views, read before anything is written
  const files = [];
  if (keep.concept) { try { files.push(['concept.png', readPlain(child(from, 'concept.png'))]); } catch { bad("The concept is missing from the draft's folder: approve it again."); } }
  const viewsDir = Object.keys(keep.views).length ? draftDir('views') : null;
  for (const v of Object.keys(keep.views)) {
    if (!DRAFT_VIEWS.includes(v)) { log(`forma build: the draft ${slug} names a view "${String(v).slice(0, 60)}" that is not one of ${DRAFT_VIEWS.join(', ')}; skipped`); continue; }
    let bytes; try { bytes = readPlain(child(viewsDir, `${v}.png`)); } catch { bad(`The ${v} view is missing from the draft's folder: approve the views again.`); }
    files.push([`${v}.png`, bytes]);
  }
  if (!files.some(([n]) => n !== 'concept.png')) bad('This draft has no approved views to build from: approve the views first.');
  const views = Object.fromEntries(REF_VIEWS.filter((v) => files.some(([n]) => n === `${v}.png`)).map((v) => [v, `${v}.png`]));
  const manifest = `${JSON.stringify({ longest: f.length, views }, null, 2)}\n`;

  let start = null;
  if (d.startScript !== undefined && d.startScript !== null) {
    const outside = () => bad('The draft\'s starting script must be a .forma file inside the project.');
    if (typeof d.startScript !== 'string' || !/\.forma$/i.test(d.startScript)) outside();
    const file = resolve(root, d.startScript), r = relative(root, file);
    if (!r || r.startsWith('..') || isAbsolute(r)) outside();
    try { const real = relative(realpathSync(root), realpathSync(file)); if (real.startsWith('..') || isAbsolute(real)) outside(); start = readPlain(file); } catch (e) { if (e.code === 400) throw e; bad(`The draft's starting script ${d.startScript} cannot be read.`); }
  }

  const model = targetFolder(root, slug);
  mkdirSync(project.reviewsDir, { recursive: true });
  // a new id: free in the reviews folder (jobId) and in the workbench's own builds folder
  let id = jobId(project.reviewsDir, model.slug, now);
  for (let i = 2, base = id; isThere(buildState(project, id).dir) || isThere(join(project.reviewsDir, id)) || isThere(join(project.reviewsDir, `${id}.tmp`)); i++) id = `${base}-${i}`;
  const dir = join(project.reviewsDir, id), state = buildState(project, id);

  // the workbench's own copy, in a folder made fresh for this build (removed again if the build cannot be made)
  checkedDir(root, ['.nfgames', 'builds'], true);
  mkdirSync(state.dir);
  const tmp = `${dir}.tmp`;
  try {
    mkdirSync(state.refsDir);
    for (const [name, bytes] of files) writeSafely(child(state.refsDir, name), bytes);
    writeSafely(join(state.refsDir, 'refs.json'), manifest);

    // the model's folder: the agent's copy of the references, and the script
    const parts = model.dir.split('/'), mdir = checkedDir(root, parts, true), refs = checkedDir(root, [...parts, `${model.slug}.refs`], true);
    for (const [name, bytes] of files) writeSafely(child(refs, name), bytes);
    writeSafely(join(refs, 'refs.json'), manifest);
    const script = join(mdir, `${model.slug}.forma`);
    if (!isThere(script)) writeSafely(script, start ?? [
      `# ${String(d.name).replace(/\s+/g, ' ').trim()}: built in Forma, cycle by cycle (NFGames Workbench, build ${id}).`,
      `# Frame: Z up, metres, front -Y, left +X, standing on z = 0. Longest side ${f.length} m.`,
      '# One part per moving thing, named COMPONENT__MATERIAL. Helpers start with _ and are not exported.', ''].join('\n'));

    // the job folder, made in <id>.tmp and renamed into place; and the job as it was made, in the workbench's own folder (the agent can write job.json)
    const job = { id, kind: 'forma-build', createdAt: now.toISOString(), draft: { slug, name: d.name, description: d.description }, model, form: f,
      cycles: { max: f.cycles }, checkpoints: f.checkpoints, references: files.map(([n]) => `${model.dir}/${model.slug}.refs/${n}`), measure, brief: '' };
    job.brief = briefText(job, { cli, root, editorRoot: project.ctx.editorRoot, jobDir: dir, engines });
    const text = `${JSON.stringify(job, null, 2)}\n`;
    writeSafely(join(state.dir, 'job.json'), text);
    mkdirSync(tmp);
    writeSafely(join(tmp, 'job.json'), text);
    writeStatus(tmp, { state: 'working', cycles: [], stage: 'blockout', updatedAt: now.toISOString() });
    renameSync(tmp, dir);
  } catch (e) { rmSync(tmp, { recursive: true, force: true }); rmSync(state.dir, { recursive: true, force: true }); throw e; }
  return { id, dir, model };
}

/**
 * The reference check: `forma-ref measure <refsDir> --json` (with `longest`, in metres), started without a shell and
 * stopped after 60 s. { agreement: { 'front/back': overlap after mirroring }, contradictions: [plain sentences] }, or
 * { error } when it could not run: a warning, never a reason to stop. Either way `background` is BACKGROUND (a sentence)
 * when a view does not stand on a plain, even background, else null.
 */
export async function measure(engines, refsDir, opts = {}) {
  const [m, background] = await Promise.all([measureRef(engines, refsDir, opts), backgroundWarning(refsDir)]);
  return { ...m, background };
}
function measureRef(engines, refsDir, { longest = null, timeoutMs = MEASURE_MS } = {}) {
  return new Promise((done) => {
    if (!engines || !engines.formaRef) return done({ error: 'forma-ref is not built, so the references were not checked.' });
    let out = '', err = '', settled = false, timer = null, child;
    const end = (v) => { if (settled) return; settled = true; clearTimeout(timer); done(v); };
    const args = ['measure', refsDir, '--json', ...(longest ? ['--longest', String(longest)] : [])];
    try { child = spawn(engines.formaRef, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }); } catch (e) { return end({ error: `forma-ref could not start: ${e.message}` }); }
    timer = setTimeout(() => { killTree(child); end({ error: `forma-ref measure took longer than ${Math.round(timeoutMs / 1000)} s and was stopped.` }); }, timeoutMs);
    child.stdout.on('data', (b) => { if (out.length < 8e6) out += b; });
    child.stderr.on('data', (b) => { if (err.length < 1e5) err += b; });
    child.on('error', (e) => end({ error: `forma-ref could not start: ${e.message}` }));
    child.on('close', (code) => {
      if (code !== 0) return end({ error: tail(err || out, 5) || `forma-ref measure exited ${code}` });
      let m = null; try { m = JSON.parse(out); } catch { /* answered below */ }
      if (!m || typeof m !== 'object') return end({ error: 'forma-ref measure did not answer in JSON.' });
      const agreement = {};
      for (const p of Array.isArray(m.pairs) ? m.pairs : []) if (p && typeof p.mirrored_iou === 'number') agreement[`${p.a}/${p.b}`] = Math.round(p.mirrored_iou * 1000) / 1000;
      // every warning is a plain sentence; the contradictions (where one view shows what another leaves no room for) are among them
      end({ agreement, contradictions: (Array.isArray(m.warnings) ? m.warnings : []).filter((w) => typeof w === 'string') });
    });
  });
}

const linesOf = (t) => String(t ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

/**
 * What the agent is told when a build starts: the part filled from the job (what it is, what moves, the notes, the
 * references and which to believe, their contradictions, the budget, the commands, the rule), then the whole of
 * skills/forma-build/SKILL.md. `cli` runs the cycle command (default: the editor's bin/forma-cycle.mjs, by its quoted
 * path); `root` is the project; `engines`, when given, names the programs the agent may run.
 */
export function briefText(job, { cli, root, editorRoot, jobDir, engines = null } = {}) {
  const cmd = cli || `${q(process.execPath)} ${q(join(editorRoot, 'bin', 'forma-cycle.mjs'))}`, proj = root ? ` --project ${q(root)}` : '';
  const abs = (p) => (root ? join(root, ...p.split('/')) : p);
  const f = job.form, m = job.model, name = job.draft?.name || m.slug, refs = job.references || [];
  const concept = refs.some((r) => /\/concept\.png$/.test(r)), mdir = abs(m.dir), measured = job.measure;
  const moves = linesOf(f.moves), notes = String(f.notes ?? '').trim();
  const has = (v) => refs.some((r) => r.endsWith(`/${v}.png`)), list = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0]);
  const sides = ['left', 'right'].filter(has), top = ['top', 'bottom'].filter(has), ends = ['front', 'back'].filter(has);
  const believe = [
    sides.length && `the ${list(sides)} ${sides.length > 1 ? 'views set' : 'view sets'} lengths and heights`,
    top.length && `the ${list(top)} ${top.length > 1 ? 'views set' : 'view sets'} widths along the length`,
    ends.length && `the ${list(ends)} ${ends.length > 1 ? 'views set' : 'view sets'} the cross-section`].filter(Boolean);
  const out = [`You are building a model in Forma from reference images: build ${job.id} of the NFGames Workbench. Your script is ${q(join(mdir, `${m.slug}.forma`))}. Work only in the model's folder ${q(mdir)}${jobDir ? ` and the job folder ${q(jobDir)}` : ''}.`];

  out.push(`1. What it is: ${f.kind === 'object' ? 'an' : 'a'} ${f.kind}, "${name}".${job.draft?.description?.trim() ? ` ${job.draft.description.trim()}` : ''}\nIts longest side is ${f.length} m: build it at that true size, in metres.`);
  out.push(moves.length ? `2. What moves or opens (one part each, with its inside modelled; the reference pose is the rest pose):\n${moves.map((l) => `- ${l}`).join('\n')}` : '2. What moves or opens: nothing was listed, so the model is one component (its parts split by material only).');
  out.push(notes ? `3. The user's notes:\n${notes}` : '3. The user\'s notes: none.');
  out.push([`4. The references (your copy; the workbench scores against its own, so changing these changes nothing but your own reading):`,
    ...refs.map((r) => `- ${q(abs(r))}`),
    `${q(join(mdir, `${m.slug}.refs`, 'refs.json'))} gives forma-ref the longest side, so every forma-ref command on that folder answers in metres.`,
    `Which to believe for the outline: ${believe.length ? `${list(believe)}.` : 'no side, top or front view is there, so the outline is a guess.'} For where a feature is, believe the view that looks at it face on.`,
    ...(has('three-quarter') ? ['The three-quarter view is for looking only: never measure from it, carve with it or take an outline from it.'] : []),
    concept ? 'The concept (concept.png) sets how surfaces meet between the outlines and the colours.'
      : 'There is no concept, so the views set colour, and how surfaces meet between the outlines is not shown: where you have to guess, say so in a comment in the script and in your note.'].join('\n'));
  // measure's `contradictions` field holds all of forma-ref's warnings: views that disagree in proportion or outline, look flipped or turned, and places one view shows and another leaves no room for
  out.push(!measured ? '5. What forma-ref measure warns about the references: they were not checked. Run forma-ref measure on them before you model.'
    : measured.error ? `5. What forma-ref measure warns about the references: it could not check them (${measured.error}). Run it yourself before you model.`
      : [`5. What forma-ref measure warns about the references (views that disagree, and places one view shows and another leaves no room for):${measured.contradictions?.length ? '' : ' nothing.'}`, ...(measured.contradictions || []).map((c) => `- ${c}`),
        ...(Object.keys(measured.agreement || {}).length ? [`Opposite views agree (overlap after mirroring, 1 is identical): ${Object.entries(measured.agreement).map(([k, v]) => `${k} ${v}`).join(', ')}.`] : []),
        'Decide which view is right for each warning before you model there, and write the decision as a comment in the script.'].join('\n'));
  if (measured?.background) out.push(`${measured.background} The workbench scores against these views as they are: read the scores as rough, and trust the lit renders.`);
  const max = job.cycles?.max ?? f.cycles;
  out.push(`6. You have ${max} cycles; a build that fails counts as one. ${splitOf(max)} ${job.checkpoints
    ? 'Checkpoints are on: the workbench stops you after the first cycle of the stage after blockout, after the first cycle of the stage after detail, and at the end, so the user can look. You are started again with their decision.'
    : 'Checkpoints are off: nobody stops you between stages; go on until the model is done or the cycles run out.'}`);
  out.push([`7. The commands. After each batch of changes you have checked locally (forma eval and your probes), run:`,
    `  ${cmd} round ${job.id} --stage <stage> --note "<what you changed and what is still off, with numbers>"${proj}`,
    '(PowerShell: put & in front of a command that starts with a quoted path.)',
    `<stage> is one of ${STAGES.join(', ')}. It builds the script (strict), scores it against the references, renders it lit, keeps all of it in a folder under ${q(join(mdir, `${m.slug}.cycles`))} that it names (kept in "…"), and prints the scores, the places that are off, any pins the user added, and NEXT: what to do.`,
    'It can take several minutes. In Claude\'s Bash tool give it a timeout of 600000 ms; in other agents, the longest allowed.',
    `If it exits saying NEXT: still running, run this, and do not start a new round:\n  ${cmd} wait ${job.id}${proj}`,
    'NEXT: wait a few minutes, then run round again: the workbench was busy or not ready; wait, then run the same round. NEXT: stop: something went wrong that waiting will not mend; say what in your last message, and exit.',
    `When the model is done:\n  ${cmd} finish ${job.id} --summary "<what was measured and matched, what is still a guess>"${proj}`,
    ...(engines && (engines.forma || engines.formaRef) ? [`The programs you may run: ${[engines.forma && `forma ${q(engines.forma)}`, engines.formaRef && `forma-ref ${q(engines.formaRef)}`, engines.python && `Python ${q(engines.python)}${engines.pythonArgs?.length ? ` ${engines.pythonArgs.join(' ')}` : ''}`].filter(Boolean).join(', ')}.`] : [])].join('\n'));
  out.push('8. Never judge the model yourself: every score and render comes from that command. When it says checkpoint or out of cycles, write nothing more and exit.\nYour own probes and renders are for measuring and catching errors between rounds; the scores and lit renders that judge the model come only from round.');
  return `${out.join('\n\n')}\n\n${readFileSync(join(editorRoot, 'skills', 'forma-build', 'SKILL.md'), 'utf8')}`;
}

/** The cycle budget across the stages, about 30/20/35/15 %, in whole cycles adding up to `max`. */
function splitOf(max) {
  if (max < STAGES.length) return `With so few, batch more into each round and spend them where the model is furthest off.`;
  const n = [0.3, 0.2, 0.35, 0.15].map((s) => Math.max(1, Math.round(s * max)));
  n[2] += max - n.reduce((a, b) => a + b, 0);                         // detail takes the rounding
  return `Plan them as about ${STAGES.map((st, i) => `${n[i]} for ${st}`).join(', ')}.`;
}

const fmtMean = (c) => (c.built === false ? `build failed: ${linesOf(c.error)[0] || 'no message'}` : typeof c.mean === 'number' ? `mean ${c.mean.toFixed(3)}` : 'not scored');
const fmtPoint = (p) => (Array.isArray(p) && p.length === 3 && p.every((x) => typeof x === 'number' && Number.isFinite(x)) ? `(${p.map((x) => Math.round(x * 1000) / 1000).join(', ')}) m` : 'no point');

/**
 * What the agent is told when it is started again after a checkpoint: the cycles so far (n, stage, mean, note), the user's
 * decision, their notes, and the pins not yet read, each with its note, point, mesh and screenshot (by its path,
 * in `jobDir` when relative). Sent back means more of the stage that was being looked at: the one before the last cycle's,
 * when the last cycle began a new stage. `more`, the cycles the user added to a build that had finished or run out, makes an
 * approval "carry on with" the stage it was in instead of the next one. `stopped` (why the last run ended) is a start after
 * the agent was lost (a restart, a crash): no decision, it carries on with the stage it was in. Each cycle is listed with the
 * folder it is kept in: a later build of a model numbers its folders after an earlier build's, so n is not the folder.
 */
export function resumeText(job, status, { approved, notes = '', pins = [], jobDir = null, more = 0, stopped = null } = {}) {
  const cycles = Array.isArray(status?.cycles) ? status.cycles.filter((c) => c && typeof c === 'object') : [];
  const last = cycles.at(-1)?.stage ?? status?.stage ?? STAGES[0], before = cycles.at(-2)?.stage;
  const looked = before && before !== last ? before : last;
  const next = looked !== last ? last : STAGES[STAGES.indexOf(last) + 1];
  const out = [`You are started again on build ${job.id}${stopped !== null ? '' : ', after the user looked at it'}. Carry on from the files: the script, the cycle folders listed below and what follows.`];
  out.push([`Cycles so far (${cycles.length} of ${job.cycles?.max ?? '?'}):`, ...cycles.map((c) => `  ${c.n}  ${c.stage}  ${fmtMean(c)}  ${linesOf(c.note).join(' ') || '(no note)'}${typeof c.folder === 'string' && c.folder ? `  (in ${q(c.folder)})` : ''}`)].join('\n'));
  out.push(stopped !== null ? `The last run stopped (${String(stopped).trim() || 'it ended'}). Carry on with ${status?.stage ?? last} from the files.`
    : approved && more > 0 ? `Approved: carry on with ${last}, ${more} more cycle${more === 1 ? '' : 's'}.`
      : approved ? `Approved: go on to the next stage${next ? ` (${next})` : ''}.` : `Sent back: more ${looked}.`);
  const said = String(notes ?? '').trim();
  if (stopped === null || said) out.push(said ? `The user's notes:\n${said}` : 'The user added no notes.');
  const unread = (Array.isArray(pins) ? pins : []).filter((p) => p && p.read !== true);
  if (unread.length) {
    out.push(['Pins the user placed on the model (points in model coordinates; open each screenshot):', ...unread.map((p, i) => {
      const shot = typeof p.screenshot === 'string' && p.screenshot ? (jobDir && !isAbsolute(p.screenshot) ? join(jobDir, p.screenshot) : p.screenshot) : null;
      return `  ${p.n ?? i + 1}. ${linesOf(p.note).join(' ') || '(no note)'} at ${fmtPoint(p.point ?? p.position)} on ${p.mesh || 'no named mesh'}${shot ? `; screenshot ${q(shot)}` : ''}`;
    })].join('\n'));
  }
  out.push('Run the next round as your brief says. When it says checkpoint or out of cycles, write nothing more and exit.');
  return out.join('\n\n');
}
