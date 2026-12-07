// The agent's inbox as a plugin uses it: a job sent with its files, listed for the plugin that sent it, withdrawn while
// nobody has it, stopped once somebody does. A job is never half written, and nothing a plugin names becomes a path
// outside its folder.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProject } from '../src/project.mjs';
import { newJobs, LIMITS } from '../src/reviews.mjs';
import { sendJob, jobsOf, withdrawJob, stopJob } from '../src/inbox.mjs';
import { sampleCopy, dataBytes, PNG_1PX } from './helpers.mjs';

const PNG = dataBytes(PNG_1PX);
const job = (extra = {}) => ({ kind: 'build', by: 'acme.maker', title: 'New model: Crate', name: 'crate',
  workflow: { id: 'code', label: 'Built in code', instructions: ({ id, folder, cli }) => `job ${id} in ${folder}: ${cli} finish` },
  data: { draft: 'crate', length: 1.2 }, files: { 'concept.png': PNG, 'views/front.png': PNG }, ...extra });
const at = (day) => ({ now: new Date(`2026-12-${day}T00:00:00Z`) });
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };

describe('the agent\'s inbox, for a plugin', () => {
  let copy, project, inbox;
  before(async () => { copy = sampleCopy(); project = await loadProject({ root: copy.root }); inbox = join(copy.root, '.review'); });
  after(() => copy.done());
  const folders = () => (existsSync(inbox) ? readdirSync(inbox).filter((n) => !n.startsWith('.')).sort() : []);

  it('sendJob writes a job the watcher announces', () => {
    const { id } = sendJob(project, job(), at('01'));
    assert.equal(id, '2026-12-01T000000-crate');
    assert.deepEqual(newJobs(inbox, new Set()), [id]);
    const written = JSON.parse(readFileSync(join(inbox, id, 'job.json'), 'utf8'));
    assert.equal(written.kind, 'build'); assert.equal(written.by, 'acme.maker'); assert.equal(written.title, 'New model: Crate');
    assert.deepEqual(written.build, { draft: 'crate', length: 1.2 });
    assert.deepEqual([written.note, written.references, written.pins, written.match], ['', [], [], null]);
    assert.deepEqual([written.workflow.id, written.workflow.label], ['code', 'Built in code']);
    assert.match(written.workflow.instructions, /^job 2026-12-01T000000-crate in \.review[\\/]2026-12-01T000000-crate: node .*bin[\\/]build\.mjs finish$/);
    assert.deepEqual(readFileSync(join(inbox, id, 'concept.png')), PNG);
    assert.deepEqual(readFileSync(join(inbox, id, 'views', 'front.png')), PNG);
  });
  it('sendJob refuses a file named ../x.png, a .glb, a 21st file and one over LIMITS.image, and writes nothing', () => {
    const before_ = folders();
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`v${i}.png`, PNG]));
    for (const files of [{ '../x.png': PNG }, { 'views/../../x.png': PNG }, { '/tmp/x.png': PNG }, { 'model.glb': PNG }, many, { 'big.png': Buffer.alloc(LIMITS.image + 1) }, { 'text.png': 'not bytes' }])
      assert.equal(code(() => sendJob(project, job({ files }), at('02'))), 400, Object.keys(files)[0]);
    assert.deepEqual(folders(), before_);
    assert.ok(!existsSync(join(copy.root, 'x.png')));
  });
  it('sendJob refuses a kind that would overwrite a part of the job', () => {
    for (const kind of ['workflow', 'id', 'match', 'Build', '../x', '']) assert.equal(code(() => sendJob(project, job({ kind }), at('03'))), 400, kind);
  });
  it('jobsOf lists only that plugin\'s jobs, newest first, queued until a status is written', () => {
    const { id: mine } = sendJob(project, job(), at('04')), { id: theirs } = sendJob(project, job({ by: 'other.plugin' }), at('05'));
    const list = jobsOf(project, 'acme.maker');
    assert.ok(!list.some((j) => j.id === theirs));
    assert.equal(list[0].id, mine);
    assert.deepEqual({ kind: list[0].kind, state: list[0].state, title: list[0].title, data: list[0].data }, { kind: 'build', state: 'queued', title: 'New model: Crate', data: { draft: 'crate', length: 1.2 } });
    writeFileSync(join(inbox, mine, 'status.json'), JSON.stringify({ state: 'needs-input', step: 'pass 3 of 8: form', question: 'which side is the front?', summary: '' }));
    const now = jobsOf(project, 'acme.maker')[0];
    assert.deepEqual([now.state, now.step, now.question], ['needs-input', 'pass 3 of 8: form', 'which side is the front?']);
  });
  it('withdrawJob removes a queued job, refuses one with a status (409) and another plugin\'s (404)', () => {
    const { id } = sendJob(project, job(), at('06'));
    assert.equal(code(() => withdrawJob(project, id, 'other.plugin')), 404);
    assert.equal(code(() => withdrawJob(project, 'no-such-job', 'acme.maker')), 404);
    assert.equal(code(() => withdrawJob(project, '../models', 'acme.maker')), 404);
    assert.deepEqual(withdrawJob(project, id, 'acme.maker'), {});
    assert.ok(!existsSync(join(inbox, id)));
    const { id: taken } = sendJob(project, job(), at('07'));
    writeFileSync(join(inbox, taken, 'status.json'), '{"state":"working"}');
    assert.equal(code(() => withdrawJob(project, taken, 'acme.maker')), 409);
    assert.ok(existsSync(join(inbox, taken, 'job.json')));
  });
  it('stopJob marks a working job failed with stopped: true and the reason, and refuses a queued or a done one (409)', () => {
    const { id } = sendJob(project, job(), at('08'));
    assert.equal(code(() => stopJob(project, id, 'acme.maker', 'given up')), 409);            // nobody has it: that is a withdrawal
    writeFileSync(join(inbox, id, 'status.json'), JSON.stringify({ state: 'working', step: 'pass 1 of 8: blockout', changedFiles: ['a.ts'] }));
    assert.equal(code(() => stopJob(project, id, 'other.plugin', 'given up')), 404);
    const status = stopJob(project, id, 'acme.maker', 'the views were changed');
    assert.deepEqual([status.state, status.stopped, status.summary, status.changedFiles], ['failed', true, 'the views were changed', ['a.ts']]);
    assert.deepEqual(JSON.parse(readFileSync(join(inbox, id, 'status.json'), 'utf8')), status);
    assert.equal(jobsOf(project, 'acme.maker').find((j) => j.id === id).state, 'failed');
    assert.equal(code(() => stopJob(project, id, 'acme.maker', 'again')), 409);
  });
});
