// Shared ComfyUI HTTP client, pipeline.json reader (asset3d + image + video), and node/model readiness checks.
// Used by both nfgames.comfy-model (3D generation) and nfgames.comfy-image (Ideogram 4.6 Dev image generation).
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export const PIPELINE_VERSION = 1;
export const DEFAULT_WORKFLOWS_REPO = 'directed-games/comfy-ui-ai-video-3d-workflows';
export const DEFAULT_SETUP_URL = `https://github.com/${DEFAULT_WORKFLOWS_REPO}/blob/main/SETUP.md`;
export const DEFAULT_IMAGE_SETUP_URL = `https://github.com/${DEFAULT_WORKFLOWS_REPO}/blob/main/SETUP-RTX4090.md`;

const MODEL_FILE = /\.(safetensors|sft|pt|pth|ckpt|bin|gguf|onnx)$/i;
const DYNAMIC_IMAGE_LOADER = /^in_(?:.*_image|image_\d+)$/;

/** Nodes in a ComfyUI API graph whose `_meta.title` matches `title`. */
export const titledNodes = (graph, title) => Object.values(graph).filter((n) => n && n._meta?.title === title);

function parseApiGraph(root, rel, what) {
  if (typeof rel !== 'string' || !rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new Error(`pipeline.json: ${what} must be a path inside the folder.`);
  }
  const at = resolve(root, rel);
  if (!existsSync(at)) throw new Error(`The workflows folder is missing ${rel}.`);
  let g;
  try { g = JSON.parse(readFileSync(at, 'utf8')); } catch { throw new Error(`${rel} cannot be read as JSON.`); }
  if (!g || typeof g !== 'object' || Array.isArray(g) || !Object.values(g).every((n) => n && typeof n.class_type === 'string' && n.inputs && typeof n.inputs === 'object')) {
    throw new Error(`${rel} is not a workflow in ComfyUI's API format.`);
  }
  return g;
}

/**
 * Reads `pipeline.json` from a checkout of comfy-ui-ai-video-3d-workflows (or an older compatible checkout).
 * Returns { dir, version, multiview, single, finish, cleanup, inspect, setup, image, video }.
 */
export function readPipeline(dir) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('The workflows folder (comfy-ui-ai-video-3d-workflows) is not here yet.');
  const root = resolve(dir.trim()), file = resolve(root, 'pipeline.json');
  if (!existsSync(root)) throw new Error(`The workflows folder is not there: ${root}`);
  if (!existsSync(file)) throw new Error(`${root} has no pipeline.json: it is not a checkout of comfy-ui-ai-video-3d-workflows (or an old one).`);
  let p; try { p = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`${file} cannot be read as JSON.`); }
  if (!p || p.pipeline !== 'asset3d') throw new Error(`${file} is not the asset3d pipeline.`);
  if (p.version !== PIPELINE_VERSION) throw new Error(`The workflows folder is version ${p.version}; this editor knows version ${PIPELINE_VERSION}. Update whichever is older.`);
  const inside = (rel, what) => {
    if (typeof rel !== 'string' || !rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error(`pipeline.json: ${what} must be a path inside the folder.`);
    const at = resolve(root, rel); if (!existsSync(at)) throw new Error(`The workflows folder is missing ${rel}.`);
    return at;
  };
  const finish = inside(p.finish, 'finish');
  const cleanup = p.cleanup == null ? null : inside(p.cleanup, 'cleanup');
  const inspect = p.inspect == null ? null : inside(p.inspect, 'inspect');
  const multiview = parseApiGraph(root, p.multiview, 'multiview');
  const single = p.single == null ? null : (existsSync(resolve(root, p.single)) ? parseApiGraph(root, p.single, 'single') : null);
  const safeHttps = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);

  let image = null;
  if (p.image && typeof p.image === 'object' && !Array.isArray(p.image)) {
    const t2i = p.image.t2i ? parseApiGraph(root, p.image.t2i, 'image.t2i') : null;
    const edit = p.image.edit ? parseApiGraph(root, p.image.edit, 'image.edit') : null;
    image = {
      default: typeof p.image.default === 'string' ? p.image.default : 'ideogram46',
      t2i,
      edit,
      maxRefs: Number.isInteger(p.image.max_refs) && p.image.max_refs > 0 ? p.image.max_refs : 5,
      supportsMagicPrompt: p.image.supports_magic_prompt !== false,
      supportsSnapback: p.image.supports_snapback !== false,
      setup: safeHttps(p.image.setup) || safeHttps(p.setup) || null,
    };
  }
  const video = p.video && typeof p.video === 'object' && !Array.isArray(p.video) ? p.video : null;
  return { dir: root, version: p.version, multiview, single, finish, cleanup, inspect, setup: safeHttps(p.setup), image, video };
}

/** ComfyUI at `url`, over HTTP. Every call has a time limit and fails with a sentence that names ComfyUI and the address. */
export function comfy(url) {
  const base = String(url ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(base)) throw new Error(`ComfyUI's address should look like http://127.0.0.1:8188 (it is "${url}").`);
  async function ask(path, { timeout = 5000, bytes = false, or404 = false, ignoreBody = false, ...options } = {}) {
    let r;
    try { r = await fetch(base + path, { ...options, signal: AbortSignal.timeout(timeout) }); }
    catch (e) { throw new Error(`ComfyUI does not answer at ${base} (${e.name === 'TimeoutError' ? 'no reply in time' : 'nothing is listening, or it refused'}).`); }
    if (or404 && r.status === 404) { await r.arrayBuffer().catch(() => {}); return null; }
    if (ignoreBody) { await r.arrayBuffer().catch(() => {}); if (!r.ok) throw new Error(`ComfyUI at ${base} answered ${r.status} for ${path.split('?')[0]}.`); return { ok: true }; }
    if (bytes) { if (!r.ok) throw new Error(`ComfyUI at ${base} answered ${r.status} for ${path.split('?')[0]}.`); return Buffer.from(await r.arrayBuffer()); }
    const text = await r.text(); let body;
    try { body = JSON.parse(text); } catch { throw new Error(`What answers at ${base} is not ComfyUI (${path.split('?')[0]} did not give JSON).`); }
    if (!r.ok) throw Object.assign(new Error(`ComfyUI at ${base} answered ${r.status} for ${path.split('?')[0]}.`), { status: r.status, body });
    return body;
  }
  return {
    base,
    objectInfo: () => ask('/object_info', { timeout: 45000 }),
    queueLength: async () => { const q = await ask('/queue'); return (q.queue_running || []).length + (q.queue_pending || []).length; },
    /** The node pack's own report (UltraShape's code, packages, checkpoints), or null from a pack too old to have it. */
    asset3dStatus: () => ask('/asset3d/status', { or404: true }),
    /** Puts an image in ComfyUI's input folder; answers the name a LoadImage node takes. */
    upload: async (name, subfolder, data, mime = 'image/png') => {
      const form = new FormData();
      form.set('image', new Blob([data], { type: mime }), name);
      form.set('subfolder', subfolder);
      form.set('type', 'input');
      form.set('overwrite', 'true');
      const r = await ask('/upload/image', { method: 'POST', body: form, timeout: 120000 });
      return [r.subfolder, r.name].filter(Boolean).join('/');
    },
    /** Queues a graph: the prompt's id. ComfyUI refusing it (a missing file, a wrong value) is an Error with its reasons. */
    prompt: async (graph) => {
      try { return (await ask('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: graph }), timeout: 60000 })).prompt_id; }
      catch (e) {
        if (!e.body) throw e;
        const why = Object.values(e.body.node_errors || {}).flatMap((n) => (n.errors || []).map((x) => `${n.class_type}: ${x.message}${x.details ? ` (${x.details})` : ''}`));
        throw new Error(`ComfyUI refused the workflow: ${[e.body.error?.message, ...why].filter(Boolean).join('; ').slice(0, 1500) || `status ${e.status}`}`);
      }
    },
    history: async (id) => (await ask(`/history/${encodeURIComponent(id)}`, { timeout: 15000 }))[id] || null,
    view: ({ filename, subfolder = '', type = 'output' }) => ask(`/view?${new URLSearchParams({ filename, subfolder, type })}`, { bytes: true, timeout: 120000 }),
    interrupt: () => ask('/interrupt', { method: 'POST', ignoreBody: true, timeout: 5000 }).catch(() => ({ ok: false })),
    freeMemory: (unloadModels = true) => ask('/free', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unload_models: unloadModels, free_memory: true }), ignoreBody: true, timeout: 10000 }).catch(() => ({ ok: false })),
  };
}

/** The node types the graph uses that this ComfyUI does not have. */
export const missingNodes = (graph, info) => [...new Set(Object.values(graph).map((n) => n.class_type))].filter((t) => !Object.hasOwn(info, t)).sort();

/** The model files the graph names that are not among their loader's options (supports v1 array & v3 COMBO): [{ node, input, value }]. */
export function missingModels(graph, info) {
  const out = [];
  for (const node of Object.values(graph)) {
    if (DYNAMIC_IMAGE_LOADER.test(node._meta?.title || '')) continue;
    const spec = info[node.class_type]?.input; if (!spec) continue;
    const all = { ...(spec.required || {}), ...(spec.optional || {}) };
    for (const [input, value] of Object.entries(node.inputs)) {
      if (typeof value !== 'string' || !MODEL_FILE.test(value) || !Array.isArray(all[input])) continue;
      const options = Array.isArray(all[input][0]) ? all[input][0] : Array.isArray(all[input][1]?.options) ? all[input][1].options : null;
      if (options && !options.includes(value)) out.push({ node: node.class_type, input, value });
    }
  }
  return out;
}

/** What a finished prompt's history entry holds: { ok, error, glb, images }. */
export function outcomeOf(entry) {
  const status = entry?.status || {};
  if (status.status_str !== 'success') {
    const errors = (status.messages || []).filter((m) => m[0] === 'execution_error').map((m) => `${m[1]?.node_type || 'a node'}: ${m[1]?.exception_message || 'failed'}`.trim());
    const stopped = (status.messages || []).some((m) => m[0] === 'execution_interrupted');
    return { ok: false, error: errors.join('; ').slice(0, 1500) || (stopped ? 'it was stopped in ComfyUI' : 'ComfyUI reported an error'), glb: null, images: [] };
  }
  const files = Object.values(entry.outputs || {}).flatMap((o) => Object.values(o)).filter(Array.isArray).flat();
  const glb = files.find((f) => f && typeof f.filename === 'string' && /\.glb$/i.test(f.filename) && f.type === 'output') || null;
  const images = files.filter((f) => f && typeof f.filename === 'string' && /\.(png|jpe?g|webp)$/i.test(f.filename) && f.type === 'output');
  return { ok: true, error: null, glb, images };
}
