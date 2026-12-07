// What building a model in code needs, each thing looked at on its own: a checkout of img2threejs (its SKILL.md and its
// forge folder; nothing of it is installed or copied), Python 3.10 or later (found per system, so a session is told the
// program by its full path and never guesses between python3, python and py), and an agent watching the inbox.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

export const PYTHON = [3, 10];
const WHERE = 'in Settings, under "3D model built in code (img2threejs)"';

/** Where Python is: the setting when it names a file (and nothing else when it does not); else on the PATH, python3
 *  before python, and on Windows python.exe before the py.exe launcher. Or null. */
export function findPython(setting, { env = process.env, platform = process.platform, exists = existsSync } = {}) {
  if (typeof setting === 'string' && setting.trim()) return exists(setting.trim()) ? setting.trim() : null;
  const path = platform === 'win32' ? win32 : posix, names = platform === 'win32' ? ['python.exe', 'py.exe'] : ['python3', 'python'];
  const dirs = String(env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const n of names) for (const d of dirs) if (exists(path.join(d, n))) return path.join(d, n);
  return null;
}

/** `<program> --version`, started without a shell: what it printed (Python 2 says it on stderr). */
const askVersion = (program, args) => new Promise((ok, no) => { execFile(program, args, { timeout: 5000, windowsHide: true }, (err, out, errOut) => (err ? no(err) : ok(`${out}${errOut}`))); });
/** [major, minor] of a Python program, or null when it does not say (not there, not Python, the Windows Store's stand-in). */
export async function pythonVersion(program, { run = askVersion } = {}) {
  try { const m = /Python (\d+)\.(\d+)/.exec(String(await run(program, ['--version']))); return m ? [Number(m[1]), Number(m[2])] : null; } catch { return null; }
}

/** A folder as a checkout of img2threejs: { ok, version, why } with why 'unset', 'missing' (no SKILL.md that can be read),
 *  'another skill (<name>)' or 'no forge folder'. The name and version are those of SKILL.md's front matter. */
export function readSkill(dir, { exists = existsSync, read = (f) => readFileSync(f, 'utf8') } = {}) {
  const no = (why) => ({ ok: false, version: null, why });
  if (typeof dir !== 'string' || !dir.trim()) return no('unset');
  let text = null; try { if (exists(join(dir, 'SKILL.md'))) text = String(read(join(dir, 'SKILL.md'))); } catch { /* below */ }
  if (text === null) return no('missing');
  const front = (/^---\r?\n([\s\S]*?)\r?\n---/.exec(text) || [])[1] || '', field = (k) => ((new RegExp(`^${k}:\\s*(.+?)\\s*$`, 'm').exec(front) || [])[1] || null);
  if (field('name') !== 'img2threejs') return no(`another skill (${field('name') || 'no name'})`);
  if (!exists(join(dir, 'forge'))) return no('no forge folder');
  return { ok: true, version: field('version'), why: null };
}

/** The checks the page shows, one per thing: { ready, checks: [{ id, ok, text, help }] } (the shape the ComfyUI service answers). */
export function checksOf({ skill, skillDir, python, pythonSetting = '', version, agent }) {
  const checks = [], add = (id, ok, text, help = '') => checks.push({ id, ok, text, help });
  if (skill.ok) add('skill', true, `img2threejs${skill.version ? ` ${skill.version}` : ''}: ${skillDir}`);
  else checks.push({ id: 'skill', ok: false, get: 'skill', help: `One click: it is downloaded from GitHub (about 5 MB) and set up. Or name your own checkout ${WHERE}.`, text: skill.why === 'unset' ? 'The img2threejs folder is not set.' : skill.why === 'missing' ? `No img2threejs in ${skillDir}: it has no SKILL.md.`
    : skill.why === 'no forge folder' ? `${skillDir} is not a whole checkout of img2threejs: it has no forge folder.` : `${skillDir} holds ${skill.why}, not img2threejs.` });
  const need = `${PYTHON[0]}.${PYTHON[1]}`, helpPython = `Install Python ${need} or later, or name the program ${WHERE}.`;
  if (!python) add('python', false, pythonSetting ? `Python is not at ${pythonSetting}.` : 'Python was not found.', helpPython);
  else if (!version) add('python', false, `${python} did not say which version it is.`, helpPython);
  else if (version[0] < PYTHON[0] || (version[0] === PYTHON[0] && version[1] < PYTHON[1])) add('python', false, `Python ${version[0]}.${version[1]} is too old: ${need} or later is needed (${python}).`, helpPython);
  else add('python', true, `Python ${version[0]}.${version[1]}: ${python}`);
  if (agent && agent.connected) add('agent', true, `Agent: ${agent.agent} · watching`);
  else add('agent', false, 'No agent is watching.', 'In your agent\'s terminal, say "watch the review inbox".');
  return { ready: checks.every((c) => c.ok === true), checks };
}

/** A draft's name as a label for a session's instructions. The name is free text kept in the project's folder, and a
 *  project can come from anywhere, so nothing of it may read as a heading, a step, code or a placeholder: letters, digits,
 *  spaces and . , ' ( ) & + : - only, on one line, at most 80 characters. A name with none of those is the slug. */
export function plainName(name, slug) {
  const plain = typeof name === 'string' ? name.normalize('NFKC').replace(/[^\p{L}\p{N} .,'()&+:-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim() : '';
  return /[\p{L}\p{N}]/u.test(plain) ? plain : slug;
}

/** Why the model step cannot write this project's models, or null: it writes to models/, so a project that keeps them elsewhere is told. */
export function modelsElsewhere(kept) {
  if (kept === false) return 'models: this project keeps its models in no folder; the model step writes to models/';
  if (typeof kept !== 'string' || ['', '.', 'models'].includes(kept.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))) return null;
  return `models: this project keeps its models in ${kept}; the model step writes to models/`;
}
