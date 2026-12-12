// What the 3D model service is made of, without the editor: delegates ComfyUI HTTP & pipeline parsing to src/comfy.mjs,
// plus Blender / AutoRemesher discovery and asset3d input wiring.
import { existsSync, readdirSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import {
  PIPELINE_VERSION,
  DEFAULT_SETUP_URL,
  readPipeline,
  comfy,
  missingNodes,
  missingModels,
  outcomeOf as sharedOutcomeOf,
  titledNodes,
} from '../../src/comfy.mjs';

export { PIPELINE_VERSION, readPipeline, comfy, missingNodes, missingModels };
export const BLENDER_DOWNLOAD = 'https://www.blender.org/download/';
export const AUTOREMESHER_DOWNLOAD = 'https://github.com/huxingyi/autoremesher/releases';
/** Triangles of the generated mesh when it is cleaned up into quads afterwards: it is then only what the quads and their maps are made from. */
export const SOURCE_FACES = 200000;

/** Where Blender is: the setting when it names a file; else on the PATH; else where it is usually installed. Or null. */
export function findBlender(setting, { env = process.env, platform = process.platform, exists = existsSync, list = (d) => readdirSync(d) } = {}) {
  if (typeof setting === 'string' && setting.trim()) return exists(setting.trim()) ? setting.trim() : null;
  const path = platform === 'win32' ? win32 : posix, names = platform === 'win32' ? ['blender.exe'] : ['blender', 'Blender'];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) for (const n of names) if (dir && exists(path.join(dir, n))) return path.join(dir, n);
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)) {
      const home = win32.join(base, 'Blender Foundation'); let versions = [];
      try { versions = list(home).filter((n) => /^Blender/i.test(n)); } catch { /* not installed there */ }
      versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));   // the newest first
      for (const v of versions) if (exists(win32.join(home, v, 'blender.exe'))) return win32.join(home, v, 'blender.exe');
    }
  } else if (platform === 'darwin' && exists('/Applications/Blender.app/Contents/MacOS/Blender')) return '/Applications/Blender.app/Contents/MacOS/Blender';
  return null;
}

/** Where AutoRemesher is: the setting when it names a file; else on the PATH. Or null. */
export function findAutoRemesher(setting, { env = process.env, platform = process.platform, exists = existsSync } = {}) {
  if (typeof setting === 'string' && setting.trim()) return exists(setting.trim()) ? setting.trim() : null;
  const path = platform === 'win32' ? win32 : posix, names = platform === 'win32' ? ['autoremesher.exe'] : ['autoremesher', 'AutoRemesher'];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) for (const n of names) if (dir && exists(path.join(dir, n))) return path.join(dir, n);
  return null;
}

/** What the model step needs, one by one: [{ id, ok, text, help }], ok true, false, or null (could not be checked). */
export function checksOf({ pipeline, pipelineError, url, info, comfyError, a3d, blender, blenderSetting, ultrashape = true, cleanup = false, remesher = null, remesherSetting = '' }) {
  const setup = pipeline?.setup || DEFAULT_SETUP_URL;
  const checks = [];
  checks.push(pipeline ? { id: 'workflows', ok: true, text: `Workflows folder: ${pipeline.dir}`, help: '' }
    : { id: 'workflows', ok: false, text: pipelineError, get: 'workflows', help: 'One click: it is downloaded from GitHub (under 1 MB) and set up. Or name your own checkout in Settings.' });
  checks.push(info ? { id: 'comfy', ok: true, text: `ComfyUI answers at ${url}`, help: '' }
    : { id: 'comfy', ok: false, text: comfyError, help: 'Start ComfyUI, or set its address in Settings.' });
  if (!pipeline || !info) {
    for (const [id, what] of [['nodes', 'The workflow\'s nodes'], ['models', 'The model files']]) checks.push({ id, ok: null, text: `${what}: not checked (${!info ? 'ComfyUI does not answer' : 'no workflows folder'})`, help: '' });
  } else {
    const nodes = missingNodes(pipeline.multiview, info);
    checks.push(nodes.length ? { id: 'nodes', ok: false, text: `ComfyUI is missing node types the workflow uses: ${nodes.join(', ')}`, help: 'Install the node pack from the workflows folder (custom_nodes/) and update ComfyUI, then restart it.' }
      : { id: 'nodes', ok: true, text: 'ComfyUI has every node the workflow uses', help: '' });
    const files = nodes.length ? [] : missingModels(pipeline.multiview, info), bad = files.map((f) => f.value);
    let unknown = false;
    if (ultrashape) {
      const u = a3d?.ultrashape;
      if (!u) unknown = true;
      else { if (!u.code) bad.push('UltraShape\'s code'); if (u.packages?.length) bad.push(`Python packages: ${u.packages.join(', ')}`); if (!u.checkpoints?.length) bad.push('UltraShape\'s checkpoint'); }
    }
    checks.push(bad.length ? { id: 'models', ok: false, text: `Missing in ComfyUI: ${bad.join('; ')}`, help: 'The setup guide says where each file comes from and where it goes.' }
      : nodes.length ? { id: 'models', ok: null, text: 'The model files: not checked (nodes are missing)', help: '' }
        : unknown ? { id: 'models', ok: null, text: 'The model files are there. UltraShape: not checked (update the node pack from the workflows folder and restart ComfyUI)', help: '' }
          : { id: 'models', ok: true, text: ultrashape ? 'The model files and UltraShape are there' : 'The model files are there', help: '' });
  }
  checks.push(blender ? { id: 'blender', ok: true, text: `Blender: ${blender}`, help: '' }
    : { id: 'blender', ok: false, text: blenderSetting ? `Blender is not at ${blenderSetting}` : 'Blender was not found', help: `Install Blender (${BLENDER_DOWNLOAD}), or set where it is in Settings.` });
  if (cleanup) checks.push(pipeline && !pipeline.cleanup ? { id: 'cleanup', ok: false, text: 'The workflows folder has no clean-up script: it is older than this editor', get: 'workflows', help: 'One click: the newest is downloaded from GitHub. Or update your own checkout.' }
    : remesher ? { id: 'cleanup', ok: true, text: `AutoRemesher: ${remesher}`, help: '' }
      : { id: 'cleanup', ok: false, text: remesherSetting ? `AutoRemesher is not at ${remesherSetting}` : 'AutoRemesher was not found', get: 'autoremesher', help: `One click: it is downloaded from its releases on GitHub (about 20 MB) and set up. Or name your own in Settings, or untick the clean-up.` });
  return { checks, setup };
}

/** The graph with a draft's inputs set, by node title. views: { front: 'nfgames/x/front.png', … }; poles: top and bottom are used. */
export function setInputs(graph, { views, poles, ultrashape, faces, prefix }) {
  const g = structuredClone(graph);
  const set = (title, input, value) => {
    const nodes = titledNodes(g, title);
    if (nodes.length !== 1 || !Object.hasOwn(nodes[0].inputs, input)) throw new Error(`The workflow has no "${title}" to set (${input}): the workflows folder and this editor do not match.`);
    nodes[0].inputs[input] = value;
  };
  for (const side of ['front', 'left', 'back', 'right']) set(`in_${side}_image`, 'image', views[side]);
  for (const pole of ['top', 'bottom']) set(`in_${pole}_image`, 'image', poles ? views[pole] : views.front);   // a loader needs a file even when unused
  set('in_use_top_bottom_views', 'value', !!poles); set('in_use_ultrashape', 'value', !!ultrashape); set('in_target_faces', 'target_face_count', faces);
  set('out_model', 'filename_prefix', prefix); set('out_preview_textured', 'filename_prefix', `${prefix}_preview_textured`); set('out_preview_clay', 'filename_prefix', `${prefix}_preview_clay`);
  return g;
}

/** What a finished 3D prompt's history entry holds: { ok, error, glb }. */
export function outcomeOf(entry) {
  const { ok, error, glb } = sharedOutcomeOf(entry);
  return { ok, error, glb };
}
