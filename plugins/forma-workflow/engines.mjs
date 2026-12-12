// Where the engines of the forma workflow are: a model-workflow folder (forma-directed, jolteon, bonedry, hullyeah) beside
// the workbench, plus a Python with numpy and Pillow. Nothing here starts an engine except the one Python probe, which is
// async and has a 10 s limit. What is missing comes back with how to set it up.
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { commandFiles } from '../../src/services.mjs';

const PROBE_MS = 10000;
const probed = new Map();                                            // python file + its size and mtime + args -> true (has numpy and Pillow) | false

/** The file a program name or path means on this PATH, or null. */
function resolveProgram(name, env, platform) {
  if (!name || typeof name !== 'string') return null;
  if (/[\\/]/.test(name) || isAbsolute(name)) return existsSync(name) ? name : null;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  for (const d of (env.PATH ?? env.Path ?? '').split(delimiter)) for (const f of commandFiles(name, platform)) if (d && existsSync(join(d, f))) return join(d, f);
  return null;
}

/** Whether `file` (with leading `args`) can `import numpy, PIL`: an async spawn, killed after 10 s; a pass is remembered per file, size and mtime; a failure never is (the user may have just installed numpy). */
function probePython(file, args = []) {
  let key;
  try { const s = statSync(file); key = `${file}|${s.size}|${s.mtimeMs}|${args.join(' ')}`; } catch { return Promise.resolve(false); }
  if (probed.has(key)) return Promise.resolve(probed.get(key));
  return new Promise((resolve) => {
    execFile(file, [...args, '-c', 'import numpy, PIL'], { shell: false, windowsHide: true, timeout: PROBE_MS, killSignal: 'SIGKILL' }, (err) => { if (!err) probed.set(key, true); resolve(!err); });
  });
}

const helpFor = (path, dir = true) => `Not found at ${path}. ${dir ? '' : 'No model-workflow folder was found: set the workflowDir setting, or put the Workbench beside the engines. '}Set up the engines: use "Set up with my agent" (FOR-AGENTS.md), or build it with cargo as FOR-AGENTS.md says.`;

/**
 * { dir, forma, formaRef, formaMcp, jolteon, jolteonMcp, jolteonGpu, bonedry, hullyeah, hullyeahMcp, python, pythonArgs, scripts, missing }:
 * each engine is a file path or null. The folder is `workflowDir`, else the parent of `editorRoot` when it holds forma-directed/.
 */
export async function findEngines({ workflowDir, editorRoot, python, platform = process.platform, env = process.env }) {
  const exe = (n) => (platform === 'win32' ? `${n}.exe` : n);
  let dir = typeof workflowDir === 'string' && workflowDir.trim() ? workflowDir.trim() : null;
  if (!dir && editorRoot && existsSync(join(dirname(editorRoot), 'forma-directed'))) dir = dirname(editorRoot);
  const base = dir ?? '<the model-workflow folder>';
  const rel = (...p) => join(base, ...p);
  const want = {                                                       // where each lives, found or not
    forma: rel('forma-directed', 'target', 'release', exe('forma')), formaRef: rel('forma-directed', 'target', 'release', exe('forma-ref')),
    formaMcp: rel('forma-directed', 'target', 'release', exe('forma-mcp')),
    jolteon: rel('jolteon', 'target', 'release', exe('jolteon')), jolteonMcp: rel('jolteon', 'target', 'release', exe('jolteon-mcp')),
    bonedry: rel('bonedry', 'target', 'release', exe('bonedry')),
    hullyeah: rel('hullyeah', 'target', 'release', exe('hullyeah')), hullyeahMcp: rel('hullyeah', 'target', 'release', exe('hullyeah-mcp')),
  };
  const gpu = rel('jolteon', 'target-gpu', 'release', exe('jolteon'));
  const has = (p) => dir !== null && existsSync(p);
  const out = { dir };
  for (const [k, p] of Object.entries(want)) out[k] = has(p) ? p : null;
  out.jolteonGpu = has(gpu);
  if (out.jolteonGpu) out.jolteon = gpu;
  const script = (n) => rel('forma-directed', 'workflow', n);
  out.scripts = { litReview: script('lit_review.py'), components: script('glb_components.py'), yaw: script('glb_yaw.py'), motion: script('gltf_motion.py') };

  // Python: the setting, then python, python3, py; the first that has numpy and Pillow wins.
  out.python = null; out.pythonArgs = []; let foundPython = false, settingFile = null;
  const names = [python, 'python', 'python3', 'py'].filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
  for (const name of [...new Set(names)]) {
    const file = resolveProgram(name, env, platform);
    if (name === python?.trim()) settingFile = file;
    if (!file) continue;
    foundPython = true;
    const args = name === 'py' ? ['-3'] : [];                          // the Windows launcher defaults to Python 2 or asks which
    if (await probePython(file, args)) { out.python = file; out.pythonArgs = args; break; }
  }

  out.missing = [];
  // path: where it was looked for; where: the same from the model-workflow folder, with / (what the page shows, path in its title)
  const where = (path) => (dir === null ? null : relative(dir, path).split(sep).join('/'));
  const say = (id, text, path, optional) => out.missing.push({ id, text, help: helpFor(path, dir !== null), path, where: where(path), ...(optional ? { optional: true } : {}) });
  if (!out.forma) say('forma', 'Forma is not built', want.forma);
  if (!out.formaRef) say('formaRef', 'forma-ref (the reference checker) is not built', want.formaRef);
  if (!out.jolteon) say('jolteon', 'Jolteon (the renderer) is not built', want.jolteon);
  // BoneDry and hullyeah rig and finish a model: a build runs without them
  if (!out.bonedry) say('bonedry', 'BoneDry (rigging and motion) is not built: needed for rig and finish, not for a build', want.bonedry, true);
  if (!out.hullyeah) say('hullyeah', 'hullyeah (the mesh finisher) is not built: needed for rig and finish, not for a build', want.hullyeah, true);
  const gone = Object.values(out.scripts).filter((p) => !has(p));
  if (gone.length) say('scripts', `The workflow scripts are missing: ${gone.map((p) => basename(p)).join(', ')}`, dirname(out.scripts.litReview));
  // the MCP programs are optional: cycles use the command-line programs; an agent just gets no server for one that is not built
  if (out.forma && !out.formaMcp) say('forma-mcp', 'forma-mcp (Forma for the agent) is not built', want.formaMcp, true);
  if (out.jolteon && !out.jolteonMcp) say('jolteon-mcp', 'jolteon-mcp (Jolteon for the agent) is not built', want.jolteonMcp, true);
  if (out.hullyeah && !out.hullyeahMcp) say('hullyeah-mcp', 'hullyeah-mcp (hullyeah for the agent) is not built', want.hullyeahMcp, true);
  if (!out.python) {
    if (foundPython) out.missing.push({ id: 'python', text: 'Python is missing numpy or Pillow', help: 'Python was found but cannot import numpy and PIL. Install them: pip install numpy pillow' });
    else out.missing.push({ id: 'python', text: 'Python is not installed', help: 'Python was not found on the PATH or at the python setting. Install Python 3, then: pip install numpy pillow' });
  }
  if (out.python && python?.trim() && !settingFile) out.missing.push({ id: 'python-setting', optional: true, text: `The python setting points to ${python.trim()}, which does not exist; using ${out.python} instead.`, help: 'Fix or clear the python setting.' });
  return out;
}

/** The MCP servers an agent gets, for the engines that were found. Each is there only when its program exists (Jolteon's is its own `jolteon-mcp`; BoneDry's is `bonedry mcp`). */
export function mcpServers(e) {
  const s = {};
  if (e.formaMcp) s.forma = { command: e.formaMcp, args: [] };
  if (e.jolteonMcp) s.jolteon = { command: e.jolteonMcp, args: [] };
  if (e.bonedry) s.bonedry = { command: e.bonedry, args: ['mcp'] };
  if (e.hullyeahMcp) s.hullyeah = { command: e.hullyeahMcp, args: [] };
  return s;
}
