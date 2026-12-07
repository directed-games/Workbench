#!/usr/bin/env node
// forma-cycle <command> ...   The build agent's one command for a cycle of the forma workflow. It asks the workbench
// (service nfgames.forma-workflow/forma) through a request file and prints the answer; the workbench builds, scores and renders,
// so the agent never judges its own model.
//
//   forma-cycle round <job> --stage blockout|parts|detail|materials [--note <text>] [--max-wait <minutes, default 8>]
//   forma-cycle wait <job> [--max-wait <minutes>]      keep waiting on the round that is still running
//   forma-cycle finish <job> --summary <text> [--max-wait <minutes>]
//   forma-cycle status <job>                           the cycles so far, read from status.json
// All take [--project <dir>] [--config <file>]: the project folder (default: the nearest one above here holding .review or a
// map-editor.config.mjs); its reviews folder is the project's own setting, as for the editor.
// A result the agent did not see (the shell was killed, or --max-wait ran out first) is kept: wait, or the next round, prints it and writes
// <request>.delivered beside the request. A request counts as given up 45 minutes after the newest of its own time and its
// { waiting } answer's (the workbench rewrites that at least every minute while it builds, or waits for other work to end).
//
// Exit codes: 0 an answer arrived (ok, or an error the service answered); 2 refused (bad stage, no token, a refused request,
// nothing pending for wait); 3 the editor did not answer within 45 minutes of the request file's time; 4 still running after --max-wait.
// The last line of a round is NEXT: continue | checkpoint, write nothing more and exit | out of cycles, write nothing more and exit;
// an error answer ends with NEXT: stop (say what went wrong in your last message), or, for one marked retry (the workbench was
// busy, the engines not ready, a round already running), NEXT: wait a few minutes, then run round again.
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { CONFIG_NAME, loadProject } from '../src/project.mjs';
import { fileURLToPath } from 'node:url';
import { STAGES } from '../plugins/forma-workflow/cycle.mjs';

// this node and this file, both whole: what the hints say to run again (PowerShell: put & in front of it)
const SERVICE = 'nfgames.forma-workflow/forma', CLI = `"${process.execPath}" "${fileURLToPath(import.meta.url)}"`;
const POLL = Number(process.env.FORMA_CYCLE_POLL_MS) || 2000, TOTAL = Number(process.env.FORMA_CYCLE_TOTAL_MS) || 45 * 60 * 1000;   // the env names are for the tests
const REFUSED = /^(no valid session token|not JSON|a request is \{|the user said no)/;       // the request loop's own refusals
const VALUE_FLAGS = ['project', 'config', 'stage', 'note', 'summary', 'max-wait'], STOP = 'NEXT: stop: say what went wrong in your last message, and exit';
const RETRY = 'NEXT: wait a few minutes, then run round again';
const args = process.argv.slice(2), command = args.shift(), flags = {}, rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) { const k = args[i].slice(2); flags[k] = args[i + 1] !== undefined && (VALUE_FLAGS.includes(k) || !args[i + 1].startsWith('--')) ? args[++i] : true; } else rest.push(args[i]);
}
/** The command to run again: this node and CLI, the command, the job, and the --project and --config it was given (made whole). */
const again = (cmd) => `${CLI} ${cmd} ${job}${typeof flags.project === 'string' ? ` --project "${resolve(flags.project)}"` : ''}${typeof flags.config === 'string' ? ` --config "${resolve(flags.config)}"` : ''}`;
const keepWaiting = () => `NEXT: still running; to keep waiting, run: ${again('wait')}`;
/** Prints the reason and a NEXT line (every way out ends with one) and ends with `code`. */
const die = (text, code = 2, next = STOP) => { console.error(`forma-cycle: ${text}`); console.log(next); process.exitCode = code; throw new Done(); };
class Done extends Error {}
const plain = (f) => { try { const s = lstatSync(f); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
const plainDir = (f) => { try { const s = lstatSync(f); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
const readJson = (f) => { if (!plain(f)) return null; try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRequest = (f) => /^(cycle|finish)-.*\.json$/.test(f) && !f.endsWith('.answer.json');
const answerOf = (f) => f.replace(/\.json$/, '.answer.json'), deliveredOf = (f) => f.replace(/\.json$/, '.delivered');
const mtime = (f) => { try { return lstatSync(f).mtimeMs; } catch { return null; } };
const isFinal = (a) => !!a && typeof a.ok === 'boolean';
/** When a request was last heard of: the newest of its own time and its { waiting } answer's (rewritten while the workbench works). */
const heard = (file, t = mtime(file)) => { const a = answerOf(file), w = readJson(a); return Math.max(t ?? 0, w && w.waiting !== undefined && w.ok === undefined ? mtime(a) ?? 0 : 0); };

function findProject() {
  if (typeof flags.project === 'string') return resolve(flags.project);
  for (let d = resolve('.'); ; d = dirname(d)) { if (existsSync(join(d, '.review')) || existsSync(join(d, CONFIG_NAME))) return d; if (d === parse(d).root) die('There is no project above here (no .review folder or config): give --project <dir>.'); }
}
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1000) / 1000 : x);
function show(result) {
  const { record: r, decision, pins = [], left } = result, lines = [];
  if (!r) return [typeof result.text === 'string' ? result.text : JSON.stringify(result), STOP];
  const max = Number.isInteger(left) ? r.n + left : '?';
  lines.push(`cycle ${r.n} of ${max}, stage ${r.stage}${r.note ? `, note: ${r.note}` : ''}`);
  lines.push(r.built ? 'built' : `build failed:\n${r.error || 'no error text'}`);
  // where this cycle is kept, by whole paths: open these, never a folder worked out from n (a model's second build numbers its folders after the first's)
  if (typeof r.folder === 'string' && r.folder) {
    lines.push(`kept in "${r.folder}"`);
    if (r.sheet) lines.push(`  sheet "${join(r.folder, 'compare', 'sheet.png')}"`);
    const renders = Array.isArray(r.renders) ? r.renders : [];
    if (renders.some((p) => /\/lit\/hero\.png$/.test(p))) lines.push(`  hero "${join(r.folder, 'lit', 'hero.png')}"`);
    if (renders.length) lines.push(`  lit views (<view>.png) "${join(r.folder, 'lit')}"`);
    if (typeof r.script === 'string') lines.push(`  script "${join(r.folder, r.script.split('/').at(-1))}"`);
  }
  if (r.mean !== null && r.mean !== undefined) lines.push(`mean ${num(r.mean)}`);
  for (const [v, s] of Object.entries(r.scores || {})) lines.push(`  ${v} ${num(s)}`);
  if (typeof r.background === 'string' && r.background) lines.push(`WARNING: ${r.background}`);   // the references stand on shading or a floor
  const places = r.places || [];
  if (places.length) lines.push('off:', ...places.map((p) => `  ${p.kind} in ${p.view}, ${Math.round(p.share * 1000) / 10}%, ${(p.axes || []).join('/')} from ${JSON.stringify(p.lo)} to ${JSON.stringify(p.hi)}`));
  if (pins.length) lines.push('unread pins from the user:', ...pins.map((p, i) => `  ${p.n ?? i + 1}. ${p.note || '(no note)'} | mesh ${p.mesh || 'none'} | screenshot ${p.screenshot || 'none'}`));
  if (decision?.why) lines.push(decision.why);
  lines.push(decision?.next === 'checkpoint' ? 'NEXT: checkpoint, write nothing more and exit' : decision?.next === 'out-of-cycles' ? 'NEXT: out of cycles, write nothing more and exit' : 'NEXT: continue');
  return lines;
}

let requests, maxWaitMs;
/** The requests, newest first, each { file, t }. */
function requestList() {
  if (!plainDir(requests)) return [];
  return readdirSync(requests).filter(isRequest).map((f) => join(requests, f)).filter(plain).map((file) => ({ file, t: mtime(file) })).filter((r) => r.t !== null).sort((a, b) => b.t - a.t || (a.file < b.file ? 1 : -1));
}
/** The newest request still being waited on: no answer yet, or only a { waiting } one, and not older than the total limit. */
const pending = () => requestList().find(({ file, t }) => Date.now() - heard(file, t) <= TOTAL && !isFinal(readJson(answerOf(file))))?.file ?? null;
/** The newest answered request whose answer was never shown: { file, answer }. */
function undelivered() {
  for (const { file } of requestList()) { const a = readJson(answerOf(file)); if (isFinal(a) && !existsSync(deliveredOf(file))) return { file, answer: a }; }
  return null;
}
/** Prints an answer, marks the request delivered, and sets the exit code. */
function deliver(file, a, finish, extra = null) {
  const lines = a.ok ? (finish ? [typeof a.result?.text === 'string' ? a.result.text : 'Finish sent.', 'NEXT: write nothing more and exit'] : show(a.result || {})) : [`ERROR: ${a.error}`, a.retry === true ? RETRY : STOP];
  if (extra) lines.splice(lines.length - 1, 0, extra);                // the NEXT line stays last
  console.log(lines.join('\n'));
  try { writeFileSync(deliveredOf(file), `${new Date().toISOString()}\n`, { flag: 'wx' }); } catch { /* marked already, or the folder is not writable */ }
  process.exitCode = !a.ok && REFUSED.test(String(a.error)) ? 2 : 0;
}

/** Waits on `file`'s answer; the 45 minutes count from when it was last heard of (the file, or its newest waiting answer). */
async function waitFor(file, finish = false) {
  const born = mtime(file), start = Date.now(), finishing = finish || /^finish-/.test(file.slice(requests.length + 1));
  if (born === null) die('The request file is gone.');
  let said = '';
  for (;;) {
    const a = readJson(answerOf(file));
    if (a && a.waiting !== undefined && a.ok === undefined) { if (a.waiting !== said) { said = a.waiting; console.log(String(a.waiting)); } }
    else if (isFinal(a)) return deliver(file, a, finishing);
    if (Date.now() - heard(file, born) > TOTAL) die(`The workbench did not answer within ${Math.round(TOTAL / 60000)} minutes (the editor did not answer): is it running?`, 3);
    if (Date.now() - start >= maxWaitMs) { console.log(keepWaiting()); process.exitCode = 4; return; }
    await sleep(POLL);
  }
}

function send(action, input) {
  const session = readJson(join(reviews, '.session.json'));
  if (!session || typeof session.token !== 'string') die(`There is no session token, so the workbench is not running here (${join(reviews, '.session.json')}).`);
  if (!existsSync(requests)) mkdirSync(requests);
  else if (!plainDir(requests)) die('The requests folder is a link or not a folder, so nothing is written there.');
  const n = readdirSync(requests).filter((f) => f.startsWith('cycle-') && isRequest(f)).length + 1;
  const file = join(requests, `${action === 'cycle' ? 'cycle' : 'finish'}-${n}-${Date.now()}-${randomBytes(4).toString('hex')}.json`);
  writeFileSync(file, `${JSON.stringify({ token: session.token, service: SERVICE, action, input })}\n`, { flag: 'wx' });
  return file;
}

let job, reviews;
try {
  if (!['round', 'wait', 'finish', 'status'].includes(command)) die('The commands are round, wait, finish and status (see the top of bin/forma-cycle.mjs).');
  job = rest[0];
  if (!job) die(`${command} needs a job id.`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job)) die('The job id is a plain name.');
  // every flag is checked before anything is written
  for (const k of VALUE_FLAGS) if (flags[k] === true) die(`--${k} needs a value.`);
  maxWaitMs = (flags['max-wait'] === undefined ? 8 : Number(flags['max-wait'])) * 60000;
  if (!(maxWaitMs > 0)) die('--max-wait is in minutes: a number above 0.');
  if (command === 'round' && !STAGES.includes(flags.stage)) die(`--stage is one of ${STAGES.join(', ')}.`);
  if (command === 'finish' && (typeof flags.summary !== 'string' || !flags.summary)) die('finish needs --summary <text>.');
  let project; try { project = await loadProject({ root: findProject(), config: typeof flags.config === 'string' ? flags.config : undefined }); } catch (e) { if (e instanceof Done) throw e; die(e.message); }
  reviews = project.reviewsDir;
  const jobDir = join(reviews, job); requests = join(jobDir, 'requests');
  if (!plainDir(jobDir)) die(`There is no job ${job} in ${reviews}.`);

  if (command === 'status') {
    const s = readJson(join(jobDir, 'status.json'));
    if (!s) die(`${job} has no status.json.`);
    console.log(`${job}: ${s.state || 'unknown'}${s.stage ? `, stage ${s.stage}` : ''}${s.question ? `\n${s.question}` : ''}`);
    for (const c of Array.isArray(s.cycles) ? s.cycles : []) console.log(`  cycle ${c.n} ${c.stage}: ${c.built ? `built, mean ${c.mean === null || c.mean === undefined ? 'not scored' : num(c.mean)}` : `build failed: ${String(c.error || '').split('\n')[0]}`}${c.note ? ` (${c.note})` : ''}`);
  } else if (command === 'wait') {
    const p = pending(), u = p ? null : undelivered();
    if (p) await waitFor(p);
    else if (u) { console.log("The last round's result was never shown; here it is."); deliver(u.file, u.answer, /^finish-/.test(u.file.slice(requests.length + 1))); }
    else die(`No round is pending for ${job}.`, 2, 'NEXT: run round for your next changes');
  } else {
    const p = pending();
    if (p) die(`A round is still running. To keep waiting, run: ${again('wait')}`, 2, keepWaiting());
    const u = undelivered();
    if (u) { console.log("The last round's result was never shown; here it is."); deliver(u.file, u.answer, /^finish-/.test(u.file.slice(requests.length + 1)), command === 'finish' ? 'Your finish was not sent: run finish again.' : null); }
    else if (command === 'round') await waitFor(send('cycle', { job, stage: flags.stage, note: typeof flags.note === 'string' ? flags.note : '' }));
    else await waitFor(send('finish', { job, summary: flags.summary }), true);
  }
} catch (e) { if (!(e instanceof Done)) { console.error(`forma-cycle: ${e.message}`); console.log(STOP); process.exitCode = 1; } }
