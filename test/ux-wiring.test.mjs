// End-to-end verification tests for Phases A, B, C, and D:
// Charbaby registration & publish, Directed Connect dialog value fix, model-maker <slug>-comfy.glb & revision metadata,
// live-streaming jobs + stop + 10-job history, agents recent runs, review files + retry, POST /api/maps, and models/changed cache invalidation.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHost } from '../src/host.mjs';
import { createEvents } from '../src/events.mjs';
import { createJobs } from '../src/jobs.mjs';
import { createAgents } from '../src/agents.mjs';
import { createReview } from '../src/reviews.mjs';
import { findEngines } from '../plugins/forma-workflow/engines.mjs';
import { REPO, sampleCopy, makeGlb, dataBytes, PNG_1PX, fakeCommand } from './helpers.mjs';

describe('Phase A & D static contract checks', () => {
  it('charbaby manifest & web client use valid plugin APIs (tools + editors, no api.registerTool, no raw innerHTML XSS)', () => {
    const manifest = JSON.parse(readFileSync(join(REPO, 'plugins', 'charbaby', 'plugin.json'), 'utf8'));
    assert.ok(manifest.contributes.tools.some((t) => t.id === 'charbaby'));
    assert.ok(manifest.contributes.editors.some((e) => e.id === 'studio'));
    assert.ok(manifest.activation.includes('onEditor:studio'));
    const web = readFileSync(join(REPO, 'plugins', 'charbaby', 'web', 'index.js'), 'utf8');
    assert.doesNotMatch(web, /api\.registerTool/);
    assert.match(web, /api\.tools\.register\('charbaby'/);
    assert.match(web, /api\.editors\.register\('studio'/);
    assert.doesNotMatch(web, /\.innerHTML\s*=/);
    const studioJs = readFileSync(join(REPO, 'plugins', 'charbaby', 'web', 'studio.js'), 'utf8');
    assert.match(studioJs, /closest\('input, textarea, select, \[contenteditable\]'\)/);
  });

  it('directed-connect dialog actions use value (not id) so Disconnect and Save pasted code work', () => {
    const web = readFileSync(join(REPO, 'plugins', 'directed-connect', 'web', 'index.js'), 'utf8');
    assert.match(web, /value:\s*'disconnect'/);
    assert.match(web, /value:\s*'manual'/);
    assert.doesNotMatch(web, /actions:\s*\[\s*\{[^}]*\bid:\s*['"](cancel|disconnect|manual)['"]/);
  });

  it('forma-workflow engines skips jolteon-mcp optional check when jolteon itself is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nfgames-eng-'));
    try {
      const r = await findEngines({ workflowDir: dir });
      assert.ok(r.missing.some((m) => m.id === 'jolteon'));
      assert.ok(!r.missing.some((m) => m.id === 'jolteon-mcp'));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Phase B live-streaming jobs, history, and stop()', () => {
  it('streams jobs/output chunks over events, records history, and stops a running job cleanly', async () => {
    const events = createEvents();
    const seen = [];
    const origEmit = events.emit.bind(events);
    events.emit = (name, data) => { seen.push([name, data]); return origEmit(name, data); };
    const jobs = createJobs({ root: process.cwd(), actions: {}, ctx: {} }, { events, outputThrottleMs: 0 });

    const okRun = jobs.runSteps({
      kind: 'test.plugin', label: 'Build asset', resource: 'gpu',
      steps: [{ label: 'Step one', run: (log) => { log('chunk-a\n'); log('chunk-b\n'); } }],
    });
    const done = await okRun.done;
    assert.equal(done.state, 'done');
    assert.equal(done.resource, 'gpu');
    const chunks = seen.filter(([n]) => n === 'jobs/output').map(([, d]) => d);
    assert.ok(chunks.some((c) => c.chunk.includes('chunk-a') && c.resource === 'gpu' && c.totalSteps === 1));

    const slow = jobs.runSteps({
      kind: 'test.plugin', label: 'Slow cmd',
      steps: [{ label: 'wait', command: [process.execPath, '-e', 'console.log("started"); setTimeout(() => {}, 30000);'] }],
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(jobs.stop(slow.job.id), true);
    const stopped = await slow.done;
    assert.equal(stopped.state, 'stopped');
    assert.match(stopped.log, /stopped by user/);
    assert.equal(jobs.list().length, 2);
    assert.equal(jobs.list()[0].id, stopped.id);
    assert.equal(jobs.byId(done.id).label, 'Build asset');
  });
});

describe('Host & plugin integration (Phases A, B, C)', () => {
  const port = 24113 + (process.pid % 400), origin = `http://127.0.0.1:${port}`;
  let top, copy, host, restorePath, agents;
  const post = (p, body = {}) => fetch(`${origin}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const get = (p) => fetch(`${origin}${p}`).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  before(async () => {
    top = realpathSync(mkdtempSync(join(tmpdir(), 'nfgames-ux-')));
    copy = sampleCopy();
    const builtinDir = join(top, 'builtin');
    for (const p of ['charbaby', 'model-maker', 'codex-image', 'directed-connect']) cpSync(join(REPO, 'plugins', p), join(builtinDir, p), { recursive: true });
    try { symlinkSync(join(REPO, 'src'), join(top, 'src'), 'junction'); } catch { cpSync(join(REPO, 'src'), join(top, 'src'), { recursive: true }); }
    const STAND_IN = `let a = process.argv.slice(2); if (a.includes('--version')) { console.log('1.0.0'); process.exit(0); } let s = ''; process.stdin.on('data', d => s += d); process.stdin.on('end', () => { console.log(s.includes('READY') ? 'READY' : JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'retried ok' }] } })); });`;
    restorePath = fakeCommand(join(top, 'bin'), 'claude', STAND_IN);
    const isolated = () => ({ ...process.env, PATH: join(top, 'bin'), USERPROFILE: top, HOME: top, APPDATA: top, LOCALAPPDATA: top });
    agents = createAgents({ env: isolated, stateDir: join(top, 'state') });
    await agents.test('claude');
    host = await createHost({
      root: copy.root, port, agents,
      pluginDirs: { builtinDir, userDir: join(top, 'user'), packagesDir: join(top, 'packages') },
      stateDir: join(top, 'state'), home: top, securityBin: null,
    });
    await host.listen();
  });
  after(async () => {
    restorePath();
    await new Promise((ok) => { host.server.closeAllConnections(); host.server.close(ok); });
    copy.done();
    rmSync(top, { recursive: true, force: true });
  });

  it('Charbaby POST /publish copies GLB + refs into models/characters/<slug>/, emits models/changed, and invalidates /api/models cache', async () => {
    const charDir = join(copy.root, 'characters', 'hero');
    mkdirSync(join(charDir, 'textures'), { recursive: true });
    writeFileSync(join(charDir, 'hero.glb'), makeGlb());
    writeFileSync(join(charDir, 'front.png'), dataBytes(PNG_1PX));
    writeFileSync(join(charDir, 'textures', 'skin.png'), dataBytes(PNG_1PX));

    // Prime the 2-second /api/models cache BEFORE publish (characters/hero/hero.glb exists, models/characters/hero/hero.glb does not yet)
    const beforeModels = (await get('/api/models')).body.models;
    assert.ok(!beforeModels.some((m) => m.path === 'models/characters/hero/hero.glb'));

    // Open an SSE listener for models/changed
    const sseRes = await fetch(`${origin}/api/events`);
    const reader = sseRes.body.getReader();

    const pub = await post('/api/p/nfgames.charbaby/publish', { path: 'characters/hero/hero.glb' });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.equal(pub.body.model, 'models/characters/hero/hero.glb');
    assert.ok(existsSync(join(copy.root, 'models', 'characters', 'hero', 'hero.glb')));
    assert.ok(existsSync(join(copy.root, 'models', 'characters', 'hero', 'hero.refs', 'front.png')));
    assert.ok(existsSync(join(copy.root, 'models', 'characters', 'hero', 'textures', 'skin.png')));

    let sseText = '';
    for (let i = 0; i < 10 && !/event: models\/changed/.test(sseText); i++) {
      const { value } = await reader.read();
      sseText += new TextDecoder().decode(value);
    }
    await reader.cancel();
    assert.match(sseText, /event: models\/changed/);
    assert.match(sseText, /models\/characters\/hero\/hero\.glb/);

    // Immediately visible in /api/models (cache was invalidated!)
    const afterModels = (await get('/api/models')).body.models;
    assert.ok(afterModels.some((m) => m.path === 'models/characters/hero/hero.glb'));
  });

  it('model-maker accepts <slug>-comfy.glb in /draft/model and sends snapback + revision metadata', async () => {
    const { body: created } = await post('/api/p/nfgames.model-maker/drafts', { name: 'Skiff', description: 'a wooden skiff' });
    const slug = created.draft.slug;
    const png = `data:image/png;base64,${dataBytes(PNG_1PX).toString('base64')}`;
    await post('/api/p/nfgames.model-maker/draft/own', { slug, step: 'concept', data: png });
    const d1 = (await get(`/api/p/nfgames.model-maker/draft?slug=${slug}`)).body.draft;
    const rev = await post('/api/p/nfgames.model-maker/draft/revise', { slug, step: 'concept', image: d1.concept.pick, note: 'wider hull', snapback: false });
    assert.equal(rev.status, 200);
    assert.equal(rev.body.input.source, d1.concept.pick);
    assert.equal(rev.body.input.snapback, false);
    assert.equal(rev.body.input.note, 'wider hull');
    await post('/api/p/nfgames.model-maker/draft/settle', { slug, step: 'concept', round: rev.body.round.id, error: 'stopped' });

    await post('/api/p/nfgames.model-maker/draft/approve', { slug, step: 'concept' });
    const vr = await post('/api/p/nfgames.model-maker/draft/round', { slug, step: 'front', prompt: 'front orthographic view', count: 1 });
    assert.equal(vr.status, 200, JSON.stringify(vr.body));
    assert.equal(vr.body.input.snapback, false);
    await post('/api/p/nfgames.model-maker/draft/settle', { slug, step: 'front', round: vr.body.round.id, error: 'stopped' });
    for (const v of ['front', 'back', 'left', 'right']) await post('/api/p/nfgames.model-maker/draft/own', { slug, step: v, data: png });
    await post('/api/p/nfgames.model-maker/draft/approve', { slug, step: 'views' });

    const comfyPath = `models/${slug}-comfy/${slug}-comfy.glb`;
    const ok = await post('/api/p/nfgames.model-maker/draft/model', { slug, path: comfyPath, length: 4.5 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.draft.model.path, comfyPath);
  });

  it('POST /api/maps creates a starter map layout and rejects invalid or duplicate names', async () => {
    const ok = await post('/api/maps', { name: 'arena', width: 60, depth: 40 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.name, 'arena');
    const saved = JSON.parse(readFileSync(join(copy.root, 'maps', 'arena', 'layout.json'), 'utf8'));
    assert.equal(saved.name, 'arena');
    assert.deepEqual(saved.bounds, { min: [-30, -20], max: [30, 20] });
    assert.equal(saved.frame.units, 'metres');
    assert.equal((await post('/api/maps', { name: 'arena' })).status, 409);
    assert.equal((await post('/api/maps', { name: '../escape' })).status, 400);
  });

  it('review images are scanned & served via /api/review/file, retry restarts a failed review, and GET /api/agents includes recent finished runs', async () => {
    mkdirSync(join(copy.root, 'models'), { recursive: true });
    writeFileSync(join(copy.root, 'models', 'crate.glb'), makeGlb());
    const rev = createReview(host.project, { model: 'models/crate.glb', workflow: 'auto', note: 'fix bevel' }, { agent: 'claude' });
    const dir = join(host.project.reviewsDir, rev.id);
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'failed', summary: 'timed out' }));
    writeFileSync(join(dir, 'round-1-overlay-front.png'), dataBytes(PNG_1PX));
    writeFileSync(join(dir, 'pin-1-after.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

    const listed = (await get('/api/reviews')).body.reviews.find((r) => r.id === rev.id);
    assert.deepEqual(listed.images.overlays, ['round-1-overlay-front.png']);
    assert.deepEqual(listed.images.afterPins, ['pin-1-after.jpg']);

    const imgRes = await fetch(`${origin}/api/review/file?id=${encodeURIComponent(rev.id)}&name=round-1-overlay-front.png`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.notEqual((await fetch(`${origin}/api/review/file?id=${encodeURIComponent(rev.id)}&name=../secret.txt`)).status, 200);

    const retried = await post('/api/review/retry', { id: rev.id, agent: 'claude' });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.ok(retried.body.runId);
    for (let i = 0; i < 100 && agents.running().length; i++) await new Promise((r) => setTimeout(r, 40));

    const agState = (await get('/api/agents')).body;
    assert.ok(Array.isArray(agState.recent));
    assert.ok(agState.recent.some((x) => x.runId === retried.body.runId));
  });

  it('/directed/callback renders Directed Workbench branding and POST /api/job/stop answers cleanly when idle', async () => {
    const cb = await fetch(`${origin}/directed/callback`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'state=invalid&code=bad' });
    const html = await cb.text();
    assert.match(html, /Could not connect/);
    assert.doesNotMatch(html, /NFGames Map Editor/);
    const stop = await post('/api/job/stop', {});
    assert.equal(stop.status, 200);
    assert.equal(stop.body.stopped, false);
  });
});
