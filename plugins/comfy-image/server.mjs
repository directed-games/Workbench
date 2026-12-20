// Local Ideogram 4.6 Dev image generation via ComfyUI (from comfy-ui-ai-video-3d-workflows).
// Supports:
//   - status   -> { ready, checks, queue, setup, capabilities }
//   - install  -> downloads directed-games/comfy-ui-ai-video-3d-workflows and stores workflowsDir
//   - generate -> text-to-image (t2i) when no references, or multi-reference edit (up to 5 refs) with
//                 optional Magic Prompt and Snapback pixel preservation on pinned revisions.
import { randomInt } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { DEFAULT_WORKFLOWS_REPO, readPipeline, comfy, outcomeOf } from '../../src/comfy.mjs';
import { MAX_REFS, align32, clampSteps, buildT2iGraph, buildEditGraph, imageChecksOf } from './ideogram.mjs';

const POLL = 1000, LIMIT = 20 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export function activate(api) {
  const root = realpathSync(api.project.root);

  const resolvedUrl = () => {
    const own = String(api.settings.get('comfyUrl') || '').trim();
    if (own) return own;
    const shared = String(api.settings.getFrom?.('nfgames.comfy-model', 'comfyUrl') || '').trim();
    return shared || 'http://127.0.0.1:8188';
  };
  const resolvedWorkflowsDir = () => {
    const own = String(api.settings.get('workflowsDir') || '').trim();
    if (own) return own;
    return String(api.settings.getFrom?.('nfgames.comfy-model', 'workflowsDir') || '').trim();
  };

  /** Validates a project-relative image reference and returns { rel, abs, mime }. */
  function resolveReference(r) {
    if (typeof r !== 'string' || !r || r.startsWith('-') || isAbsolute(r) || !/\.(png|jpe?g|webp)$/i.test(r)) {
      throw new Error(`references: project-relative image files only (${r})`);
    }
    let real;
    try { real = realpathSync(resolve(root, r)); } catch { throw new Error(`references: no such file ${r}`); }
    const rel = relative(root, real);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`references: ${r} is outside the project`);
    const ext = extname(real).toLowerCase();
    return { rel: rel.split(sep).join('/'), abs: real, mime: MIME[ext] || 'image/png' };
  }

  /** Inspects workflowsDir and ComfyUI readiness without throwing. */
  async function look() {
    const url = resolvedUrl(), dir = resolvedWorkflowsDir();
    let pipeline = null, pipelineError = null, client = null, info = null, comfyError = null, queue = null;
    try { pipeline = readPipeline(dir); } catch (e) { pipelineError = e.message; }
    try {
      client = comfy(url);
      queue = await client.queueLength();
      info = await client.objectInfo();
      if (!info || typeof info !== 'object' || Array.isArray(info)) throw new Error(`What answers at ${client.base} is not ComfyUI.`);
    } catch (e) { info = null; queue = null; comfyError = e.message; }
    const { checks, setup } = imageChecksOf({ pipeline, pipelineError, url: client?.base || url, info, comfyError });
    return {
      pipeline, client, checks, setup, queue,
      ready: checks.every((c) => c.ok !== false),
      capabilities: {
        maxRefs: pipeline?.image?.maxRefs ?? MAX_REFS,
        snapback: pipeline?.image?.supportsSnapback !== false,
        magicPrompt: pipeline?.image?.supportsMagicPrompt !== false,
      },
    };
  }

  api.services.provide('image', 'status', async () => {
    const { ready, checks, queue, setup, capabilities } = await look();
    return { ready, checks, queue, setup, capabilities };
  });

  api.services.provide('image', 'install', async () => {
    const got = await api.downloads.github(DEFAULT_WORKFLOWS_REPO, {
      into: 'comfy-ui-ai-video-3d-workflows',
      check: (folder) => {
        try {
          const p = readPipeline(folder);
          if (!p.image?.t2i || !p.image?.edit) throw new Error('pipeline.json has no Ideogram 4.6 image workflows.');
        } catch (e) { throw new Error(`What was downloaded cannot be used: ${e.message}`); }
      },
    });
    api.settings.set('workflowsDir', got.dir);
    const { ready, checks, queue, setup, capabilities } = await look();
    return { ready, checks, queue, setup, capabilities };
  });

  api.services.provide('image', 'generate', async (input = {}) => {
    const { prompt, count = 1, references = [], folder: name, source = null, marked = null } = input;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt: describe the image');
    const n = Math.max(1, Math.min(8, Math.round(Number(count) || 1)));
    if (name !== undefined && (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(name))) {
      throw new Error('folder: a short name of letters, digits and dashes');
    }
    const folder = `.nfgames/images/${name ?? new Date().toISOString().replace(/[:.]/g, '-')}`;
    const existing = () => (api.files.exists(folder) ? api.files.list(folder).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort().map((f) => `${folder}/${f}`) : []);
    if (name !== undefined && existing().length) throw new Error(`folder: ${name} is already used`);
    const fail = (text) => { throw Object.assign(new Error(text), { folder }); };

    // Order references: when revising `source`, keep `source` as ref 1 so Ideogram46Snapback anchors to it.
    const rawRefs = Array.isArray(references) ? [...references] : [];
    if (source && !rawRefs.includes(source)) rawRefs.unshift(source);
    if (source && rawRefs[0] !== source) {
      const idx = rawRefs.indexOf(source);
      if (idx > 0) { rawRefs.splice(idx, 1); rawRefs.unshift(source); }
    }
    if (marked && !rawRefs.includes(marked)) rawRefs.splice(Math.min(1, rawRefs.length), 0, marked);
    const uniqueRefs = [...new Set(rawRefs.filter((r) => typeof r === 'string' && r.trim()))].slice(0, MAX_REFS);
    const resolvedRefs = uniqueRefs.map(resolveReference);

    const seen = await look();
    if (!seen.ready) fail(`Not ready: ${seen.checks.filter((c) => c.ok === false).map((c) => c.text).join('; ')}`);
    if (seen.queue > 0 && input.wait !== true) {
      fail(`ComfyUI is working on ${seen.queue} other prompt${seen.queue > 1 ? 's' : ''}: wait for it to finish or pass wait: true`);
    }

    const defaultSize = align32(api.settings.get('size'), 1024);
    const width = align32(input.width ?? defaultSize, defaultSize);
    const height = align32(input.height ?? defaultSize, defaultSize);
    const steps = clampSteps(input.steps ?? api.settings.get('steps'), 12);
    const magicPrompt = typeof input.magicPrompt === 'boolean' ? input.magicPrompt : api.settings.get('magicPrompt') !== false;
    const isRevision = Boolean(source);
    const defaultSnapback = api.settings.get('snapback') !== false;
    const snapback = typeof input.snapback === 'boolean' ? input.snapback : (isRevision ? defaultSnapback : false);
    const matchSourceSize = typeof input.matchSourceSize === 'boolean' ? input.matchSourceSize : isRevision;

    api.files.write(`${folder}/prompt.txt`, `${prompt.trim()}\n`);

    const { client, pipeline } = seen;
    const subfolder = `nfgames/img-${name || Date.now()}`;
    const uploadedRefs = [];
    const savedPaths = [];
    const baseSeed = Number.isInteger(input.seed) && input.seed >= 0 ? input.seed : randomInt(1, 2147483000);
    const started = Date.now();

    const jobSteps = [];
    if (resolvedRefs.length) {
      jobSteps.push({
        label: `Upload ${resolvedRefs.length} reference${resolvedRefs.length > 1 ? 's' : ''}`,
        run: async (log) => {
          for (let i = 0; i < resolvedRefs.length; i++) {
            const ref = resolvedRefs[i];
            const upName = `ref-${i + 1}-${basename(ref.abs)}`;
            const uploaded = await client.upload(upName, subfolder, readFileSync(ref.abs), ref.mime);
            uploadedRefs.push(uploaded);
            log(`ref ${i + 1}: ${ref.rel} -> ${uploaded}\n`);
          }
        },
      });
    }

    for (let i = 0; i < n; i++) {
      const idx = i + 1;
      const seed = baseSeed + i;
      jobSteps.push({
        label: `Generate image ${idx} of ${n} (Ideogram 4.6)`,
        run: async (log, { signal } = {}) => {
          const graph = uploadedRefs.length
            ? buildEditGraph(pipeline.image.edit, {
              prompt: prompt.trim(), references: uploadedRefs, magicPrompt, snapback, matchSourceSize,
              width, height, steps, seed, prefix: `${subfolder}/out-${idx}`,
            })
            : buildT2iGraph(pipeline.image.t2i, {
              prompt: prompt.trim(), magicPrompt, width, height, steps, seed, prefix: `${subfolder}/out-${idx}`,
            });
          const promptId = await client.prompt(graph);
          log(`queued ${promptId} (seed ${seed}, ${uploadedRefs.length ? `edit ${uploadedRefs.length} ref${uploadedRefs.length > 1 ? 's' : ''}${snapback ? ', snapback' : ''}` : `t2i ${width}x${height}`}${magicPrompt ? ', magic prompt' : ''})\n`);
          let imgOut = null;
          for (let said = Date.now(); ;) {
            if (signal?.aborted) {
              await client.interrupt();
              throw Object.assign(new Error('stopped by user'), { name: 'AbortError' });
            }
            const entry = await client.history(promptId);
            if (entry?.status?.status_str) {
              const o = outcomeOf(entry);
              if (!o.ok) throw new Error(o.error);
              if (!o.images.length) throw new Error('ComfyUI finished without saving an image');
              imgOut = o.images[0];
              break;
            }
            if (Date.now() - started > LIMIT) throw new Error(`still running after 20 minutes (prompt ${promptId}); it goes on in ComfyUI`);
            if (Date.now() - said >= 15000) { said = Date.now(); log(`${Math.round((Date.now() - started) / 1000)} s…\n`); }
            await sleep(POLL);
          }
          const bytes = await client.view(imgOut);
          const dest = `${folder}/image-${idx}.png`;
          api.files.write(dest, bytes);
          savedPaths.push(dest);
          log(`saved ${dest} (${Math.round(bytes.length / 1024)} KB)\n`);
        },
      });
    }

    const run = api.jobs.run(`Generate ${n} image${n > 1 ? 's' : ''} (Ideogram 4.6)`, jobSteps, { resource: 'gpu' });
    const job = await run.done;
    if (job.state !== 'done') {
      const m = /== .* stopped at "([^"]+)": ([^\n]*)/.exec(job.log.slice(-4000));
      fail(m ? `${m[1]}: ${m[2]}` : 'Image generation did not finish: see Jobs for its output');
    }
    const images = savedPaths.length ? savedPaths : existing();
    if (!images.length) fail('ComfyUI finished but saved no image: see Jobs for its output');
    return { images, folder, provider: 'nfgames.comfy-image/image', snapback: uploadedRefs.length ? snapback : false };
  });
}
