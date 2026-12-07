// The agent's inbox, for work that is not a review of a model: a plugin sends a job (api.agent), a session takes it as
// it takes a review job, and the plugin that sent it can list its jobs, withdraw one nobody took and stop one somebody
// did. A job is a folder under the project's `reviews` folder, written to <id>.tmp and renamed into place, so a watcher
// never sees half of one. What the plugin sends as `data` is kept under the job's kind (job.build for kind "build").
// Nothing a plugin names becomes a path outside the job's own folder.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LIMITS, STATES, jobDirs, jobId } from './reviews.mjs';
import { writeStatus } from './matchloop.mjs';

const bad = (text, code = 400) => { throw Object.assign(new Error(text), { code }); };
const NAME = /^[a-z][a-z0-9-]{0,39}$/, ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const FILE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]*\/)*[A-Za-z0-9][A-Za-z0-9_-]*\.(?:png|jpg|webp|json|md)$/;   // folders and a name, no dots but the extension's
const TAKEN = ['id', 'createdAt', 'kind', 'by', 'title', 'note', 'workflow', 'references', 'pins', 'match', 'model', 'overview'];   // job.json's own keys: a kind cannot be one of them
export const JOB_FILES = 20;
const readJsonOr = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };

/** The connected agent, from the watcher's heartbeat: fresh (under 60 s) and its process alive. */
export function agentStatus(reviewsDir) {
  try {
    const a = JSON.parse(readFileSync(join(reviewsDir, '.agent.json'), 'utf8'));
    let alive = false; try { process.kill(a.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    return Date.now() - a.at < 60000 && alive ? { connected: true, agent: String(a.agent || 'an agent') } : { connected: false };
  } catch { return { connected: false }; }
}

/** Writes a job for the agent. `workflow.instructions` is a function of { id, folder, cli }: the job's id, its folder from
 *  the project root, and the command that reports on it. `files` are { name: bytes }, written into the job's folder. Returns { id }. */
export function sendJob(project, job, { now = new Date() } = {}) {
  if (!job || typeof job !== 'object') bad('not a job');
  const { kind, by, title, name, workflow, data = {}, files = {} } = job;
  if (typeof kind !== 'string' || !NAME.test(kind) || TAKEN.includes(kind)) bad('kind: a lower-case name that is not a part of every job');
  if (typeof by !== 'string' || !by) bad('by: the plugin that sends the job');
  if (typeof title !== 'string' || !title.trim() || title.length > LIMITS.name) bad(`title: text of at most ${LIMITS.name} characters`);
  if (typeof name !== 'string' || !name.trim()) bad('name: what the job is about, for its folder\'s name');
  if (!workflow || typeof workflow.id !== 'string' || !NAME.test(workflow.id) || typeof workflow.label !== 'string' || typeof workflow.instructions !== 'function') bad('workflow: an id, a label and its instructions');
  if (!data || typeof data !== 'object' || Array.isArray(data)) bad(`${kind}: an object`);
  const list = files && typeof files === 'object' && !Array.isArray(files) ? Object.entries(files) : bad('files: names and their bytes');
  if (list.length > JOB_FILES) bad(`at most ${JOB_FILES} files`);
  for (const [file, bytes] of list) {
    if (!FILE.test(file)) bad(`${file}: a .png, .jpg, .webp, .json or .md file in the job's own folder`);
    if (!(bytes instanceof Uint8Array)) bad(`${file}: its bytes`);
    if (bytes.length > LIMITS.image) bad(`${file}: larger than ${LIMITS.image / 1024 / 1024} MB`);
  }
  mkdirSync(project.reviewsDir, { recursive: true });
  const id = jobId(project.reviewsDir, name, now), dir = join(project.reviewsDir, id), tmp = `${dir}.tmp`;
  const instructions = String(workflow.instructions({ id, folder: project.rel(dir), cli: `node ${join(project.ctx.editorRoot, 'bin', 'build.mjs')}` }));
  const record = { id, createdAt: now.toISOString(), kind, by, title, note: '', workflow: { id: workflow.id, label: workflow.label, instructions }, references: [], pins: [], match: null, [kind]: data };
  try {
    mkdirSync(tmp);
    for (const [file, bytes] of list) { const to = join(tmp, file); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, bytes); }
    writeFileSync(join(tmp, 'job.json'), `${JSON.stringify(record, null, 2)}\n`);
    renameSync(tmp, dir);
  } catch (e) { rmSync(tmp, { recursive: true, force: true }); throw e; }
  return { id };
}

/** Job `id` when plugin `by` sent it: { dir, job, status (null when nobody took it) }. Throws 404 for anything else. */
function own(project, id, by) {
  const dir = typeof id === 'string' && ID.test(id) && !id.includes('..') ? join(project.reviewsDir, id) : null;
  const job = dir ? readJsonOr(join(dir, 'job.json'), null) : null;
  if (!job || job.by !== by) bad('no such job of this plugin', 404);
  return { dir, job, status: existsSync(join(dir, 'status.json')) ? readJsonOr(join(dir, 'status.json'), {}) : null };
}
const stateOf = (status) => (!status ? 'queued' : STATES.includes(status.state) ? status.state : 'unknown');
const str = (v) => (typeof v === 'string' ? v : '');

/** The jobs plugin `by` sent, newest first: what it sent and how far a session has got. */
export function jobsOf(project, by) {
  const out = [];
  for (const id of jobDirs(project.reviewsDir)) {
    const dir = join(project.reviewsDir, id), job = readJsonOr(join(dir, 'job.json'), null);
    if (!job || job.by !== by) continue;
    const status = existsSync(join(dir, 'status.json')) ? readJsonOr(join(dir, 'status.json'), {}) : null;
    out.push({ id, kind: job.kind, state: stateOf(status), title: str(job.title), data: job[job.kind] ?? null, step: str(status?.step), question: str(status?.question), summary: str(status?.summary) });
  }
  return out;
}

/** Removes a job no session has taken. One that has a status is somebody's work: 409. */
export function withdrawJob(project, id, by) {
  const { dir, status } = own(project, id, by);
  if (status) bad('a session has taken this job: stop it instead', 409);
  rmSync(dir, { recursive: true, force: true });
  return {};
}

/** Ends a job a session has taken: failed, with `stopped` so the session's next report is refused, and why. */
export function stopJob(project, id, by, why) {
  const { dir, status } = own(project, id, by);
  if (!status || !['working', 'needs-input'].includes(status.state)) bad(status ? `this job is ${stateOf(status)}: there is nothing to stop` : 'no session has taken this job: withdraw it instead', 409);
  const next = { ...status, state: 'failed', stopped: true, summary: String(why || 'stopped').slice(0, 4000), updatedAt: new Date().toISOString(), changedFiles: status.changedFiles || [] };
  delete next.question;
  writeStatus(dir, next);
  return next;
}
