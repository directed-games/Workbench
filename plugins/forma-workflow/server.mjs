// Build in Forma, the server part: a build starts the user's agent on a job folder; the agent asks for each cycle through
// the forma service (bin/forma-cycle.mjs writes the request), and the workbench builds, scores and renders it as a job; at
// a checkpoint the build waits for the user, who approves or sends it back, and the agent is started again with what
// happened so far.
//
// What counts is the workbench's own record, in <project>/.nfgames/builds/<id>/, a folder no agent is given: job.json (the
// budget, the checkpoints, the brief's inputs), refs/ (what cycles are scored against), cycles.json and state.json. The job
// folder's job.json and status.json are copies for the agent and the page: the agent can write them, so nothing is read
// back from them, and they are written with writeSafely and read only when they are plain files.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EDITOR_ROOT } from '../../src/project.mjs';
import { jobId, stoppedSummary } from '../../src/reviews.mjs';
import { writeSafely } from '../../src/requests.mjs';
import { writeStatus } from '../../src/matchloop.mjs';
import { findEngines, mcpServers } from './engines.mjs';
import { STAGES, checkedDir, cycleSteps, decide } from './cycle.mjs';
import { briefText, buildState, checkForm, createBuild, measure, resumeText } from './build.mjs';

const SERVICE = 'nfgames.forma-workflow/forma', SLUG = /^[a-z0-9][a-z0-9-]{0,45}$/;
const BUSY_MS = 3000, BUSY_MAX_MS = 30 * 60 * 1000, TOUCH_MS = 60000, NOTES = 20000;
const QUESTION = {
  checkpoint: (stage) => `Checkpoint after ${stage}: approve to go on, or send back with notes.`,
  out: 'Out of cycles: approve to finish, or add cycles.',
  finish: 'Finished: approve to finish, or send back with notes.',
};
const STILL_RUNNING = 'The agent is still finishing its round: try again in a moment.';
const fail = (code, text) => { throw Object.assign(new Error(text), { code }); };
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const q = (p) => `"${p}"`;
/** A JSON file's value when it is a plain file (never through a link), else null. */
const plainJson = (file) => { try { const s = lstatSync(file); if (!s.isFile() || s.isSymbolicLink()) return null; return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const sameDir = (a, b) => { const f = (p) => { const r = resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; }; return f(a) === f(b); };
const text = (v, what) => { if (v === undefined || v === null) return ''; if (typeof v !== 'string' || v.length > NOTES) fail(400, `${what} must be text of at most ${NOTES} characters.`); return v; };
/** Waits `ms`, or less when `signal` aborts. */
const pause = (ms, signal) => new Promise((ok) => { const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); ok(); }; const t = setTimeout(done, ms); signal.addEventListener('abort', done, { once: true }); });

export function activate(api) {
  const root = api.project.root, opts = api.project.options || {};
  const reviewsDir = resolve(root, typeof opts.reviews === 'string' && opts.reviews ? opts.reviews : '.review');   // as src/project.mjs reads it
  const project = { root, reviewsDir, ctx: { editorRoot: EDITOR_ROOT } };
  const inFlight = new Map();                                          // build id -> the AbortController of its running cycle
  const engines = () => findEngines({ workflowDir: api.settings.get('workflowDir'), editorRoot: EDITOR_ROOT, python: api.settings.get('python') });

  /** Build `id` as the workbench keeps it: { id, dir, refsDir, jobDir, job, cycles, state }. 404 when there is none. */
  function open(id) {
    let st; try { st = buildState(project, id); } catch { fail(404, 'No such build.'); }
    const job = plainJson(join(st.dir, 'job.json')), cycles = plainJson(join(st.dir, 'cycles.json')), state = plainJson(join(st.dir, 'state.json'));
    if (!isObj(job) || job.kind !== 'forma-build' || job.id !== id) fail(404, 'No such build.');
    return { id, ...st, jobDir: join(reviewsDir, id), job, cycles: Array.isArray(cycles) ? cycles : [], state: isObj(state) ? state : { state: 'working', stage: STAGES[0] } };
  }
  const buildIds = () => { try { return readdirSync(join(root, '.nfgames', 'builds')).sort().reverse(); } catch { return []; } };
  const left = (b) => Math.max(0, b.job.cycles.max - b.cycles.length);
  const nameOf = (b) => b.job.draft?.name || b.job.model.slug;

  /** The status.json the agent, the page and the server's run bookkeeping read: the workbench's record, over what the file held. */
  function mirror(b) {
    const was = plainJson(join(b.jobDir, 'status.json')), s = b.state, out = { ...(isObj(was) ? was : {}), state: s.state, stage: s.stage, cycles: b.cycles, updatedAt: s.updatedAt };
    for (const k of ['question', 'summary']) { if (s[k]) out[k] = s[k]; else delete out[k]; }
    try { writeStatus(b.jobDir, out); } catch (e) { api.log(`build ${b.id}: status.json not written: ${e.message}`); }
  }
  /** Records the build's new state (and cycles), mirrors it into status.json and tells the page. */
  function save(b, next, cycles = null) {
    const state = { stage: next.stage, state: next.state, ...(next.question ? { question: next.question } : {}), ...(next.final ? { final: next.final } : {}), ...(next.summary ? { summary: next.summary } : {}), updatedAt: new Date().toISOString() };
    if (cycles) { writeSafely(join(b.dir, 'cycles.json'), json(cycles)); b.cycles = cycles; }
    writeSafely(join(b.dir, 'state.json'), json(state)); b.state = state;
    mirror(b); api.events.emit('changed', { id: b.id, state: state.state });
  }
  /** The job, kept in both places: the workbench's copy counts, the job folder's is for display. */
  function saveJob(b, job) {
    writeSafely(join(b.dir, 'job.json'), json(job)); b.job = job;
    try { writeSafely(join(b.jobDir, 'job.json'), json(job)); } catch (e) { api.log(`build ${b.id}: job.json not copied: ${e.message}`); }
  }
  /** The pins the user placed that the agent has not been given (<jobDir>/pins.json, appended to by the page). */
  const unreadPins = (b) => { const all = plainJson(join(b.jobDir, 'pins.json')); return Array.isArray(all) ? all.filter((p) => isObj(p) && p.read !== true) : []; };
  function markPinsRead(b) {
    const file = join(b.jobDir, 'pins.json'), all = plainJson(file);
    if (Array.isArray(all) && all.some((p) => isObj(p) && p.read !== true)) { try { writeSafely(file, json(all.map((p) => (isObj(p) ? { ...p, read: true } : p)))); } catch (e) { api.log(`build ${b.id}: pins not marked read: ${e.message}`); } }
  }

  const runOf = (b) => api.agents.running().find((r) => sameDir(r.jobDir, b.jobDir)) ?? null;
  /** A cycle waiting on the workbench prints nothing: its run is marked active so the idle limit leaves it alone. */
  const touch = (b) => { const r = runOf(b); if (r) api.agents.touch(r.runId); };
  /** Starts the build's agent: in the model's folder, given only the job folder, allowed the forma service without asking. */
  const launch = (b, brief, eng) => api.agents.launch({ agent: b.job.form?.agent ?? null, jobDir: b.jobDir, workdir: join(root, ...b.job.model.dir.split('/')), addDirs: [b.jobDir],
    mcpServers: mcpServers(eng), grants: [SERVICE], brief, label: `Build: ${nameOf(b)}` });

  /** The steps as the one job, once the job slot is free: busy is retried every 3 s for up to 30 minutes, the run touched each time. */
  async function whenFree(label, steps, b, signal) {
    for (const end = Date.now() + BUSY_MAX_MS; ;) {
      if (signal.aborted) throw new Error(String(signal.reason));
      try { return api.jobs.run(label, steps); } catch (e) { if (e.code !== 409) throw e; }
      if (Date.now() >= end) fail(409, 'Other work kept the workbench busy for 30 minutes, so this round did not run: run it again.');
      touch(b); await pause(BUSY_MS, signal);
    }
  }
  /** Refuses a round or a finish unless the build is working with nothing running. */
  function mustWork(b) {
    if (inFlight.has(b.id)) fail(409, 'a round is already running for this build');
    if (b.state.state === 'needs-input') fail(409, 'the build is waiting for the user');
    if (b.state.state !== 'working') fail(409, 'the build has ended');
  }

  /** cycle { job, stage, note } -> { record, decision, pins, left }: the next cycle, numbered and decided by the workbench's own record. */
  async function cycle(input) {
    const b = open(input.job), stage = input.stage, note = text(input.note, 'The note');
    if (!STAGES.includes(stage)) fail(400, `The stage is one of ${STAGES.join(', ')}.`);
    mustWork(b);
    const ac = new AbortController(); inFlight.set(b.id, ac);
    const ticker = setInterval(() => touch(b), TOUCH_MS); ticker.unref?.();
    try {
      touch(b);
      const eng = await engines(), gone = eng.missing.filter((m) => ['forma', 'formaRef', 'jolteon', 'python', 'scripts'].includes(m.id));
      if (gone.length) fail(409, `The engines are not ready, so the round did not run: ${gone.map((m) => m.text).join('; ')}.`);
      const n = b.cycles.length + 1; let record = null;
      const steps = cycleSteps({ engines: eng, root, model: b.job.model, n, stage, note, signal: ac.signal, refsDir: b.refsDir }, (r) => { record = r; });
      const run = await whenFree(`Build ${nameOf(b)}: cycle ${n}`, steps, b, ac.signal), job = await run.done;
      if (ac.signal.aborted) throw new Error(String(ac.signal.reason));
      if (!record) throw new Error(`cycle ${n} could not run: ${job.log.trim().split('\n').slice(-3).join(' ')}`);
      // settings may have changed while it ran; the cycle is kept whatever the state is now
      const now = open(b.id), cycles = [...now.cycles, record], max = now.job.cycles.max;
      const decision = decide({ cycles, max, checkpoints: now.job.checkpoints === true });
      let next = { ...now.state, stage };
      if (now.state.state === 'working' && decision.next === 'checkpoint') next = { stage, state: 'needs-input', question: QUESTION.checkpoint(cycles.at(-2)?.stage ?? stage) };
      if (now.state.state === 'working' && decision.next === 'out-of-cycles') next = { stage, state: 'needs-input', question: QUESTION.out, final: 'out' };
      save(now, next, cycles);
      const pins = unreadPins(now); markPinsRead(now);
      return { record, decision, pins, left: Math.max(0, max - cycles.length) };
    } finally { clearInterval(ticker); if (inFlight.get(b.id) === ac) inFlight.delete(b.id); }
  }

  /** finish { job, summary }: with checkpoints on, the last checkpoint (the user looks); off, the build is done. */
  function finish(input) {
    const b = open(input.job), summary = text(input.summary, 'The summary').trim();
    if (!summary) fail(400, 'finish needs a summary of what was matched and what is still a guess.');
    mustWork(b);
    if (b.job.checkpoints === true) { save(b, { stage: b.state.stage, state: 'needs-input', question: QUESTION.finish, final: 'finish', summary }); return { state: 'needs-input', text: 'Finish sent: the user will look at the model and decide.' }; }
    save(b, { stage: b.state.stage, state: 'done', summary }); return { state: 'done', text: 'Finish sent: the build is done.' };
  }

  /** Starts the agent again on a build that waited: the brief again (a new run remembers nothing), then what happened and what the user said. */
  async function resume(b, { approved, notes = '', max }) {
    const eng = await engines(), prev = { job: b.job, state: b.state };
    const job = max !== undefined && max !== b.job.cycles.max ? { ...b.job, cycles: { ...b.job.cycles, max } } : b.job, pins = unreadPins(b);
    const brief = `${briefText(job, { root, editorRoot: EDITOR_ROOT, jobDir: b.jobDir, engines: eng })}\n\n${resumeText(job, { cycles: b.cycles, stage: b.state.stage }, { approved, notes, pins, jobDir: b.jobDir })}`;
    if (job !== b.job) saveJob(b, job);
    save(b, { stage: b.state.stage, state: 'working' });                // before the start: the agent's first round must find the build working
    try { const { runId } = await launch(b, brief, eng); markPinsRead(b); return { id: b.id, state: 'working', runId }; }
    catch (e) { if (prev.job !== b.job) saveJob(b, prev.job); save(b, prev.state); throw e; }
  }
  function mustWait(b) {
    if (b.state.state !== 'needs-input') fail(409, 'This build is not waiting for you.');
    if (runOf(b)) fail(409, STILL_RUNNING);
  }
  /** Approve: a finished build, or one out of cycles with none added, is done; otherwise the agent goes on to the next stage. */
  async function approve(b, { notes, addCycles } = {}) {
    mustWait(b);
    const said = text(notes, 'Notes'), add = addCycles === undefined || addCycles === null || addCycles === 0 ? 0 : addCycles;
    if (add && (!Number.isInteger(add) || add < 1 || b.job.cycles.max + add > 60)) fail(400, `Cycles to add: a whole number that keeps the total at 60 or less (it is ${b.job.cycles.max}).`);
    const max = b.job.cycles.max + add;
    if (max - b.cycles.length <= 0 || (b.state.final === 'finish' && !add)) {
      if (add) saveJob(b, { ...b.job, cycles: { ...b.job.cycles, max } });
      save(b, { stage: b.state.stage, state: 'done', summary: b.state.summary || `Approved by you after ${b.cycles.length} cycles.` });
      return { id: b.id, state: 'done' };
    }
    return resume(b, { approved: true, notes: said, max });
  }

  api.services.provide('forma', 'status', async () => {
    const e = await engines(), missing = new Map(e.missing.map((m) => [m.id, m]));
    const known = [['forma', 'Forma is built'], ['formaRef', 'forma-ref (the reference checker) is built'], ['jolteon', `Jolteon (the renderer) is built${e.jolteonGpu ? ', for the GPU' : ''}`],
      ['bonedry', 'BoneDry (rigging and motion) is built'], ['hullyeah', 'hullyeah (the mesh finisher) is built'], ['scripts', 'The workflow scripts are there'], ['python', 'Python has numpy and Pillow']];
    const checks = known.map(([id, said]) => (missing.has(id) ? { id, ok: false, text: missing.get(id).text, help: missing.get(id).help } : { id, ok: true, text: said, help: '' }));
    for (const m of e.missing) if (!known.some(([id]) => id === m.id)) checks.push({ id: m.id, ok: false, text: m.text, help: m.help, optional: true });
    return { ready: e.missing.every((m) => m.optional), checks, gpu: !!e.jolteonGpu };
  });
  // measure { slug, length? }: forma-ref's check of a draft's approved views (with the longest side, in metres, when given)
  api.services.provide('forma', 'measure', async ({ slug, length } = {}) => {
    if (typeof slug !== 'string' || !SLUG.test(slug)) fail(400, 'No such draft.');
    let views = null; try { views = checkedDir(root, ['.nfgames', 'drafts', slug, 'views'], false); } catch { /* a link: answered below */ }
    if (!views) fail(404, 'This draft has no approved views to check.');
    const longest = Number(length) > 0 && Number.isFinite(Number(length)) ? Number(length) : null;
    return measure(await engines(), views, { longest });
  });
  api.services.provide('forma', 'cycle', (input) => cycle(input));
  api.services.provide('forma', 'finish', async (input) => finish(input));
  // setup: the default agent follows FOR-AGENTS.md in the model-workflow folder (it clones and builds the engines there), from
  // a job folder of kind 'setup', with no services granted
  api.services.provide('forma', 'setup', async () => {
    let words; try { words = readFileSync(join(EDITOR_ROOT, 'FOR-AGENTS.md'), 'utf8'); } catch { fail(400, 'The setup instructions (FOR-AGENTS.md) are not in the workbench folder, so there is nothing to give an agent. Update the workbench, or set up the engines by hand.'); }
    const workdir = dirname(EDITOR_ROOT), now = new Date();
    mkdirSync(reviewsDir, { recursive: true });
    const id = jobId(reviewsDir, 'setup', now), dir = join(reviewsDir, id), tmp = `${dir}.tmp`;
    try { mkdirSync(tmp); writeSafely(join(tmp, 'job.json'), json({ id, kind: 'setup', createdAt: now.toISOString(), workdir })); writeStatus(tmp, { state: 'working', updatedAt: now.toISOString() }); renameSync(tmp, dir); }
    catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
    const brief = `${words}\n\nThe NFGames Workbench started you to do this in ${q(workdir)}. When you have finished, write ${q(join(dir, 'status.json'))} as {"state": "done" or "failed", "summary": "<what was done; what failed and what the user should do>"}, then exit.`;
    try { const { runId } = await api.agents.launch({ agent: null, jobDir: dir, workdir, addDirs: [dir], grants: [], mcpServers: {}, brief, label: 'Set up the engines' }); return { id, runId }; }
    catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
  });

  // POST /build { slug, form }: checks the engines, checks the draft's views, makes the build and starts the agent
  api.routes.post('/build', async ({ body = {} }) => {
    if (typeof body.slug !== 'string' || !SLUG.test(body.slug)) fail(400, 'No such draft.');
    if (!isObj(body.form)) fail(400, 'The form is missing.');
    const form = checkForm({ cycles: api.settings.get('cycles'), checkpoints: api.settings.get('checkpoints'), ...body.form });
    const eng = await engines(), needs = eng.missing.filter((m) => !m.optional);
    if (needs.length) fail(409, `This step needs: ${needs.map((m) => m.text).join('; ')}.`);
    let views = null; try { views = checkedDir(root, ['.nfgames', 'drafts', body.slug, 'views'], false); } catch { /* createBuild refuses it */ }
    const made = createBuild(project, { draft: body.slug, form, measure: views ? await measure(eng, views, { longest: form.length }) : null, engines: eng, log: (line) => api.log(line) });
    const b = open(made.id);
    try { save(b, { stage: STAGES[0], state: 'working' }, []); const { runId } = await launch(b, b.job.brief, eng); return { id: b.id, runId }; }
    catch (e) { rmSync(b.jobDir, { recursive: true, force: true }); rmSync(b.dir, { recursive: true, force: true }); throw e; }   // not started: no build waits for nobody
  });
  api.routes.get('/builds', () => buildIds().flatMap((id) => { let b; try { b = open(id); } catch { return []; }
    const scored = b.cycles.filter((c) => isObj(c) && typeof c.mean === 'number').at(-1);
    return [{ id, name: nameOf(b), slug: b.job.model.slug, state: b.state.state, cycles: b.cycles.length, max: b.job.cycles.max, stage: b.state.stage, mean: scored ? scored.mean : null }]; }));
  api.routes.get('/build', ({ query }) => {
    const b = open(String(query.id ?? '')), s = b.state;
    return { job: b.job, status: { state: s.state, stage: s.stage, question: s.question ?? null, summary: s.summary ?? null, cycles: b.cycles, updatedAt: s.updatedAt ?? null }, running: !!runOf(b), max: b.job.cycles.max, left: left(b) };
  });
  api.routes.post('/build/approve', async ({ body = {} }) => approve(open(body.id), { notes: body.notes, addCycles: body.addCycles }));
  api.routes.post('/build/send-back', async ({ body = {} }) => {
    const b = open(body.id); mustWait(b);
    const notes = text(body.notes, 'Notes');
    if (left(b) <= 0) fail(409, 'No cycles are left: add cycles first, or approve to finish.');
    return resume(b, { approved: false, notes });
  });
  // POST /build/settings { id, checkpoints?, max? }: both copies of the job; checkpoints switched off while the build waits approves it
  api.routes.post('/build/settings', async ({ body = {} }) => {
    const b = open(body.id), { checkpoints, max } = body;
    if (checkpoints !== undefined && typeof checkpoints !== 'boolean') fail(400, 'Stop at checkpoints must be on or off.');
    if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 60)) fail(400, 'Cycles must be between 1 and 60.');
    if (max !== undefined && max < b.cycles.length) fail(400, `Cycles cannot be fewer than the ${b.cycles.length} already used.`);
    const off = checkpoints === false && b.job.checkpoints === true && b.state.state === 'needs-input';
    if (off && runOf(b)) fail(409, STILL_RUNNING);
    saveJob(b, { ...b.job, ...(checkpoints !== undefined ? { checkpoints } : {}), ...(max !== undefined ? { cycles: { ...b.job.cycles, max } } : {}) });
    api.events.emit('changed', { id: b.id, state: b.state.state });
    return off ? { job: b.job, ...(await approve(b, {})) } : { id: b.id, job: b.job, state: b.state.state };
  });
  // POST /build/stop { id }: the round in flight is stopped, the agent with it, and the build fails
  api.routes.post('/build/stop', ({ body = {} }) => {
    const b = open(body.id);
    if (!['working', 'needs-input'].includes(b.state.state)) fail(409, 'the build has ended');
    inFlight.get(b.id)?.abort('stopped by the user');
    const r = runOf(b); if (r) api.agents.stop(r.runId);
    save(b, { stage: b.state.stage, state: 'failed', summary: 'Stopped by you.' });
    return { id: b.id, state: 'failed' };
  });
  // GET /build/file ?id=&path=: a PNG or a .forma under the build's <slug>.cycles/ or <slug>.refs/, by its path from the project; no link anywhere on the way
  api.routes.get('/build/file', ({ query }) => {
    const b = open(String(query.id ?? '')), path = String(query.path ?? ''), m = b.job.model, notHere = () => fail(404, 'not here');
    const base = [`${m.dir}/${m.slug}.cycles/`, `${m.dir}/${m.slug}.refs/`].find((p) => path.startsWith(p));
    if (!base || !/\.(png|forma)$/i.test(path)) notHere();
    const rest = path.slice(base.length).split('/');
    if (!rest.every((s) => /^[A-Za-z0-9_ -][A-Za-z0-9._ -]*$/.test(s))) notHere();   // no empty part, none starting with a dot, no separator of another kind
    try { const dir = checkedDir(root, [...base.slice(0, -1).split('/'), ...rest.slice(0, -1)], false), s = dir && lstatSync(join(dir, rest.at(-1))); if (!s || !s.isFile() || s.isSymbolicLink()) notHere(); }
    catch (e) { if (e.code === 404) throw e; notHere(); }
    return api.routes.file(path);
  });

  // A run that ends while its build works (it exited, was idle, or the workbench closed) leaves the build failed; a round still running stops.
  api.agents.onExit(({ jobDir, ...end }) => {
    if (!sameDir(dirname(jobDir), reviewsDir)) return;
    let b; try { b = open(basename(jobDir)); } catch { return; }
    if (b.state.state !== 'working') return;
    inFlight.get(b.id)?.abort('the agent stopped');
    save(b, { stage: b.state.stage, state: 'failed', summary: stoppedSummary(end) });
  });
  // a build still working with no run in its job folder lost its agent while this plugin was not running (a restart)
  for (const id of buildIds()) {
    try { const b = open(id); if (b.state.state === 'working' && !existsSync(join(b.jobDir, 'run.json'))) save(b, { stage: b.state.stage, state: 'failed', summary: stoppedSummary({ reason: 'restart' }) }); }
    catch { /* not a build */ }
  }
  // turned off, or the workbench closing: every round in flight stops
  api.onDispose(() => { for (const ac of inFlight.values()) ac.abort('the workbench closed'); });
}
