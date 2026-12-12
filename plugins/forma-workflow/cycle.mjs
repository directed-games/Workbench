// One build cycle of the forma workflow: build the agent's script strict, score it against the reference images, render the
// reference views lit, and keep all of it under models/<slug>/<slug>.cycles/<n>/. The workbench runs cycles, never the agent:
// that is how the agent is kept from judging its own work.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsc, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { writeSafely } from '../../src/requests.mjs';

export const STAGES = ['blockout', 'parts', 'detail', 'materials'];
const MAX_PLACES = 12, ERROR_LINES = 40, KEEP_OUT = 200000;
const NO_REFS = 'no front/back/left/right/top/bottom references to score';
const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];

const tail = (text, n) => String(text).replace(/\r/g, '').trimEnd().split('\n').slice(-n).join('\n');
const plainFile = (f) => { try { const s = lstatSync(f); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
const existsOrLink = (f) => { try { lstatSync(f); return true; } catch { return false; } };
/** A cycle folder's cycle.json, when it is a plain file of at most 1 MB holding an object; else null. */
const recordOf = (f) => { try { if (!plainFile(f) || lstatSync(f).size > 1024 * 1024) return null; const r = JSON.parse(readFileSync(f, 'utf8')); return r && typeof r === 'object' ? r : null; } catch { return null; } };

/** Kills a child and everything it started: taskkill /T on win32 (falling back to c.kill if taskkill fails), the process group elsewhere (children are started detached there). */
export function killTree(c) {
  const direct = () => { try { c.kill('SIGKILL'); } catch { try { c.kill(); } catch { /* gone already */ } } };
  try {
    if (process.platform === 'win32') {
      if (!c.pid) return direct();
      const tk = spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      tk.on('error', direct);
      tk.on('close', (code) => { if (code !== 0) direct(); });
    } else process.kill(-c.pid, 'SIGKILL');
  } catch { direct(); }
}
const aborted = () => Object.assign(new Error('The cycle was stopped.'), { name: 'AbortError' });

/** Runs a program (never through a shell, no input) and resolves { code, out, stdout } with `out` holding stdout and stderr in arrival order; a program that cannot start is code -1. Output also goes to `log`. When `signal` aborts, the program's whole tree is killed and this throws an AbortError. */
function capture(command, cwd, log, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const [file, ...args] = command; let out = '', stdout = '', settled = false, child;
    const end = (code) => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); resolve({ code, out, stdout }); };
    const onAbort = () => { if (settled) return; settled = true; if (child) killTree(child); reject(aborted()); };
    const take = (d) => { const t = String(d); log(t); out += t; if (out.length > KEEP_OUT) out = out.slice(-KEEP_OUT / 2); };
    try { child = spawn(file, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }); } catch (e) { take(`could not start ${file}: ${e.message}\n`); return end(-1); }
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { stdout += d; take(d); }); child.stderr.on('data', take);
    child.on('error', (e) => { take(`could not start ${file}: ${e.message}\n`); end(-1); });
    child.on('close', (code) => end(code ?? -1));
  });
}

/** The script's bytes, read through one descriptor that was checked to be a regular file (no link followed where the platform can say so): what is built is what was checked. */
function snapshot(file) {
  if (!plainFile(file)) throw new Error(`${basename(file)} is not a regular file (a link?), so it was not built.`);
  const fd = openSync(file, fsc.O_RDONLY | (fsc.O_NOFOLLOW || 0));
  try { if (!fstatSync(fd).isFile()) throw new Error(`${basename(file)} is not a regular file, so it was not built.`); return readFileSync(fd); } finally { closeSync(fd); }
}

/** The missing and extra places forma-ref reports, as { view, kind, share, axes, lo, hi }: the 12 largest. */
function placesOf(views) {
  const all = [];
  for (const v of views) for (const [kind, list] of [['missing', v.missing_at], ['extra', v.extra_at]]) for (const p of list || []) all.push({ view: v.name, kind, share: p.share, axes: p.axes, lo: p.lo, hi: p.hi });
  return all.sort((a, b) => b.share - a.share).slice(0, MAX_PLACES);
}

/** Every folder from the project down to `parts` is a real folder inside the project (no link or junction); missing ones are made when `make`. */
export function checkedDir(root, parts, make) {
  const top = realpathSync(root); let p = root;
  for (const part of parts) {
    p = join(p, part);
    let s = null; try { s = lstatSync(p); } catch { /* not there */ }
    if (!s) { if (!make) return null; mkdirSync(p); continue; }
    if (s.isSymbolicLink() || !s.isDirectory()) throw new Error(`${parts.slice(0, parts.indexOf(part) + 1).join('/')} is a link or not a folder, so nothing was written there.`);
  }
  const real = realpathSync(p), r = relative(top, real);
  if (r.startsWith('..') || isAbsolute(r)) throw new Error('That folder leads outside the project, so nothing was written there.');
  return p;
}
const filesOf = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort() : []);

/**
 * The steps of cycle `n` for api.jobs.run (so cycles share the one job slot): build, score, render, record. Each is a
 * `{ label, run(log) }`: a build that fails the strict check must be recorded, not end the job and lose the cycle, and
 * `command` steps cannot do that, so the build, the compare and the render spawn their program themselves and note the
 * outcome. A failed build skips the score and the render and keeps the old .glb.
 *
 * The agent can write in the model's folder, so nothing is judged from there: the script is snapshotted once, everything is
 * built, scored and rendered in a private temporary folder, and only then moved into <slug>.cycles/<n>/ (made fresh) and over
 * <slug>.glb, after every folder on the way is checked not to be a link. The record lists what this cycle made.
 * `signal` stops it: the running program's tree is killed, nothing is recorded and the old .glb stays. `onRecord(record)` gets the record once it is written.
 * `refsDir` is the folder scored against (default <model>/<slug>.refs): a build passes the workbench's own copy, which no agent can change.
 * `folder` is the number of its folder under <slug>.cycles/ (default `n`): a later build of the same model numbers its folders after the earlier build's.
 * `store`, when given, is a folder of the workbench's own (no agent writes there) that gets a second copy of the sheet, the lit
 * renders and the script, made fresh: what the user is shown at a checkpoint is what the cycle made, whatever the agent does after.
 * The record says where the cycle is kept (`folder`, a whole path), the SHA-256 of the .glb it made, and how long each step took.
 * `build`, when given, is the id of the build the cycle is for: the record names it, and a folder already there is replaced
 * only when its record names the same build (a cycle kept, then cut off before the workbench saved it); any other is refused.
 */
export function cycleSteps({ engines, root, model: { dir, slug }, n, stage, note = '', signal, refsDir = null, folder = n, store = null, background = null, build = null }, onRecord = () => {}) {
  const parts = dir.split('/').filter(Boolean), cycle = [...parts, `${slug}.cycles`, String(folder)].join('/'), started = Date.now();
  const script = join(root, ...parts, `${slug}.forma`), refs = refsDir || join(root, ...parts, `${slug}.refs`);
  const st = { priv: null, built: false, error: null, scores: {}, mean: null, places: [], notes: [], renders: [], sheet: null, bytes: null, times: {} };
  if (typeof note === 'string' && note) st.notes.push(note);
  const cleanup = () => { if (st.priv) { try { rmSync(st.priv, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* the temporary folder is the system's to clear */ } st.priv = null; } };
  // each step's seconds go in st.times under `time`
  const guard = (fn, time = null) => async (log) => { const t0 = Date.now(); try { if (signal?.aborted) throw aborted(); await fn(log); if (signal?.aborted) throw aborted(); } catch (e) { cleanup(); throw e; } finally { if (time) st.times[time] = Math.round((Date.now() - t0) / 100) / 10; } };
  const P = (...p) => join(st.priv, ...p);

  return [
    // the format comes from the --out extension, so the glb has its own name in the private folder
    { label: 'Build the script (strict)', run: guard(async (log) => {
      st.bytes = snapshot(script);
      checkedDir(root, [...parts, `${slug}.cycles`], false);                                       // a refused folder is known before the long work
      st.priv = mkdtempSync(join(tmpdir(), 'nfgames-cycle-'));
      writeFileSync(P(`${slug}.forma`), st.bytes);
      const r = await capture([engines.forma, 'eval', '--scene', '--strict', '--out', P(`${slug}.glb`), P(`${slug}.forma`)], root, log, signal);
      if (r.code === 0 && existsSync(P(`${slug}.glb`))) { st.built = true; return; }
      st.error = tail(r.out, ERROR_LINES) || `forma exited ${r.code}`;
    }, 'build') },
    { label: 'Score against the references', run: guard(async (log) => {
      if (!st.built) return log('skipped: the build failed\n');
      // forma-ref refuses a folder without a view (exit 2), so a folder with none is answered here
      const scoreable = existsSync(refs) && (existsSync(join(refs, 'refs.json')) || VIEWS.some((v) => existsSync(join(refs, `${v}.png`))));
      if (!scoreable) { st.notes.push(NO_REFS); return log(`${NO_REFS}\n`); }
      const r = await capture([engines.formaRef, 'compare', refs, P(`${slug}.forma`), '--json', '--out', P('compare')], root, log, signal);
      let d = null; try { d = JSON.parse(r.stdout); } catch { /* the program's own words are in the log */ }
      if (r.code !== 0 || !d || !Array.isArray(d.views)) { st.notes.push(`scoring failed: ${tail(r.out, 5)}`); return; }
      for (const v of d.views) if (typeof v.iou === 'number') st.scores[v.name] = v.iou;
      st.mean = typeof d.mean_iou === 'number' ? d.mean_iou : null;
      st.places = placesOf(d.views);
    }, 'score') },
    { label: 'Render the reference views lit', run: guard(async (log) => {
      if (!st.built) return log('skipped: the build failed\n');
      const command = [engines.python, ...(engines.pythonArgs || []), engines.scripts.litReview, P(`${slug}.glb`), P('lit'), '--views', 'refs', '--jolteon', engines.jolteon, ...(engines.jolteonGpu ? ['--gpu'] : [])];
      const r = await capture(command, root, log, signal);
      if (r.code !== 0) st.notes.push(`rendering failed: ${tail(r.out, 5)}`);
    }, 'render') },
    { label: 'Record the cycle', run: guard((log) => {
      try {
        const dest = checkedDir(root, [...parts, `${slug}.cycles`], true), at = join(dest, String(folder));
        let old = null; try { old = lstatSync(at); } catch { /* none yet */ }
        if (old) {
          if (old.isSymbolicLink() || !old.isDirectory()) throw new Error(`${cycle} is a link or not a folder, so nothing was written there.`);
          if (build && existsOrLink(join(at, 'cycle.json')) && recordOf(join(at, 'cycle.json'))?.build !== build) throw new Error(`${cycle} belongs to another build, so it was not replaced.`);
          rmSync(at, { recursive: true, force: true });
        }
        mkdirSync(at);
        // only what this cycle made, from the private folder; a view that failed its check was not saved, so the list is what exists
        const copy = (from, to) => writeSafely(to, readFileSync(from));
        if (st.built && existsSync(P('compare', 'sheet.png'))) { mkdirSync(join(at, 'compare')); copy(P('compare', 'sheet.png'), join(at, 'compare', 'sheet.png')); st.sheet = `${cycle}/compare/sheet.png`; }
        const pngs = filesOf(P('lit')).filter((f) => /\.png$/i.test(f));
        if (pngs.length) mkdirSync(join(at, 'lit'));
        for (const f of pngs) { copy(P('lit', f), join(at, 'lit', f)); st.renders.push(`${cycle}/lit/${f}`); }
        writeSafely(join(at, `${slug}.forma`), st.bytes);
        // the workbench's own copy, from the private folder too (never read back from the model's folder)
        if (store) {
          rmSync(store, { recursive: true, force: true }); mkdirSync(join(store, 'lit'), { recursive: true });
          if (st.sheet) { mkdirSync(join(store, 'compare')); copy(P('compare', 'sheet.png'), join(store, 'compare', 'sheet.png')); }
          for (const f of pngs) copy(P('lit', f), join(store, 'lit', f));
          writeSafely(join(store, `${slug}.forma`), st.bytes);
        }
        const glbSha256 = st.built ? createHash('sha256').update(readFileSync(P(`${slug}.glb`))).digest('hex') : null;
        if (st.built) {
          const to = join(root, ...parts, `${slug}.glb`);
          try { if (lstatSync(to).isSymbolicLink()) throw new Error(`${slug}.glb is a link, so it was not replaced.`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          copy(P(`${slug}.glb`), to);
        }
        const record = { n, ...(build ? { build } : {}), stage, note: st.notes.join(' - '), built: st.built, error: st.error, scores: st.scores, mean: st.mean, places: st.places, renders: st.renders, sheet: st.sheet, script: `${cycle}/${slug}.forma`,
          folder: at, glbSha256, background: typeof background === 'string' && background ? background : null, times: { build: st.times.build ?? 0, score: st.times.score ?? 0, render: st.times.render ?? 0 }, seconds: Math.round((Date.now() - started) / 100) / 10, at: new Date().toISOString() };
        writeSafely(join(at, 'cycle.json'), `${JSON.stringify(record, null, 2)}\n`);
        log(`cycle ${n}: ${st.built ? `built, mean ${st.mean ?? 'not scored'}` : 'the build failed'}\n`);
        cleanup(); onRecord(record);
      } catch (e) { if (e.name === 'AbortError') throw e; throw new Error(`Cycle ${n} could not be kept: ${e.message}`); }
    }) },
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
    if (last !== before && (before === 'blockout' || before === 'detail')) return { next: 'checkpoint', why: `The build moved on from ${before} to ${last}, so this is the time for a look.` };
  }
  return { next: 'continue', why: `Nothing calls for a stop: ${cycles.length} of ${max} cycles are used.` };
}
