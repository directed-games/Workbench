// Tests for nfgames.comfy-image (Ideogram 4.6 Dev t2i + multi-ref edit + Snapback + queue guard + workflowsDir fallback).
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHost } from '../src/host.mjs';
import { align32, clampSteps, buildT2iGraph, buildEditGraph, imageChecksOf } from '../plugins/comfy-image/ideogram.mjs';
import { REPO, sampleCopy, dataBytes, PNG_1PX, repoArchive } from './helpers.mjs';
import { fakeWorkflow } from './fake-comfy.mjs';

const FAKE_PNG = dataBytes(PNG_1PX);

function sampleT2iTemplate() {
  return {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'ideogram_4.6_int8_convrot.safetensors', weight_dtype: 'default' }, _meta: { title: 'UNETLoader' } },
    2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'ideogram4' }, _meta: { title: 'CLIPLoader' } },
    3: { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae.safetensors' }, _meta: { title: 'VAELoader' } },
    4: { class_type: 'LoraLoader', inputs: { model: ['1', 0], clip: ['2', 0], lora_name: 'qwen3vl_8b_ideogram_4.6_magic_prompt_lora_bf16.safetensors' }, _meta: { title: 'Magic prompt LoRA' } },
    5: { class_type: 'PrimitiveStringMultiline', inputs: { value: '' }, _meta: { title: 'in_prompt' } },
    6: { class_type: 'PrimitiveBoolean', inputs: { value: true }, _meta: { title: 'in_use_magic_prompt' } },
    7: { class_type: 'Ideogram46MagicPrompt', inputs: { clip: ['4', 1], prompt: ['5', 0], width: ['16', 0], height: ['17', 0], seed: 42 }, _meta: { title: 'Ideogram46MagicPrompt' } },
    11: { class_type: 'RandomNoise', inputs: { noise_seed: 42 }, _meta: { title: 'in_seed' } },
    15: { class_type: 'Ideogram4Scheduler', inputs: { steps: 12, width: ['16', 0], height: ['17', 0] }, _meta: { title: 'in_steps' } },
    16: { class_type: 'PrimitiveInt', inputs: { value: 1024 }, _meta: { title: 'in_width' } },
    17: { class_type: 'PrimitiveInt', inputs: { value: 1024 }, _meta: { title: 'in_height' } },
    18: { class_type: 'SaveImage', inputs: { images: ['14', 0], filename_prefix: 'image/ideogram46-t2i' }, _meta: { title: 'out_image' } },
  };
}

/** Matches comfy-ui-ai-video-3d-workflows/workflows/api/image-ideogram46-edit.json (including optional node-59 slot-5 collision). */
function sampleEditTemplate({ collide59 = true } = {}) {
  const g = {
    ...sampleT2iTemplate(),
    62: { class_type: 'PrimitiveBoolean', inputs: { value: true }, _meta: { title: 'in_use_snapback' } },
    63: { class_type: 'PrimitiveBoolean', inputs: { value: true }, _meta: { title: 'in_match_source_size' } },
    55: { class_type: 'LoadImage', inputs: { image: 'input.png' }, _meta: { title: 'in_image_1' } },
    70: { class_type: 'ResizeImageMaskNode', inputs: { input: ['55', 0] }, _meta: { title: 'Resize ref 1' } },
    56: { class_type: 'LoadImage', inputs: { image: 'input.png' }, _meta: { title: 'in_image_2' } },
    71: { class_type: 'ResizeImageMaskNode', inputs: { input: ['56', 0] }, _meta: { title: 'Resize ref 2' } },
    57: { class_type: 'LoadImage', inputs: { image: 'input.png' }, _meta: { title: 'in_image_3' } },
    72: { class_type: 'ResizeImageMaskNode', inputs: { input: ['57', 0] }, _meta: { title: 'Resize ref 3' } },
    58: { class_type: 'LoadImage', inputs: { image: 'input.png' }, _meta: { title: 'in_image_4' } },
    73: { class_type: 'ResizeImageMaskNode', inputs: { input: ['58', 0] }, _meta: { title: 'Resize ref 4' } },
    59: {
      class_type: 'ReferenceMultiLatent',
      inputs: {
        positive: ['9', 0], vae: ['3', 0],
        'images.image0': ['70', 0], 'images.image1': ['71', 0], 'images.image2': ['72', 0],
        'images.image3': ['73', 0], 'images.image4': ['74', 0],
      },
      _meta: { title: 'ReferenceMultiLatent' },
    },
    74: { class_type: 'ResizeImageMaskNode', inputs: { input: [collide59 ? '59' : '68', 0] }, _meta: { title: 'Resize ref 5' } },
    61: { class_type: 'Ideogram46Snapback', inputs: { image: ['14', 0], reference: ['55', 0] }, _meta: { title: 'Ideogram46Snapback' } },
  };
  if (!collide59) g[68] = { class_type: 'LoadImage', inputs: { image: 'input.png' }, _meta: { title: 'in_image_5' } };
  g[7].inputs = {
    ...g[7].inputs,
    'images.image1': ['55', 0], 'images.image2': ['56', 0], 'images.image3': ['57', 0],
    'images.image4': ['58', 0], 'images.image5': [collide59 ? '59' : '68', 0],
  };
  return g;
}

/** Verifies every [nodeId, slot] link inside a graph points to an existing node (except external sample node placeholders 9/14). */
function assertNoDeletedRefs(graph, deletedIds) {
  for (const [id, node] of Object.entries(graph)) {
    for (const [k, v] of Object.entries(node.inputs || {})) {
      if (Array.isArray(v) && deletedIds.includes(String(v[0]))) {
        assert.fail(`node ${id} input ${k} still points to deleted node ${v[0]}`);
      }
    }
  }
}

async function fakeImageComfy() {
  const calls = { uploads: [], prompts: [], views: [], interrupts: 0 };
  let queue = 0, nextId = 1, outcome = 'ok', objectInfo = null;
  const histories = new Map();

  const defaultObjectInfo = () => ({
    UNETLoader: { input: { required: { unet_name: ['COMBO', { options: ['ideogram_4.6_int8_convrot.safetensors'] }] } } },
    CLIPLoader: { input: { required: { clip_name: [['qwen3vl_8b_int8_convrot.safetensors'], {}] } } },
    VAELoader: { input: { required: { vae_name: [['flux2-vae.safetensors'], {}] } } },
    LoraLoader: { input: { required: { lora_name: ['COMBO', { options: ['qwen3vl_8b_ideogram_4.6_magic_prompt_lora_bf16.safetensors'] }] } } },
    PrimitiveStringMultiline: { input: {} },
    PrimitiveBoolean: { input: {} },
    PrimitiveInt: { input: {} },
    Ideogram46MagicPrompt: { input: {} },
    Ideogram46Snapback: { input: {} },
    Ideogram4Scheduler: { input: {} },
    RandomNoise: { input: {} },
    LoadImage: { input: { required: { image: [['other.png'], {}] } } },
    ResizeImageMaskNode: { input: {} },
    ReferenceMultiLatent: { input: {} },
    SaveImage: { input: {} },
  });

  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const reply = (code, data, type = 'application/json') => {
      res.writeHead(code, { 'Content-Type': type });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    if (u.pathname === '/queue') return reply(200, { queue_running: Array(queue).fill(['r']), queue_pending: [] });
    if (u.pathname === '/object_info') return reply(200, objectInfo || defaultObjectInfo());
    if (u.pathname === '/interrupt') { calls.interrupts++; return reply(200, { ok: true }); }
    if (u.pathname === '/upload/image') {
      const txt = body.toString('latin1');
      const name = /filename="([^"]+)"/.exec(txt)?.[1] || 'upload.png';
      const sub = /name="subfolder"\r\n\r\n([^\r\n]*)/.exec(txt)?.[1] || '';
      calls.uploads.push({ name, subfolder: sub });
      return reply(200, { name, subfolder: sub, type: 'input' });
    }
    if (u.pathname === '/prompt') {
      const { prompt } = JSON.parse(body.toString('utf8'));
      calls.prompts.push(prompt);
      const id = `img-${nextId++}`;
      if (outcome === 'error') {
        histories.set(id, { status: { status_str: 'error', messages: [['execution_error', { node_type: 'Sampler', exception_message: 'CUDA OOM' }]] } });
      } else {
        histories.set(id, { status: { status_str: 'success' }, outputs: { 18: { images: [{ filename: `${id}.png`, subfolder: 'nfgames', type: 'output' }] } } });
      }
      return reply(200, { prompt_id: id });
    }
    if (u.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(u.pathname.slice('/history/'.length));
      return reply(200, histories.has(id) ? { [id]: histories.get(id) } : {});
    }
    if (u.pathname === '/view') {
      calls.views.push(Object.fromEntries(u.searchParams));
      return reply(200, FAKE_PNG, 'image/png');
    }
    reply(404, { error: 'not found' });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    set: (opts) => {
      if ('queue' in opts) queue = opts.queue;
      if ('outcome' in opts) outcome = opts.outcome;
      if ('objectInfo' in opts) objectInfo = opts.objectInfo;
    },
    close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }),
  };
}

function makeWorkflowsCheckout(top, name = 'wf') {
  const dir = join(top, name);
  mkdirSync(join(dir, 'workflows', 'api'), { recursive: true });
  mkdirSync(join(dir, 'tools'), { recursive: true });
  writeFileSync(join(dir, 'workflows', 'api', 'mv.json'), JSON.stringify(fakeWorkflow()));
  writeFileSync(join(dir, 'workflows', 'api', 'image-ideogram46-t2i.json'), JSON.stringify(sampleT2iTemplate()));
  writeFileSync(join(dir, 'workflows', 'api', 'image-ideogram46-edit.json'), JSON.stringify(sampleEditTemplate({ collide59: true })));
  writeFileSync(join(dir, 'tools', 'blender_finish.py'), '# finish\n');
  writeFileSync(join(dir, 'pipeline.json'), JSON.stringify({
    pipeline: 'asset3d',
    version: 1,
    multiview: 'workflows/api/mv.json',
    finish: 'tools/blender_finish.py',
    setup: 'https://github.com/directed-games/comfy-ui-ai-video-3d-workflows/blob/main/SETUP.md',
    image: {
      default: 'ideogram46',
      t2i: 'workflows/api/image-ideogram46-t2i.json',
      edit: 'workflows/api/image-ideogram46-edit.json',
      max_refs: 5,
      supports_magic_prompt: true,
      supports_snapback: true,
      setup: 'https://github.com/directed-games/comfy-ui-ai-video-3d-workflows/blob/main/SETUP-RTX4090.md',
    },
  }));
  return dir;
}

describe('Ideogram 4.6 graph builders and checks', () => {
  it('align32 and clampSteps clamp and round safely', () => {
    assert.equal(align32(1000), 992);
    assert.equal(align32(1024), 1024);
    assert.equal(align32(100), 256);
    assert.equal(align32(9999), 2048);
    assert.equal(align32('bad', 768), 768);
    assert.equal(clampSteps(12), 12);
    assert.equal(clampSteps(0), 12);
    assert.equal(clampSteps(999), 50);
  });

  it('buildT2iGraph patches prompt, magicPrompt, dimensions, steps, seed, and output prefix', () => {
    const g = buildT2iGraph(sampleT2iTemplate(), { prompt: 'brass lantern', magicPrompt: false, width: 1000, height: 512, steps: 16, seed: 777, prefix: 'nfgames/t1' });
    assert.equal(g[5].inputs.value, 'brass lantern');
    assert.equal(g[6].inputs.value, false);
    assert.equal(g[16].inputs.value, 992);
    assert.equal(g[17].inputs.value, 512);
    assert.equal(g[15].inputs.steps, 16);
    assert.equal(g[11].inputs.noise_seed, 777);
    assert.equal(g[7].inputs.seed, 777);
    assert.equal(g[18].inputs.filename_prefix, 'nfgames/t1');
  });

  it('buildEditGraph prunes unused ref slots cleanly for 1..4 refs (including collided node 59)', () => {
    const g2 = buildEditGraph(sampleEditTemplate({ collide59: true }), {
      prompt: 'fix handle', references: ['a.png', 'b.png'], snapback: true, matchSourceSize: true, seed: 99,
    });
    assert.equal(g2[55].inputs.image, 'a.png');
    assert.equal(g2[56].inputs.image, 'b.png');
    assert.equal(g2[62].inputs.value, true);
    assert.equal(g2[63].inputs.value, true);
    // Slots 3, 4, 5 pruned without touching ReferenceMultiLatent (node 59)
    assert.ok(g2[59] && g2[59].class_type === 'ReferenceMultiLatent');
    assert.deepEqual(Object.keys(g2[59].inputs).filter((k) => k.startsWith('images.')).sort(), ['images.image0', 'images.image1']);
    assert.deepEqual(Object.keys(g2[7].inputs).filter((k) => k.startsWith('images.')).sort(), ['images.image1', 'images.image2']);
    for (const dead of ['57', '58', '72', '73', '74']) assert.equal(g2[dead], undefined);
    assertNoDeletedRefs(g2, ['57', '58', '72', '73', '74']);
  });

  it('buildEditGraph allocates a clean in_image_5 LoadImage when 5 refs are passed on collided node-59 graph', () => {
    const g5 = buildEditGraph(sampleEditTemplate({ collide59: true }), {
      prompt: 'combine all five', references: ['1.png', '2.png', '3.png', '4.png', '5.png'], snapback: false, matchSourceSize: false,
    });
    assert.equal(g5[62].inputs.value, false);
    assert.equal(g5[63].inputs.value, false);
    const loader5 = Object.entries(g5).find(([, n]) => n.class_type === 'LoadImage' && n._meta?.title === 'in_image_5');
    assert.ok(loader5, 'fresh in_image_5 LoadImage allocated');
    assert.notEqual(loader5[0], '59');
    assert.equal(loader5[1].inputs.image, '5.png');
    assert.deepEqual(g5[74].inputs.input, [loader5[0], 0]);
    assert.deepEqual(g5[7].inputs['images.image5'], [loader5[0], 0]);
    assert.equal(g5[59].class_type, 'ReferenceMultiLatent');
  });

  it('imageChecksOf detects missing nodes and v1/v3 missing models without flagging in_image_* LoadImage', () => {
    const t2i = sampleT2iTemplate(), edit = sampleEditTemplate({ collide59: false });
    const info = {
      UNETLoader: { input: { required: { unet_name: ['COMBO', { options: ['wrong.safetensors'] }] } } },
      CLIPLoader: { input: { required: { clip_name: [['qwen3vl_8b_int8_convrot.safetensors'], {}] } } },
      VAELoader: { input: { required: { vae_name: [['flux2-vae.safetensors'], {}] } } },
      LoraLoader: { input: { required: { lora_name: ['COMBO', { options: ['qwen3vl_8b_ideogram_4.6_magic_prompt_lora_bf16.safetensors'] }] } } },
      PrimitiveStringMultiline: { input: {} }, PrimitiveBoolean: { input: {} }, PrimitiveInt: { input: {} },
      Ideogram46MagicPrompt: { input: {} }, Ideogram46Snapback: { input: {} }, Ideogram4Scheduler: { input: {} },
      RandomNoise: { input: {} }, LoadImage: { input: { required: { image: [['not-input.png'], {}] } } },
      ResizeImageMaskNode: { input: {} }, ReferenceMultiLatent: { input: {} }, SaveImage: { input: {} },
    };
    const { checks } = imageChecksOf({ pipeline: { dir: '/wf', image: { t2i, edit } }, url: 'http://127.0.0.1:8188', info });
    assert.equal(checks.find((c) => c.id === 'nodes').ok, true);
    const modCheck = checks.find((c) => c.id === 'models');
    assert.equal(modCheck.ok, false);
    assert.match(modCheck.text, /ideogram_4\.6_int8_convrot\.safetensors/);
    assert.doesNotMatch(modCheck.text, /input\.png/);
  });
});

describe('nfgames.comfy-image HTTP service', () => {
  const port = 23911 + (process.pid % 400), origin = `http://127.0.0.1:${port}`, KEY = 'nfgames.comfy-image/image';
  let top, copy, host, fake, flows;
  let github = async () => new Response('no', { status: 404 });
  const call = (action, input = {}) => fetch(`${origin}/api/services/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ key: KEY, action, input, confirmed: true }),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const writeSettings = (obj) => writeFileSync(join(top, 'state', 'plugin-settings.json'), JSON.stringify(obj));

  before(async () => {
    top = realpathSync(mkdtempSync(join(tmpdir(), 'nfgames-cimg-')));
    copy = sampleCopy();
    const builtinDir = join(top, 'builtin');
    for (const p of ['comfy-image', 'comfy-model']) cpSync(join(REPO, 'plugins', p), join(builtinDir, p), { recursive: true });
    try { symlinkSync(join(REPO, 'src'), join(top, 'src'), 'junction'); } catch { cpSync(join(REPO, 'src'), join(top, 'src'), { recursive: true }); }
    flows = makeWorkflowsCheckout(top);
    mkdirSync(join(top, 'state'), { recursive: true });
    mkdirSync(join(copy.root, '.nfgames', 'drafts', 'lantern'), { recursive: true });
    writeFileSync(join(copy.root, '.nfgames', 'drafts', 'lantern', 'concept.png'), FAKE_PNG);
    writeFileSync(join(copy.root, '.nfgames', 'drafts', 'lantern', 'marked.png'), FAKE_PNG);
    host = await createHost({
      root: copy.root, port,
      pluginDirs: { builtinDir, userDir: join(top, 'user'), packagesDir: join(top, 'packages') },
      stateDir: join(top, 'state'), home: top, securityBin: null,
      fetchImpl: (url, init) => (/^https:\/\/(codeload\.)?github\.com\//.test(String(url)) ? github(String(url)) : fetch(url, init)),
    });
    await host.listen();
  });
  beforeEach(async () => {
    if (fake) await fake.close();
    fake = await fakeImageComfy();
    writeSettings({ 'nfgames.comfy-image': { comfyUrl: fake.url, workflowsDir: flows } });
  });
  after(async () => {
    if (fake) await fake.close();
    await new Promise((ok) => { host.server.closeAllConnections(); host.server.close(ok); });
    copy.done();
    rmSync(top, { recursive: true, force: true });
  });

  it('falls back to comfy-model workflowsDir when its own workflowsDir is empty', async () => {
    writeSettings({ 'nfgames.comfy-model': { comfyUrl: fake.url, workflowsDir: flows }, 'nfgames.comfy-image': { comfyUrl: '', workflowsDir: '' } });
    const r = await call('status');
    assert.equal(r.status, 200);
    assert.equal(r.body.result.ready, true);
    assert.equal(r.body.result.capabilities.maxRefs, 5);
    assert.equal(r.body.result.capabilities.snapback, true);
  });

  it('install downloads comfy-ui-ai-video-3d-workflows and verifies image workflows', async () => {
    const files = (dir, under = '') => readdirSync(join(dir, under), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(dir, `${under}${e.name}/`) : [[`${under}${e.name}`, readFileSync(join(dir, under, e.name), 'utf8')]]));
    const asked = [];
    writeSettings({ 'nfgames.comfy-image': { comfyUrl: fake.url, workflowsDir: '' } });
    github = async (url) => { asked.push(url); return new Response(repoArchive(Object.fromEntries(files(flows)), { top: 'comfy-ui-ai-video-3d-workflows-main' })); };
    const r = await call('install');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(asked, ['https://codeload.github.com/directed-games/comfy-ui-ai-video-3d-workflows/tar.gz/refs/heads/main']);
    assert.equal(r.body.result.ready, true);
  });

  it('generate: t2i without references saves count PNGs and prompt.txt', async () => {
    const r = await call('generate', { prompt: 'weathered brass lantern', count: 2, folder: 'lantern-c1', width: 768, height: 768 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.result.images, ['.nfgames/images/lantern-c1/image-1.png', '.nfgames/images/lantern-c1/image-2.png']);
    assert.equal(fake.calls.uploads.length, 0);
    assert.equal(fake.calls.prompts.length, 2);
    assert.equal(fake.calls.prompts[0][16].inputs.value, 768);
    assert.equal(fake.calls.prompts[0][11].inputs.noise_seed + 1, fake.calls.prompts[1][11].inputs.noise_seed);
    assert.equal(readFileSync(join(copy.root, '.nfgames', 'images', 'lantern-c1', 'prompt.txt'), 'utf8').trim(), 'weathered brass lantern');
    assert.ok(existsSync(join(copy.root, '.nfgames', 'images', 'lantern-c1', 'image-2.png')));
  });

  it('generate: revision with source anchors ref 1 and enables Snapback + matchSourceSize; views disable Snapback', async () => {
    const rev = await call('generate', {
      prompt: 'make handle thicker', count: 1, folder: 'lantern-rev1',
      source: '.nfgames/drafts/lantern/concept.png',
      marked: '.nfgames/drafts/lantern/marked.png',
      references: ['.nfgames/drafts/lantern/marked.png', '.nfgames/drafts/lantern/concept.png'],
      snapback: true,
    });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    assert.equal(fake.calls.uploads.length, 2);
    assert.match(fake.calls.uploads[0].name, /concept\.png$/);   // source anchored as ref 1 for Snapback
    const gRev = fake.calls.prompts[0];
    assert.equal(gRev[62].inputs.value, true);   // in_use_snapback
    assert.equal(gRev[63].inputs.value, true);   // in_match_source_size
    assert.equal(gRev[57], undefined);           // slot 3 pruned

    const view = await call('generate', {
      prompt: 'left orthographic view', count: 1, folder: 'lantern-left1',
      references: ['.nfgames/drafts/lantern/concept.png'],
      snapback: false,
    });
    assert.equal(view.status, 200, JSON.stringify(view.body));
    const gView = fake.calls.prompts[1];
    assert.equal(gView[62].inputs.value, false); // Snapback off for new view
    assert.equal(gView[63].inputs.value, false); // matchSourceSize off for new view
  });

  it('generate: queue guard refuses when ComfyUI queue > 0 unless wait: true', async () => {
    fake.set({ queue: 1 });
    const blocked = await call('generate', { prompt: 'test', count: 1, folder: 'queued-1' });
    assert.notEqual(blocked.status, 200);
    assert.match(blocked.body.error, /1 other prompt/);
    assert.equal(fake.calls.prompts.length, 0);
    const allowed = await call('generate', { prompt: 'test', count: 1, folder: 'queued-1', wait: true });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  });
});
