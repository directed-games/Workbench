// One build cycle of the forma workflow: build the agent's script strict, score it against the reference images, render the
// reference views lit, and keep all of it under models/<slug>/<slug>.cycles/<n>/. The workbench runs cycles, never the agent:
// that is how the agent is kept from judging its own work.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeSafely } from '../../src/requests.mjs';

export const STAGES = ['blockout', 'parts', 'detail', 'materials'];
const MAX_PLACES = 12, ERROR_LINES = 40, KEEP_OUT = 200000;
const NO_REFS = 'no front/back/left/right/top/bottom references to score';
const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];

const tail = (text, n) => String(text).replace(/\r/g, '').trimEnd().split('\n').slice(-n).join('\n');
const plainFile = (f) => { try { const s = lstatSync(f); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };

/** Runs a program (never through a shell, no input) and resolves { code, out, stdout } with `out` holding stdout and stderr in arrival order; a program that cannot start is code -1. Output also goes to `log`. */
function capture(command, cwd, log) {
  return new Promise((resolve) => {
    const [file, ...args] = command; let out = '', stdout = '', settled = false;
    const end = (code) => { if (!settled) { settled = true; resolve({ code, out, stdout }); } };
    const take = (d) => { const t = String(d); log(t); out += t; if (out.length > KEEP_OUT) out = out.slice(-KEEP_OUT / 2); };
    let child;
    try { child = spawn(file, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { take(`could not start ${file}: ${e.message}\n`); return end(-1); }
    child.stdout.on('data', (d) => { stdout += d; take(d); }); child.stderr.on('data', take);
    child.on('error', (e) => { take(`could not start ${file}: ${e.message}\n`); end(-1); });
    child.on('close', (code) => end(code ?? -1));
  });
}

/** The missing and extra places forma-ref reports, as { view, kind, share, axes, lo, hi }: the 12 largest. */
function placesOf(views) {
  const all = [];
  for (const v of views) for (const [kind, list] of [['missing', v.missing_at], ['extra', v.extra_at]]) for (const p of list || []) all.push({ view: v.name, kind, share: p.share, axes: p.axes, lo: p.lo, hi: p.hi });
  return all.sort((a, b) => b.share - a.share).slice(0, MAX_PLACES);
}

/**
 * The steps of cycle `n` for api.jobs.run (so cycles share the one job slot): build, score, render, record. Each is a
 * `{ label, run(log) }`: a build that fails the strict check must be recorded, not end the job and lose the cycle, and
 * `command` steps cannot do that, so the build, the compare and the render spawn their program themselves and note the
 * outcome. A failed build skips the score and the render and keeps the old .glb. `onRecord(record)` gets the record
 * once it is written.
 */
export function cycleSteps({ engines, root, model: { dir, slug }, n, stage, note = '' }, onRecord = () => {}) {
  const rel = (...p) => [dir, ...p].join('/'), abs = (r) => join(root, ...r.split('/'));
  const cycle = rel(`${slug}.cycles`, String(n)), started = Date.now();
  const script = abs(rel(`${slug}.forma`)), glb = abs(rel(`${slug}.glb`)), tmp = abs(rel(`${slug}.tmp.glb`)), refs = abs(rel(`${slug}.refs`));
  const st = { built: false, error: null, scores: {}, mean: null, places: [], renders: [], sheet: null, notes: [] };
  if (typeof note === 'string' && note) st.notes.push(note);

  return [
    // the format comes from the --out extension (a .glb.tmp name is refused), so it builds to <slug>.tmp.glb and renames over <slug>.glb
    { label: 'Build the script (strict)', run: async (log) => {
      mkdirSync(abs(cycle), { recursive: true });
      rmSync(tmp, { force: true });
      const r = await capture([engines.forma, 'eval', '--scene', '--strict', '--out', tmp, script], root, log);
      if (r.code === 0 && existsSync(tmp)) { renameSync(tmp, glb); st.built = true; return; }
      rmSync(tmp, { force: true });
      st.error = tail(r.out, ERROR_LINES) || `forma exited ${r.code}`;
    } },
    { label: 'Score against the references', run: async (log) => {
      if (!st.built) return log('skipped: the build failed\n');
      // forma-ref refuses a folder without a view (exit 2), so a folder with none is answered here
      const scoreable = existsSync(refs) && (existsSync(join(refs, 'refs.json')) || VIEWS.some((v) => existsSync(join(refs, `${v}.png`))));
      if (!scoreable) { st.notes.push(NO_REFS); return log(`${NO_REFS}\n`); }
      const out = abs(`${cycle}/compare`);
      const r = await capture([engines.formaRef, 'compare', refs, script, '--json', '--out', out], root, log);
      let d = null; try { d = JSON.parse(r.stdout); } catch { /* the program's own words are in the log */ }
      if (r.code !== 0 || !d || !Array.isArray(d.views)) { st.notes.push(`scoring failed: ${tail(r.out, 5)}`); return; }
      for (const v of d.views) if (typeof v.iou === 'number') st.scores[v.name] = v.iou;
      st.mean = typeof d.mean_iou === 'number' ? d.mean_iou : null;
      st.places = placesOf(d.views);
      if (existsSync(join(out, 'sheet.png'))) st.sheet = `${cycle}/compare/sheet.png`;
    } },
    { label: 'Render the reference views lit', run: async (log) => {
      if (!st.built) return log('skipped: the build failed\n');
      const out = abs(`${cycle}/lit`);
      const command = [engines.python, ...(engines.pythonArgs || []), engines.scripts.litReview, glb, out, '--views', 'refs', '--jolteon', engines.jolteon, ...(engines.jolteonGpu ? ['--gpu'] : [])];
      const r = await capture(command, root, log);
      if (r.code !== 0) st.notes.push(`rendering failed: ${tail(r.out, 5)}`);
      if (existsSync(out)) st.renders = readdirSync(out).filter((f) => /\.png$/i.test(f)).sort().map((f) => `${cycle}/lit/${f}`);   // a view that failed its check is reported, not saved: what is there is what was made
    } },
    { label: 'Record the cycle', run: (log) => {
      const record = { n, stage, note: st.notes.join(' - '), built: st.built, error: st.error, scores: st.scores, mean: st.mean, places: st.places, renders: st.renders, sheet: st.sheet, script: null, seconds: Math.round((Date.now() - started) / 100) / 10, at: new Date().toISOString() };
      mkdirSync(abs(cycle), { recursive: true });
      if (plainFile(script)) { writeSafely(abs(`${cycle}/${slug}.forma`), readFileSync(script)); record.script = `${cycle}/${slug}.forma`; }   // the agent could swap it for a link between the two
      writeSafely(abs(`${cycle}/cycle.json`), `${JSON.stringify(record, null, 2)}\n`);
      log(`cycle ${n}: ${st.built ? `built, mean ${st.mean ?? 'not scored'}` : 'the build failed'}\n`);
      onRecord(record);
    } },
  ];
}

/** Runs cycle `n` straight through (the tests do; the plugin runs the same steps as a job) and returns its record. */
export async function runCycle({ log = () => {}, ...opts }) {
  let record = null;
  for (const s of cycleSteps(opts, (r) => { record = r; })) { log(`== ${s.label}\n`); await s.run(log); }
  return record;
}

/**
 * What to do after the cycles so far (each { stage, ... }): `out-of-cycles` at `max`; a `checkpoint` when they are on and
 * either `final` is set or the last cycle began a stage after blockout or after detail; otherwise `continue`.
 */
export function decide({ cycles, max, checkpoints, final = false }) {
  if (cycles.length >= max) return { next: 'out-of-cycles', why: `All ${max} cycles are used.` };
  if (checkpoints) {
    if (final) return { next: 'checkpoint', why: 'The build is finishing, so this is the time for a look.' };
    const last = cycles.at(-1)?.stage, before = cycles.at(-2)?.stage;
    if (cycles.length > 1 && last !== before && (before === 'blockout' || before === 'detail')) return { next: 'checkpoint', why: `The build moved on from ${before} to ${last}, so this is the time for a look.` };
  }
  return { next: 'continue', why: `Nothing calls for a stop: ${cycles.length} of ${max} cycles are used.` };
}
