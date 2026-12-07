// bin/forma-cycle.mjs against a stand-in answerer: a loop in the test that watches <reviews>/<job>/requests/ and writes
// <name>.answer.json the way the workbench does. The CLI runs as a child process, so the loop keeps running meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO } from './helpers.mjs';

const CLI = join(REPO, 'bin', 'forma-cycle.mjs'), TOKEN = 'tok-123', JOB = 'build-1';
const record = { n: 3, stage: 'parts', note: 'hull', built: true, error: null, scores: { front: 0.81, left: 0.7 }, mean: 0.755, places: [{ view: 'front', kind: 'missing', share: 0.12, axes: ['x', 'z'], lo: [0.1, 0.2], hi: [0.3, 0.4] }] };
const okAnswer = (next = 'continue', over = {}) => ({ ok: true, result: { record, decision: { next, why: 'because' }, pins: [{ n: 1, note: 'nose is too long', mesh: 'NOSE__PAINT', screenshot: 'pins/1.png' }], left: 12, ...over } });

function setup() {
  const project = mkdtempSync(join(tmpdir(), 'fcli-')), reviews = join(project, '.review'), req = join(reviews, JOB, 'requests');
  mkdirSync(req, { recursive: true });
  writeFileSync(join(reviews, '.session.json'), JSON.stringify({ token: TOKEN, startedAt: Date.now() - 1000 }));
  writeFileSync(join(reviews, JOB, 'job.json'), '{}');
  writeFileSync(join(reviews, JOB, 'status.json'), JSON.stringify({ state: 'working', stage: 'parts', cycles: [record] }));
  const seen = [];
  // answers each new request with answer(request, nth): a value, or undefined to leave it unanswered
  const answerer = (answer) => {
    const timer = setInterval(() => {
      for (const f of readdirSync(req)) {
        if (!f.endsWith('.json') || f.endsWith('.answer.json') || seen.includes(f)) continue;
        seen.push(f);
        const a = answer(JSON.parse(readFileSync(join(req, f), 'utf8')), seen.length, f);
        if (a !== undefined) writeFileSync(join(req, f.replace(/\.json$/, '.answer.json')), JSON.stringify(a));
      }
    }, 30);
    return () => clearInterval(timer);
  };
  return { project, reviews, req, seen, answerer, done: () => rmSync(project, { recursive: true, force: true }) };
}
const run = (args, project, env = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, [CLI, ...args, ...(project ? ['--project', project] : [])], { env: { ...process.env, FORMA_CYCLE_POLL_MS: '40', ...env }, shell: false, windowsHide: true });
  let out = '', err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => resolve({ code, out, err, last: out.trimEnd().split('\n').at(-1) }));
});

test('round writes a request with the session token and prints the answer and its NEXT line', async () => {
  const t = setup(); let got;
  const stop = t.answerer((r) => { got = r; return okAnswer(); });
  try {
    const r = await run(['round', JOB, '--stage', 'parts', '--note', 'hull'], t.project);
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(got, { token: TOKEN, service: 'nfgames.forma-workflow/forma', action: 'cycle', input: { job: JOB, stage: 'parts', note: 'hull' } });
    assert.match(t.seen[0], /^cycle-\d+-\d+-[0-9a-f]+\.json$/);
    for (const s of [/cycle 3 of 15/, /parts/, /built/, /mean 0\.755/, /front 0\.81/, /left 0\.7/, /missing/, /nose is too long/, /NOSE__PAINT/, /pins\/1\.png/]) assert.match(r.out, s);
    assert.equal(r.last, 'NEXT: continue');
  } finally { stop(); t.done(); }
});

test('the NEXT line follows the decision, and a failed build prints its error lines', async () => {
  const t = setup();
  const stop = t.answerer((r, n) => (n === 1 ? okAnswer('checkpoint') : okAnswer('out-of-cycles', { record: { ...record, built: false, error: 'line one\nline two', mean: null, scores: {}, places: [] } })));
  try {
    const a = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(a.last, 'NEXT: checkpoint, write nothing more and exit');
    const b = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(b.last, 'NEXT: out of cycles, write nothing more and exit');
    assert.match(b.out, /build failed/); assert.match(b.out, /line two/);
  } finally { stop(); t.done(); }
});

test('an unknown stage is refused with exit 2 and nothing is written', async () => {
  const t = setup();
  try {
    const r = await run(['round', JOB, '--stage', 'polish'], t.project);
    assert.equal(r.code, 2); assert.match(r.err + r.out, /blockout, parts, detail, materials/);
    assert.deepEqual(readdirSync(t.req), []);
  } finally { t.done(); }
});

test('no session token is refused with exit 2', async () => {
  const t = setup(); rmSync(join(t.reviews, '.session.json'));
  try { const r = await run(['round', JOB, '--stage', 'parts'], t.project); assert.equal(r.code, 2); assert.deepEqual(readdirSync(t.req), []); } finally { t.done(); }
});

test('finish sends the summary', async () => {
  const t = setup(); let got;
  const stop = t.answerer((r) => { got = r; return { ok: true, result: { state: 'needs-input', text: 'finished' } }; });
  try {
    const r = await run(['finish', JOB, '--summary', 'all done'], t.project);
    assert.equal(r.code, 0, r.err);
    assert.equal(got.action, 'finish'); assert.deepEqual(got.input, { job: JOB, summary: 'all done' }); assert.equal(got.token, TOKEN);
  } finally { stop(); t.done(); }
});

test('an error answer is printed and exits 0; a refusal of the request exits 2', async () => {
  const t = setup();
  const stop = t.answerer((r, n) => (n === 1 ? { ok: false, error: 'the build crashed' } : { ok: false, error: 'no valid session token: read it from <reviews>/.session.json' }));
  try {
    const a = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(a.code, 0); assert.match(a.out, /the build crashed/);
    const b = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(b.code, 2);
  } finally { stop(); t.done(); }
});

test('a waiting answer prints its text once, then the final answer arrives', async () => {
  const t = setup();
  const stop = t.answerer((r, n, f) => {
    const to = join(t.req, f.replace(/\.json$/, '.answer.json'));
    writeFileSync(to, JSON.stringify({ waiting: 'waiting for the user: allow it?' }));
    setTimeout(() => writeFileSync(to, JSON.stringify(okAnswer())), 400);
  });
  try {
    const r = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(r.code, 0, r.err); assert.equal(r.out.split('waiting for the user: allow it?').length, 2);
    assert.equal(r.last, 'NEXT: continue');
  } finally { stop(); t.done(); }
});

test('still running: exit 4 after --max-wait, wait keeps waiting on the same request, a second round is refused', async () => {
  const t = setup(); let release = false;
  const stop = t.answerer((r, n, f) => { const to = join(t.req, f.replace(/\.json$/, '.answer.json')); writeFileSync(to, JSON.stringify({ waiting: 'running' })); const iv = setInterval(() => { if (release) { clearInterval(iv); writeFileSync(to, JSON.stringify(okAnswer())); } }, 30); });
  try {
    const first = await run(['round', JOB, '--stage', 'parts', '--max-wait', '0.01'], t.project);
    assert.equal(first.code, 4, first.out + first.err);
    assert.equal(first.last, `NEXT: still running, run "node \"${CLI}\" wait ${JOB}" to keep waiting`);
    const second = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(second.code, 2);
    assert.match(second.out + second.err, new RegExp(`A round is still running: run "node "[^\\n]*" wait ${JOB}"\\.`));
    const files = readdirSync(t.req).filter((f) => !f.includes('.answer.') && f.endsWith('.json'));
    assert.equal(files.length, 1, 'no second request was written');
    const again = await run(['wait', JOB, '--max-wait', '0.01'], t.project);
    assert.equal(again.code, 4);
    const lastRun = run(['wait', JOB], t.project); setTimeout(() => { release = true; }, 500);   // released once wait is waiting
    const last = await lastRun;
    assert.equal(last.code, 0, last.out + last.err); assert.equal(last.last, 'NEXT: continue');
    const none = await run(['wait', JOB], t.project);
    assert.equal(none.code, 2); assert.match(none.out + none.err, /no round is pending/i);
  } finally { stop(); t.done(); }
});

test('the editor never answering ends with exit 3 once 45 minutes have passed since the request file', async () => {
  const t = setup();
  try {
    const r = await run(['round', JOB, '--stage', 'parts'], t.project, { FORMA_CYCLE_TOTAL_MS: '300' });
    assert.equal(r.code, 3); assert.match(r.out + r.err, /did not answer/);
  } finally { t.done(); }
});

test('status prints the cycles', async () => {
  const t = setup();
  try { const r = await run(['status', JOB], t.project); assert.equal(r.code, 0, r.err); assert.match(r.out, /working/); assert.match(r.out, /cycle 3/); assert.match(r.out, /parts/); } finally { t.done(); }
});
