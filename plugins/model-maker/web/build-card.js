// Step ③'s first card, Build in Forma: the form for a build, what it needs (the Forma workflow's status checks, with a way
// to set the engines up), the reference check (forma-ref measure, in plain words), and Build, which starts the agent and
// opens the build's tab. The Forma workflow plugin does the work; this card only asks it.
import { h, toast } from '/shell/ui.js';

const PLUGIN = 'nfgames.forma-workflow', SERVICE = `${PLUGIN}/forma`, ROUTES = `/api/p/${PLUGIN}`;
const KINDS = [['vehicle', 'A vehicle'], ['character', 'A character'], ['creature', 'A creature'], ['object', 'An object']];
const OPEN = ['working', 'needs-input'], STATE = { working: 'working', 'needs-input': 'waiting for you', done: 'done', failed: 'failed' };
/** What the draft's description suggests it is, or '' to ask. */
export function guessKind(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(car|truck|ship|boat|skiff|canoe|kayak|raft|yacht|dinghy|submarine|plane|aircraft|jet|helicopter|tank|vehicle|train|tram|bike|motorbike|cart|wagon|buggy|rover|spaceship|starship|fighter|shuttle|hover\w*)\b/.test(t)) return 'vehicle';
  if (/\b(person|man|woman|boy|girl|knight|soldier|character|hero|wizard|pilot|robot|android|humanoid)\b/.test(t)) return 'character';
  if (/\b(creature|animal|dragon|monster|beast|dog|cat|horse|bird|fish|insect|spider|wolf)\b/.test(t)) return 'creature';
  return '';
}
const json = async (path, options = {}) => {
  const r = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } }), j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `${r.status} ${r.statusText}`), { status: r.status });
  return j;
};
const attrs = (e, map) => { for (const [k, v] of Object.entries(map)) e.setAttribute(k, v); return e; };

/**
 * The card's state lives here across the step's redraws. `form` is the step's own form (its `length` is shared with the
 * ComfyUI card); `redraw()` draws the step again; `draft()` is the draft as the step has it now.
 */
export function createBuildCard({ api, form, draft, redraw }) {
  const f = { kind: guessKind(draft()?.description), moves: '', notes: '', cycles: 15, checkpoints: true, agent: '' };
  let needs = null, checking = false, agents = null, refs = null, measuring = false, builds = [], instructions = undefined, starting = false, error = null, setupRun = null;
  let gone = false, another = false;   // another: the form opened under a live build ("New build anyway")
  const slug = () => draft().slug;

  async function check() {
    if (checking) return; checking = true; redraw();
    try { needs = await api.services.call(SERVICE, 'status', {}); }
    catch (e) { needs = { ready: false, off: true, checks: [{ id: 'plugin', ok: false, text: `Build in Forma did not answer: ${e.message}`, help: 'See Plugins: "Build in Forma" must be on.' }] }; }
    checking = false;
    if (!gone) { redraw(); if (instructions === undefined) loadInstructions(); }
  }
  async function loadAgents() {
    try { agents = (await json('/api/agents')).agents.filter((a) => a.ready).sort((a, b) => b.isDefault - a.isDefault); } catch { agents = []; }
    if (!agents.some((a) => a.id === f.agent)) f.agent = agents[0]?.id ?? '';   // the default agent first
    if (!gone) redraw();
  }
  async function loadBuilds() { try { builds = (await json(`${ROUTES}/builds`)).filter((b) => b.draft === slug()); } catch { builds = []; } if (!gone) redraw(); }
  async function loadInstructions() {
    try { instructions = (await json(`${ROUTES}/setup/instructions`)).text ?? null; } catch { instructions = null; }   // null: not installed
    if (!gone) redraw();
  }
  /** forma-ref measure on the approved views: never blocks a build. */
  async function measure() {
    if (measuring) return; measuring = true; redraw();
    const length = Number(form.length);
    try { refs = await api.services.call(SERVICE, 'measure', { slug: slug(), ...(length > 0 ? { length } : {}) }); } catch (e) { refs = { error: e.message }; }
    measuring = false; if (!gone) redraw();
  }
  async function setUp() {
    try {
      const r = await json(`${ROUTES}/setup`, { method: 'POST', body: '{}' });
      setupRun = r.runId; toast('Your agent is setting up the engines: its words are in the Agent tab. This step checks again when it ends.');
      api.commands.execute('core/show-agent', { runId: r.runId }).catch(() => {});
    } catch (e) { toast(e.message, 'error'); }
    redraw();
  }
  async function copy() {
    if (typeof instructions !== 'string') return;
    try { await navigator.clipboard.writeText(instructions); toast('Setup instructions copied: paste them to your agent in a terminal.'); }
    catch { toast('The browser did not let the page copy. Open FOR-AGENTS.md in the workbench folder instead.', 'error'); }
  }
  const openBuild = (b) => api.documents.open({ title: `Build: ${b.name || draft().name}`, editor: `${PLUGIN}/build`, uri: b.id });
  async function build() {
    if (starting) return;
    starting = true; error = null; redraw();
    const length = Number(form.length), body = { slug: slug(), form: { kind: f.kind, length, moves: f.moves, notes: f.notes, cycles: Number(f.cycles), checkpoints: f.checkpoints, agent: f.agent || null } };
    try {
      const r = await json(`${ROUTES}/build`, { method: 'POST', body: JSON.stringify(body) });
      await loadBuilds(); openBuild({ id: r.id, name: draft().name });
    } catch (e) { error = { text: e.message, open: /already being built/.test(e.message) }; await loadBuilds(); }
    starting = false; if (!gone) redraw();
  }

  /** Why Build is off: every blocker, in plain words, joined by " · "; null when it can start. */
  function whyNot() {
    const no = [];
    if (!needs) no.push('checking what this step needs');
    else if (needs.off) no.push('Build in Forma is not on: see Plugins');
    else { const n = needs.checks.filter((c) => c.ok === false && !c.optional).length; if (n) no.push(`${n} ${n === 1 ? 'engine is' : 'engines are'} missing (see What this step needs)`); }
    if (agents === null) no.push('looking for your agents');
    else if (!agents.length) no.push('no agent is ready');
    if (!f.kind) no.push('say what it is');
    if (!(Number(form.length) > 0)) no.push('give the longest side in metres');
    const n = Number(f.cycles); if (!Number.isInteger(n) || n < 1 || n > 60) no.push('cycles must be a whole number from 1 to 60');
    if (builds.some((b) => OPEN.includes(b.state))) no.push('this model is already being built: open its build');
    return no.length ? `Not ready: ${no.join(' · ')}` : null;
  }

  // ---- drawing
  const key = (e, k) => { e.dataset.key = `fw:${k}`; return e; };
  const label = (text, forId) => h('label', { textContent: text, htmlFor: forId });
  const btn = (text, onclick, { cls = '', disabled = false, title = '' } = {}) => h('button', { type: 'button', className: `mm-btn ${cls}`, textContent: text, onclick, disabled, title });
  /** Why Set up with my agent cannot run, or null: it needs FOR-AGENTS.md and a ready agent (off while either is still being looked for). */
  const setupWhy = () => (instructions === undefined ? 'Looking for the setup instructions…' : agents === null ? 'Looking for your agents…' : instructions === null ? 'Setup instructions are not installed yet.' : !agents.length ? 'Connect an agent first: open Agents.' : null);
  function needsBox() {
    const head = h('div', { className: 'mm-row' }, h('h3', { textContent: 'What this step needs' }), h('span', { className: 'grow' }), btn(checking ? 'Checking…' : 'Check again', () => check(), { disabled: checking }));
    if (!needs) return h('div', { className: 'mm-needs' }, head, h('p', { className: 'mm-wait', textContent: 'Checking…' }));
    // a missing engine: its name, and where it was looked for from the model-workflow folder (the whole path in the title);
    // how to set them up is said once, below the list
    const row = (c) => h('li', { className: `mm-need ${c.ok ? 'ok' : c.optional ? 'unknown' : 'bad'}` }, h('span', { className: 'mark', textContent: c.ok ? '✓' : c.optional ? '!' : '✕', title: c.ok ? 'There' : c.optional ? 'Missing, not needed for a build' : 'Missing' }),
      h('div', {}, h('div', { textContent: `${c.text}${c.ok ? '' : c.optional ? ' (not needed to build)' : ''}` }),
        c.ok ? null : c.where ? h('div', { className: 'mm-where', textContent: c.where, title: c.path || '' }) : c.path ? null : c.help ? h('div', { className: 'mm-note', textContent: c.help }) : null));
    const rows = needs.checks.map(row), missing = needs.checks.some((c) => c.ok === false && !c.optional);
    if (!missing) return h('div', { className: 'mm-needs' }, head, h('details', {}, h('summary', { className: 'mm-need ok', textContent: '✓ Everything a build needs is there.' }), h('ul', {}, ...rows)));
    const why = setupWhy();
    const copyBtn = btn('Copy setup instructions', copy, { disabled: typeof instructions !== 'string', title: typeof instructions === 'string' ? 'FOR-AGENTS.md, to paste to an agent in a terminal' : 'Setup instructions are not installed yet.' });
    return h('div', { className: 'mm-needs' }, head,
      h('p', { className: 'mm-note', textContent: 'A build runs on this computer: Forma and forma-ref build and score the model, Jolteon renders it lit, and Python checks the pictures. None of it comes with the workbench.' }),
      h('ul', {}, ...rows),
      needs.off ? h('div', { className: 'mm-row' }, btn('Open Plugins', () => api.commands.execute('core/plugins'))) : h('div', {},
        h('p', { className: 'mm-note mm-searched' }, needs.dir ? 'Looked for them in ' : 'No model-workflow folder was found: ', needs.dir ? h('span', { className: 'mm-where', textContent: needs.dir }) : null,
          needs.dir ? ' (the model-workflow folder). Set up with my agent gets and builds them there, as FOR-AGENTS.md says; or set the folder in Settings.' : 'put the Workbench beside the engines, or set the folder in Settings (Build in Forma, workflowDir).'),
        h('div', { className: 'mm-row' },
          btn(setupRun ? 'Setting up…' : 'Set up with my agent', setUp, { cls: 'primary mm-setup', disabled: !!setupRun || !!why, title: why || 'Your default agent follows FOR-AGENTS.md: it gets and builds the engines beside the workbench' }),
          why && !setupRun ? h('span', { className: 'mm-note mm-setup-why' }, why.replace(' open Agents.', ' '), /open Agents/.test(why) ? btn('Open Agents', () => api.commands.execute('core/agents')) : null) : null,
          copyBtn, btn('Open Settings', () => api.commands.execute('core/settings'), { title: 'Where the model-workflow folder and Python are set' }))));
  }
  function refsBox() {
    const head = h('div', { className: 'mm-row' }, h('h3', { textContent: 'Check the references' }), h('span', { className: 'grow' }), btn(measuring ? 'Checking…' : 'Check again', () => measure(), { disabled: measuring, title: 'forma-ref measure on the approved views: seconds, no graphics card. It only warns.' }));
    let body;
    if (measuring || !refs) body = [h('p', { className: 'mm-wait', textContent: 'Measuring the views against each other…' })];
    else if (refs.error) body = [h('p', { className: 'mm-note', textContent: `Not checked: ${refs.error}` })];
    else {
      const pairs = Object.entries(refs.agreement || {}), said = refs.contradictions || [];
      body = [
        pairs.length ? h('p', { textContent: `Opposite views agree: ${pairs.map(([k, v]) => `${k.replace('/', ' and ')} ${Math.round(v * 100)}%`).join(', ')} (100% is the same outline, mirrored).` }) : h('p', { className: 'mm-note', textContent: 'No opposite views to compare.' }),
        said.length ? h('ul', { className: 'mm-views-check' }, ...said.map((t) => h('li', { className: 'mm-need bad' }, h('span', { className: 'mark', textContent: '✕' }), h('div', { textContent: t })))) : h('p', { className: 'mm-note', textContent: 'The views do not contradict each other.' }),
        said.length ? h('p', { className: 'mm-note', textContent: 'These go into the agent\'s brief: it decides which view is right for each before it models there.' }) : null];
    }
    // views on shading or a floor: said whether forma-ref ran or not
    const bg = !measuring && refs && typeof refs.background === 'string' && refs.background ? h('p', { className: 'mm-need bad mm-background', textContent: refs.background }) : null;
    return h('div', { className: 'mm-needs' }, head, ...body, bg);
  }
  function render() {
    const why = whyNot(), live = builds.find((b) => OPEN.includes(b.state)), last = builds[0];
    const kind = key(h('select', { id: 'fw-kind', onchange: (e) => { f.kind = e.target.value; redraw(); } }, h('option', { value: '', textContent: 'Pick one' }), ...KINDS.map(([v, t]) => h('option', { value: v, textContent: t }))), 'kind'); kind.value = f.kind;
    const length = key(h('input', { id: 'fw-length', type: 'number', min: 0, step: 'any', placeholder: '1.2', value: form.length, style: 'width:90px', oninput: (e) => { form.length = e.target.value; }, onchange: () => { redraw(); measure(); } }), 'length');
    const moves = key(h('textarea', { id: 'fw-moves', value: f.moves, placeholder: 'One line per thing, as "canopy hinges at the back"', oninput: (e) => { f.moves = e.target.value; } }), 'moves');
    const notes = key(h('textarea', { id: 'fw-notes', value: f.notes, placeholder: 'Anything else for the agent', oninput: (e) => { f.notes = e.target.value; } }), 'notes');
    const cycles = key(h('input', { id: 'fw-cycles', type: 'number', min: 1, max: 60, step: 1, value: f.cycles, oninput: (e) => { f.cycles = e.target.value; }, onchange: () => redraw() }), 'cycles');
    const stops = attrs(key(h('input', { id: 'fw-checkpoints', type: 'checkbox', checked: f.checkpoints, onchange: (e) => { f.checkpoints = e.target.checked; } }), 'checkpoints'), { role: 'switch' });
    const agent = key(h('select', { id: 'fw-agent', disabled: !agents || !agents.length, onchange: (e) => { f.agent = e.target.value; } },
      ...(agents || []).map((a) => h('option', { value: a.id, textContent: `${a.label || a.id}${a.isDefault ? ' (default)' : ''}${a.confined ? '' : " — can write outside the model's folder"}` }))), 'agent');
    if (agents === null) agent.append(h('option', { textContent: 'Looking for your agents…' }));
    else if (!agents.length) agent.append(h('option', { textContent: 'No agent is ready' }));
    else agent.value = f.agent;
    // with a build of this model open, the card is that build; the form is behind "New build anyway" (off while it is open)
    const formParts = [
      h('div', { className: 'mm-form' },
        h('div', {}, label('What it is', 'fw-kind'), kind),
        h('div', {}, label('Longest side (m)', 'fw-length'), length),
        h('div', {}, label('Cycles', 'fw-cycles'), cycles),
        h('div', {}, label('Agent', 'fw-agent'), agent)),
      label('What moves or opens', 'fw-moves'), moves,
      label('Notes', 'fw-notes'), notes,
      h('div', { className: 'mm-row', style: 'margin-top:8px' }, h('label', { className: 'mm-inline', htmlFor: 'fw-checkpoints' }, stops, ' Stop at checkpoints for a look (after blockout, after detail, and at the end)')),
      needsBox(),
      refsBox(),
      h('div', { className: 'mm-row', style: 'margin-top:12px' },
        h('span', { className: `mm-why ${why ? 'mm-note' : 'mm-ok'}`, textContent: why || `Ready: ${f.cycles} cycles${f.checkpoints ? ', stopping at checkpoints' : ', without stopping'}.` }),
        h('span', { className: 'grow' }),
        btn(starting ? 'Starting…' : 'Build', build, { cls: 'primary mm-build', disabled: !!why || starting, title: why || 'Starts your agent on the build and opens its tab' })),
      error ? h('p', { className: 'mm-bad' }, error.text, ' ', error.open && live ? btn('Open its build', () => openBuild(live)) : null) : null];
    let more = null;
    if (live) {
      more = h('details', { className: 'mm-another', open: another, ontoggle: (e) => { another = e.target.open; } }, h('summary', { textContent: 'New build anyway' }),
        h('p', { className: 'mm-note', textContent: 'Off while this build is open: a model has one build at a time. Stop it in its tab first, or let it finish.' }), ...formParts);
    }
    const doneSummary = !live && last && last.state === 'done';
    const doneModel = doneSummary ? (last.model || `models/${slug()}/${slug()}.glb`) : null;
    return h('section', { className: 'mm-card' },
      h('div', { className: 'mm-row' }, h('h3', { className: 'mm-card-title', textContent: 'Build in Forma' }), h('span', { className: 'mm-tag', textContent: 'first choice' })),
      h('p', { className: 'mm-note', textContent: 'Your agent writes the model as a Forma (Sculta) script, at true size with its moving parts, and improves it cycle by cycle. The workbench builds, scores and renders every cycle against these references, and stops at checkpoints for you to look.' }),
      live || last ? h('div', { className: `mm-made${live ? ' mm-live' : doneSummary ? ' mm-done' : ''}` },
        h('p', { textContent: live
          ? `A build of this model is ${STATE[live.state]}: cycle ${live.cycles} of ${live.max}${typeof live.mean === 'number' ? `, mean ${live.mean.toFixed(3)}` : ''}.`
          : `The last build of this model is ${STATE[last.state] || last.state}, after ${last.cycles} cycle${last.cycles === 1 ? '' : 's'}${typeof last.mean === 'number' ? ` (mean ${last.mean.toFixed(3)})` : ''}.` }),
        doneModel ? Object.assign(h('a', {
          className: 'mm-btn primary',
          textContent: 'Open in Models',
          href: `/viewer?model=${encodeURIComponent(doneModel)}`,
          onclick: (e) => { if (window.nfWorkbench?.openView) { e.preventDefault(); window.nfWorkbench.openView('viewer', { model: doneModel }); } },
        }), { target: '_blank', rel: 'noopener' }) : null,
        btn('Open its build', () => openBuild(live || last), { cls: live ? 'primary' : '' })) : null,
      ...(live ? [more] : formParts));
  }
  const subs = [api.events.on(`${PLUGIN}/changed`, () => loadBuilds()), api.events.on('agents/changed', () => loadAgents()),
    api.events.on('agents/exit', (e) => { if (e && e.runId === setupRun) { setupRun = null; check(); } })];
  return { render, start: () => { check(); loadAgents(); loadBuilds(); measure(); }, dispose: () => { gone = true; for (const s of subs) s.dispose(); } };
}
