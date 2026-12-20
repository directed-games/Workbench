// Build in Forma, the server part: a build starts the user's agent on a job folder; the agent asks for each cycle through
// the forma service (bin/forma-cycle.mjs writes the request), and the workbench builds, scores and renders it as a job; at
// a checkpoint the build waits for the user, who approves or sends it back, and the agent is started again with what
// happened so far.
//
// What counts is the workbench's own record, in <project>/.nfgames/builds/<id>/, a folder no agent is given: job.json (the
// budget, the checkpoints, the brief's inputs), refs/ (what cycles are scored against), cycles.json and state.json. The job
// folder's job.json and status.json are copies for the agent and the page: the agent can write them, so nothing is read
// back from them, and they are written with writeSafely and read only when they are plain files.
//
// An agent's request is about the build of the job folder it was written in (the request loop says which), whatever its
// input names; a build agent is granted only the cycle and finish actions. That holds an agent that keeps to its folders
// (a confined one); an unconfined agent can write anywhere, as the agent picker warns.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { EDITOR_ROOT } from '../../src/project.mjs';
import { LIMITS, checkPins, jobId, stoppedSummary } from '../../src/reviews.mjs';
import { inTheWay, writeSafely } from '../../src/requests.mjs';
import { writeStatus } from '../../src/matchloop.mjs';
import { findEngines, mcpServers } from './engines.mjs';
import { STAGES, checkedDir, cycleSteps, decide } from './cycle.mjs';
import { briefText, buildState, checkForm, createBuild, measure, modelsElsewhere, resumeText, targetFolder } from './build.mjs';
import { backgroundWarning } from './background.mjs';

const SERVICE = 'nfgames.forma-workflow/forma', GRANTS = [`${SERVICE}#cycle`, `${SERVICE}#finish`], SLUG = /^[a-z0-9][a-z0-9-]{0,45}$/;
const BUSY_MS = 3000, BUSY_MAX_MS = 30 * 60 * 1000, TOUCH_MS = 60000, NOTES = 20000, MAX_PINS_BYTES = 4 * 1024 * 1024;
// how often a running round rewrites its { waiting } answer: the agent's 45 minutes count from the newest (FORMA_PROGRESS_MS is for the tests)
const PROGRESS_MS = () => Number(process.env.FORMA_PROGRESS_MS) || 30000;
const QUESTION = {
  checkpoint: (stage) => `Checkpoint after ${stage}: approve to go on, or send back with notes.`,
  out: 'Out of cycles: approve to finish, or add cycles.',
  finish: 'Finished: approve to finish, or send back with notes.',
};
const CHANGING = 'The build is changing: try again in a moment.', ENDED = 'The build has ended.', ENDED_PINS = 'The build has ended: pins go to a review instead.';
const LATER_BUILD = 'Another build of this model came after this one: resume that one instead.';
/** The final answer of a round or finish that was in flight when the workbench went away: the agent runs it again. */
const RESTARTED = { ok: false, retry: true, error: 'The workbench restarted before this round ran: run it again.' };
const fail = (code, text) => { throw Object.assign(new Error(text), { code }); };
/** A refusal the agent should meet by waiting and asking again (the workbench busy, the engines not ready, a round running). */
const later = (text) => { throw Object.assign(new Error(text), { code: 409, retry: true }); };
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const q = (p) => `"${p}"`;
const firstLine = (t) => String(t ?? '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
const LIT = ['front', 'back', 'left', 'right', 'top', 'bottom', 'hero'], REFS = ['front', 'back', 'left', 'right', 'top', 'bottom', 'concept'];
/** A plain file's SHA-256, worked out again only when its size or modified time changes; null when it is not a plain file. */
const hashes = new Map();
function sha256Of(file) {
  let s; try { s = lstatSync(file); } catch { return null; }
  if (!s.isFile() || s.isSymbolicLink()) return null;
  const key = `${file}|${s.size}|${s.mtimeMs}`;
  if (!hashes.has(key)) { if (hashes.size > 64) hashes.clear(); try { hashes.set(key, createHash('sha256').update(readFileSync(file)).digest('hex')); } catch { return null; } }
  return hashes.get(key);
}
/** The setup instructions an agent is given: the workbench's FOR-AGENTS.md (FORMA_SETUP_FILE names another; the env name is for the tests). */
const setupFile = () => process.env.FORMA_SETUP_FILE || join(EDITOR_ROOT, 'FOR-AGENTS.md');
/** A JSON file's value when it is a plain file (never through a link) of at most `max` bytes, else null. */
const plainJson = (file, max = Infinity) => { try { const s = lstatSync(file); if (!s.isFile() || s.isSymbolicLink() || s.size > max) return null; return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const sameDir = (a, b) => { const f = (p) => { const r = resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; }; return f(a) === f(b); };
const text = (v, what) => { if (v === undefined || v === null) return ''; if (typeof v !== 'string' || v.length > NOTES) fail(400, `${what} must be text of at most ${NOTES} characters.`); return v; };
/** Waits `ms`, or less when `signal` aborts. */
const pause = (ms, signal) => new Promise((ok) => { const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); ok(); }; const t = setTimeout(done, ms); signal.addEventListener('abort', done, { once: true }); });

export function activate(api) {
  const root = api.project.root, opts = api.project.options || {};
  const reviewsDir = resolve(root, typeof opts.reviews === 'string' && opts.reviews ? opts.reviews : '.review');   // as src/project.mjs reads it
  const project = { root, reviewsDir, ctx: { editorRoot: EDITOR_ROOT } };
  const inFlight = new Map();                                          // build id -> the AbortController of its running cycle
  const busy = new Set();                                              // build ids the user is changing (approve, send back, settings, stop)
  const superseded = new Map();                                        // run id -> the start that waits for that run to end
  const starting = new Set();                                          // build ids whose agent is being started (a failed start undoes its own changes)
  let settingUp = false;
  const engines = () => findEngines({ workflowDir: api.settings.get('workflowDir'), editorRoot: EDITOR_ROOT, python: api.settings.get('python') });

  /** Build `id` as the workbench keeps it: { id, dir, refsDir, jobDir, job, cycles, state }. 404 when there is none. */
  function open(id) {
    let st; try { st = buildState(project, id); } catch { fail(404, 'No such build.'); }
    const job = plainJson(join(st.dir, 'job.json')), cycles = plainJson(join(st.dir, 'cycles.json')), state = plainJson(join(st.dir, 'state.json'));
    if (!isObj(job) || job.kind !== 'forma-build' || job.id !== id) fail(404, 'No such build.');
    return { id, ...st, jobDir: join(reviewsDir, id), job, cycles: Array.isArray(cycles) ? cycles : [], state: isObj(state) ? state : { state: 'working', stage: STAGES[0] } };
  }
  /** The build an agent's request is about: the one whose job folder the request was written in, never what its input names. Others name it by `job`. */
  function buildFor(input, ctx = {}) {
    if (ctx.by !== 'agent') return open(input.job);
    const dir = typeof ctx.jobDir === 'string' ? ctx.jobDir : '';
    if (!dir || !sameDir(dirname(dir), reviewsDir)) fail(403, 'This request was not written in a build\'s job folder.');
    const own = basename(dir);
    if (input.job !== undefined && input.job !== own) fail(403, `This round is for build ${own}, not ${input.job}.`);
    return open(own);
  }
  const buildIds = () => { try { return readdirSync(join(root, '.nfgames', 'builds')).sort().reverse(); } catch { return []; } };
  const left = (b) => Math.max(0, b.job.cycles.max - b.cycles.length);
  const nameOf = (b) => b.job.draft?.name || b.job.model.slug;
  const isOpen = (b) => ['working', 'needs-input'].includes(b.state.state);

  /** The status.json the agent, the page and the server's run bookkeeping read: the workbench's record, over what the file held. */
  function mirror(b) {
    const was = plainJson(join(b.jobDir, 'status.json')), s = b.state, out = { ...(isObj(was) ? was : {}), state: s.state, stage: s.stage, cycles: b.cycles, updatedAt: s.updatedAt };
    for (const k of ['question', 'summary']) { if (s[k]) out[k] = s[k]; else delete out[k]; }
    try { writeStatus(b.jobDir, out); } catch (e) { api.log(`build ${b.id}: status.json not written: ${e.message}`); }
  }
  /** Records the build's new state (and cycles), mirrors it into status.json and tells the page. Returns the state saved. */
  function save(b, next, cycles = null) {
    const state = { stage: next.stage, state: next.state, ...(next.question ? { question: next.question } : {}), ...(next.final ? { final: next.final } : {}), ...(next.summary ? { summary: next.summary } : {}), updatedAt: new Date().toISOString() };
    if (cycles) { writeSafely(join(b.dir, 'cycles.json'), json(cycles)); b.cycles = cycles; }
    writeSafely(join(b.dir, 'state.json'), json(state)); b.state = state;
    mirror(b); api.events.emit('changed', { id: b.id });
    return state;
  }
  /** The job, kept in both places: the workbench's copy counts, the job folder's is for display. */
  function saveJob(b, job) {
    writeSafely(join(b.dir, 'job.json'), json(job)); b.job = job;
    try { writeSafely(join(b.jobDir, 'job.json'), json(job)); } catch (e) { api.log(`build ${b.id}: job.json not copied: ${e.message}`); }
  }
  /** The pins the user placed (<jobDir>/pins.json, appended to by the page): a plain file of at most 4 MB, else none. */
  function pinsOf(b) {
    const file = join(b.jobDir, 'pins.json');
    try { if (lstatSync(file).size > MAX_PINS_BYTES) { api.log(`build ${b.id}: pins.json is larger than 4 MB; its pins are left out`); return null; } } catch { return null; }
    const all = plainJson(file, MAX_PINS_BYTES); return Array.isArray(all) ? all : null;
  }
  const unreadPins = (b) => (pinsOf(b) || []).filter((p) => isObj(p) && p.read !== true);
  /** Marks read the pins that were handed on, `given` (as they were read then): a pin added since is left unread for the next round. */
  function markPinsRead(b, given) {
    const key = (p) => JSON.stringify([p.n, p.note, p.screenshot]), handed = new Set(given.map(key)), all = pinsOf(b);
    const done = (p) => isObj(p) && p.read !== true && handed.has(key(p));
    if (all && all.some(done)) { try { writeSafely(join(b.jobDir, 'pins.json'), json(all.map((p) => (done(p) ? { ...p, read: true } : p)))); } catch (e) { api.log(`build ${b.id}: pins not marked read: ${e.message}`); } }
  }
  /** The pins as the agent is shown them: a screenshot or reference by its whole path in the job folder. */
  const shown = (b, pins) => pins.map((p) => { const abs = (x) => (typeof x === 'string' && x && !isAbsolute(x) ? join(b.jobDir, x) : x);
    return { ...p, ...(p.screenshot !== undefined ? { screenshot: abs(p.screenshot) } : {}), ...(Array.isArray(p.refs) ? { refs: p.refs.map(abs) } : {}) }; });

  const runOf = (b) => api.agents.running().find((r) => sameDir(r.jobDir, b.jobDir)) ?? null;
  /** A live agent in the build's job folder that is not one of this plugin's runs (from before a restart): { pid }, else null. */
  const staleOf = (b) => api.agents.staleRun?.(b.jobDir) ?? null;
  /** Another build of the same model folder that is open, or was made after `b`: its cycles go to the folders after b's, so b
   *  going on would write over them. */
  const laterBuild = (b) => buildIds().some((id) => { if (id === b.id) return false; let o; try { o = open(id); } catch { return false; }
    if (o.job.model?.dir !== b.job.model?.dir) return false;
    const at = (x) => String(x.job.createdAt ?? ''); return isOpen(o) || at(o) > at(b) || (at(o) === at(b) && o.id > b.id); });
  /** Why the build cannot be resumed, or null when it can: its agent is gone, it failed with cycles left or is still marked
   *  working, and it is the last build of its model. */
  function whyNotResume(b) {
    if (inFlight.has(b.id) || runOf(b)) return 'The agent of this build is running.';
    const stale = staleOf(b); if (stale) return `An agent from before the restart may still be running on this build (pid ${stale.pid}): wait for it to end, then resume.`;
    if (b.state.state === 'failed') { if (left(b) <= 0) return 'No cycles are left: raise Max cycles first.'; }
    else if (b.state.state !== 'working') return b.state.state === 'needs-input' ? 'This build is waiting for you: approve it or send it back.' : 'This build is done.';
    return laterBuild(b) ? LATER_BUILD : null;
  }
  /** The cycle whose model the .glb no longer is (its SHA-256 is not the last built cycle's), else null. */
  function changedSince(b) {
    const last = [...b.cycles].reverse().find((c) => isObj(c) && c.built !== false && typeof c.glbSha256 === 'string');
    if (!last) return null;
    return sha256Of(join(root, ...b.job.model.dir.split('/'), `${b.job.model.slug}.glb`)) === last.glbSha256 ? null : last.n;
  }
  /** A cycle waiting on the workbench prints nothing: its run is marked active so the idle limit leaves it alone. */
  const touch = (b) => { const r = runOf(b); if (r) api.agents.touch(r.runId); };
  /** The request files of the build's job folder (none when the requests folder is a link or not a folder). */
  const requestsOf = (b) => { const dir = join(b.jobDir, 'requests'); try { const s = lstatSync(dir); if (!s.isDirectory() || s.isSymbolicLink()) return { dir, names: [] }; return { dir, names: readdirSync(dir).filter((x) => /\.json$/.test(x) && !x.endsWith('.answer.json')) }; } catch { return { dir, names: [] }; } };
  const markOne = (b, dir, f) => { const to = join(dir, f.replace(/\.json$/, '.delivered'));
    try { lstatSync(to); return; } catch { /* not marked yet */ }
    try { writeSafely(to, `${new Date().toISOString()}\n`); } catch (e) { api.log(`build ${b.id}: ${f} not marked delivered: ${e.message}`); } };
  /** A round or finish that was in flight when the workbench went away (a crash, a power loss, a killed process tree) has no
   *  answer, or only a { waiting } one, and nothing will answer it: the agent's CLI would wait on it for 45 minutes. Each is
   *  given its final answer (run it again) and marked delivered, so a new agent's first round sends a new request, and an agent
   *  that outlived the restart is let go. Not while a round of this build runs here; links are left alone. */
  function answerOrphans(b) {
    if (inFlight.has(b.id)) return;
    const { dir, names } = requestsOf(b);
    for (const f of names.filter((x) => /^(cycle|finish)-/.test(x))) {
      const req = join(dir, f), ans = join(dir, f.replace(/\.json$/, '.answer.json'));
      try { const s = lstatSync(req); if (!s.isFile() || s.isSymbolicLink()) continue; } catch { continue; }
      let s = null; try { s = lstatSync(ans); } catch { /* no answer at all */ }
      if (s && (!s.isFile() || s.isSymbolicLink())) continue;
      const a = s ? plainJson(ans, 1024 * 1024) : null;
      if (isObj(a) && typeof a.ok === 'boolean') continue;
      try { writeSafely(ans, json(RESTARTED)); } catch (e) { api.log(`build ${b.id}: ${f} not answered: ${e.message}`); continue; }
      markOne(b, dir, f);
    }
  }
  /** Marks every answered request in the job folder delivered, once the ones left in flight are answered: a new agent is told
   *  the history in its brief, so an answer the last one never showed is not shown to it as its own (its first round sends a
   *  new request). Links are left alone. */
  function markDelivered(b) {
    answerOrphans(b);
    const { dir, names } = requestsOf(b);
    for (const f of names) {
      const a = plainJson(join(dir, f.replace(/\.json$/, '.answer.json')));
      if (isObj(a) && typeof a.ok === 'boolean') markOne(b, dir, f);
    }
  }
  /** Starts the build's agent: in the model's folder, given only the job folder, allowed the cycle and finish actions without
   *  asking. A start that fails is not a run that ended: its exit leaves the build to the caller, who undoes what it changed. */
  async function launch(b, brief, eng) {
    markDelivered(b); starting.add(b.id);
    try { return await api.agents.launch({ agent: b.job.form?.agent ?? null, jobDir: b.jobDir, workdir: join(root, ...b.job.model.dir.split('/')), addDirs: [b.jobDir],
      mcpServers: mcpServers(eng), grants: GRANTS, brief, label: `Build: ${nameOf(b)}` }); }
    finally { starting.delete(b.id); }
  }

  /** The steps as the one job, once the job slot is free: busy is retried every 3 s for up to 30 minutes, the run touched each time. */
  async function whenFree(label, steps, b, signal, say = () => {}) {
    for (const end = Date.now() + BUSY_MAX_MS; ;) {
      if (signal.aborted) throw new Error(String(signal.reason));
      try { return api.jobs.run(label, steps); } catch (e) { if (e.code !== 409) throw e; }
      if (Date.now() >= end) later('Other work kept the workbench busy for 30 minutes, so this round did not run: run it again.');
      say(`${label}: waiting for other work in the workbench to end.`); touch(b); await pause(BUSY_MS, signal);
    }
  }
  /** Refuses a round or a finish unless the build is working with nothing running. */
  function mustWork(b) {
    if (inFlight.has(b.id)) later('A round is already running for this build.');
    if (b.state.state === 'needs-input') fail(409, 'The build is waiting for the user.');
    if (b.state.state !== 'working') fail(409, 'The build has ended.');
  }

  /** cycle { job, stage, note } -> { record, decision, pins, left }: the next cycle, numbered and decided by the workbench's own record. */
  async function cycle(input, ctx) {
    const b = buildFor(input, ctx), stage = input.stage, note = text(input.note, 'The note');
    if (!STAGES.includes(stage)) fail(400, `The stage is one of ${STAGES.join(', ')}.`);
    mustWork(b);
    if (left(b) <= 0) fail(409, 'No cycles are left: write nothing more and exit.');
    const ac = new AbortController(); inFlight.set(b.id, ac); api.events.emit('changed', { id: b.id });   // the page says a cycle is running
    const ticker = setInterval(() => touch(b), TOUCH_MS); ticker.unref?.();
    // the agent's request hears how it is getting on, again and again (the same words), so its wait does not run out
    const n = b.cycles.length + 1; let saying = `Cycle ${n}: getting ready.`;
    const say = (t) => { saying = t; ctx?.progress?.(t); }, talker = setInterval(() => ctx?.progress?.(saying), PROGRESS_MS()); talker.unref?.();
    try {
      touch(b); say(saying);
      const eng = await engines(), gone = eng.missing.filter((m) => ['forma', 'formaRef', 'jolteon', 'python', 'scripts'].includes(m.id));
      if (gone.length) later(`The engines are not ready, so the round did not run: ${gone.map((m) => m.text).join('; ')}.`);
      // n counts this build's cycles; its folder comes after those an earlier build of the same model left
      const folder = (Number.isInteger(b.job.cycles.offset) ? b.job.cycles.offset : 0) + n; let record = null;
      const background = await backgroundWarning(b.refsDir);   // the references the cycle is scored against, as the user's step 3 check said them
      const steps = cycleSteps({ engines: eng, root, model: b.job.model, n, folder, stage, note, signal: ac.signal, refsDir: b.refsDir, store: join(b.dir, 'cycles', String(n)), background, build: b.id }, (r) => { record = r; });
      const run = await whenFree(`Build ${nameOf(b)}: cycle ${n}`, steps, b, ac.signal, say);
      say(`Cycle ${n}: building, scoring and rendering lit (the renders take minutes on the CPU).`);
      const job = await run.done;
      if (ac.signal.aborted) throw new Error(String(ac.signal.reason));
      if (!record) throw new Error(`Cycle ${n} could not run: ${job.log.trim().split('\n').slice(-3).join(' ')}`);
      // settings may have changed while it ran; the cycle is kept whatever the state is now
      const now = open(b.id), cycles = [...now.cycles, record], max = now.job.cycles.max;
      const decision = decide({ cycles, max, checkpoints: now.job.checkpoints === true });
      let next = { ...now.state, stage };
      if (now.state.state === 'working' && decision.next === 'checkpoint') next = { stage, state: 'needs-input', question: QUESTION.checkpoint(cycles.at(-2)?.stage ?? stage) };
      if (now.state.state === 'working' && decision.next === 'out-of-cycles') next = { stage, state: 'needs-input', question: QUESTION.out, final: 'out' };
      save(now, next, cycles);
      if (record.built) api.events.emit('models/changed', { path: `${now.job.model.dir}/${now.job.model.slug}.glb`, source: 'forma-workflow', build: now.id, cycle: record.n });
      const pins = unreadPins(now); markPinsRead(now, pins);
      return { record, decision, pins: shown(now, pins), left: Math.max(0, max - cycles.length) };
    } finally { clearInterval(ticker); clearInterval(talker); if (inFlight.get(b.id) === ac) inFlight.delete(b.id); }
  }

  /** finish { job, summary }: with checkpoints on, the last checkpoint (the user looks); off, the build is done. */
  function finish(input, ctx) {
    const b = buildFor(input, ctx), summary = text(input.summary, 'The summary').trim();
    if (!summary) fail(400, 'A finish needs a summary of what was matched and what is still a guess.');
    mustWork(b);
    if (b.job.checkpoints === true) { save(b, { stage: b.state.stage, state: 'needs-input', question: QUESTION.finish, final: 'finish', summary }); return { state: 'needs-input', text: 'Finish sent: the user will look at the model and decide.' }; }
    save(b, { stage: b.state.stage, state: 'done', summary }); return { state: 'done', text: 'Finish sent: the build is done.' };
  }

  /** Runs `fn(build)` while build `id` is held, so two changes cannot cross; a second is refused. `fn` may keep the hold
   *  (returning { keep: true, answer }) for a start that waits on the old run, which lets it go when it is done. */
  async function changing(id, fn) {
    if (typeof id === 'string' && busy.has(id)) fail(409, CHANGING);
    const b = open(id); busy.add(b.id); let keep = false;
    try { const r = await fn(b); keep = r?.keep === true; return keep ? r.answer : r; } finally { if (!keep) busy.delete(b.id); }
  }
  /** Starts the agent again on a build that waited: the brief again (a new run remembers nothing), then what happened and what
   *  the user said. A run still alive there (told to exit at the checkpoint, but lingering) is stopped first, and the new one
   *  starts when it has ended: the answer is then { resuming: true } and the hold is kept until that start. The brief is written
   *  as the run starts, with the pins unread then; only those are marked read, so a pin placed while it starts waits for a round.
   *  `stopped` (why the last run ended) resumes a build whose agent is gone instead of one that waits for the user. */
  async function resume(b, { approved, notes = '', max, more = 0, stopped = null }) {
    const eng = await engines(), job = max !== undefined && max !== b.job.cycles.max ? { ...b.job, cycles: { ...b.job.cycles, max } } : b.job;
    const start = async () => {
      const now = open(b.id), prev = { job: now.job, state: now.state };
      if (stopped === null && now.state.state !== 'needs-input') fail(409, 'This build is not waiting for you.');
      if (stopped !== null) { const why = whyNotResume(now); if (why) fail(409, why); }
      const pins = unreadPins(now);
      const brief = `${briefText(job, { root, editorRoot: EDITOR_ROOT, jobDir: now.jobDir, engines: eng })}\n\n${resumeText(job, { cycles: now.cycles, stage: now.state.stage }, { approved, notes, pins, jobDir: now.jobDir, more, stopped })}`;
      if (job !== b.job) saveJob(now, job);
      const saved = save(now, { stage: now.state.stage, state: 'working' });   // before the start: the agent's first round must find the build working
      try { const { runId } = await launch(now, brief, eng); markPinsRead(now, pins); return runId; }
      catch (e) {
        if (prev.job !== now.job) saveJob(now, prev.job);
        if (plainJson(join(now.dir, 'state.json'))?.updatedAt === saved.updatedAt) save(now, prev.state);   // only what this start wrote is undone
        throw e;
      }
    };
    const old = runOf(b);
    if (!old) return { ok: true, id: b.id, state: 'working', runId: await start() };
    superseded.set(old.runId, () => start().catch((e) => { api.log(`build ${b.id}: the agent did not start again: ${e.message}`); api.events.emit('changed', { id: b.id, error: e.message }); }).finally(() => busy.delete(b.id)));
    api.agents.stop(old.runId);
    return { keep: true, answer: { ok: true, id: b.id, resuming: true } };
  }
  const mustWait = (b) => { if (b.state.state !== 'needs-input') fail(409, 'This build is not waiting for you.'); };
  /** Approve: a finished build, or one out of cycles with none added, is done; otherwise the agent goes on (to the next stage, or
   *  with more cycles where it was). */
  async function approve(b, { notes, addCycles } = {}) {
    mustWait(b);
    const said = text(notes, 'Notes'), add = addCycles === undefined || addCycles === null || addCycles === 0 ? 0 : addCycles;
    if (add && (!Number.isInteger(add) || add < 1 || b.job.cycles.max + add > 60)) fail(400, `Cycles to add: a whole number that keeps the total at 60 or less (it is ${b.job.cycles.max}).`);
    const max = b.job.cycles.max + add;
    if (max - b.cycles.length <= 0 || (b.state.final === 'finish' && !add)) {
      if (add) saveJob(b, { ...b.job, cycles: { ...b.job.cycles, max } });
      save(b, { stage: b.state.stage, state: 'done', summary: b.state.summary || `Approved by you after ${b.cycles.length} cycles.` });
      const r = runOf(b); if (r) api.agents.stop(r.runId);              // one that lingers after its last round is not needed
      return { ok: true, id: b.id, state: 'done' };
    }
    // out of cycles: it carries on with every cycle there now is (added here, or by raising Max cycles first)
    return resume(b, { approved: true, notes: said, max, more: b.state.final === 'out' ? max - b.cycles.length : b.state.final ? add : 0 });
  }

  // Every route answers a thing in the way (a folder where the job folder needs a file, a link) as a 409 in plain words: an
  // uncoded throw from a route turns the whole plugin off, and an agent can leave anything in its job folder.
  const where = (e) => { const f = typeof e?.dest === 'string' ? e.dest : e?.path, r = typeof f === 'string' ? relative(reviewsDir, f) : '';
    return [...(r && !r.startsWith('..') && !isAbsolute(r) ? [[join(reviewsDir, r.split(sep)[0]), 'the job folder']] : []), [root, 'the project']]; };
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw inTheWay(e, where(e)); } };
  const routes = { get: (p, fn) => api.routes.get(p, guard(fn)), post: (p, fn, o) => api.routes.post(p, guard(fn), o) };

  api.services.provide('forma', 'status', async () => {
    const e = await engines(), missing = new Map(e.missing.map((m) => [m.id, m]));
    const known = [['forma', 'Forma is built'], ['formaRef', 'forma-ref (the reference checker) is built'], ['jolteon', `Jolteon (the renderer) is built${e.jolteonGpu ? ', for the GPU' : ''}`],
      ['bonedry', 'BoneDry (rigging and motion) is built'], ['hullyeah', 'hullyeah (the mesh finisher) is built'], ['scripts', 'The workflow scripts are there'], ['python', 'Python has numpy and Pillow']];
    // a missing engine also says where it was looked for: path, and where (from the model-workflow folder, dir)
    const miss = (m) => ({ id: m.id, ok: false, text: m.text, help: m.help, ...(m.optional ? { optional: true } : {}), ...(m.path ? { path: m.path, where: m.where } : {}) });
    const checks = known.map(([id, said]) => (missing.has(id) ? miss(missing.get(id)) : { id, ok: true, text: said, help: '' }));
    for (const m of e.missing) if (!known.some(([id]) => id === m.id)) checks.push({ ...miss(m), optional: true });
    return { ready: e.missing.every((m) => m.optional), checks, gpu: !!e.jolteonGpu, dir: e.dir };
  });
  // measure { slug, length? }: forma-ref's check of a draft's approved views (with the longest side, in metres, when given)
  api.services.provide('forma', 'measure', async ({ slug, length } = {}) => {
    if (typeof slug !== 'string' || !SLUG.test(slug)) fail(400, 'No such draft.');
    let views = null; try { views = checkedDir(root, ['.nfgames', 'drafts', slug, 'views'], false); } catch { /* a link: answered below */ }
    if (!views) fail(404, 'This draft has no approved views to check.');
    const longest = Number(length) > 0 && Number.isFinite(Number(length)) ? Number(length) : null;
    return measure(await engines(), views, { longest });
  });
  api.services.provide('forma', 'cycle', (input, ctx) => cycle(input, ctx));
  api.services.provide('forma', 'finish', async (input, ctx) => finish(input, ctx));

  // POST /setup (the page only, never an agent's request): the default agent follows FOR-AGENTS.md in the model-workflow folder (it
  // clones and builds the engines there), from a job folder of kind 'setup', with no services granted; one at a time
  const setupLive = () => api.agents.running().some((r) => plainJson(join(r.jobDir, 'job.json'))?.kind === 'setup');
  routes.post('/setup', async () => {
    if (settingUp || setupLive()) fail(409, 'The engines are already being set up: wait for that run to end, or stop it.');
    let words; try { words = readFileSync(setupFile(), 'utf8'); } catch { fail(400, 'The setup instructions (FOR-AGENTS.md) are not in the workbench folder, so there is nothing to give an agent. Update the workbench, or set up the engines by hand.'); }
    settingUp = true;
    try {
      const workdir = dirname(EDITOR_ROOT), now = new Date();
      mkdirSync(reviewsDir, { recursive: true });
      const id = jobId(reviewsDir, 'setup', now), dir = join(reviewsDir, id), tmp = `${dir}.tmp`;
      try { mkdirSync(tmp); writeSafely(join(tmp, 'job.json'), json({ id, kind: 'setup', createdAt: now.toISOString(), workdir })); writeStatus(tmp, { state: 'working', updatedAt: now.toISOString() }); renameSync(tmp, dir); }
      catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
      const py = api.settings.get('python'), usePy = typeof py === 'string' && py.trim() ? ` Use this Python (the workbench's python setting): ${q(py.trim())}.` : '';
      const brief = `${words}\n\nThe NFGames Workbench started you to do this in ${q(workdir)}.${usePy} When you have finished, write ${q(join(dir, 'status.json'))} as {"state": "done" or "failed", "summary": "<what was done; what failed and what the user should do>"}, then exit.`;
      try { const { runId } = await api.agents.launch({ agent: null, jobDir: dir, workdir, addDirs: [dir], grants: [], mcpServers: {}, brief, label: 'Set up the engines' }); return { id, runId }; }
      catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
    } finally { settingUp = false; }
  });

  // POST /build { slug, form }: checks the engines, checks the draft's views, makes the build and starts the agent
  routes.post('/build', async ({ body = {} }) => {
    if (typeof body.slug !== 'string' || !SLUG.test(body.slug)) fail(400, 'No such draft.');
    if (!isObj(body.form)) fail(400, 'The form is missing.');
    const elsewhere = modelsElsewhere(opts.models); if (elsewhere) fail(409, elsewhere);   // a build writes to models/, as the ComfyUI step does
    const form = checkForm({ cycles: api.settings.get('cycles'), checkpoints: api.settings.get('checkpoints'), ...body.form });
    const eng = await engines(), needs = eng.missing.filter((m) => !m.optional);
    if (needs.length) fail(409, `Building in Forma needs: ${needs.map((m) => m.text).join('; ')}.`);
    let views = null; try { views = checkedDir(root, ['.nfgames', 'drafts', body.slug, 'views'], false); } catch { /* createBuild refuses it */ }
    const checked = views ? await measure(eng, views, { longest: form.length }) : null;
    // from here to the save nothing waits, so two builds cannot both pass this check: one open build per model folder
    const target = targetFolder(root, body.slug);
    if (buildIds().some((id) => { try { const o = open(id); return isOpen(o) && o.job.model.dir === target.dir; } catch { return false; } })) fail(409, 'This model is already being built: open its build.');
    const made = createBuild(project, { draft: body.slug, form, measure: checked, engines: eng, log: (line) => api.log(line) });
    const b = open(made.id);
    try {
      // the cycle folders an earlier build of this model left are kept: this build's are numbered after the highest, counting
      // only numbers up to 1e6 (a folder planted with a huge number does not push the numbering out of range)
      let names = []; try { names = readdirSync(join(root, ...b.job.model.dir.split('/'), `${b.job.model.slug}.cycles`)); } catch { /* none yet */ }
      const offset = Math.max(0, ...names.filter((x) => /^\d{1,7}$/.test(x)).map(Number).filter((n) => n <= 1e6));
      if (offset) saveJob(b, { ...b.job, cycles: { ...b.job.cycles, offset } });
      busy.add(b.id);                                                   // held while the agent starts: it is starting, not resumable
      save(b, { stage: STAGES[0], state: 'working' }, []);
      const { runId } = await launch(b, b.job.brief, eng); return { id: b.id, runId };
    } catch (e) { rmSync(b.jobDir, { recursive: true, force: true }); rmSync(b.dir, { recursive: true, force: true }); throw e; }   // not started: no build waits for nobody
    finally { busy.delete(b.id); }
  });
  // changed: the cycle whose model <slug>.glb no longer is (something else wrote it since), else null
  routes.get('/builds', () => buildIds().flatMap((id) => { let b; try { b = open(id); } catch { return []; }
    const scored = b.cycles.filter((c) => isObj(c) && typeof c.mean === 'number').at(-1);
    return [{ id, name: nameOf(b), slug: b.job.model.slug, draft: b.job.draft?.slug ?? null, dir: b.job.model.dir, state: b.state.state, cycles: b.cycles.length, max: b.job.cycles.max, stage: b.state.stage, mean: scored ? scored.mean : null, changed: changedSince(b) }]; }));
  // resumable: its agent is gone and it can go on (Resume), else whyNot says why not; stale: the pid of an agent from before a
  // restart still alive there
  routes.get('/build', ({ query }) => {
    const b = open(String(query.id ?? '')), s = b.state, run = runOf(b), stale = staleOf(b), why = whyNotResume(b);
    return { job: b.job, status: { state: s.state, stage: s.stage, question: s.question ?? null, summary: s.summary ?? null, cycles: b.cycles, updatedAt: s.updatedAt ?? null }, running: !!run, max: b.job.cycles.max, left: left(b),
      runId: run ? run.runId : null, cycling: inFlight.has(b.id), final: s.final ?? null, resumable: !busy.has(b.id) && !why, whyNot: why, stale: stale ? stale.pid : null, changed: changedSince(b) };
  });
  // POST /build/resume { id }: a build whose agent is gone (failed with cycles left, or working with no live run) starts its agent again
  routes.post('/build/resume', ({ body = {} }) => changing(body.id, (b) => {
    const why = whyNotResume(b); if (why) fail(409, why);
    return resume(b, { stopped: b.state.state === 'failed' ? firstLine(b.state.summary) || 'it ended' : 'its agent was no longer running' });
  }));
  // POST /build/clear-run { id }: the user says the agent named in run.json is gone (its pid alive but not our agent: reused after
  // a reboot, say). A plain-file run.json is removed and nothing is killed; Resume is then offered. A run of this workbench is not cleared.
  routes.post('/build/clear-run', ({ body = {} }) => changing(body.id, (b) => {
    if (inFlight.has(b.id) || runOf(b)) fail(409, 'The agent of this build is running: stop it instead.');
    const stale = staleOf(b);
    if (!stale) return { ok: true, id: b.id, cleared: false };
    if (stale.workbench) fail(409, 'An agent this workbench started is still working on this build: wait for it to end.');
    const file = join(b.jobDir, 'run.json');
    try { const s = lstatSync(file); if (!s.isFile() || s.isSymbolicLink()) fail(409, 'run.json of this build is not a plain file, so it was left alone: remove it yourself.'); } catch (e) { if (e.code === 409) throw e; return { ok: true, id: b.id, cleared: false }; }
    rmSync(file, { force: true });
    api.events.emit('changed', { id: b.id });
    return { ok: true, id: b.id, cleared: true };
  }));
  routes.post('/build/approve', ({ body = {} }) => changing(body.id, (b) => approve(b, { notes: body.notes, addCycles: body.addCycles })));
  routes.post('/build/send-back', ({ body = {} }) => changing(body.id, (b) => {
    mustWait(b);
    const notes = text(body.notes, 'Notes');
    if (left(b) <= 0) fail(409, 'No cycles are left: add cycles first, or approve to finish.');
    return resume(b, { approved: false, notes });
  }));
  // POST /build/settings { id, checkpoints?, max? }: both copies of the job; checkpoints switched off while the build waits approves it.
  // A failed build takes them too, for its Resume.
  routes.post('/build/settings', ({ body = {} }) => changing(body.id, async (b) => {
    const { checkpoints, max } = body;
    if (!isOpen(b) && b.state.state !== 'failed') fail(409, ENDED);
    if (checkpoints !== undefined && typeof checkpoints !== 'boolean') fail(400, 'Stop at checkpoints must be on or off.');
    if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 60)) fail(400, 'Cycles must be between 1 and 60.');
    if (max !== undefined && max < b.cycles.length) fail(400, `Cycles cannot be fewer than the ${b.cycles.length} already used.`);
    // a working build at its limit would work on with no cycle to run
    if (max !== undefined && b.state.state === 'working' && max <= b.cycles.length) fail(400, `While the build works, Max cycles must be more than the ${b.cycles.length} cycle${b.cycles.length === 1 ? '' : 's'} already used.`);
    const off = checkpoints === false && b.job.checkpoints === true && b.state.state === 'needs-input';
    saveJob(b, { ...b.job, ...(checkpoints !== undefined ? { checkpoints } : {}), ...(max !== undefined ? { cycles: { ...b.job.cycles, max } } : {}) });
    api.events.emit('changed', { id: b.id });
    if (!off) return { ok: true, id: b.id, job: b.job, state: b.state.state };
    const r = await approve(b, {});
    return r?.keep ? { keep: true, answer: { ...r.answer, job: b.job } } : { ...r, job: b.job };
  }));
  // POST /build/stop { id }: the round in flight is stopped, the agent with it, and the build fails
  routes.post('/build/stop', ({ body = {} }) => changing(body.id, (b) => {
    if (!isOpen(b)) fail(409, ENDED);
    inFlight.get(b.id)?.abort('Stopped by the user.');
    const r = runOf(b); if (r) api.agents.stop(r.runId);
    save(b, { stage: b.state.stage, state: 'failed', summary: 'Stopped by you.' });
    return { ok: true, id: b.id, state: 'failed' };
  }));
  // POST /build/pins { id, pins, note }: the viewer's pins on a model being built go to its build, not to a new review: checked as a
  // review's are, appended to <jobDir>/pins.json unread (numbered after the highest there) with their screenshots beside it; the
  // next round prints them. The job folder is the agent's: pins.json is read only when it is a plain file, and nothing is written through a link.
  routes.post('/build/pins', ({ body = {} }) => {
    const b = open(String(body.id ?? ''));
    if (!isOpen(b)) fail(409, ENDED_PINS);
    const note = text(body.note, 'The note').trim(), list = body.pins === undefined || body.pins === null ? [] : body.pins;
    if (!Array.isArray(list)) fail(400, 'The pins must be a list.');
    if (!list.length && !note) fail(400, 'Place a pin or write a note first.');
    const file = join(b.jobDir, 'pins.json'); let had = [];
    try { lstatSync(file); had = pinsOf(b); if (!had) fail(409, 'The pins file of this build is a link, too large or not readable, so nothing was added to it.'); } catch (e) { if (e.code === 409) throw e; }
    const from = Math.max(0, ...had.filter(isObj).map((p) => (Number.isInteger(p.n) && p.n > 0 && p.n < 1e6 ? p.n : 0)));
    const { pins, files } = checkPins(list, { from }), at = new Date().toISOString();
    const added = [...pins.map((p) => ({ ...p, read: false, at })), ...(note ? [{ n: from + pins.length + 1, note, read: false, at }] : [])];
    // the screenshots first and pins.json last: when any write fails, the screenshots this request wrote are taken away again
    const wrote = [];
    try { for (const [name, bytes] of files) { writeSafely(join(b.jobDir, name), bytes); wrote.push(join(b.jobDir, name)); } writeSafely(file, json([...had, ...added])); }
    catch (e) { for (const p of wrote) try { rmSync(p, { force: true }); } catch { /* left: named by no pin */ } throw e; }
    return { ok: true, id: b.id, added: added.map((p) => p.n) };
  }, { limit: LIMITS.body });
  // GET /setup/instructions: FOR-AGENTS.md as text, for the page to copy; { text: null, missing } while it is not in the
  // workbench folder (an answer, not a 404: the page asks for it every time step 3 shows, and a 404 is a console error)
  routes.get('/setup/instructions', () => {
    try { return { text: readFileSync(setupFile(), 'utf8') }; } catch { return { text: null, missing: 'Setup instructions are not installed yet.' }; }
  });

  // GET /build/file ?id=&cycle=<n>&view=<front…bottom|hero|sheet|script>, or ?id=&ref=<front…bottom|concept>: a picture or the
  // script from the workbench's own copies (.nfgames/builds/<id>/), never the model's folder, which the agent can rewrite
  routes.get('/build/file', ({ query }) => {
    const b = open(String(query.id ?? '')), notHere = () => fail(404, 'Not here.');
    let parts = null;
    if (query.ref !== undefined && query.cycle === undefined) { const v = String(query.ref); if (REFS.includes(v)) parts = ['refs', `${v}.png`]; }
    else if (query.cycle !== undefined) {
      const n = String(query.cycle), v = String(query.view ?? ''), recorded = /^[1-9]\d{0,5}$/.test(n) && b.cycles.some((c) => isObj(c) && c.n === Number(n));
      if (recorded) parts = v === 'sheet' ? ['cycles', n, 'compare', 'sheet.png'] : v === 'script' ? ['cycles', n, `${b.job.model.slug}.forma`] : LIT.includes(v) ? ['cycles', n, 'lit', `${v}.png`] : null;
    }
    if (!parts) notHere();
    const file = join(b.dir, ...parts);
    try { const s = lstatSync(file); if (!s.isFile() || s.isSymbolicLink()) notHere(); } catch (e) { if (e.code === 404) throw e; notHere(); }
    return api.routes.file(relative(root, file).split(sep).join('/'));
  });

  // A run that ends while its build works (it exited, was idle, or the workbench closed) leaves the build failed; a round still
  // running stops. A run the user replaced (approve or send back while it lingered) is not a failure: its successor starts.
  api.agents.onExit(({ runId, jobDir, ...end }) => {
    const next = superseded.get(runId);
    if (next) { superseded.delete(runId); next(); return; }
    if (!sameDir(dirname(jobDir), reviewsDir)) return;
    let b; try { b = open(basename(jobDir)); } catch { return; }
    if (b.state.state !== 'working' || starting.has(b.id)) return;   // a start that failed (run.json not written, say) is undone by its caller
    inFlight.get(b.id)?.abort('The agent stopped.');
    save(b, { stage: b.state.stage, state: 'failed', summary: stoppedSummary(end) });
  });
  // a build still working with no live agent in its job folder lost it while this plugin was not running (a restart, a crash):
  // a run.json left behind does not count unless its process is alive. It is failed, which a Resume carries on from. A round or
  // finish left in flight in any build is answered as one to run again.
  for (const id of buildIds()) {
    let b; try { b = open(id); } catch { continue; }   // not a build
    try { answerOrphans(b); } catch (e) { api.log(`build ${id}: requests left in flight not answered: ${e.message}`); }
    try { if (b.state.state === 'working' && !runOf(b) && !staleOf(b)) save(b, { stage: b.state.stage, state: 'failed', summary: stoppedSummary({ reason: 'restart' }) }); }
    catch (e) { api.log(`build ${id}: not marked failed: ${e.message}`); }
  }
  // turned off, or the workbench closing: every round in flight stops
  api.onDispose(() => { for (const ac of inFlight.values()) ac.abort('The workbench closed.'); });
}
