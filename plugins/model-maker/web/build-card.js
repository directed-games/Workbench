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
  let gone = false;
  const slug = () => draft().slug;

  async function check() {
    if (checking) return; checking = true; redraw();
    try { needs = await api.services.call(SERVICE, 'status', {}); }
    catch (e) { needs = { ready: false, off: true, checks: [{ id: 'plugin', ok: false, text: `Build in Forma did not answer: ${e.message}`, help: 'See Plugins: "Build in Forma" must be on.' }] }; }
    checking = false;
    if (!gone) { redraw(); if (needs && !needs.ready && instructions === undefined) loadInstructions(); }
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

  /** Why Build is off, in plain words, or null when it can start. */
  function whyNot() {
    if (!needs) return 'Checking what this step needs…';
    if (needs.off) return 'Build in Forma is not on: see Plugins.';
    const missing = needs.checks.filter((c) => c.ok === false && !c.optional);
    if (missing.length) return `Not ready: ${missing.map((c) => c.text).join('; ')}. Set the engines up below.`;
    if (agents === null) return 'Looking for your agents…';
    if (!agents.length) return 'No agent is ready: open Agents to connect one and test it.';
    if (!f.kind) return 'Say what it is first.';
    if (!(Number(form.length) > 0)) return 'Give the longest side in metres first.';
    const n = Number(f.cycles); if (!Number.isInteger(n) || n < 1 || n > 60) return 'Cycles must be a whole number from 1 to 60.';
    if (builds.some((b) => OPEN.includes(b.state))) return 'This model is already being built: open its build.';
    return null;
  }

  // ---- drawing
  const key = (e, k) => { e.dataset.key = `fw:${k}`; return e; };
  const label = (text, forId) => h('label', { textContent: text, htmlFor: forId });
  const btn = (text, onclick, { cls = '', disabled = false, title = '' } = {}) => h('button', { type: 'button', className: `mm-btn ${cls}`, textContent: text, onclick, disabled, title });
  function needsBox() {
    const head = h('div', { className: 'mm-row' }, h('h3', { textContent: 'What this step needs' }), h('span', { className: 'grow' }), btn(checking ? 'Checking…' : 'Check again', () => check(), { disabled: checking }));
    if (!needs) return h('div', { className: 'mm-needs' }, head, h('p', { className: 'mm-wait', textContent: 'Checking…' }));
    const row = (c) => h('li', { className: `mm-need ${c.ok ? 'ok' : c.optional ? 'unknown' : 'bad'}` }, h('span', { className: 'mark', textContent: c.ok ? '✓' : c.optional ? '!' : '✕', title: c.ok ? 'There' : c.optional ? 'Missing, not needed for a build' : 'Missing' }),
      h('div', {}, h('div', { textContent: `${c.text}${c.ok ? '' : c.optional ? ' (not needed to build)' : ''}` }), !c.ok && c.help ? h('div', { className: 'mm-note', textContent: c.help }) : null));
    const rows = needs.checks.map(row), missing = needs.checks.some((c) => c.ok === false && !c.optional);
    if (!missing) return h('div', { className: 'mm-needs' }, head, h('details', {}, h('summary', { className: 'mm-need ok', textContent: '✓ Everything a build needs is there.' }), h('ul', {}, ...rows)));
    const copyBtn = instructions === null ? btn('Setup instructions are not installed yet.', null, { disabled: true }) : btn('Copy setup instructions', copy, { disabled: instructions === undefined, title: 'FOR-AGENTS.md, to paste to an agent in a terminal' });
    return h('div', { className: 'mm-needs' }, head,
      h('p', { className: 'mm-note', textContent: 'A build runs on this computer: Forma and forma-ref build and score the model, Jolteon renders it lit, and Python checks the pictures. None of it comes with the workbench.' }),
      h('ul', {}, ...rows),
      needs.off ? h('div', { className: 'mm-row' }, btn('Open Plugins', () => api.commands.execute('core/plugins'))) : h('div', { className: 'mm-row', style: 'margin-top:8px' },
        btn(setupRun ? 'Setting up…' : 'Set up with my agent', setUp, { cls: 'primary', disabled: !!setupRun, title: 'Your default agent follows FOR-AGENTS.md: it gets and builds the engines beside the workbench' }), copyBtn,
        btn('Open Settings', () => api.commands.execute('core/settings'), { title: 'Where the model-workflow folder and Python are set' })));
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
    return h('div', { className: 'mm-needs' }, head, ...body);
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
    return h('section', { className: 'mm-card' },
      h('div', { className: 'mm-row' }, h('h3', { className: 'mm-card-title', textContent: 'Build in Forma' }), h('span', { className: 'mm-tag', textContent: 'first choice' })),
      h('p', { className: 'mm-note', textContent: 'Your agent writes the model as a Forma script, at true size with its moving parts, and improves it cycle by cycle. The workbench builds, scores and renders every cycle against these references, and stops at checkpoints for you to look.' }),
      live || last ? h('div', { className: 'mm-made' }, h('p', { textContent: live ? `A build of this model is ${STATE[live.state]}: cycle ${live.cycles} of ${live.max}${typeof live.mean === 'number' ? `, mean ${live.mean.toFixed(3)}` : ''}.` : `The last build of this model is ${STATE[last.state] || last.state}, after ${last.cycles} cycle${last.cycles === 1 ? '' : 's'}.` }),
        btn('Open its build', () => openBuild(live || last), { cls: live ? 'primary' : '' })) : null,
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
        h('span', { className: 'mm-note mm-why', textContent: why || `Ready: ${f.cycles} cycles${f.checkpoints ? ', stopping at checkpoints' : ', without stopping'}.` }),
        h('span', { className: 'grow' }),
        btn(starting ? 'Starting…' : 'Build', build, { cls: 'primary mm-build', disabled: !!why || starting, title: why || 'Starts your agent on the build and opens its tab' })),
      error ? h('p', { className: 'mm-bad' }, error.text, ' ', error.open && live ? btn('Open its build', () => openBuild(live)) : null) : null);
  }
  const subs = [api.events.on(`${PLUGIN}/changed`, () => loadBuilds()), api.events.on('agents/changed', () => loadAgents()),
    api.events.on('agents/exit', (e) => { if (e && e.runId === setupRun) { setupRun = null; check(); } })];
  return { render, start: () => { check(); loadAgents(); loadBuilds(); measure(); }, dispose: () => { gone = true; for (const s of subs) s.dispose(); } };
}
