// Pure graph builders and readiness checks for Ideogram 4.6 Dev workflows in comfy-ui-ai-video-3d-workflows.
import { DEFAULT_IMAGE_SETUP_URL, titledNodes, missingNodes, missingModels } from '../../src/comfy.mjs';

export const MAX_REFS = 5;

/** Clamps a pixel dimension to [256, 2048] and rounds to the nearest multiple of 32. */
export function align32(value, fallback = 1024) {
  const n = Number(value);
  const clamped = Number.isFinite(n) && n > 0 ? Math.max(256, Math.min(2048, n)) : fallback;
  return Math.max(256, Math.round(clamped / 32) * 32);
}

/** Clamps sampling steps to [1, 50]. */
export function clampSteps(value, fallback = 12) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(50, n) : fallback;
}

const setTitle = (graph, title, fn) => {
  const nodes = titledNodes(graph, title);
  if (!nodes.length) throw new Error(`The Ideogram workflow is missing node "${title}".`);
  for (const n of nodes) fn(n);
};

const nextNodeId = (graph) => {
  let max = 100;
  for (const k of Object.keys(graph)) {
    const n = Number(k);
    if (Number.isInteger(n) && n >= max) max = n + 1;
  }
  while (Object.hasOwn(graph, String(max))) max++;
  return String(max);
};

/** Patches image-ideogram46-t2i.json for a single text-to-image run. */
export function buildT2iGraph(template, { prompt, magicPrompt = true, width = 1024, height = 1024, steps = 12, seed = 42, prefix = 'nfgames/image' }) {
  const g = structuredClone(template);
  const w = align32(width, 1024), h = align32(height, 1024), s = clampSteps(steps, 12);
  setTitle(g, 'in_prompt', (n) => { n.inputs.value = String(prompt); });
  setTitle(g, 'in_use_magic_prompt', (n) => { n.inputs.value = Boolean(magicPrompt); });
  setTitle(g, 'in_width', (n) => { n.inputs.value = w; });
  setTitle(g, 'in_height', (n) => { n.inputs.value = h; });
  setTitle(g, 'in_steps', (n) => { n.inputs.steps = s; });
  setTitle(g, 'in_seed', (n) => { n.inputs.noise_seed = seed; });
  for (const n of Object.values(g)) {
    if (n?.class_type === 'Ideogram46MagicPrompt' && n.inputs && Object.hasOwn(n.inputs, 'seed')) n.inputs.seed = seed;
  }
  setTitle(g, 'out_image', (n) => { n.inputs.filename_prefix = prefix; });
  return g;
}

/**
 * Patches image-ideogram46-edit.json for 1..5 uploaded reference images.
 * Prunes unused in_image_k loaders, their ResizeImageMaskNode nodes, and autogrow entries cleanly.
 * Also handles the upstream node-59 ID collision defensively when slot 5 is unused or used.
 */
export function buildEditGraph(template, { prompt, references = [], magicPrompt = true, snapback = true, matchSourceSize = true, width = 1024, height = 1024, steps = 12, seed = 42, prefix = 'nfgames/image' }) {
  if (!Array.isArray(references) || !references.length) throw new Error('references: edit workflow requires at least one reference image');
  const refs = references.slice(0, MAX_REFS);
  const g = structuredClone(template);
  const w = align32(width, 1024), h = align32(height, 1024), s = clampSteps(steps, 12);

  setTitle(g, 'in_prompt', (n) => { n.inputs.value = String(prompt); });
  setTitle(g, 'in_use_magic_prompt', (n) => { n.inputs.value = Boolean(magicPrompt); });
  setTitle(g, 'in_use_snapback', (n) => { n.inputs.value = Boolean(snapback); });
  setTitle(g, 'in_match_source_size', (n) => { n.inputs.value = Boolean(matchSourceSize); });
  setTitle(g, 'in_width', (n) => { n.inputs.value = w; });
  setTitle(g, 'in_height', (n) => { n.inputs.value = h; });
  setTitle(g, 'in_steps', (n) => { n.inputs.steps = s; });
  setTitle(g, 'in_seed', (n) => { n.inputs.noise_seed = seed; });
  setTitle(g, 'out_image', (n) => { n.inputs.filename_prefix = prefix; });

  const refLatentEntry = Object.entries(g).find(([, n]) => n?.class_type === 'ReferenceMultiLatent');
  const magicEntry = Object.entries(g).find(([, n]) => n?.class_type === 'Ideogram46MagicPrompt');
  const refLatentId = refLatentEntry?.[0] || null, refLatent = refLatentEntry?.[1] || null;
  const magicNode = magicEntry?.[1] || null;
  if (magicNode && magicNode.inputs && Object.hasOwn(magicNode.inputs, 'seed')) magicNode.inputs.seed = seed;

  const findEntry = (pred) => Object.entries(g).find(([, n]) => pred(n)) || null;

  for (let k = 1; k <= MAX_REFS; k++) {
    const loaderEntry = findEntry((n) => n?.class_type === 'LoadImage' && n._meta?.title === `in_image_${k}`);
    let loaderId = loaderEntry?.[0] || null;
    const resizeEntry = findEntry((n) => n?.class_type === 'ResizeImageMaskNode' && n._meta?.title === `Resize ref ${k}`)
      || (loaderId ? findEntry((n) => n?.class_type === 'ResizeImageMaskNode' && Array.isArray(n.inputs?.input) && n.inputs.input[0] === loaderId) : null);
    const resizeId = resizeEntry?.[0] || null;
    const latentKey = `images.image${k - 1}`;
    const magicKey = `images.image${k}`;

    if (k <= refs.length) {
      if (!loaderId) {
        // Defensive recovery if slot k's LoadImage was dropped/collided in the upstream API JSON (e.g. node 59).
        loaderId = nextNodeId(g);
        g[loaderId] = { class_type: 'LoadImage', inputs: { image: refs[k - 1] }, _meta: { title: `in_image_${k}` } };
      } else {
        g[loaderId].inputs.image = refs[k - 1];
      }
      if (resizeId && g[resizeId]?.inputs) {
        g[resizeId].inputs.input = [loaderId, 0];
        if (refLatent?.inputs) refLatent.inputs[latentKey] = [resizeId, 0];
      } else if (refLatent?.inputs) {
        refLatent.inputs[latentKey] = [loaderId, 0];
      }
      if (magicNode?.inputs) magicNode.inputs[magicKey] = [loaderId, 0];
    } else {
      if (refLatent?.inputs) delete refLatent.inputs[latentKey];
      if (magicNode?.inputs) delete magicNode.inputs[magicKey];
      if (resizeId && resizeId !== refLatentId) delete g[resizeId];
      if (loaderId && loaderId !== refLatentId) delete g[loaderId];
    }
  }
  return g;
}

/** Readiness checks for Ideogram 4.6 Dev image generation on ComfyUI. */
export function imageChecksOf({ pipeline, pipelineError, url, info, comfyError }) {
  const checks = [];
  const hasImage = !!(pipeline?.image?.t2i && pipeline?.image?.edit);
  checks.push(pipeline && hasImage
    ? { id: 'workflows', ok: true, text: `Ideogram 4.6 workflows found in ${pipeline.dir}` }
    : {
      id: 'workflows', ok: false, get: 'workflows',
      text: pipelineError || 'The workflows folder does not have the Ideogram 4.6 image workflows yet.',
      help: 'Click Get it to download comfy-ui-ai-video-3d-workflows, or set workflowsDir in Settings.',
    });

  checks.push(info
    ? { id: 'comfy', ok: true, text: `ComfyUI answered at ${url}` }
    : { id: 'comfy', ok: false, text: comfyError || `ComfyUI does not answer at ${url}`, help: 'Start ComfyUI on this computer, or change ComfyUI\'s address in Settings.' });

  if (hasImage && info) {
    const missingN = [...new Set([...missingNodes(pipeline.image.t2i, info), ...missingNodes(pipeline.image.edit, info)])].sort();
    checks.push(missingN.length
      ? { id: 'nodes', ok: false, text: `ComfyUI is missing ${missingN.length} Ideogram node${missingN.length > 1 ? 's' : ''}: ${missingN.join(', ')}`, help: 'Update ComfyUI or install the required nodes per SETUP-RTX4090.md.' }
      : { id: 'nodes', ok: true, text: 'Ideogram 4.6 nodes are installed in ComfyUI' });

    const seenModel = new Set(), missingM = [];
    for (const m of [...missingModels(pipeline.image.t2i, info), ...missingModels(pipeline.image.edit, info)]) {
      const key = `${m.node}|${m.input}|${m.value}`;
      if (!seenModel.has(key)) { seenModel.add(key); missingM.push(m); }
    }
    checks.push(missingM.length
      ? { id: 'models', ok: false, text: `ComfyUI is missing ${missingM.length} Ideogram model file${missingM.length > 1 ? 's' : ''}: ${missingM.map((m) => m.value).join(', ')}`, help: 'Download the Ideogram 4.6 Dev checkpoints listed in SETUP-RTX4090.md.' }
      : { id: 'models', ok: true, text: 'Ideogram 4.6 model files are present in ComfyUI' });
  } else {
    checks.push({ id: 'nodes', ok: null, text: 'Ideogram 4.6 nodes (checked once ComfyUI and workflows are ready)' });
    checks.push({ id: 'models', ok: null, text: 'Ideogram 4.6 model files (checked once ComfyUI and workflows are ready)' });
  }
  return { checks, setup: pipeline?.image?.setup || pipeline?.setup || DEFAULT_IMAGE_SETUP_URL };
}
