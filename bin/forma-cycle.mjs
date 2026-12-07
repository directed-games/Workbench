#!/usr/bin/env node
// forma-cycle <command> ...   The build agent's one command for a cycle of the forma workflow. It asks the workbench
// (service nfgames.forma-workflow/forma) through a request file and prints the answer; the workbench builds, scores and renders,
// so the agent never judges its own model.
//
//   forma-cycle round <job> --stage blockout|parts|detail|materials [--note <text>] [--max-wait <minutes, default 8>]
//   forma-cycle wait <job> [--max-wait <minutes>]      keep waiting on the round that is still running
//   forma-cycle finish <job> --summary <text> [--max-wait <minutes>]
//   forma-cycle status <job>                           the cycles so far, read from status.json
// All take [--project <dir>]: the folder holding .review (default: the one above the current folder).
//
// Exit codes: 0 an answer arrived (ok, or an error the service answered); 2 refused (bad stage, no token, a refused request,
// nothing pending for wait); 3 the editor did not answer within 45 minutes of the request file's time; 4 still running after --max-wait.
// The last line of a round is NEXT: continue | checkpoint, write nothing more and exit | out of cycles, write nothing more and exit.
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STAGES } from '../plugins/forma-workflow/cycle.mjs';

const SERVICE = 'nfgames.forma-workflow/forma', CLI = `node "${fileURLToPath(import.meta.url)}"`;
const POLL = Number(process.env.FORMA_CYCLE_POLL_MS) || 2000, TOTAL = Number(process.env.FORMA_CYCLE_TOTAL_MS) || 45 * 60 * 1000;   // the env names are for the tests
const REFUSED = /^(no valid session token|not JSON|a request is \{|the user said no)/;       // the request loop's own refusals
const args = process.argv.slice(2), command = args.shift(), flags = {}, rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) { const k = args[i].slice(2); flags[k] = args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[++i] : true; } else rest.push(args[i]);
}
const die = (text, code = 2) => { console.error(`forma-cycle: ${text}`); process.exit(code); };
if (!['round', 'wait', 'finish', 'status'].includes(command)) die('commands: round, wait, finish, status (see the top of bin/forma-cycle.mjs)');
const job = rest[0];
if (!job) die(`${command} needs a job id`);
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job)) die('the job id is a plain name');

function findProject() {
  if (typeof flags.project === 'string') return resolve(flags.project);
  for (let d = resolve('.'); ; d = dirname(d)) { if (existsSync(join(d, '.review'))) return d; if (d === parse(d).root) die('no .review folder above here: say --project <dir>'); }
}
const plain = (f) => { try { const s = lstatSync(f); return s.isFile() && !s.isSymbolicLink(); } catch { return false; } };
const plainDir = (f) => { try { const s = lstatSync(f); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
const readJson = (f) => { if (!plain(f)) return null; try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reviews = join(findProject(), '.review'), jobDir = join(reviews, job), requests = join(jobDir, 'requests');
if (!plainDir(jobDir)) die(`no job ${job} in ${reviews}`);

const isRequest = (f) => /^(cycle|finish)-.*\.json$/.test(f) && !f.endsWith('.answer.json');
const answerOf = (f) => f.replace(/\.json$/, '.answer.json');
/** The newest request with no answer yet, or only a { waiting } one. */
function pending() {
  if (!plainDir(requests)) return null;
  const files = readdirSync(requests).filter(isRequest).filter((f) => plain(join(requests, f))).map((f) => ({ f, t: lstatSync(join(requests, f)).mtimeMs })).sort((a, b) => b.t - a.t || (a.f < b.f ? 1 : -1));
  for (const { f } of files) { const a = readJson(join(requests, answerOf(f))); if (!a || (a.waiting !== undefined && a.ok === undefined)) return join(requests, f); }
  return null;
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1000) / 1000 : x);
function show(result) {
  const { record: r, decision, pins = [], left } = result, lines = [];
  if (!r) return [typeof result.text === 'string' ? result.text : JSON.stringify(result)];
  const max = Number.isInteger(left) ? r.n + left : '?';
  lines.push(`cycle ${r.n} of ${max}, stage ${r.stage}${r.note ? `, note: ${r.note}` : ''}`);
  lines.push(r.built ? 'built' : `build failed:\n${r.error || 'no error text'}`);
  if (r.mean !== null && r.mean !== undefined) lines.push(`mean ${num(r.mean)}`);
  for (const [v, s] of Object.entries(r.scores || {})) lines.push(`  ${v} ${num(s)}`);
  const places = r.places || [];
  if (places.length) lines.push('off:', ...places.map((p) => `  ${p.kind} in ${p.view}, ${Math.round(p.share * 1000) / 10}%, ${(p.axes || []).join('/')} from ${JSON.stringify(p.lo)} to ${JSON.stringify(p.hi)}`));
  if (pins.length) lines.push('unread pins from the user:', ...pins.map((p, i) => `  ${p.n ?? i + 1}. ${p.note || '(no note)'} | mesh ${p.mesh || 'none'} | screenshot ${p.screenshot || 'none'}`));
  if (decision?.why) lines.push(decision.why);
  lines.push(decision?.next === 'checkpoint' ? 'NEXT: checkpoint, write nothing more and exit' : decision?.next === 'out-of-cycles' ? 'NEXT: out of cycles, write nothing more and exit' : 'NEXT: continue');
  return lines;
}

/** Waits on `file`'s answer; the 45 minutes count from the file's own time. Exits with the contract's codes. */
async function waitFor(file, finish = false) {
  const born = lstatSync(file).mtimeMs, maxWait = (flags['max-wait'] === undefined ? 8 : Number(flags['max-wait'])) * 60000, start = Date.now();
  if (!(maxWait > 0)) die('--max-wait: minutes, a number above 0');
  let said = '';
  for (;;) {
    const a = readJson(answerOf(file));
    if (a && a.waiting !== undefined && a.ok === undefined) { if (a.waiting !== said) { said = a.waiting; console.log(String(a.waiting)); } }
    else if (a && a.ok === true) { console.log((finish ? [typeof a.result?.text === 'string' ? a.result.text : 'finish sent', 'NEXT: write nothing more and exit'] : show(a.result || {})).join('\n')); process.exit(0); }
    else if (a && a.ok === false) { console.log(`ERROR: ${a.error}`); process.exit(REFUSED.test(String(a.error)) ? 2 : 0); }
    if (Date.now() - born > TOTAL) die(`the editor did not answer within ${Math.round(TOTAL / 60000)} minutes. Is the workbench running?`, 3);
    if (Date.now() - start >= maxWait) { console.log(`NEXT: still running, run "${CLI} wait ${job}" to keep waiting`); process.exit(4); }
    await sleep(POLL);
  }
}

function send(action, input) {
  const session = readJson(join(reviews, '.session.json'));
  if (!session || typeof session.token !== 'string') die(`no session token: is the workbench running? (${join(reviews, '.session.json')})`);
  const p = pending();
  if (p) die(`A round is still running: run "${CLI} wait ${job}".`);
  if (!existsSync(requests)) mkdirSync(requests);
  else if (!plainDir(requests)) die('requests is a link or not a folder; refusing to write there');
  const n = readdirSync(requests).filter((f) => f.startsWith('cycle-') && isRequest(f)).length + 1;
  const file = join(requests, `${action === 'cycle' ? 'cycle' : 'finish'}-${n}-${Date.now()}-${randomBytes(4).toString('hex')}.json`);
  writeFileSync(file, `${JSON.stringify({ token: session.token, service: SERVICE, action, input })}\n`, { flag: 'wx' });
  return file;
}

if (command === 'round') {
  if (!STAGES.includes(flags.stage)) die(`--stage is one of ${STAGES.join(', ')}`);
  await waitFor(send('cycle', { job, stage: flags.stage, note: typeof flags.note === 'string' ? flags.note : '' }));
} else if (command === 'finish') {
  if (typeof flags.summary !== 'string') die('finish needs --summary <text>');
  await waitFor(send('finish', { job, summary: flags.summary }), true);
} else if (command === 'wait') {
  const p = pending();
  if (!p) die(`no round is pending for ${job}`);
  await waitFor(p, /[\\/]finish-[^\\/]*$/.test(p));
} else {
  const s = readJson(join(jobDir, 'status.json'));
  if (!s) die(`${job} has no status.json`);
  console.log(`${job}: ${s.state || 'unknown'}${s.stage ? `, stage ${s.stage}` : ''}${s.question ? `\n${s.question}` : ''}`);
  for (const c of Array.isArray(s.cycles) ? s.cycles : []) console.log(`  cycle ${c.n} ${c.stage}: ${c.built ? `built, mean ${c.mean === null || c.mean === undefined ? 'not scored' : num(c.mean)}` : `build failed: ${String(c.error || '').split('\n')[0]}`}${c.note ? ` (${c.note})` : ''}`);
}
