// The workbench: the regions, the page half of the plugin API, plugins' page parts loaded on demand, the ⌘K palette,
// the Plugins and Settings screens, and the Jobs, Problems and Output panels. Plugin parts only reach the page through
// the api object they are given; everything they register is undone when they are turned off or reloaded.
import { createRegistry } from './core/registry.js';
import { matches, parseKeys, showKeys } from './core/keys.js';
import { createCommands, rank } from './core/commands.js';
import { createSelection } from './core/selection.js';
import { createDocuments } from './core/documents.js';
import { contributionsOf } from './core/contributions.js';
import { lentFor } from './core/lent.js';
import { createProblems } from './core/problems.js';
import { MIN, RAIL, ROOM, clampWidths, readLayout, writeLayout } from './core/layout.js';
import { h, toast, dialog, confirmDialog } from './ui.js';

const $ = (id) => document.getElementById(id);
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const json = async (url, options) => { const r = await fetch(url, options), j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`); return j; };
const post = (url, body = {}) => json(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// ---- state
let plugins = [], model = contributionsOf([]), activeTool = null, bottomTab = 'core/jobs', jobsRunning = false;
const commands = createCommands(), selection = createSelection(), documents = createDocuments();
const tools = createRegistry(), editors = createRegistry(), panels = createRegistry(), inspectors = createRegistry(), statusItems = createRegistry();
const problems = createProblems(), output = [], listeners = new Map(), loaded = new Map(), declared = [];
const mounted = new Map();   // document id → { el, cleanup }
const isPluginUsable = (id) => plugins.some((p) => p.id === id && ['ready', 'active'].includes(p.state));
const fmtDur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };

// ---- events from the host
// EventSource only delivers named events it subscribed to: each name is subscribed the first time someone asks for it;
// '*' hears every event the page is subscribed to (the workbench's own, and any a plugin asked for).
const stream = new EventSource('/api/events'), subscribed = new Set();
function subscribe(name) { if (name === '*' || subscribed.has(name)) return; subscribed.add(name); stream.addEventListener(name, (e) => dispatch(name, JSON.parse(e.data || '{}'))); }
function onEvent(name, fn) { subscribe(name); if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return { dispose: () => listeners.get(name)?.delete(fn) }; }
function dispatch(name, data) { for (const fn of listeners.get(name) || []) try { fn(data); } catch (e) { log(`listener for ${name}: ${e.message}`); } for (const fn of listeners.get('*') || []) try { fn(name, data); } catch { /* a listener's problem */ } }
for (const name of ['plugins/changed', 'plugins/failed', 'jobs/started', 'jobs/output', 'jobs/done', 'settings/changed', 'project/changed', 'models/changed', 'services/changed', 'services/confirm', 'services/started', 'services/done', 'agents/started', 'agents/output', 'agents/exit', 'agents/changed', 'nfgames.forma-workflow/changed', 'nfgames.model-maker/changed']) subscribe(name);
function log(text) { output.push(`${new Date().toLocaleTimeString()}  ${text}`); if (output.length > 500) output.shift(); if (bottomTab === 'core/output') renderBottom(); }

// ---- the page plugin API, one per plugin
function makeApi(p, rec) {
  const own = (d) => { rec.disposers.push(() => d.dispose()); return d; };
  const full = (id) => (id.includes('/') ? id : `${p.id}/${id}`);
  const reg = (registry) => ({ register: (id, factory) => own(registry.add(`${p.id}/${id}`, factory)) });
  return {
    id: p.id,
    tools: reg(tools), editors: reg(editors), panels: reg(panels), inspectors: reg(inspectors), statusItems: reg(statusItems),
    commands: { register: (id, fn) => own(commands.handle(full(id), fn)), execute: (id, ...a) => commands.execute(full(id), ...a) },
    documents: { open: (o) => documents.open({ ...o, editor: full(o.editor) }), close: documents.close, setDirty: documents.setDirty, setTitle: documents.setTitle },
    fetch: (path, options = {}) => json(`/api/p/${p.id}${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } }),
    events: { on: (name, fn) => own(onEvent(name, fn)) },
    ui: { toast, dialog, confirm: confirmDialog, palette: openPalette, openTool: (toolKey) => setTool(full(toolKey)) },
    selection: { get: selection.get, set: (type, items) => selection.set(type, items), on: (fn) => own(selection.on(fn)) },
    problems: { set: (list) => { problems.set(p.id, list); own({ dispose: () => problems.drop(p.id) }); } },
    settings: { get: () => json(`/api/plugins/${p.id}/settings`).then((s) => s.values), set: (key, value) => post(`/api/plugins/${p.id}/settings`, { key, value }) },
    three: () => import('three'),
    services: { call: (key, action, input) => callService(key, action, input) },
  };
}

// ---- loading plugins' page parts (and server parts) on demand
async function ensure(id) {
  if (loaded.has(id)) return loaded.get(id);
  const run = (async () => {
    const p = plugins.find((x) => x.id === id);
    if (!p) throw new Error(`no plugin ${id}`);
    await post(`/api/plugins/${id}/activate`);
    const rec = { disposers: [], mod: null };
    if (p.web) { rec.mod = await import(`/p/${id}/${p.web}?v=${Date.now()}`); if (typeof rec.mod.activate === 'function') await rec.mod.activate(makeApi(p, rec)); }
    return rec;
  })();
  loaded.set(id, run);
  try { return await run; } catch (e) { loaded.delete(id); log(`${id}: ${e.message}`); toast(`${id} could not start: ${e.message}`, 'error'); throw e; }
}
async function unload(id) {
  const run = loaded.get(id); if (!run) return; loaded.delete(id);
  const rec = await run.catch(() => null); if (!rec) return;
  try { await rec.mod?.deactivate?.(); } catch (e) { log(`${id} deactivate: ${e.message}`); }
  for (const d of rec.disposers.splice(0).reverse()) try { d(); } catch (e) { log(`${id} clean-up: ${e.message}`); }
}

// ---- the manifests: tools, commands, panels the workbench shows before any plugin code runs
// one refresh at a time, in order: a button's refresh and the host's live event must not race (a stale list would try
// to start a plugin that was just turned off)
let refreshing = Promise.resolve();
function refreshPlugins() { refreshing = refreshing.then(doRefresh, doRefresh); return refreshing; }
async function doRefresh() {
  plugins = (await json('/api/plugins')).plugins;
  for (const id of [...loaded.keys()]) if (!['ready', 'active'].includes(plugins.find((p) => p.id === id)?.state)) await unload(id);
  model = contributionsOf(plugins);
  for (const d of declared.splice(0)) d.dispose();
  for (const c of model.commands) declared.push(commands.declare(c.key, { title: c.title, keys: c.keys, plugin: c.plugin, category: c.category, load: () => ensure(c.plugin) }));
  for (const s of model.statusItems) ensure(s.plugin).catch(() => {});
  render();
}

// ---- core commands
const core = (id, title, fn, keys = null) => { commands.declare(id, { title, keys, category: 'Workbench' }); commands.handle(id, fn); };
core('core/palette', 'Search commands', () => openPalette(), 'Mod+K');
core('core/toggle-side', 'Toggle the side panel', () => togglePanel('side'), 'Mod+B');
core('core/toggle-inspector', 'Toggle the inspector', () => togglePanel('inspector'), 'Mod+I');
core('core/toggle-bottom', 'Toggle the bottom panel', () => togglePanel('bottom'), 'Mod+J');
core('core/toggle-grid', 'Toggle the grids (map and models)', () => window.nfGrid.toggle(), 'Mod+G');
core('core/plugins', 'Plugins: manage', () => documents.open({ title: 'Plugins', editor: 'core/plugins', uri: 'plugins' }));
core('core/settings', 'Settings', () => documents.open({ title: 'Settings', editor: 'core/settings', uri: 'settings' }));
core('core/services', 'Services', () => documents.open({ title: 'Services', editor: 'core/services', uri: 'services' }));
core('core/agents', 'Agents', () => documents.open({ title: 'Agents', editor: 'core/agents', uri: 'agents' }));
// the Agent tab of the bottom panel, on one run's output when its id is given ({ runId }) and the page knows it
core('core/show-agent', 'Show the Agent tab', (args) => { if (args && typeof args.runId === 'string' && runOf(args.runId)) agentSel = args.runId; bottomTab = 'core/agent'; togglePanel('bottom', false); renderBottom(); });
core('core/close-document','Close the document', () => { const d = documents.active(); if (d) documents.close(d.id); }, 'Alt+W');
core('core/open-project', 'Open project…', () => document.getElementById('nfOpen')?.click());
core('core/home', 'Home', () => documents.open({ title: 'Home', editor: 'core/home', uri: 'home' }));

// ---- the views in the top bar: Home, and today's map editor and model viewer, each a tab of the workbench
const VIEWS = { home: 'core/home', map: 'nfgames.classic/open-map', viewer: 'nfgames.classic/open-viewer' };
const viewOf = (d) => (!d ? null : d.uri === '/map' ? 'map' : d.uri === '/viewer' ? 'viewer' : d.editor === 'core/home' ? 'home' : null);
function showView(view) { if (VIEWS[view]) commands.execute(VIEWS[view]).catch((e) => toast(e.message, 'error')); }
function renderViews() {
  const shown = viewOf(documents.active()), dirty = new Set(documents.list().filter((d) => d.dirty).map(viewOf));
  for (const b of document.querySelectorAll('#nfnav .view')) { const on = b.dataset.view === shown; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.classList.toggle('dirty', dirty.has(b.dataset.view)); }
}
document.addEventListener('nf:view', (e) => showView(e.detail));
/** The frame of a view's page (the map editor's, the model viewer's), once its tab is there. */
const frameOf = (view) => { const d = documents.list().find((x) => x.uri === `/${view}`), m = d && mounted.get(d.id); return (m && m.el.querySelector('iframe')) || null; };
/** Shows a view's tab and, with a query, takes its page there ('viewer', { model } or 'map', { place }) without reloading an already-ready frame. */
async function openView(view, query = null) {
  if (!VIEWS[view]) return;
  await commands.execute(VIEWS[view]);
  if (!query) return;
  const target = `/${view}?${new URLSearchParams(query)}`;
  for (let i = 0; i < 40; i++) {   // the tab's frame is made once its plugin has loaded
    const f = frameOf(view);
    if (f) {
      try {
        const w = f.contentWindow;
        if (view === 'viewer' && query.model && w && w.__viewer && w.__viewer.ready) {
          w.postMessage({ type: 'nf:selectModel', model: query.model }, location.origin);
          return;
        }
        if (view === 'map' && query.place && w && w.__map && w.__map.ready) {
          w.postMessage({ type: 'nf:placeModel', model: query.place }, location.origin);
          return;
        }
      } catch { /* still loading */ }
      let at = null; try { at = f.contentWindow.location.pathname + f.contentWindow.location.search; } catch { /* still loading */ }
      if (at !== target) f.src = target;
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
// what the pages in frames ask of the workbench (same origin: they call window.top.nfWorkbench)
window.nfWorkbench = {
  /** A page's problems for the Problems tab: [{ kind, text, error? }]; goTo(index) shows one. An empty list clears. */
  setProblems: (source, list, goTo) => problems.set(String(source), list, goTo),
  openView: (view, query) => openView(view, query).catch((e) => toast(e.message, 'error')),
  /** Runs a workbench command for a page ('nfgames.model-maker/new-model', { slug }). */
  run: (id, ...args) => commands.execute(String(id), ...args).catch((e) => toast(e.message, 'error')),
  /** Hears a workbench event for a page ('plugins/changed'); returns { dispose }. */
  on: (name, fn) => onEvent(String(name), fn),
};

// ---- which panels show: the side panel (tools), the inspector and the bottom panel (Jobs, Problems, Output), each
// hidden or shown from the bar's buttons, its key or the palette, and remembered in this browser
const PANELS = [
  { key: 'side', title: 'Tools panel', cmd: 'core/toggle-side', icon: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M5.5 2.5v11"/>' },
  { key: 'bottom', title: 'Jobs, Problems and Output', cmd: 'core/toggle-bottom', icon: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M1.5 9.5h13"/>' },
  { key: 'inspector', title: 'Inspector', cmd: 'core/toggle-inspector', icon: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M10.5 2.5v11"/>' },
];
const LAYOUT_KEY = 'nfgames.workbench.hidden';   // the name is from when only the hidden panels were kept
let layout = readLayout(null);
try { layout = readLayout(localStorage.getItem(LAYOUT_KEY)); } catch { /* none kept */ }
const keepLayout = () => { try { localStorage.setItem(LAYOUT_KEY, writeLayout(layout)); } catch { /* not kept: fine */ } };
const FULL_BLEED_EDITORS = new Set([
  'core/home', 'core/plugins', 'core/settings', 'core/services', 'core/agents',
  'nfgames.model-maker/new-model', 'nfgames.forma-workflow/build', 'nfgames.charbaby/studio',
]);
let sideOverrideDoc = null, inspOverrideDoc = null;
function autoCollapsed() {
  const doc = documents.active();
  const full = !!(doc && FULL_BLEED_EDITORS.has(doc.editor));
  return {
    side: full && !activeTool && !lent('side') && sideOverrideDoc !== doc.id,
    inspector: full && !lent('inspector') && !selection.get().type && inspOverrideDoc !== doc.id,
  };
}
/** Puts the layout on the page: hidden panels, auto-collapsed dead chrome on full-bleed screens, and clamped widths. */
function applyLayout() {
  const wb = $('wb'), w = clampWidths(layout, innerWidth), auto = autoCollapsed();
  for (const p of PANELS) wb.classList.toggle(`no-${p.key}`, layout.hidden.includes(p.key) || (p.key === 'inspector' && !w.inspector));
  wb.classList.toggle('auto-no-side', !layout.hidden.includes('side') && auto.side);
  wb.classList.toggle('auto-no-inspector', !layout.hidden.includes('inspector') && auto.inspector);
  wb.style.setProperty('--side-w', `${w.side}px`); wb.style.setProperty('--inspector-w', `${w.inspector}px`);
}
/** Hides or shows a panel. The bottom panel "hidden" rests as a strip of its tabs. */
function togglePanel(key, hide = null) {
  const doc = documents.active(), auto = autoCollapsed();
  const currentlyHidden = layout.hidden.includes(key) || (key === 'side' && auto.side) || (key === 'inspector' && auto.inspector);
  const nextHide = hide === null ? !currentlyHidden : !!hide;
  if (!nextHide && doc) {
    if (key === 'side' && auto.side) sideOverrideDoc = doc.id;
    if (key === 'inspector' && auto.inspector) inspOverrideDoc = doc.id;
  } else if (nextHide) {
    if (key === 'side' && doc && sideOverrideDoc === doc.id) sideOverrideDoc = null;
    if (key === 'inspector' && doc && inspOverrideDoc === doc.id) inspOverrideDoc = null;
  }
  layout.hidden = PANELS.map((p) => p.key).filter((k) => (k === key ? nextHide : layout.hidden.includes(k)));
  keepLayout(); applyLayout(); renderLayout(); if (key === 'bottom') renderBottom();
}
addEventListener('resize', applyLayout);
// the side panel's and the Inspector's inner edges drag to set their widths
for (const [id, key] of [['sideGrip', 'side'], ['inspectorGrip', 'inspector']]) {
  const grip = $(id);
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault(); grip.setPointerCapture(e.pointerId); $('wb').classList.add('dragging');   // frames would swallow the moves
    const other = key === 'side' ? 'inspector' : 'side', shown = clampWidths(layout, innerWidth);
    const most = innerWidth - RAIL - ROOM - (layout.hidden.includes(other) ? 0 : shown[other]);   // the other panel keeps its width, the documents their room
    const move = (ev) => { layout[key] = Math.max(MIN, Math.min(most, Math.round(key === 'side' ? ev.clientX - RAIL : innerWidth - ev.clientX))); applyLayout(); };
    const up = () => { grip.removeEventListener('pointermove', move); $('wb').classList.remove('dragging'); keepLayout(); };
    grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up, { once: true }); grip.addEventListener('pointercancel', up, { once: true });
  });
}
function renderLayout() {
  const auto = autoCollapsed();
  const g = h('button', { title: `${window.nfGrid.get() ? 'Hide' : 'Show'} the grids in every view (${showKeys(parseKeys('Mod+G', { mac }), { mac })})`, onclick: () => window.nfGrid.toggle() });
  g.setAttribute('aria-label', 'Grids'); g.setAttribute('aria-pressed', String(window.nfGrid.get()));
  g.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M1.5 5.5h13M1.5 10.5h13M5.5 1.5v13M10.5 1.5v13"/></svg>';
  $('layout').replaceChildren(g, h('span', { className: 'layout-sep' }), ...PANELS.map((p) => {
    const shown = !layout.hidden.includes(p.key) && !(p.key === 'side' && auto.side) && !(p.key === 'inspector' && auto.inspector);
    const c = commands.list().find((x) => x.id === p.cmd);
    const b = h('button', { title: `${p.key === 'bottom' ? (shown ? 'Close' : 'Open') : shown ? 'Hide' : 'Show'} the ${p.title.toLowerCase()}${c && c.keys ? ` (${showKeys(parseKeys(c.keys, { mac }), { mac })})` : ''}`, onclick: () => togglePanel(p.key) });
    b.setAttribute('aria-label', p.title); b.setAttribute('aria-pressed', String(shown));
    b.innerHTML = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">${p.icon}</svg>`;
    return b;
  }));
}
applyLayout();
renderLayout();
window.nfGrid.onChange(renderLayout);

// ---- rendering
function render() { renderActivity(); renderSide(); renderDocs(); renderInspector(); renderBottom(); renderStatus(); }

function renderActivity() {
  // the shown tool's button hides or shows the side panel; another tool's shows it with that tool
  const btn = (t) => h('button', { className: `act${activeTool === t.key ? ' on' : ''}`, textContent: t.icon, title: t.title, onclick: () => (activeTool === t.key ? togglePanel('side') : setTool(t.key)) });
  // the views first (the same as the top bar's): lit while shown; the shown one's button hides or shows the side panel
  const shown = !activeTool && viewOf(documents.active());
  const view = (key, icon, title) => h('button', { className: `act${shown === key ? ' on' : ''}`, textContent: icon, title, onclick: () => (shown === key ? togglePanel('side') : (activeTool = null, togglePanel('side', false), showView(key))) });
  $('activityTools').replaceChildren(view('map', '🗺', 'Map editor'), view('viewer', '🧊', 'Models'), ...(model.tools.length ? [h('hr', { className: 'act-sep' })] : []), ...model.tools.map(btn));
  $('activityCore').replaceChildren(btn({ key: 'core/services', icon: '🔌', title: 'Services' }), btn({ key: 'core/agents', icon: '🤖', title: 'Agents' }), btn({ key: 'core/plugins', icon: '🧩', title: 'Plugins' }), btn({ key: 'core/settings', icon: '⚙', title: 'Settings' }));
}
async function setTool(key) {
  activeTool = key; renderActivity(); applyLayout(); renderLayout();
  if (key === 'core/plugins' || key === 'core/settings' || key === 'core/services' || key === 'core/agents') { activeTool = null; renderActivity(); applyLayout(); renderLayout(); return commands.execute(key); }
  const t = model.tools.find((x) => x.key === key);
  if (t) { togglePanel('side', false); renderSide(); try { await ensure(t.plugin); } catch { return; } }
  renderSide(); applyLayout(); renderLayout();
}
// The side panel shows the selected item: a tool picked in the rail, else the shown tab's own panel (the map editor's
// pieces, Show, Legend and Keys; the model viewer's models), which its page lends while the tab is shown.
let sideCleanup = null;
/** What the shown tab's page lends (see lend.js), by region; null when the tab is not a page or lends nothing. */
function lentParts() {
  const d = documents.active(), m = d && mounted.get(d.id), f = m && m.el.querySelector('iframe');
  try { return (f && f.contentWindow && f.contentWindow.__nfLent) || null; } catch { return null; }
}
function lent(region) { return lentFor(region, { activeTool, frame: lentParts() }); }
/** Shows a lent part in a region's body, once: drawing the region again leaves a part that is already there alone. */
const shownLent = { inspector: null, bottom: null };
function showLent(region, part, body) {
  if (shownLent[region] === part) return;
  hideLent(region);
  body.classList.add('flush');
  const host = h('div', { className: 'lent' }); body.replaceChildren(host);
  try { part.mount(host); shownLent[region] = part; } catch (e) { body.replaceChildren(h('p', { className: 'nf-muted', textContent: `${part.title}: ${e.message}` })); }
}
function hideLent(region) {
  const part = shownLent[region]; if (!part) return;
  shownLent[region] = null;
  try { part.unmount(); } catch { /* its tab is gone */ }
  $(region === 'inspector' ? 'inspectorBody' : 'bottomBody').classList.remove('flush');
}
function renderSide() {
  if (typeof sideCleanup === 'function') sideCleanup(); sideCleanup = null;
  const t = model.tools.find((x) => x.key === activeTool), body = $('sideBody');
  $('sideTitle').textContent = t ? t.title : 'Tools'; body.classList.remove('flush');
  const part = lent('side');
  if (part) {
    $('sideTitle').textContent = part.title; body.classList.add('flush');
    const host = h('div', { className: 'lent' }); body.replaceChildren(host);
    try { part.mount(host); sideCleanup = () => { try { part.unmount(); } catch { /* its tab is gone */ } }; } catch (e) { body.replaceChildren(h('p', { className: 'nf-muted', textContent: `${part.title}: ${e.message}` })); }
    return;
  }
  if (!t) {
    const d = documents.active(); if (d) $('sideTitle').textContent = d.title;
    body.replaceChildren(h('p', { className: 'nf-muted', textContent: d ? `${d.title} has nothing to show here.${model.tools.length ? ' Tools are on the left.' : ''}` : model.tools.length ? 'Pick a tool on the left.' : 'Pick a view in the bar above.' }));
    return;
  }
  const factory = tools.get(t.key);
  if (!factory) { body.replaceChildren(h('p', { className: 'nf-muted', textContent: loaded.has(t.plugin) ? `${t.title} has no side panel.` : 'Loading…' })); return; }
  body.replaceChildren(); try { sideCleanup = factory(body, {}); } catch (e) { body.replaceChildren(h('p', { className: 'nf-muted', textContent: `${t.title} failed: ${e.message}` })); }
}
tools.onChange(renderSide);

function docNeedsAttention(d) {
  if (!d) return false;
  if (d.editor === 'nfgames.forma-workflow/build') return attention.builds.some((b) => b.state === 'needs-input' && b.id === d.uri);
  if (d.uri === '/viewer') return attention.reviews.some((r) => r.state === 'needs-input');
  return false;
}
function renderDocs() {
  const docs = documents.list(), active = documents.active();
  $('tabs').setAttribute('role', 'tablist');
  $('tabs').replaceChildren(...docs.map((d) => {
    const isOn = !!(active && d.id === active.id), attn = docNeedsAttention(d);
    const closeBtn = h('span', {
      role: 'button', tabIndex: 0, className: 'x', textContent: '✕',
      title: `Close ${d.title}`,
      onclick: (e) => { e.stopPropagation(); documents.close(d.id); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); documents.close(d.id); } },
    });
    closeBtn.setAttribute('aria-label', `Close ${d.title}`);
    const tab = h('button', {
      type: 'button', role: 'tab',
      className: `doc-tab${isOn ? ' on' : ''}${d.dirty ? ' dirty' : ''}${attn ? ' has-attn' : ''}`,
      title: attn ? `${d.title} — waiting for your input` : (d.uri || d.title),
      onclick: () => documents.focus(d.id),
    }, h('span', { textContent: d.title }), attn ? h('span', { className: 'attn-dot', title: 'Waiting for your input' }) : null, closeBtn);
    tab.setAttribute('aria-selected', String(isOn));
    return tab;
  }));
  for (const [id, m] of mounted) if (!docs.some((d) => d.id === id)) { if (typeof m.cleanup === 'function') m.cleanup(); m.el.remove(); mounted.delete(id); }
  for (const d of docs) if (!mounted.has(d.id)) mountDoc(d);
  for (const [id, m] of mounted) m.el.hidden = !active || id !== active.id;
  if (!docs.length && !$('docBody').querySelector('.nf-empty')) $('docBody').append(h('div', { className: 'nf-empty', textContent: 'Open something from a tool, or press ⌘K.' }));
  if (docs.length) $('docBody').querySelector(':scope > .nf-empty')?.remove();
}
async function mountDoc(d) {
  const el = h('div', { className: 'doc-pane' }); $('docBody').append(el); const m = { el, cleanup: null }; mounted.set(d.id, m);
  if (d.editor === 'core/plugins') { m.cleanup = renderPluginsScreen(el); return; }
  if (d.editor === 'core/settings') { m.cleanup = renderSettingsScreen(el); return; }
  if (d.editor === 'core/services') { m.cleanup = renderServicesScreen(el); return; }
  if (d.editor === 'core/agents') { m.cleanup = renderAgentsScreen(el); return; }
  if (d.editor === 'core/home') { m.cleanup = renderHomeScreen(el); return; }
  const owner = d.editor.split('/')[0];
  if (!editors.has(d.editor)) { el.append(h('p', { className: 'nf-empty', textContent: 'Loading…' })); try { await ensure(owner); } catch { return; } }
  const factory = editors.get(d.editor);
  el.replaceChildren();
  if (!factory) { el.append(h('p', { className: 'nf-empty', textContent: `No editor ${d.editor}.` })); return; }
  try { m.cleanup = factory(el, d); } catch (e) { el.append(h('p', { className: 'nf-empty', textContent: `${d.editor} failed: ${e.message}` })); }
}
// a newly shown tab takes the side panel back from a rail tool: the panel follows what is selected
let shownDoc = null;
documents.on(() => {
  renderDocs(); renderStatus(); renderViews();
  for (const view of ['map', 'viewer']) if (!documents.list().some((d) => d.uri === `/${view}`)) problems.drop(view);   // a closed page's problems go with it
  const now = documents.active()?.id ?? null;
  if (now !== shownDoc) { shownDoc = now; activeTool = null; renderActivity(); renderSide(); renderInspector(); renderBottom(); applyLayout(); renderLayout(); }
});
document.addEventListener('nf:panel', () => { if (!activeTool) renderSide(); renderInspector(); renderBottom(); applyLayout(); renderLayout(); });
document.addEventListener('nf:title', () => { const i = lent('inspector'); if (i) $('inspectorTitle').textContent = i.title; renderBottom(); });

// ---- Home: actionable Agentic Studio Dashboard
function renderHomeScreen(el) {
  let gone = false, seq = 0;
  const tag = (text, tone = '') => { const t = h('nf-tag', { textContent: text }); if (tone) t.setAttribute('tone', tone); return t; };
  const pill = (dotCls, label, detail, onclick) => h('button', { type: 'button', className: 'home-pill', onclick },
    h('span', { className: `dot ${dotCls}` }), h('b', { textContent: label }), h('span', { className: 'nf-muted', textContent: detail }));

  async function draw() {
    const n = ++seq;
    const hasMaker = isPluginUsable('nfgames.model-maker');
    const hasForma = isPluginUsable('nfgames.forma-workflow');
    const hasCharbaby = isPluginUsable('nfgames.charbaby');
    const hasMeshes = isPluginUsable('nfgames.directed-meshes');
    const [projRes, agentRes, svcRes, revRes, draftsRes, buildsRes] = await Promise.all([
      json('/api/projects').catch(() => ({ current: {} })),
      json('/api/agent').catch(() => ({ ready: false, connected: false })),
      json('/api/services').catch(() => ({ services: [] })),
      json('/api/reviews').catch(() => ({ reviews: [] })),
      hasMaker ? json('/api/p/nfgames.model-maker/drafts').catch(() => ({ drafts: [] })) : Promise.resolve({ drafts: [] }),
      hasForma ? json('/api/p/nfgames.forma-workflow/builds').catch(() => []) : Promise.resolve([]),
    ]);
    if (gone || n !== seq) return;
    const p = projRes.current || {};
    const drafts = Array.isArray(draftsRes.drafts) ? draftsRes.drafts : [];
    const builds = Array.isArray(buildsRes) ? buildsRes : [];
    const reviews = Array.isArray(revRes.reviews) ? revRes.reviews : [];
    const services = Array.isArray(svcRes.services) ? svcRes.services : [];

    // Quick create / open actions
    const actionCards = [
      hasMaker ? h('button', { type: 'button', className: 'home-card primary', onclick: () => commands.execute('nfgames.model-maker/new-model').catch((e) => toast(e.message, 'error')) },
        h('span', { className: 'hc-icon', textContent: '✨' }), h('b', { textContent: '+ New Model' }), h('span', { textContent: 'Concept → views → Forma or ComfyUI 3D' })) : null,
      hasCharbaby ? h('button', { type: 'button', className: 'home-card', onclick: () => commands.execute('nfgames.charbaby/open-charbaby').catch((e) => toast(e.message, 'error')) },
        h('span', { className: 'hc-icon', textContent: '🧑' }), h('b', { textContent: '+ New Character' }), h('span', { textContent: 'Charbaby Studio & portrait look' })) : null,
      h('button', { type: 'button', className: 'home-card', onclick: () => showView('map') },
        h('span', { className: 'hc-icon', textContent: '🗺' }), h('b', { textContent: 'Map Editor' }), h('span', { textContent: 'Top-down & 3D level layout' })),
      h('button', { type: 'button', className: 'home-card', onclick: () => showView('viewer') },
        h('span', { className: 'hc-icon', textContent: '🧊' }), h('b', { textContent: 'Models Viewer' }), h('span', { textContent: 'Inspect, animate, pin & review GLB/FBX' })),
      hasMeshes ? h('button', { type: 'button', className: 'home-card', onclick: () => setTool('nfgames.directed-meshes/library') },
        h('span', { className: 'hc-icon', textContent: '📦' }), h('b', { textContent: 'Directed Meshes' }), h('span', { textContent: 'Browse, import & share assets' })) : null,
    ].filter(Boolean);

    // Readiness strip
    const imgSvcs = services.filter((s) => s.id === 'image');
    const modelSvc = services.find((s) => s.key === 'nfgames.comfy-model/model');
    const comfyImgSvc = services.find((s) => s.key === 'nfgames.comfy-image/image');
    const codexImgSvc = services.find((s) => s.key === 'nfgames.codex-image/image');
    const agentDot = agentRes.ready || agentRes.connected ? 'ok' : 'bad';
    const agentDetail = agentRes.ready ? `${agentRes.label || agentRes.default} ready` : agentRes.connected ? `${agentRes.agent} watching` : 'Not connected';
    const imgDot = (codexImgSvc?.connected || comfyImgSvc) ? (codexImgSvc?.connected ? 'ok' : 'warn') : 'bad';
    const imgDetail = [comfyImgSvc ? 'Ideogram 4.6 (ComfyUI)' : null, codexImgSvc?.connected ? 'Codex ✓' : codexImgSvc ? 'Codex' : null].filter(Boolean).join(' · ') || `${imgSvcs.length} image provider`;
    const formaLive = builds.filter((b) => ['working', 'needs-input'].includes(b.state));
    const formaDot = hasForma ? (formaLive.some((b) => b.state === 'needs-input') ? 'warn' : 'ok') : 'bad';
    const formaDetail = !hasForma ? 'Plugin off' : formaLive.length ? `${formaLive.length} active build${formaLive.length === 1 ? '' : 's'}` : 'Forma (Sculta) enabled';
    const readiness = [
      pill(agentDot, 'Agent', agentDetail, () => commands.execute('core/agents')),
      pill(imgDot, 'Images & 3D', modelSvc ? `${imgDetail} · ComfyUI 3D` : imgDetail, () => commands.execute('core/services')),
      pill(formaDot, 'Forma (Sculta)', formaDetail, () => commands.execute(hasForma ? 'core/settings' : 'core/plugins')),
    ];

    // In-Progress columns
    const activeBuilds = builds.filter((b) => ['working', 'needs-input'].includes(b.state)).concat(builds.filter((b) => !['working', 'needs-input'].includes(b.state))).slice(0, 5);
    const activeReviews = reviews.filter((r) => ['needs-input', 'working', 'starting', 'queued'].includes(r.state)).concat(reviews.filter((r) => !['needs-input', 'working', 'starting', 'queued'].includes(r.state))).slice(0, 5);

    const colDrafts = h('div', { className: 'home-col' },
      h('h3', { textContent: `Model Drafts (${drafts.length})` }),
      ...(drafts.length ? drafts.slice(0, 5).map((d) => h('div', { className: 'home-item' },
        h('div', { className: 'home-item-info' }, h('b', { textContent: d.name }), h('span', { textContent: d.slug })),
        tag(d.status, d.status === 'ready' ? 'ok' : 'accent'),
        h('button', { type: 'button', className: 'nf-btn', textContent: 'Resume', onclick: () => commands.execute('nfgames.model-maker/new-model', { slug: d.slug, name: d.name }).catch((e) => toast(e.message, 'error')) })))
        : [h('p', { className: 'nf-muted', textContent: 'No drafts yet. Start with + New Model.' })]));

    const colBuilds = h('div', { className: 'home-col' },
      h('h3', { textContent: `Forma Builds (${builds.length})` }),
      ...(activeBuilds.length ? activeBuilds.map((b) => h('div', { className: 'home-item' },
        h('div', { className: 'home-item-info' }, h('b', { textContent: b.name || b.id }), h('span', { textContent: `cycle ${b.cycles ?? 0}/${b.max ?? '?'}${typeof b.mean === 'number' ? ` · mean ${b.mean.toFixed(2)}` : ''}` })),
        tag(b.state === 'needs-input' ? 'checkpoint' : b.state, b.state === 'needs-input' ? 'warn' : b.state === 'done' ? 'ok' : b.state === 'failed' ? 'error' : 'accent'),
        h('button', { type: 'button', className: `nf-btn${b.state === 'needs-input' ? ' primary' : ''}`, textContent: 'Open', onclick: () => commands.execute('nfgames.forma-workflow/open-build', { id: b.id, name: b.name }).catch((e) => toast(e.message, 'error')) })))
        : [h('p', { className: 'nf-muted', textContent: 'No Forma builds yet.' })]));

    const colReviews = h('div', { className: 'home-col' },
      h('h3', { textContent: `Model Reviews (${reviews.length})` }),
      ...(activeReviews.length ? activeReviews.map((r) => h('div', { className: 'home-item' },
        h('div', { className: 'home-item-info' }, h('b', { textContent: r.model || r.id }), h('span', { textContent: r.question || r.summary || `${r.pins} pin${r.pins === 1 ? '' : 's'}` })),
        tag(r.state, r.state === 'needs-input' ? 'warn' : r.state === 'done' ? 'ok' : r.state === 'failed' ? 'error' : 'accent'),
        h('button', { type: 'button', className: `nf-btn${r.state === 'needs-input' ? ' primary' : ''}`, textContent: 'View', onclick: () => openView('viewer', r.model ? { model: r.model } : null) })))
        : [h('p', { className: 'nf-muted', textContent: 'No review jobs yet.' })]));

    el.replaceChildren(h('div', { className: 'home' },
      h('div', { className: 'home-hero' },
        h('div', {}, h('h1', { textContent: p.title || p.name || 'Directed Workbench' }), h('p', { className: 'nf-muted', textContent: p.root || '' })),
        h('button', { type: 'button', className: 'nf-btn', textContent: 'Open project…', onclick: () => commands.execute('core/open-project') })),
      h('section', { className: 'home-sec' }, h('h2', { textContent: 'Create & Open' }), h('div', { className: 'home-actions' }, ...actionCards)),
      h('section', { className: 'home-sec' }, h('h2', { textContent: 'Pipeline Readiness' }), h('div', { className: 'home-strip' }, ...readiness)),
      h('section', { className: 'home-sec' }, h('h2', { textContent: 'In Progress' }), h('div', { className: 'home-grid' }, colDrafts, colBuilds, colReviews))));
  }

  draw();
  const subs = ['agents/changed', 'agents/exit', 'services/changed', 'plugins/changed', 'nfgames.forma-workflow/changed', 'nfgames.model-maker/changed'].map((ev) => onEvent(ev, () => draw()));
  return () => { gone = true; subs.forEach((s) => s.dispose()); };
}

let inspectorCleanups = [];
function renderInspector() {
  const sel = selection.get(), body = $('inspectorBody'), part = lent('inspector');
  // the shown page's own part (the map's Selected, the viewer's review) takes the Inspector while its tab is shown
  $('inspectorTitle').textContent = part ? part.title : 'Inspector';
  if (part) { for (const c of inspectorCleanups.splice(0)) if (typeof c === 'function') c(); showLent('inspector', part, body); return; }
  hideLent('inspector');
  for (const c of inspectorCleanups.splice(0)) if (typeof c === 'function') c();
  if (!sel.type) { body.replaceChildren(h('p', { className: 'nf-muted', textContent: 'Nothing selected.' })); return; }
  const wanted = model.inspectors.filter((i) => i.for === sel.type);
  body.replaceChildren(h('p', { className: 'nf-muted', textContent: `${sel.items.length} selected (${sel.type})` }));
  for (const i of wanted) {
    const box = h('nf-panel', { title: i.title }); body.append(box);
    const show = () => { const f = inspectors.get(i.key); if (f) { const inner = box.querySelector('.nf-panel-body') || box; inner.replaceChildren(); inspectorCleanups.push(f(inner, sel)); } };
    if (inspectors.has(i.key)) show(); else ensure(i.plugin).then(show).catch(() => {});
  }
}
selection.on(() => { renderInspector(); renderStatus(); applyLayout(); renderLayout(); });

// ---- cross-tab attention (Forma checkpoints, Review questions, Service approvals)
let attention = { builds: [], reviews: [], requests: [] }, attentionBooted = false;
const announcedAttention = new Set();
const waitingCount = () => attention.builds.filter((b) => b.state === 'needs-input').length + attention.reviews.filter((r) => r.state === 'needs-input').length + attention.requests.length;

function jumpToAttention() {
  const wbBuild = attention.builds.find((b) => b.state === 'needs-input');
  if (wbBuild) { commands.execute('nfgames.forma-workflow/open-build', { id: wbBuild.id, name: wbBuild.name }).catch(() => {}); return; }
  const wbReview = attention.reviews.find((r) => r.state === 'needs-input');
  if (wbReview) { openView('viewer', wbReview.model ? { model: wbReview.model } : null); return; }
  bottomTab = 'core/activity'; togglePanel('bottom', false); renderBottom();
}
function updateAttentionBar() {
  const count = waitingCount(), btn = $('attentionInd');
  if (!btn) return;
  btn.hidden = count === 0;
  if (count > 0) {
    btn.replaceChildren(h('span', { className: 'attn-dot' }), ` ${count} waiting`);
    btn.title = 'Click to jump to the item waiting for your input';
  }
}
async function refreshAttention() {
  const hasForma = isPluginUsable('nfgames.forma-workflow');
  const [buildsRes, revRes, reqRes] = await Promise.all([
    hasForma ? json('/api/p/nfgames.forma-workflow/builds').catch(() => []) : Promise.resolve([]),
    json('/api/reviews').catch(() => ({ reviews: [] })),
    json('/api/services/requests').catch(() => ({ requests: [] })),
  ]);
  const prevCount = waitingCount();
  attention = {
    builds: Array.isArray(buildsRes) ? buildsRes : [],
    reviews: Array.isArray(revRes.reviews) ? revRes.reviews : [],
    requests: Array.isArray(reqRes.requests) ? reqRes.requests : [],
  };
  const waitingBuilds = attention.builds.filter((b) => b.state === 'needs-input');
  const waitingReviews = attention.reviews.filter((r) => r.state === 'needs-input');
  if (!attentionBooted) {
    attentionBooted = true;
    for (const b of waitingBuilds) announcedAttention.add(`build:${b.id}:${b.cycles}`);
    for (const r of waitingReviews) announcedAttention.add(`review:${r.id}`);
  } else {
    for (const b of waitingBuilds) {
      const k = `build:${b.id}:${b.cycles}`;
      if (!announcedAttention.has(k)) {
        announcedAttention.add(k);
        toast(`Forma build "${b.name || b.id}" reached a checkpoint`, 'warn', {
          action: { label: 'Jump to build', onClick: () => commands.execute('nfgames.forma-workflow/open-build', { id: b.id, name: b.name }).catch(() => {}) },
        });
      }
    }
    for (const r of waitingReviews) {
      const k = `review:${r.id}`;
      if (!announcedAttention.has(k)) {
        announcedAttention.add(k);
        toast(`Review on ${r.model || r.id} has a question`, 'warn', {
          action: { label: 'Jump to Models', onClick: () => openView('viewer', r.model ? { model: r.model } : null) },
        });
      }
    }
  }
  updateAttentionBar();
  renderDocs();
  if (bottomTab === 'core/activity' || waitingCount() !== prevCount) renderBottom();
}
if ($('attentionInd')) $('attentionInd').onclick = jumpToAttention;

function renderBottom() {
  const strip = layout.hidden.includes('bottom');
  const wCount = waitingCount();
  const tabs = [
    { key: 'core/jobs', title: `Jobs${jobsRunning ? ' ●' : ''}` },
    { key: 'core/agent', title: `Agent${agentRuns.some((r) => !r.done) ? ' ●' : ''}` },
    { key: 'core/activity', title: `Activity${wCount ? ` (${wCount})` : ''}`, attn: wCount > 0 },
    { key: 'core/problems', title: `Problems${countProblems() ? ` (${countProblems()})` : ''}` },
    { key: 'core/output', title: 'Output' },
    ...model.panels.filter((p) => p.region === 'bottom'),
  ];
  const part = lent('bottom'), lentKey = part && `lent/${part.key}`;
  if (part) tabs.push({ key: lentKey, title: part.title });
  if (bottomTab.startsWith('lent/') && bottomTab !== lentKey) bottomTab = 'core/jobs';   // that page's tab is no longer shown
  if (bottomTab !== lentKey || !part) hideLent('bottom');
  $('bottomTabs').setAttribute('role', 'tablist');
  $('bottomTabs').replaceChildren(...tabs.map((t) => {
    const isOn = !strip && bottomTab === t.key;
    const btn = h('button', {
      type: 'button', role: 'tab',
      className: `nf-tab${isOn ? ' on' : ''}`,
      title: strip ? `Open ${t.title}` : bottomTab === t.key ? 'Close the panel' : '',
      onclick: () => { if (!strip && bottomTab === t.key) return togglePanel('bottom', true); bottomTab = t.key; if (strip) togglePanel('bottom', false); else renderBottom(); },
    }, t.title, t.attn ? h('span', { className: 'attn-dot' }) : null);
    btn.setAttribute('aria-selected', String(isOn));
    return btn;
  }));
  const body = $('bottomBody');
  if (part && bottomTab === lentKey) return showLent('bottom', part, body);
  if (bottomTab === 'core/jobs') return renderJobs(body);
  if (bottomTab === 'core/agent') return renderAgentTab(body);
  if (bottomTab === 'core/activity') return renderActivityTab(body);
  if (bottomTab === 'core/problems') {
    const all = problems.all();
    body.replaceChildren(all.length ? h('ul', { className: 'nf-log nf-problems' }, ...all.map((p) => h('li', { className: `${problems.canGo(p) ? 'go' : ''}${p.error ? ' error' : ''}`, title: problems.canGo(p) ? 'click to show it' : '', onclick: () => problems.go(p) },
      h('b', { textContent: `${p.kind || 'problem'} ` }), p.text, h('span', { className: 'nf-muted', textContent: `  ${p.source}` })))) : h('p', { className: 'nf-muted', textContent: 'No problems.' }));
    return;
  }
  if (bottomTab === 'core/output') { body.replaceChildren(h('pre', { className: 'nf-log', textContent: output.join('\n') || 'Nothing yet.' })); return; }
  const panel = model.panels.find((p) => p.key === bottomTab);
  if (!panel) { bottomTab = 'core/jobs'; return renderBottom(); }
  const mount = () => { const f = panels.get(panel.key); body.replaceChildren(); if (f) f(body, {}); else body.append(h('p', { className: 'nf-muted', textContent: 'Nothing to show.' })); };
  if (panels.has(panel.key)) mount(); else { body.replaceChildren(h('p', { className: 'nf-muted', textContent: 'Loading…' })); ensure(panel.plugin).then(mount).catch(() => {}); }
}
const countProblems = () => problems.count();
problems.on(() => { renderStatus(); renderBottom(); });

function renderActivityTab(body) {
  const tag = (text, tone = '') => { const t = h('nf-tag', { textContent: text }); if (tone) t.setAttribute('tone', tone); return t; };
  const cards = [];
  for (const r of attention.requests) {
    cards.push(h('div', { className: 'act-card attn' },
      tag('approval', 'warn'),
      h('div', { className: 'act-info' }, h('b', { textContent: `${r.service}: ${r.action}` }), h('span', { textContent: r.reason || 'Agent waiting for service approval' })),
      h('button', { type: 'button', className: 'nf-btn primary', textContent: 'Review', onclick: () => confirmAgentRequest(r) })));
  }
  const activeBuilds = attention.builds.filter((b) => ['needs-input', 'working'].includes(b.state));
  for (const b of activeBuilds) {
    const waiting = b.state === 'needs-input';
    cards.push(h('div', { className: `act-card${waiting ? ' attn' : ''}` },
      tag(waiting ? 'checkpoint' : 'building', waiting ? 'warn' : 'accent'),
      h('div', { className: 'act-info' }, h('b', { textContent: `Forma build: ${b.name || b.id}` }),
        h('span', { textContent: `cycle ${b.cycles ?? 0} of ${b.max ?? '?'}${typeof b.mean === 'number' ? ` · mean ${b.mean.toFixed(2)}` : ''}` })),
      h('button', { type: 'button', className: `nf-btn${waiting ? ' primary' : ''}`, textContent: 'Open build', onclick: () => commands.execute('nfgames.forma-workflow/open-build', { id: b.id, name: b.name }).catch((e) => toast(e.message, 'error')) })));
  }
  const shownReviews = attention.reviews.filter((r) => ['needs-input', 'working', 'starting', 'queued'].includes(r.state)).concat(attention.reviews.filter((r) => !['needs-input', 'working', 'starting', 'queued'].includes(r.state)).slice(0, 6));
  for (const r of shownReviews) {
    const waiting = r.state === 'needs-input';
    cards.push(h('div', { className: `act-card${waiting ? ' attn' : ''}` },
      tag(r.state, waiting ? 'warn' : r.state === 'done' ? 'ok' : r.state === 'failed' ? 'error' : 'accent'),
      h('div', { className: 'act-info' }, h('b', { textContent: `Review: ${r.model || r.id}` }),
        h('span', { textContent: r.question || r.summary || `${r.pins} pin${r.pins === 1 ? '' : 's'}${r.workflow ? ` · ${r.workflow}` : ''}` })),
      h('button', { type: 'button', className: `nf-btn${waiting ? ' primary' : ''}`, textContent: 'Open in Models', onclick: () => openView('viewer', r.model ? { model: r.model } : null) })));
  }
  if (!cards.length) {
    body.replaceChildren(h('p', { className: 'nf-muted', textContent: 'No active builds, reviews, or approvals waiting.' }));
    return;
  }
  body.replaceChildren(h('div', { className: 'act-list' }, ...cards));
}

// ---- live-streaming Jobs tab + 10-job history + Stop
let selectedJobId = null, jobStream = null;   // jobStream: { id, pre, stepEl, timerEl, startedAt }
const jobsTabNow = () => bottomTab === 'core/jobs' && !layout.hidden.includes('bottom');
async function stopCurrentJob() {
  try {
    const r = await post('/api/job/stop', {});
    toast(r.stopped ? 'Stopping job…' : 'No job is running.');
  } catch (e) { toast(e.message, 'error'); }
}
if ($('jobInd')) $('jobInd').onclick = () => { bottomTab = 'core/jobs'; togglePanel('bottom', false); renderBottom(); };
if ($('jobStop')) $('jobStop').onclick = stopCurrentJob;

async function renderJobs(body) {
  const url = selectedJobId ? `/api/job?id=${encodeURIComponent(selectedJobId)}` : '/api/job';
  const j = await json(url).catch(() => null);
  if (bottomTab !== 'core/jobs') return;
  const history = Array.isArray(j?.history) ? j.history : [];
  if (!j || (j.state === 'idle' && !history.length)) {
    jobStream = null;
    body.replaceChildren(h('p', { className: 'nf-muted', textContent: 'No job has run yet.' }));
    return;
  }
  const activeId = j.id ?? history[0]?.id ?? null;
  const histBar = history.length > 1 ? h('div', { className: 'job-hist' }, ...history.map((x) => h('button', {
    type: 'button',
    className: `nf-btn${x.id === activeId ? ' primary' : ''}`,
    textContent: `${x.label || x.kind} · ${x.state}`,
    onclick: () => { selectedJobId = x.id; renderBottom(); },
  }))) : null;
  const stateTone = j.state === 'done' ? 'ok' : j.state === 'failed' || j.state === 'stopped' ? 'error' : 'accent';
  const stateTag = h('nf-tag', { textContent: j.state }); stateTag.setAttribute('tone', stateTone);
  const resTag = h('nf-tag', { textContent: (j.resource || 'cpu').toUpperCase() }); resTag.setAttribute('tone', j.resource === 'gpu' ? 'model' : '');
  const totalSteps = Array.isArray(j.steps) ? j.steps.length : 0;
  const stepText = totalSteps ? `Step ${Math.min((j.step ?? 0) + 1, totalSteps)}/${totalSteps}${j.steps[j.step] ? `: ${j.steps[j.step]}` : ''}` : '';
  const stepEl = h('span', { className: 'nf-muted', textContent: stepText });
  const elapsedMs = j.startedAt ? (j.endedAt || Date.now()) - j.startedAt : 0;
  const timerEl = h('span', { className: 'nf-muted', textContent: j.startedAt ? fmtDur(elapsedMs) : '' });
  const pre = h('pre', { className: 'nf-log', textContent: j.log || (j.state === 'running' ? 'Starting…' : '') });
  const bar = h('div', { className: 'job-bar' },
    stateTag, resTag, h('b', { textContent: j.label || j.kind || 'Job' }), stepEl, timerEl,
    ...(j.state === 'running' ? [h('button', { type: 'button', className: 'nf-btn danger', textContent: 'Stop', onclick: stopCurrentJob })] : []));
  body.replaceChildren(...(histBar ? [histBar] : []), bar, ...(j.state === 'running' ? [h('nf-progress')] : []), pre);
  pre.scrollTop = pre.scrollHeight;
  jobStream = j.state === 'running' ? { id: j.id, pre, stepEl, timerEl, startedAt: j.startedAt } : null;
}

function renderStatus() {
  const sel = selection.get(), doc = documents.active();
  $('statusLeft').replaceChildren(h('span', { textContent: doc ? `${doc.title}${doc.dirty ? ' · unsaved' : ''}` : 'No document' }), ...(sel.items.length ? [h('span', { textContent: `${sel.items.length} selected` })] : []), ...(countProblems() ? [h('span', { textContent: `⚠ ${countProblems()}` })] : []));
  const right = $('statusRight'); right.replaceChildren();
  for (const s of model.statusItems) { const f = statusItems.get(s.key); if (!f) continue; const el = h('span'); right.append(el); try { f(el, {}); } catch (e) { el.textContent = `${s.plugin}: ${e.message}`; } }
  right.append(h('span', { textContent: mac ? '⌘K commands' : 'Ctrl+K commands' }));
}
statusItems.onChange(renderStatus);
panels.onChange(() => { if (model.panels.some((p) => p.key === bottomTab)) renderBottom(); });

// ---- Plugins and Settings screens
function renderPluginsScreen(el) {
  const draw = () => {
    const page = h('div', { className: 'doc-page' }, h('h2', { textContent: 'Plugins' }), h('p', { className: 'nf-muted', textContent: 'Built-in plugins are trusted. Every other plugin runs only once you trust it, and asks again when it changes.' }));
    for (const p of plugins) {
      const tone = { active: 'ok', ready: 'ok', 'needs-trust': 'warn', off: '', failed: 'error', invalid: 'error', incompatible: 'warn' }[p.state] || '';
      const act = async (verb) => { try { await post(`/api/plugins/${p.id}/${verb}`); if (verb !== 'trust') await unload(p.id); await refreshPlugins(); draw(); } catch (e) { toast(e.message, 'error'); } };
      const buttons = [];
      if (p.state === 'needs-trust') buttons.push(h('button', { className: 'nf-btn primary', textContent: 'Trust…', onclick: async () => {
        const body = h('div', {}, h('p', { textContent: `${p.name} ${p.version} (${p.source}) runs with your rights once trusted.` }), h('p', { textContent: `Touches: ${JSON.stringify(p.touches)}` }), h('p', { textContent: `Adds: ${Object.entries(p.contributes || {}).map(([k, v]) => `${k} (${Array.isArray(v) ? v.length : Object.keys(v).length})`).join(', ') || 'nothing'}` }));
        if (await confirmDialog(`Trust ${p.name}?`, body, 'Trust it')) act('trust');
      } }));
      if (['ready', 'active', 'failed', 'needs-trust'].includes(p.state)) buttons.push(h('button', { className: 'nf-btn', textContent: 'Turn off', onclick: () => act('disable') }));
      if (p.state === 'off') buttons.push(h('button', { className: 'nf-btn', textContent: 'Turn on', onclick: () => act('enable') }));
      if (['active', 'failed'].includes(p.state)) buttons.push(h('button', { className: 'nf-btn', textContent: 'Reload', onclick: () => act('reload') }));
      page.append(h('div', { className: 'plugin-row' }, h('header', {}, h('b', { textContent: `${p.name} ` }, h('span', { className: 'nf-muted', textContent: `${p.id} ${p.version || ''} · ${p.source}` })), h('nf-tag', { textContent: p.state, tone }), ...buttons),
        ...(p.errors.length ? [h('div', { className: 'why', textContent: p.errors.join('; ') })] : []), ...(p.failure ? [h('div', { className: 'why', textContent: p.failure })] : []),
        ...(p.state === 'incompatible' ? [h('div', { className: 'why', textContent: `needs editor plugin API ${p.needs}` })] : [])));
    }
    for (const t of page.querySelectorAll('nf-tag')) if (t.tone) t.setAttribute('tone', t.tone);
    el.replaceChildren(page);
  };
  draw(); const sub = onEvent('plugins/changed', () => refreshPlugins().then(draw)); return () => sub.dispose();
}
function renderSettingsScreen(el) {
  let gone = false;
  const draw = () => {
    const page = h('div', { className: 'doc-page' }, h('h2', { textContent: 'Settings' }));
    if (!model.settings.length) page.append(h('p', { className: 'nf-muted', textContent: 'No plugin has settings.' }));
    for (const s of model.settings) {
      const box = h('nf-panel', { title: s.name }); page.append(box);
      json(`/api/plugins/${s.plugin}/settings`).then(({ schema, values }) => {
        if (gone) return;
        const inner = box.querySelector('.nf-panel-body') || box;
        inner.replaceChildren();
        for (const [key, def] of Object.entries(schema)) {
          const type = def.type || typeof def.default;
          const title = def.title || key;
          const hasDefault = Object.hasOwn(def, 'default');
          const isDefault = hasDefault && values[key] === def.default;
          const save = (value) => post(`/api/plugins/${s.plugin}/settings`, { key, value })
            .then(() => { toast(`Saved ${key}`); draw(); })
            .catch((e) => toast(e.message, 'error'));
          let ctl;
          if (Array.isArray(def.enum)) {
            const sel = h('select', { onchange: () => save(type === 'number' ? Number(sel.value) : sel.value) },
              ...def.enum.map((v) => h('option', { value: String(v), textContent: String(v), selected: String(values[key]) === String(v) })));
            ctl = sel;
          } else if (type === 'boolean') {
            const chk = h('input', { type: 'checkbox', checked: !!values[key], onchange: () => save(chk.checked) });
            ctl = h('label', { className: 'nf-setting-toggle' }, chk, h('span', { textContent: chk.checked ? 'Enabled' : 'Disabled' }));
          } else if (type === 'number') {
            const inp = h('input', { className: 'nf-input', type: 'number', step: 'any', value: values[key] ?? '', onchange: () => { const v = Number(inp.value); if (Number.isFinite(v)) save(v); } });
            ctl = inp;
          } else {
            const inp = h('input', { className: 'nf-input', type: 'text', value: values[key] ?? '', onchange: () => save(inp.value) });
            ctl = inp;
          }
          const resetBtn = hasDefault && !isDefault ? h('button', { type: 'button', className: 'nf-btn ghost', textContent: 'Reset', title: `Reset to ${JSON.stringify(def.default)}`, onclick: () => save(def.default) }) : null;
          inner.append(h('div', { className: 'nf-setting-row' },
            h('div', { className: 'nf-setting-head' }, h('span', { className: 'nf-setting-label', textContent: title }), h('span', { className: 'nf-setting-key', textContent: key }), resetBtn),
            h('div', { className: 'nf-setting-ctl' }, ctl)));
        }
      }).catch((e) => { if (!gone) box.append(h('p', { className: 'nf-muted', textContent: e.message })); });
    }
    el.replaceChildren(page);
  };
  draw();
  const subs = [onEvent('settings/changed', draw), onEvent('plugins/changed', draw)];
  return () => { gone = true; subs.forEach((s) => s.dispose()); };
}

// ---- services: calls that may need the user's yes, the Services screen, agent requests that cost
async function callService(key, action, input = {}, confirmed = false) {
  const r = await post('/api/services/call', { key, action, input, confirmed });
  if (!r.needsConfirm) return r.result;
  if (!(await confirmDialog(`${r.service}: ${r.action}`, r.reason, 'Go ahead'))) throw new Error('cancelled');
  return callService(key, action, input, true);
}
const money = (n) => `$${Number(n || 0).toFixed(2)}`;
function renderServicesScreen(el) {
  const draw = async () => {
    const { services, vault, threshold } = await json('/api/services');
    const page = h('div', { className: 'doc-page' }, h('h2', { textContent: 'Services' }),
      h('p', { className: 'nf-muted', textContent: `What plugins can do for you and for your agent. Keys are kept in ${vault}, never in the project or the page. Calls estimated at ${money(threshold)} or more, or past a budget, ask you first.` }));
    if (!services.length) page.append(h('p', { className: 'nf-muted', textContent: 'No plugin offers a service yet.' }));
    for (const s of services) {
      const needs = s.needs.map((n) => h('div', { className: 'need' }, h('i', { className: `light${n.ok ? ' on' : ''}` }),
        h('span', { textContent: n.kind === 'cli' ? `${n.command} on this computer${n.ok ? '' : `: ${n.help}`}` : `${n.name}${n.ok ? ' (saved)' : n.help ? `: ${n.help}` : ''}` }),
        ...(n.kind === 'key' ? [h('button', { className: 'nf-btn', textContent: n.ok ? 'Replace…' : 'Connect…', onclick: async () => {
          const input = h('input', { className: 'nf-input', type: 'password', placeholder: n.name });
          const ok = await confirmDialog(`Connect ${s.title}`, h('div', {}, h('p', { textContent: n.help || `Paste ${n.name}.` }), input, h('p', { className: 'nf-muted', textContent: `Kept in ${vault}.` })), 'Save');
          if (ok && input.value) { try { await post('/api/services/connect', { key: s.key, name: n.name, value: input.value }); toast(`${s.title} connected`); draw(); } catch (e) { toast(e.message, 'error'); } }
        } })] : [])));
      const budget = h('input', { className: 'nf-input', type: 'number', min: 0, step: 1, value: s.budget ?? '', placeholder: 'none', style: 'width:110px',
        onchange: () => post('/api/services/budget', { key: s.key, amount: budget.value === '' ? null : Number(budget.value) }).then(() => toast('Budget saved')).catch((e) => toast(e.message, 'error')) });
      page.append(h('div', { className: 'service' },
        h('header', {}, h('i', { className: `light${s.connected ? ' on' : ''}`, title: s.connected ? 'connected' : 'not connected' }), h('b', { textContent: s.title }), h('span', { className: 'nf-muted', textContent: s.provider })),
        h('p', { textContent: s.summary }), ...needs,
        h('p', { className: 'nf-muted', textContent: `Actions: ${s.actions.map((a) => `${a.title}${a.cost ? ` (${a.cost.note || `about ${money(a.cost.estimate)}`})` : ''}`).join(', ')}` }),
        h('div', { className: 'need' }, h('span', { textContent: `This month: ${money(s.spent)}${s.budget !== null ? ` of ${money(s.budget)}` : ''} · monthly budget ($)` }), budget)));
    }
    el.replaceChildren(page);
  };
  draw().catch((e) => el.replaceChildren(h('p', { className: 'nf-empty', textContent: e.message })));
  const sub = onEvent('services/changed', () => draw()); return () => sub.dispose();
}
async function confirmAgentRequest({ id, reason, service, action }) {
  const yes = await confirmDialog(`Your agent asks: ${service}: ${action}`, reason, 'Go ahead');
  try { await post('/api/services/requests/answer', { id, approve: yes }); } catch (e) { toast(e.message, 'error'); }
}
// ---- agents: the Agents screen, the Agent tab (runs and their live output) and the top bar
const agentRuns = [];   // live runs, then the last 15 finished: { runId, agent, label, startedAt, endedAt, text, logLoaded, done, code, reason }
let agentSel = null, agentPre = null;   // agentPre: the run whose text the Agent tab shows now, its <pre>, and timer element
const RUN_TEXT = 256 * 1024;
const runOf = (id) => agentRuns.find((r) => r.runId === id);
const trimRuns = () => { const done = agentRuns.filter((r) => r.done); for (const r of done.slice(15)) agentRuns.splice(agentRuns.indexOf(r), 1); };
const agentTabNow = () => bottomTab === 'core/agent' && !layout.hidden.includes('bottom');
const keepText = (r, text) => { r.text += text; if (r.text.length > RUN_TEXT) r.text = r.text.slice(-RUN_TEXT); };
// new words are added to the <pre> as they come; it is filled again from the kept text only once it holds half as much again as is kept
function appendRun(r, text) {
  const p = agentPre; if (!p || p.runId !== r.runId || !p.pre.isConnected || !agentTabNow()) return;
  const end = p.pre.scrollHeight - p.pre.scrollTop - p.pre.clientHeight < 24;   // following the end: stay there
  if (!p.len) p.pre.textContent = '';
  p.pre.append(text); p.len += text.length;
  if (p.len > RUN_TEXT * 1.5) { p.pre.textContent = r.text; p.len = r.text.length; }
  if (end) p.pre.scrollTop = p.pre.scrollHeight;
}
async function readRunLog(r) {
  try {
    const j = await json(`/api/agents/log?runId=${encodeURIComponent(r.runId)}&from=0`);
    r.text = ''; r.logLoaded = true;
    keepText(r, j.text || '');
  } catch { r.logLoaded = true; }
}
onEvent('agents/started', ({ runId, agent, label }) => { agentRuns.unshift({ runId, agent, label: label || agent, startedAt: Date.now(), endedAt: null, text: '', logLoaded: true, done: false }); agentSel = runId; log(`agent ${label || agent} started`); renderBottom(); refreshAgent(); });
onEvent('agents/output', ({ runId, text }) => { const r = runOf(runId); if (!r) return; keepText(r, text); appendRun(r, text); });
onEvent('agents/exit', ({ runId, code, reason }) => { const r = runOf(runId); if (r) { r.done = true; r.code = code; r.reason = reason; r.endedAt = Date.now(); trimRuns(); } log(`agent ${r?.label || runId} ended (${reason}${code === null || code === undefined ? '' : `, code ${code}`})`); renderBottom(); refreshAgent(); refreshAttention(); });
onEvent('agents/changed', () => refreshAgent());
// runs already going or recently finished when the page opened
json('/api/agents').then(async ({ running = [], recent = [] }) => {
  for (const x of running) if (!runOf(x.runId)) { const r = { runId: x.runId, agent: x.agent, label: x.label || x.agent, startedAt: x.startedAt || Date.now(), endedAt: null, text: '', logLoaded: false, done: false }; agentRuns.push(r); await readRunLog(r); agentSel ??= r.runId; }
  for (const x of recent) if (!runOf(x.runId)) { agentRuns.push({ runId: x.runId, agent: x.agent, label: x.label || x.agent, startedAt: x.startedAt || null, endedAt: x.endedAt || null, text: '', logLoaded: false, done: true, code: x.code, reason: x.reason }); agentSel ??= x.runId; }
  trimRuns();
  if (running.length || recent.length) { renderBottom(); refreshAgent(); }
}).catch(() => {});
setInterval(() => {
  if (agentPre && agentPre.timerEl && agentPre.timerEl.isConnected && agentPre.startedAt && !agentPre.done) {
    agentPre.timerEl.textContent = fmtDur(Date.now() - agentPre.startedAt);
  }
  if (jobStream && jobStream.timerEl && jobStream.timerEl.isConnected && jobStream.startedAt) {
    jobStream.timerEl.textContent = fmtDur(Date.now() - jobStream.startedAt);
  }
}, 1000);
function renderAgentTab(body) {
  if (!agentRuns.length) { agentPre = null; body.replaceChildren(h('p', { className: 'nf-muted', textContent: 'No agent has run yet. Send a job to your agent, or start one from the Agents screen.' })); return; }
  const r = runOf(agentSel) || agentRuns[0], state = (x) => (x.done ? `ended (${x.reason}${x.code === null || x.code === undefined ? '' : `, code ${x.code}`})` : 'working');
  const elapsed = r.startedAt ? fmtDur((r.done && r.endedAt ? r.endedAt : Date.now()) - r.startedAt) : '';
  const timerEl = h('span', { className: 'nf-muted', textContent: elapsed });
  const copyBtn = h('button', {
    type: 'button', className: 'nf-btn', textContent: 'Copy log',
    onclick: () => navigator.clipboard?.writeText(r.text || '').then(() => toast('Agent log copied')).catch(() => toast('Could not copy log', 'error')),
  });
  const pre = h('pre', { className: 'nf-log', textContent: !r.logLoaded ? 'Loading log…' : (r.text || 'No output yet.') });
  agentPre = { runId: r.runId, pre, len: r.text.length, timerEl, startedAt: r.startedAt, done: r.done };
  body.replaceChildren(h('div', { className: 'ag-row' },
    ...agentRuns.map((x) => h('button', { type: 'button', className: `nf-btn${x === r ? ' primary' : ''}`, textContent: `${x.label} · ${state(x)}`, onclick: () => { agentSel = x.runId; renderBottom(); } })),
    timerEl, copyBtn,
    ...(!r.done ? [h('button', { type: 'button', className: 'nf-btn danger', textContent: 'Stop', onclick: () => post('/api/agents/stop', { runId: r.runId }).catch((e) => toast(e.message, 'error')) })] : [])), pre);
  pre.scrollTop = pre.scrollHeight;
  if (!r.logLoaded) readRunLog(r).then(() => { if (agentPre && agentPre.runId === r.runId && agentPre.pre.isConnected) { agentPre.pre.textContent = r.text || 'No output yet.'; agentPre.len = r.text.length; agentPre.pre.scrollTop = agentPre.pre.scrollHeight; } });
}
function renderAgentsScreen(el) {
  // the cards are redrawn on every agent event; the Add form is made once and stays, so what is typed in it is kept
  const cards = h('div'), running = h('div'), bad = (t) => h('p', { style: 'color: var(--nf-error)', textContent: t });
  const id = h('input', { placeholder: 'id (lowercase, no spaces)' }), label = h('input', { placeholder: 'Name' }), cmd = h('textarea', { rows: 4, placeholder: 'One argument per line. The first line is the program.\nUse {brief}, {workdir} or {mcpConfig} on their own line where the agent needs them.' });
  const add = () => post('/api/agents/add', { id: id.value.trim(), label: label.value.trim() || id.value.trim(), command: cmd.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) }).then(() => { id.value = label.value = cmd.value = ''; draw(); }).catch((x) => toast(x.message, 'error'));
  const form = h('div', { className: 'plugin-row ag-form' }, h('h3', { textContent: 'Add another agent' }), id, label, cmd, h('div', { className: 'ag-row' }, h('button', { className: 'nf-btn', textContent: 'Add', onclick: add })));
  const notes = new Map();   // a Test's answer or error per agent: kept across redraws
  const draw = async () => {
    const { agents, running: runs } = await json('/api/agents');
    cards.replaceChildren(...agents.map((a) => {
      const t = a.tested, note = notes.get(a.id);
      return h('div', { className: 'plugin-row' }, h('h3', { textContent: `${a.label}${a.isDefault ? ' (default)' : ''}` }),
        h('p', { className: 'nf-muted', textContent: a.found ? `Found${a.version ? ` · ${a.version}` : ''}${a.ready ? ' · tested, ready' : ' · not ready: test it'}` : `Not found. ${a.help || ''}` }),
        ...(a.confined ? [] : [h('p', { className: 'nf-muted', textContent: "can write outside the model's folder" })]),
        h('div', { className: 'ag-row' },
          h('button', { className: 'nf-btn', textContent: 'Test', disabled: !a.found || note === 'testing', onclick: async () => { notes.set(a.id, 'testing'); draw(); try { await post('/api/agents/test', { id: a.id }); } catch (x) { toast(x.message, 'error'); } notes.delete(a.id); draw(); } }),
          h('button', { className: 'nf-btn', textContent: 'Make default', disabled: a.isDefault || !a.found, onclick: () => post('/api/agents/default', { id: a.id }).then(draw).catch((x) => toast(x.message, 'error')) }),
          ...(a.custom ? [h('button', { className: 'nf-btn', textContent: 'Remove', onclick: () => post('/api/agents/remove', { id: a.id }).then(draw).catch((x) => toast(x.message, 'error')) })] : [])),
        ...(note === 'testing' ? [h('p', { className: 'nf-muted', textContent: 'testing…' })] : t ? [t.ok ? h('p', { className: 'nf-muted', textContent: `It answered: ${t.answer}` }) : bad(t.error || 'The test failed.')] : []));
    }));
    running.replaceChildren(h('h3', { textContent: 'Running now' }), ...(runs.length ? runs.map((r) => h('div', { className: 'ag-row' }, h('span', { textContent: `${r.label || r.agent} · ${r.jobDir}` }), h('button', { className: 'nf-btn', textContent: 'Stop', onclick: () => post('/api/agents/stop', { runId: r.runId }).then(draw).catch((x) => toast(x.message, 'error')) }))) : [h('p', { className: 'nf-muted', textContent: 'Nothing is running.' })]));
  };
  el.replaceChildren(h('div', { className: 'doc-page' }, h('h2', { textContent: 'Agents' }),
    h('p', { className: 'nf-muted', textContent: 'The coding agents on this computer. Test one once; the workbench starts the default when a job needs it. An agent runs with your own account and settings.' }),
    cards, form, running));
  cards.append(h('p', { className: 'nf-muted', textContent: 'Looking for agents… (a slow program can take several seconds to report its version)' }));
  let last = 0; const redraw = () => { const n = ++last; draw().catch((e) => { if (n === last) cards.replaceChildren(bad(e.message)); }); };
  redraw();
  const subs = ['agents/changed', 'agents/started', 'agents/exit'].map((n) => onEvent(n, redraw)); return () => subs.forEach((x) => x.dispose());
}
// the top bar: the default agent and whether it is ready, the run in progress, or a watcher; a failed request shows "No agent ready"
let agentSeq = 0;
async function refreshAgent() {
  const n = ++agentSeq, a = await json('/api/agent').catch(() => ({ connected: false, ready: false }));
  if (n !== agentSeq) return;   // a newer answer is on its way or has been shown
  const el = $('agent'), run = agentRuns.find((r) => !r.done), label = a.label || a.default;
  el.classList.toggle('on', !!(a.ready || a.connected));
  el.classList.toggle('working', !!run);
  el.style.cursor = 'pointer';
  if (run) {
    el.textContent = `● Agent: ${label || run.agent} · working on ${run.label}`;
    el.title = 'Click to open live Agent output.';
    el.onclick = () => commands.execute('core/show-agent', { runId: run.runId }).catch(() => {});
  } else if (a.ready) {
    el.textContent = `● Agent: ${label} · ready${a.via === 'watcher' ? ' · watching' : ''}`;
    el.title = 'Jobs you send start this agent. Click to manage agents.';
    el.onclick = () => commands.execute('core/agents').catch(() => {});
  } else if (a.connected) {
    el.textContent = `● Agent: ${a.agent} · watching`;
    el.title = 'Jobs you send are picked up. Click to manage agents.';
    el.onclick = () => commands.execute('core/agents').catch(() => {});
  } else {
    el.textContent = '○ No agent ready';
    el.title = 'Click to find and test an agent.';
    el.onclick = () => commands.execute('core/agents').catch(() => {});
  }
}

// ---- the palette
function openPalette(initial = '') {
  if (document.querySelector('.palette')) return;
  const input = h('input', { placeholder: 'Type a command…', value: initial }), list = h('ul'), wrap = h('div', { className: 'palette' }, h('div', {}, input, list));
  const items = () => [...commands.list(), ...model.tools.map((t) => ({ id: `tool:${t.key}`, title: `Open tool: ${t.title}`, category: 'Tools', tool: t.key }))];
  let shown = [], at = 0;
  const run = async (item) => { close(); try { if (item.tool) await setTool(item.tool); else await commands.execute(item.id); } catch (e) { toast(e.message, 'error'); } };
  const draw = () => { shown = rank(items(), input.value).slice(0, 40).map((r) => r.item); at = Math.min(at, Math.max(0, shown.length - 1));
    list.replaceChildren(...shown.map((c, i) => h('li', { className: i === at ? 'on' : '', onclick: () => run(c) }, h('span', { textContent: c.title }), h('span', { className: 'cat', textContent: [c.category, c.keys && showKeys(parseKeys(c.keys, { mac }), { mac })].filter(Boolean).join('  ') })))); };
  const close = () => wrap.remove();
  input.addEventListener('input', () => { at = 0; draw(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { at = Math.min(at + 1, shown.length - 1); draw(); e.preventDefault(); } else if (e.key === 'ArrowUp') { at = Math.max(at - 1, 0); draw(); e.preventDefault(); } else if (e.key === 'Enter' && shown[at]) run(shown[at]); else if (e.key === 'Escape') close(); });
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  document.body.append(wrap); draw(); input.focus();
}
$('paletteOpen').textContent = `Search commands…   ${mac ? '⌘K' : 'Ctrl+K'}`;
$('paletteOpen').onclick = () => openPalette();

// ---- keys (including shortcuts forwarded from embedded same-origin iframes)
function runShortcutEvent(e, typing = false) {
  if (document.querySelector('.palette, dialog[open]')) return false;
  for (const c of commands.list()) {
    if (!c.keys) continue;
    let chord; try { chord = parseKeys(c.keys, { mac }); } catch { continue; }
    if (matches(chord, e) && (!typing || chord.ctrl || chord.meta)) {
      commands.execute(c.id).catch((err) => toast(err.message, 'error'));
      return true;
    }
  }
  return false;
}
addEventListener('keydown', (e) => {
  const typing = !!(e.target.closest && e.target.closest('input, textarea, select, [contenteditable]'));
  if (runShortcutEvent(e, typing)) e.preventDefault();
});
window.addEventListener('message', (e) => {
  if (e.origin !== location.origin || !e.data || e.data.type !== 'nf:shortcut') return;
  runShortcutEvent(e.data, false);
});

// ---- live updates
onEvent('plugins/changed', () => refreshPlugins().then(() => refreshAttention()));
onEvent('plugins/failed', ({ id, message }) => { log(`${id}: ${message}`); toast(`${id} was turned off: ${message}`, 'error'); unload(id); refreshPlugins(); });
onEvent('jobs/started', ({ id, label }) => {
  jobsRunning = true;
  selectedJobId = id || null;
  $('jobInd').textContent = `● ${label}`;
  $('jobInd').classList.add('on');
  if ($('jobStop')) $('jobStop').hidden = false;
  renderBottom();
});
onEvent('jobs/output', ({ id, label, step, totalSteps, stepLabel, elapsedMs, chunk }) => {
  if (jobsRunning && label) $('jobInd').textContent = `● ${label}${stepLabel ? ` · ${stepLabel}` : ''}`;
  if (jobStream && jobStream.id === id && jobStream.pre.isConnected && jobsTabNow()) {
    const pre = jobStream.pre;
    const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
    if (pre.textContent === 'Starting…') pre.textContent = '';
    pre.append(chunk || '');
    if (atEnd) pre.scrollTop = pre.scrollHeight;
    if (jobStream.stepEl && totalSteps) jobStream.stepEl.textContent = `Step ${Math.min((step ?? 0) + 1, totalSteps)}/${totalSteps}${stepLabel ? `: ${stepLabel}` : ''}`;
    if (jobStream.timerEl && typeof elapsedMs === 'number') jobStream.timerEl.textContent = fmtDur(elapsedMs);
  }
});
onEvent('jobs/done', ({ id, label, state }) => {
  jobsRunning = false;
  selectedJobId = id || selectedJobId;
  jobStream = null;
  $('jobInd').textContent = 'No jobs';
  $('jobInd').classList.remove('on');
  if ($('jobStop')) $('jobStop').hidden = true;
  toast(`${label}: ${state}`, state === 'done' ? '' : state === 'stopped' ? 'warn' : 'error');
  renderBottom();
});
onEvent('nfgames.forma-workflow/changed', () => refreshAttention());
// reload only when the editor now has another project than this page shows (a stale event must never loop)
let shownRoot = null;
onEvent('project/changed', ({ root }) => { if (root && root !== shownRoot) location.reload(); });
onEvent('services/confirm', (req) => { refreshAttention(); confirmAgentRequest(req); });
onEvent('services/started', ({ title, by }) => log(`${by === 'agent' ? 'agent' : 'you'}: ${title}…`));
onEvent('services/done', ({ title, ok, error }) => { log(`${title}: ${ok ? 'done' : `failed: ${error}`}`); if (!ok) toast(`${title} failed: ${error}`, 'error'); refreshAttention(); });

// ---- start
shownRoot = (await json('/api/projects').catch(() => ({ current: {} }))).current.root || null;
await refreshPlugins();
// Restore live job indicator if a job was already running when the page loaded
json('/api/job').then((j) => {
  if (j && j.state === 'running') {
    jobsRunning = true; selectedJobId = j.id;
    $('jobInd').textContent = `● ${j.label || j.kind}`; $('jobInd').classList.add('on');
    if ($('jobStop')) $('jobStop').hidden = false;
    renderBottom();
  }
}).catch(() => {});
// /?view=map (where /map and /viewer send a browser) opens that view's tab; Home otherwise
{ const asked = new URLSearchParams(location.search).get('view'); showView(VIEWS[asked] ? asked : 'home'); if (asked) history.replaceState(null, '', '/'); }
renderViews();
applyLayout(); renderLayout();
refreshAgent(); setInterval(refreshAgent, 15000);
refreshAttention(); setInterval(refreshAttention, 10000);
for (const r of (await json('/api/services/requests').catch(() => ({ requests: [] }))).requests) confirmAgentRequest(r);
window.__workbench = { callService, commands, selection, documents, get plugins() { return plugins; }, ensure, unload, openPalette, problems };
