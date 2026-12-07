// Build jobs, the editor's side. A build job (job.kind "build", sent by a plugin through inbox.mjs) asks a session to
// make a draft's model in code. The session takes the job, says which pass it is on, and hands over a GLB with the
// files it was built from. Here the GLB is checked (a model, the size the job asked for, its origin in the middle of
// its box), saved as models/<slug>/<slug>.glb with <slug>.refs/ (the job's own copies of the concept and views) and
// <slug>.src/ (the source), and scored by the editor's scorer: the session never judges its own result.
// Every path is made from a slug checked here, never read from job.json, and a refusal changes nothing.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { openJob, writeStatus } from './matchloop.mjs';
import { glbJson, sceneBounds } from './glb.mjs';
import { DEFAULTS, normaliseMatch } from './match.mjs';

const bad = (text, code = 400) => { throw Object.assign(new Error(text), { code }); };
const SLUG = /^[a-z0-9][a-z0-9-]{0,45}$/, VIEW = /^[a-z][a-z-]{0,20}$/, SOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const AXIS = ['x', 'y', 'z'], SOURCES = 20, SOURCE_BYTES = 2 * 1024 * 1024;
const now = () => new Date().toISOString();
const round = (n) => +n.toFixed(3);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** What a GLB file holds, held to the job: { longest (metres), origin (where 0,0,0 sits in its box, 0 to 1 on x, y and z,
 *  as the scorer's shape.origin), meshes }. Throws when it is not a model, when its longest side is more than limits.size
 *  off `length`, or its origin more than limits.pivot off the middle. A limit that is off counts as its default. */
export function checkGlb(file, { length, limits = {} } = {}) {
  const size = limits.size || DEFAULTS.limits.size, pivot = limits.pivot || DEFAULTS.limits.pivot, name = basename(String(file));
  let gltf; try { gltf = glbJson(file); } catch (e) { bad(`${name}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); }
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes.length : 0, { min, max } = meshes ? sceneBounds(gltf) : { min: [], max: [] };
  if (!meshes || !min.every(Number.isFinite) || !max.every(Number.isFinite)) bad(`${name}: no mesh in its scene`);
  const extent = AXIS.map((_, i) => max[i] - min[i]), longest = round(Math.max(...extent));
  if (!(longest > 0)) bad(`${name}: its mesh has no size`);
  if (Math.abs(longest - length) / length > size) bad(`${name}: the longest side is ${longest} m, the job says ${round(length)} m (more than ${round(size * 100)}% off). Scale the model and export it again.`);
  const origin = extent.map((e, i) => (e > 0 ? round(-min[i] / e) : 0.5));
  const off = origin.findIndex((o) => Math.abs(o - 0.5) > pivot);
  if (off >= 0) bad(`${name}: the origin is not in the middle of the model's box (${AXIS[off]}: ${origin[off]} of the way along, not 0.5). Centre the model and export it again.`);
  return { longest, origin, meshes };
}

/** Build job `id`: its folder, job, status and state ('queued' while no session has taken it). */
function open(project, id) {
  const { dir, job, status } = openJob(project, id);
  if (job.kind !== 'build' || !job.build || typeof job.build !== 'object') bad('not a build job');
  return { dir, job, status, state: existsSync(join(dir, 'status.json')) ? status.state : 'queued' };
}
/** Throws unless a session may go on with the job: one that was stopped, is over, or was never taken says so. */
function going(o) {
  if (o.status.stopped) bad(`this job was stopped: ${o.status.summary || 'no reason given'}. Stop working on it.`);
  if (o.state === 'queued') bad('no session has taken this job: take the job first (build.mjs start)');
  if (!['working', 'needs-input'].includes(o.state)) bad(`this job is ${o.state || 'in no known state'}`);
  return o;
}

/** A session takes the job: working. One a session marked working by hand (as the skills say to, first) is taken too. */
export function startBuild(project, id) {
  const o = open(project, id);
  if (o.state !== 'queued') { going(o); if (o.state !== 'working' || o.status.step) bad('a session is already working on this job'); }
  const next = { ...o.status, state: 'working', summary: o.status.summary || '', updatedAt: now(), changedFiles: o.status.changedFiles || [], step: '' };
  writeStatus(o.dir, next);
  return next;
}

/** Where the session is: working with the pass it is on, or needs-input with its question (the page shows both). */
export function buildStatus(project, id, { state = 'working', step, question = '' } = {}) {
  const o = going(open(project, id));
  if (!['working', 'needs-input'].includes(state)) bad('state: working or needs-input');
  const next = { ...o.status, state, updatedAt: now(), summary: o.status.summary || '', changedFiles: o.status.changedFiles || [], step: step === undefined || step === true ? o.status.step || '' : String(step).slice(0, 200) };
  if (state === 'needs-input') next.question = String(question).slice(0, 2000); else delete next.question;
  writeStatus(o.dir, next);
  return next;
}

/** The session gives the job up: failed, with why. Nothing else is touched. */
export function failBuild(project, id, { summary = '' } = {}) {
  const o = going(open(project, id));
  const next = { ...o.status, state: 'failed', summary: String(summary).slice(0, 4000), updatedAt: now(), changedFiles: o.status.changedFiles || [] };
  delete next.question;
  writeStatus(o.dir, next);
  return next;
}

/** The session hands over the model: checked, saved with its references and source, scored. Returns the status written. */
export async function finishBuild(project, id, { glb, sources = [], summary = '', matcher = null, onProgress } = {}) {
  const o = going(open(project, id)), b = o.job.build, slug = b.draft;
  if (typeof slug !== 'string' || !SLUG.test(slug)) bad('this job names no draft');
  if (typeof b.length !== 'number' || !Number.isFinite(b.length) || !(b.length > 0)) bad('this job names no length');
  // the draft's views are still the ones the job was sent with (changing a view removes or replaces its file)
  const views = b.views && typeof b.views === 'object' && !Array.isArray(b.views) ? Object.entries(b.views) : [];
  const same = ([view, hash]) => { if (!VIEW.test(view)) return false; try { return sha(readFileSync(join(project.root, '.nfgames', 'drafts', slug, 'views', `${view}.png`))) === hash; } catch { return false; } };
  if (!views.length || !views.every(same)) bad('the views changed after this was sent: this build is of views the draft no longer has');
  const rel = `models/${slug}/${slug}.glb`, folder = join(project.root, 'models', slug), model = join(folder, `${slug}.glb`), refs = join(folder, `${slug}.refs`), src = join(folder, `${slug}.src`);
  if (existsSync(model) && b.replace !== true) bad(`${rel} is already there: send the job again to replace it`);
  if (typeof glb !== 'string' || !glb) bad('glb: the exported model\'s file');
  const limits = normaliseMatch(project.options.match).limits, checked = checkGlb(glb, { length: b.length, limits });
  // the source: read before anything is removed, since a session may hand over files from the model's own .src folder
  if (!Array.isArray(sources)) bad('sources: a list of files');
  if (sources.length > SOURCES) bad(`at most ${SOURCES} source files`);
  const kept = sources.map((file) => {
    const name = basename(String(file));
    if (/\.(glb|fbx)$/i.test(name)) bad(`${name}: a model is not a source`);
    if (!SOURCE.test(name)) bad(`${name}: a source file's name is letters, digits, dots, dashes and underscores`);
    let st = null; try { st = statSync(file); } catch { /* below */ }
    if (!st || !st.isFile()) bad(`${name}: no such file`);
    if (st.size > SOURCE_BYTES) bad(`${name}: larger than ${SOURCE_BYTES / 1024 / 1024} MB`);
    return [name, readFileSync(file)];
  });
  if (new Set(kept.map(([name]) => name)).size !== kept.length) bad('two source files have the same name');
  const bytes = readFileSync(glb);

  mkdirSync(folder, { recursive: true });
  writeFileSync(`${model}.tmp`, bytes); renameSync(`${model}.tmp`, model);
  rmSync(refs, { recursive: true, force: true }); mkdirSync(refs);
  if (existsSync(join(o.dir, 'concept.png'))) copyFileSync(join(o.dir, 'concept.png'), join(refs, 'concept.png'));
  const sent = existsSync(join(o.dir, 'views')) ? readdirSync(join(o.dir, 'views')).filter((n) => n.endsWith('.png') && VIEW.test(n.slice(0, -4))) : [];
  for (const n of sent) copyFileSync(join(o.dir, 'views', n), join(refs, n));
  rmSync(src, { recursive: true, force: true });
  if (kept.length) { mkdirSync(src); for (const [name, data] of kept) writeFileSync(join(src, name), data); }

  // the score is the editor's. With no scorer, or one that fails, the model stays and the status says why it has no score
  let score = null, scoreError = null, shape = { longest: checked.longest, origin: checked.origin };
  const warnings = [];
  try {
    if (!matcher) throw new Error('no scorer was given');
    const { result } = await matcher.start(rel, { onProgress }).done;
    // the scorer's mean is { silhouette, colour, combined }: the one number shown is the combined score, as a view's is
    score = { mean: result.mean.combined, means: result.mean, views: Object.fromEntries(Object.entries(result.views || {}).map(([v, s]) => [v, s.combined])) };
    if (result.shape) shape = result.shape;
    if (result.orientation && result.orientation.turn) warnings.push(`the model's front is not toward +Z (the scorer turned it ${result.orientation.turn}°)`);
  } catch (e) { scoreError = e.message; }
  const next = { ...o.status, state: 'done', summary: String(summary).slice(0, 4000), updatedAt: now(), changedFiles: [rel, ...kept.map(([name]) => `models/${slug}/${slug}.src/${name}`)], step: '',
    build: { model: rel, length: b.length, shape, score, scoreError, warnings } };
  delete next.question;
  writeStatus(o.dir, next);
  return next;
}
