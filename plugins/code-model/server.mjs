// A 3D model built in code: a draft's approved views go to the user's agent as a build job in the inbox (api.agent), with
// instructions to rebuild the object as Three.js code with img2threejs (the user's own checkout), export it as a GLB and
// hand it to the editor (bin/build.mjs finish), which checks, saves and scores it. Nothing is built here.
//   status   {}                                  ->  { ready, checks: [{ id, ok, text, help }] }   the checkout, Python, an agent watching
//   build    { draft, length, replace = false }  ->  { job }
//   withdraw { job }                             ->  {}     a job no session has taken is removed
//   giveUp   { job, why = 'given up' }           ->  {}     a job a session has taken is marked failed: its next report is refused
//   install  {}                                  ->  { ready, checks }   img2threejs is downloaded from GitHub into the plugin's own folder, and named as the setting
// The rules that keep an agent's tokens from being spent by accident are here, for every caller: no job without a ready
// draft with its four sides, none while the draft has one that is not over, none over a model without `replace`, and
// none while something it needs is missing. A draft's name goes into the instructions as a plain label (needs.mjs, plainName).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPython, pythonVersion, readSkill, checksOf, modelsElsewhere, plainName } from './needs.mjs';

const SIDES = ['front', 'left', 'back', 'right'], OTHERS = ['three-quarter', 'top', 'bottom'], OPEN = ['queued', 'working', 'needs-input'];   // the views New model can make
const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), 'instructions.md');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function activate(api) {
  const f = api.files, versions = new Map();   // program -> { at, version }: asked again after a minute
  /** Everything the path needs, looked at now. Never throws: what is wrong is in the checks. */
  async function look() {
    const set = String(api.settings.get('skillDir') || '').trim(), skillDir = set ? resolve(set) : '', pythonSetting = String(api.settings.get('python') || '').trim();
    const skill = readSkill(skillDir), python = findPython(pythonSetting);
    let version = null;
    if (python) { const kept = versions.get(python); if (kept && Date.now() - kept.at < 60000) version = kept.version; else { version = await pythonVersion(python); versions.set(python, { at: Date.now(), version }); } }
    let agent = { connected: false }; try { agent = api.agent.status(); } catch { /* no inbox: nobody is watching */ }
    return { skillDir, python, ...checksOf({ skill, skillDir, python, pythonSetting, version, agent }) };
  }
  /** A draft that is ready, read from its file; throws the texts the ComfyUI path uses. */
  function draftOf(slug) {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,45}$/.test(slug) || !f.exists(`.nfgames/drafts/${slug}/draft.json`)) throw new Error('draft: no such draft');
    let draft = null; try { draft = JSON.parse(f.read(`.nfgames/drafts/${slug}/draft.json`)); } catch { /* below */ }
    if (!draft || draft.version !== 1 || draft.slug !== slug) throw new Error('draft: its file cannot be read');
    if (draft.status !== 'ready') throw new Error('draft: approve the views first');
    return draft;
  }

  api.services.provide('model', 'status', async () => { const { ready, checks } = await look(); return { ready, checks }; });

  api.services.provide('model', 'build', async (input = {}) => {
    const slug = input.draft, draft = draftOf(slug), dir = `.nfgames/drafts/${slug}`, length = input.length, replace = input.replace === true;
    const got = (v) => draft.views.approved && draft.views.list.includes(v) && !!draft.views.picks[v], missing = SIDES.filter((v) => !got(v));
    if (missing.length) throw new Error(`draft: a model needs the front, left, back and right views; missing ${missing.join(', ')}`);
    if (typeof length !== 'number' || !Number.isFinite(length) || !(length > 0) || length > 100000) throw new Error('length: the longest side in metres, more than 0');
    const elsewhere = modelsElsewhere(api.project.options?.models);
    if (elsewhere) throw new Error(elsewhere);
    const sent = draft.views.list.filter((v) => SIDES.includes(v) || (OTHERS.includes(v) && f.exists(`${dir}/views/${v}.png`)));   // the four sides, and any other view the editor knows that has its picture: a view's name goes into the instructions
    for (const v of ['concept', ...sent]) if (!f.exists(v === 'concept' ? `${dir}/concept.png` : `${dir}/views/${v}.png`)) throw new Error(`draft: its ${v} image is missing: approve the views again`);
    const model = `models/${slug}/${slug}.glb`;
    if (f.exists(model) && !replace) throw new Error(`${model} is already there: say replace to make it again`);
    const open = api.agent.jobs().find((j) => j.kind === 'build' && j.data && j.data.draft === slug && OPEN.includes(j.state));
    if (open) throw new Error(`this draft already has a build job (${open.id}): wait for it, or withdraw it`);
    const seen = await look();
    if (!seen.ready) throw new Error(`Not ready: ${seen.checks.filter((c) => c.ok !== true).map((c) => c.text).join('; ')}`);

    const files = { 'concept.png': f.read(`${dir}/concept.png`, null) }, views = {};
    for (const v of sent) { files[`views/${v}.png`] = f.read(`${dir}/views/${v}.png`, null); views[v] = sha(files[`views/${v}.png`]); }
    const template = readFileSync(TEMPLATE, 'utf8'), work = `.nfgames/builds/${slug}`, name = plainName(draft.name, slug);   // the only free text that reaches the session
    const instructions = ({ id, folder, cli }) => {
      const fill = { name, length: String(length), skill: seen.skillDir, python: seen.python, job: id, folder, cli, project: api.project.root, views: sent.filter((v) => v !== 'front').join(', '), work, slug };
      return template.replace(/\{\{([a-z]+)\}\}/g, (all, k) => (k in fill ? fill[k] : all));
    };
    const { id } = api.agent.send({ kind: 'build', title: `New model: ${name}`, name: slug, workflow: { id: 'code', label: 'Built in code', instructions },
      data: { draft: slug, name, length, replace, views, python: seen.python, skill: seen.skillDir }, files });
    return { job: id };
  });

  // one click instead of a checkout and a setting: the download takes the old one's place only when it is the skill
  api.services.provide('model', 'install', async () => {
    const got = await api.downloads.github('img2threejs/img2threejs', { into: 'img2threejs', check: (folder) => { const skill = readSkill(folder); if (!skill.ok) throw new Error(`What was downloaded is not img2threejs (${skill.why}). Nothing was changed.`); } });
    api.settings.set('skillDir', got.dir);
    const { ready, checks } = await look(); return { ready, checks };
  });

  api.services.provide('model', 'withdraw', async (input = {}) => api.agent.withdraw(input.job));
  api.services.provide('model', 'giveUp', async (input = {}) => { api.agent.stop(input.job, typeof input.why === 'string' && input.why.trim() ? input.why.trim() : 'given up'); return {}; });
}
