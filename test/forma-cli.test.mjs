// bin/forma-cycle.mjs against a stand-in answerer: a loop in the test that watches <reviews>/<job>/requests/ and writes
// <name>.answer.json the way the workbench does. The CLI runs as a child process, so the loop keeps running meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
    assert.doesNotMatch(a.out, /WARNING/);
    const t2 = setup(), stop2 = t2.answerer(() => okAnswer('continue', { record: { ...record, background: 'The backgrounds are not plain (shading or a floor): the scores will not be reliable. Use views on a plain, even background.' } }));
    try { const w = await run(['round', JOB, '--stage', 'parts'], t2.project); assert.match(w.out, /\nWARNING: The backgrounds are not plain \(shading or a floor\): the scores will not be reliable\./); assert.equal(w.last, 'NEXT: continue'); } finally { stop2(); t2.done(); }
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

test('an error answer says stop and write nothing; a busy one says wait and run round again', async () => {
  const t = setup(), status = readFileSync(join(t.reviews, JOB, 'status.json'), 'utf8');
  const stop = t.answerer((r, n) => (n === 1 ? { ok: false, error: 'The build program crashed.' } : { ok: false, error: 'Other work kept the workbench busy for 30 minutes, so this round did not run: run it again.', retry: true }));
  try {
    const a = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(a.code, 0); assert.match(a.out, /ERROR: The build program crashed\./); assert.equal(a.last, 'NEXT: stop: say what went wrong in your last message, and exit');
    assert.doesNotMatch(a.out, /status\.json/); assert.equal(readFileSync(join(t.reviews, JOB, 'status.json'), 'utf8'), status);
    const b = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(b.code, 0); assert.match(b.out, /busy for 30 minutes/); assert.equal(b.last, 'NEXT: wait a few minutes, then run round again');
  } finally { stop(); t.done(); }
});

test('a waiting answer the workbench keeps rewriting holds the 45 minutes off: they count from its newest writing', async () => {
  const t = setup();
  const stop = t.answerer((r, n, f) => {
    const to = join(t.req, f.replace(/\.json$/, '.answer.json')), started = Date.now(), says = JSON.stringify({ waiting: 'Cycle 3: building, scoring and rendering.' });
    writeFileSync(to, says);
    const iv = setInterval(() => { if (Date.now() - started > 1200) { clearInterval(iv); writeFileSync(to, JSON.stringify(okAnswer())); } else writeFileSync(to, says); }, 100);
  });
  try {
    const r = await run(['round', JOB, '--stage', 'parts'], t.project, { FORMA_CYCLE_TOTAL_MS: '500' });
    assert.equal(r.code, 0, r.out + r.err); assert.equal(r.last, 'NEXT: continue'); assert.equal(r.out.split('Cycle 3: building').length, 2, 'the same text is printed once');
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
    // the command to run again is whole: this node, this CLI, and the project it was given
    const again = `"${process.execPath}" "${CLI}" wait ${JOB} --project "${t.project}"`;
    assert.equal(first.last, `NEXT: still running; to keep waiting, run: ${again}`);
    const second = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(second.code, 2);
    assert.ok((second.out + second.err).includes(`A round is still running. To keep waiting, run: ${again}`), second.out + second.err); assert.equal(second.last, `NEXT: still running; to keep waiting, run: ${again}`);
    const files = readdirSync(t.req).filter((f) => !f.includes('.answer.') && f.endsWith('.json'));
    assert.equal(files.length, 1, 'no second request was written');
    const more = await run(['wait', JOB, '--max-wait', '0.01'], t.project);
    assert.equal(more.code, 4);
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

const reqFiles = (t) => readdirSync(t.req).filter((f) => f.endsWith('.json') && !f.includes('.answer.'));

test('a request older than the total limit is not pending: round sends a new one, wait ignores the old one', async () => {
  const t = setup();
  try {
    const old = join(t.req, 'cycle-1-1-aaaa.json'); writeFileSync(old, '{}');
    t.seen.push('cycle-1-1-aaaa.json'); const gone = new Date(Date.now() - 3600000); utimesSync(old, gone, gone);
    const w = await run(['wait', JOB], t.project);
    assert.equal(w.code, 2); assert.equal(w.last, 'NEXT: run round for your next changes');
    const stop = t.answerer(() => okAnswer());
    try { const r = await run(['round', JOB, '--stage', 'parts'], t.project); assert.equal(r.code, 0, r.err); assert.equal(reqFiles(t).length, 2); } finally { stop(); }
  } finally { t.done(); }
});

test('a bad --max-wait is refused before anything is written', async () => {
  const t = setup();
  try {
    for (const v of ['0', 'abc', '-3']) { const r = await run(['round', JOB, '--stage', 'parts', '--max-wait', v], t.project); assert.equal(r.code, 2, v); assert.match(r.last, /^NEXT: /); }
    // the project comes first so the bare flag really is last (it would otherwise swallow `--project` as its value)
    const bare = await run(['round', JOB, '--project', t.project, '--stage', 'parts', '--max-wait'], null);
    assert.equal(bare.code, 2); assert.match(bare.err, /--max-wait needs a value/); assert.deepEqual(readdirSync(t.req), []);
  } finally { t.done(); }
});

test('an answer that lands after exit 4 is shown by wait, once, and marked delivered', async () => {
  const t = setup(); let late;
  const stop = t.answerer((r, n, f) => { late = join(t.req, f.replace(/\.json$/, '.answer.json')); writeFileSync(late, JSON.stringify({ waiting: 'running' })); });
  try {
    const first = await run(['round', JOB, '--stage', 'parts', '--max-wait', '0.01'], t.project);
    assert.equal(first.code, 4);
    writeFileSync(late, JSON.stringify(okAnswer('checkpoint')));
    const w = await run(['wait', JOB], t.project);
    assert.equal(w.code, 0, w.err + w.out); assert.match(w.out, /never shown/); assert.equal(w.last, 'NEXT: checkpoint, write nothing more and exit');
    assert.ok(readdirSync(t.req).some((f) => f.endsWith('.delivered')));
    const again = await run(['wait', JOB], t.project);
    assert.equal(again.code, 2);
  } finally { stop(); t.done(); }
});

test('round shows an answer that was never shown instead of sending a new request', async () => {
  const t = setup(); let late;
  const stop = t.answerer((r, n, f) => { late = join(t.req, f.replace(/\.json$/, '.answer.json')); writeFileSync(late, JSON.stringify({ waiting: 'running' })); });
  try {
    assert.equal((await run(['round', JOB, '--stage', 'parts', '--max-wait', '0.01'], t.project)).code, 4);
    writeFileSync(late, JSON.stringify(okAnswer()));
    const r = await run(['round', JOB, '--stage', 'parts'], t.project);
    assert.equal(r.code, 0, r.err); assert.match(r.out, /The last round's result was never shown; here it is\./); assert.equal(r.last, 'NEXT: continue');
    assert.equal(reqFiles(t).length, 1, 'nothing new was sent');
  } finally { stop(); t.done(); }
});

test('the reviews folder of the project config is honoured', async () => {
  const t = setup();
  try {
    const custom = join(t.project, 'jobs'); mkdirSync(join(custom, JOB, 'requests'), { recursive: true });
    writeFileSync(join(custom, '.session.json'), JSON.stringify({ token: 'other', startedAt: 1 })); writeFileSync(join(custom, JOB, 'job.json'), '{}');
    writeFileSync(join(t.project, 'map-editor.config.mjs'), "export default { reviews: 'jobs' };\n");
    let got; const dir = join(custom, JOB, 'requests'), seen = new Set();
    const timer = setInterval(() => { for (const f of readdirSync(dir)) if (!f.includes('.answer.') && f.endsWith('.json') && !seen.has(f)) { seen.add(f); got = JSON.parse(readFileSync(join(dir, f), 'utf8')); writeFileSync(join(dir, f.replace(/\.json$/, '.answer.json')), JSON.stringify(okAnswer())); } }, 30);
    try { const r = await run(['round', JOB, '--stage', 'parts'], t.project); assert.equal(r.code, 0, r.err); assert.equal(got.token, 'other'); } finally { clearInterval(timer); }
  } finally { t.done(); }
});

test('every way out ends with a NEXT line', async () => {
  const t = setup();
  const stop = t.answerer(() => ({ ok: false, error: 'boom' }));
  try {
    const e = await run(['round', JOB, '--stage', 'parts'], t.project); assert.equal(e.code, 0); assert.match(e.last, /^NEXT: /);
    const x = await run(['round', JOB, '--stage', 'polish'], t.project); assert.match(x.last, /^NEXT: /);
  } finally { stop(); t.done(); }
  const t3 = setup();
  try { const r = await run(['round', JOB, '--stage', 'parts'], t3.project, { FORMA_CYCLE_TOTAL_MS: '200' }); assert.equal(r.code, 3); assert.match(r.last, /^NEXT: /); } finally { t3.done(); }
});

test('finish with an answer never shown prints it, says the finish was not sent, and writes no request', async () => {
  const t = setup();
  try {
    const old = join(t.req, 'cycle-1-1-aaaa.json'); writeFileSync(old, '{}'); writeFileSync(join(t.req, 'cycle-1-1-aaaa.answer.json'), JSON.stringify(okAnswer()));
    const r = await run(['finish', JOB, '--summary', 'done'], t.project);
    assert.equal(r.code, 0, r.err); assert.match(r.out, /Your finish was not sent: run finish again\./); assert.match(r.last, /^NEXT: /);
    assert.equal(reqFiles(t).length, 1);
  } finally { t.done(); }
});
