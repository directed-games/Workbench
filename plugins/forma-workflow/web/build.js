// The Build tab: one build of a model in Forma. At the top its state (in words and colour), stage, cycles, mean score, the
// checkpoints switch, the cycle budget (raised only) and Stop; while it waits, the question with Approve and Send back. On the
// left the cycles, newest first; on the right the selected cycle: the references beside the lit renders, view by view, each
// view's score, forma-ref's compare sheet, and the script's change from the cycle before.
// Every render is shown at its own size, narrowed only by the column (CSS max-width); a click opens it whole. What the agent
// wrote (notes, errors, the script) is shown as text, never as markup. Images come through the plugin's /build/file route.
import { h, toast, confirmDialog } from '/shell/ui.js';
import { MAX_DIFF_LINES, lineDiff } from './diff.js';

const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];
const STATE = { working: ['Working', 'working'], 'needs-input': ['Waiting for you', 'waiting'], done: ['Done', 'done'], failed: ['Failed', 'failed'] };
const CONTEXT = 3;   // unchanged lines shown around a change
const firstLine = (t) => String(t ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
/** Sets attributes (aria-*, role) as attributes, which h() would set as properties. */
const attrs = (e, map) => { for (const [k, v] of Object.entries(map)) e.setAttribute(k, v); return e; };
const f3 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(3) : '–');

export function createBuildTab({ el, api, id, docId }) {
  const file = (path) => `/api/p/${api.id}/build/file?id=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`;
  const post = (path, body) => api.fetch(path, { method: 'POST', body: JSON.stringify({ id, ...body }) });
  let data = null, sel = null, gone = false, acting = false, loadError = null;
  // replaceChildren writes a null as the text "null": the parts left out are dropped first
  const put = (e, ...kids) => e.replaceChildren(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  const typed = { notes: '', add: '' };              // what is typed in the checkpoint box, kept across redraws
  const details = new Map(), rows = new Map();        // per cycle number: its detail and its row, made once (a cycle never changes)
  const scripts = new Map();                          // script path -> its text (a promise)
  let closeFull = null;

  // the frame: made once, so the list and the cycle keep their scroll positions across live redraws
  const top = h('div', { className: 'fw-top' }), ask = h('div', { className: 'fw-ask', hidden: true });
  const list = attrs(h('div', { className: 'fw-list', tabIndex: 0 }), { role: 'listbox', 'aria-label': 'Cycles, newest first' });
  const detail = attrs(h('div', { className: 'fw-detail' }), { 'aria-label': 'The selected cycle' });
  el.replaceChildren(h('div', { className: 'fw' }, top, ask, h('div', { className: 'fw-body' }, list, detail)));

  const cycles = () => (data ? data.status.cycles.filter((c) => c && typeof c === 'object') : []);
  const model = () => data.job.model;
  const refOf = (view) => (data.job.references || []).find((r) => r.endsWith(`/${view}.png`)) || null;
  const renderOf = (c, view) => (Array.isArray(c.renders) ? c.renders.find((r) => r.endsWith(`/lit/${view}.png`)) : null) || null;
  const btn = (text, onclick, { cls = '', disabled = false, title = '', label = '' } = {}) => attrs(h('button', { type: 'button', className: `nf-btn ${cls}`, textContent: text, onclick, disabled, title }), label ? { 'aria-label': label } : {});

  async function load() {
    try { data = await api.fetch(`/build?id=${encodeURIComponent(id)}`); loadError = null; }
    catch (e) { loadError = e.message; }
    if (gone) return;
    if (data) api.documents.setTitle(docId, `Build: ${data.job.draft?.name || data.job.model.slug}`);
    draw();
  }

  // ---- an image whole, over the tab: at its own size, scrolled when larger than the window
  function openFull(src, caption) {
    if (closeFull) closeFull();
    const was = document.activeElement;
    const close = () => { wrap.remove(); removeEventListener('keydown', key, true); closeFull = null; if (was && was.isConnected) was.focus(); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    const shut = btn('Close', close, { label: 'Close the image (Esc)' });
    const wrap = attrs(h('div', { className: 'fw-full' },
      h('div', { className: 'fw-full-bar' }, h('span', { className: 'fw-full-cap', textContent: caption }), h('span', { className: 'grow' }),
        Object.assign(h('a', { className: 'nf-btn', textContent: 'Open in a new tab', href: src }), { target: '_blank', rel: 'noopener' }), shut),
      h('div', { className: 'fw-full-body', onclick: (e) => { if (e.target === e.currentTarget) close(); } }, h('img', { src, alt: caption }))), { role: 'dialog', 'aria-modal': 'true', 'aria-label': caption });
    el.append(wrap); addEventListener('keydown', key, true); shut.focus();
    closeFull = close;
  }
  /** An image at its own size (the column narrows it, nothing else), a button that opens it whole. */
  const pic = (path, caption, cls = '') => h('button', { type: 'button', className: `fw-pic ${cls}`, title: `${caption}: click to see it whole`, onclick: () => openFull(file(path), caption) },
    h('img', { src: file(path), alt: caption, loading: 'lazy', decoding: 'async' }));
  const figure = (path, caption, missing) => h('figure', { className: 'fw-fig' }, path ? pic(path, caption) : h('div', { className: 'fw-none', textContent: missing }), h('figcaption', { textContent: caption }));

  // ---- the top: state, stage, cycles, mean, the switches, Stop
  async function act(fn, what) {
    if (acting) return;
    acting = true; draw();
    try { await fn(); } catch (e) { toast(`${what}: ${e.message}`, 'error'); }
    acting = false; await load();
  }
  function drawTop() {
    if (!data) { top.replaceChildren(h('p', { className: loadError ? 'fw-bad' : 'nf-muted', textContent: loadError ? `This build cannot be shown: ${loadError}` : 'Loading…' })); return; }
    const s = data.status, [word, cls] = STATE[s.state] || [s.state, 'failed'], all = cycles(), scored = all.filter((c) => typeof c.mean === 'number').at(-1), open = s.state === 'working' || s.state === 'needs-input';
    const name = data.job.draft?.name || model().slug;
    const sw = h('input', { type: 'checkbox', checked: data.job.checkpoints === true, disabled: !open || acting,
      onchange: (e) => act(() => post('/build/settings', { checkpoints: e.target.checked }), 'Stop at checkpoints') });
    const max = h('input', { type: 'number', min: data.max, max: 60, step: 1, value: data.max, disabled: !open || acting, className: 'fw-max' });
    attrs(sw, { role: 'switch' }); attrs(max, { 'aria-label': 'Cycles in all (can only be raised)' });
    max.onchange = () => { const v = Number(max.value); if (!Number.isInteger(v) || v <= data.max || v > 60) { toast(`Cycles can only be raised, up to 60 (it is ${data.max}).`, 'warn'); max.value = data.max; return; } act(() => post('/build/settings', { max: v }), 'Cycles'); };
    put(top,
      h('div', { className: 'fw-row' },
        h('h2', { textContent: name }),
        h('span', { className: `fw-state ${cls}`, textContent: word, title: `State: ${word}` }),
        h('span', { textContent: `Stage: ${s.stage}` }),
        h('span', { textContent: `Cycle ${all.length} of ${data.max}` }),
        h('span', { textContent: scored ? `Mean ${f3(scored.mean)}` : 'Mean –', title: 'forma-ref\'s overlap with the references, averaged over the views (1 is a perfect match)' }),
        h('span', { className: 'grow' }),
        h('label', { className: 'fw-switch' }, sw, ' Stop at checkpoints'),
        h('label', { className: 'fw-switch' }, 'Cycles ', max),
        btn('Agent output', () => api.commands.execute('core/show-agent', { runId: data.runId }), { title: 'The agent\'s words, live, in the Agent tab below', label: 'Open the agent\'s output in the Agent tab' }),
        btn('Stop', async () => { if (await confirmDialog('Stop this build?', 'The agent is stopped, a cycle that is running is cut off, and the build ends as failed. Its cycles and model stay.', 'Stop it')) act(() => post('/build/stop', {}), 'Stop'); },
          { cls: 'danger', disabled: !open || acting, label: 'Stop the build' })),
      data.cycling ? h('p', { className: 'fw-wait', textContent: `Cycle ${all.length + 1} is running: building the script, scoring it and rendering it lit.` }) : null,
      s.state === 'working' && !data.running && !data.cycling ? h('p', { className: 'nf-muted', textContent: 'Starting the agent…' }) : null,
      s.summary && s.state !== 'needs-input' ? h('p', { className: s.state === 'failed' ? 'fw-bad' : 'fw-summary', textContent: s.summary }) : null);
  }
  // ---- the checkpoint: the question, notes, cycles to add, Approve and Send back
  function drawAsk() {
    ask.hidden = !data || data.status.state !== 'needs-input';
    if (ask.hidden) return;
    const s = data.status, focus = ask.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const notes = h('textarea', { value: typed.notes, placeholder: 'What to change, or anything the agent should know (optional)', oninput: (e) => { typed.notes = e.target.value; } });
    notes.dataset.key = 'notes'; notes.setAttribute('aria-label', 'Notes for the agent');
    const add = h('input', { type: 'number', min: 0, max: 60 - data.max, step: 1, value: typed.add, placeholder: '0', className: 'fw-max', oninput: (e) => { typed.add = e.target.value; } });
    add.dataset.key = 'add'; add.setAttribute('aria-label', 'Cycles to add');
    const more = () => { const n = Number(typed.add || 0); return Number.isInteger(n) && n > 0 ? n : 0; };
    const done = () => { typed.notes = ''; typed.add = ''; };
    put(ask,
      h('p', { className: 'fw-question', textContent: s.question || 'The build is waiting for you.' }),
      s.summary ? h('p', { className: 'fw-summary', textContent: `The agent's summary: ${s.summary}` }) : null,
      h('label', { className: 'fw-label', textContent: 'Notes' }), notes,
      h('div', { className: 'fw-row' },
        h('label', { className: 'fw-switch' }, 'Cycles to add ', add),
        h('span', { className: 'grow' }),
        btn('Send back', () => act(async () => { if (more()) await post('/build/settings', { max: data.max + more() }); await post('/build/send-back', { notes: typed.notes }); done(); }, 'Send back'),
          { disabled: acting, title: 'The agent does more of the same stage, with your notes', label: 'Send back: more of the same stage, with your notes' }),
        btn('Approve and go on', () => act(async () => { await post('/build/approve', { notes: typed.notes, ...(more() ? { addCycles: more() } : {}) }); done(); }, 'Approve'),
          { cls: 'primary', disabled: acting, label: 'Approve and go on' })));
    if (focus) ask.querySelector(`[data-key="${focus}"]`)?.focus();
  }

  // ---- the cycles, newest first
  function row(c) {
    if (rows.has(c.n)) return rows.get(c.n);
    const failed = c.built === false, hero = renderOf(c, 'hero');
    const r = h('div', { className: `fw-cycle${failed ? ' failed' : ''}`, id: `fw-${docId}-c${c.n}`, onclick: () => choose(c.n) },
      hero ? h('img', { src: file(hero), alt: '', loading: 'lazy', decoding: 'async' }) : h('div', { className: 'fw-thumb-none', textContent: failed ? '✕' : '–' }),
      h('div', { className: 'fw-cycle-text' },
        h('div', { className: 'fw-cycle-head' }, h('b', { textContent: `Cycle ${c.n}` }), h('span', { textContent: ` · ${c.stage}` })),
        h('div', { className: failed ? 'fw-bad' : '', textContent: failed ? `Build failed: ${firstLine(c.error) || 'no message'}` : typeof c.mean === 'number' ? `Mean ${f3(c.mean)}` : 'Not scored' }),
        h('div', { className: 'nf-muted fw-cycle-note', textContent: firstLine(c.note) || '(no note)' })));
    attrs(r, { role: 'option' }); rows.set(c.n, r); return r;
  }
  function drawList() {
    const all = cycles();
    if (!all.length) { list.replaceChildren(h('p', { className: 'nf-muted fw-empty', textContent: data && data.status.state === 'working' ? 'No cycles yet: the agent is reading the references.' : 'No cycles.' })); list.removeAttribute('aria-activedescendant'); return; }
    const shown = [...all].reverse();
    if (!shown.some((c) => c.n === sel)) sel = shown[0].n;
    list.replaceChildren(...shown.map(row));
    for (const c of shown) { const r = rows.get(c.n), on = c.n === sel; r.classList.toggle('on', on); r.setAttribute('aria-selected', String(on)); }
    list.setAttribute('aria-activedescendant', `fw-${docId}-c${sel}`);
  }
  function choose(n, { focus = true } = {}) {
    sel = n; drawList(); drawDetail();
    rows.get(n)?.scrollIntoView({ block: 'nearest' });
    if (focus) list.focus();
  }
  list.addEventListener('keydown', (e) => {
    const shown = [...cycles()].reverse(), i = shown.findIndex((c) => c.n === sel);
    if (!shown.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const j = Math.max(0, Math.min(shown.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))); choose(shown[j].n); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); choose(shown[e.key === 'Home' ? 0 : shown.length - 1].n); }
    else if (e.key === 'Enter') {   // opens the cycle's render: the hero view, else the first there is
      e.preventDefault(); const c = shown[i], r = c && (renderOf(c, 'hero') || (c.renders || [])[0]);
      if (r) openFull(file(r), `Cycle ${c.n}: ${r.split('/').pop().replace(/\.png$/, '')}`); else toast(`Cycle ${c.n} has no render${c.built === false ? ': its build failed' : ''}.`, 'warn');
    }
  });

  // ---- the selected cycle
  const scriptText = (path) => { if (!scripts.has(path)) scripts.set(path, fetch(file(path)).then((r) => { if (!r.ok) throw new Error(`${r.status}`); return r.text(); })); return scripts.get(path); };
  function diffView(c, before) {
    const box = h('div', { className: 'fw-diff' }, h('p', { className: 'nf-muted', textContent: 'Comparing…' }));
    if (!c.script) { box.replaceChildren(h('p', { className: 'nf-muted', textContent: 'This cycle kept no script.' })); return box; }
    Promise.all([scriptText(c.script), before?.script ? scriptText(before.script) : Promise.resolve('')]).then(([now, was]) => {
      const a = was ? was.replace(/\r\n/g, '\n').split('\n') : [], b = now.replace(/\r\n/g, '\n').split('\n');
      if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) { box.replaceChildren(h('p', { className: 'nf-muted', textContent: 'Too long to compare here.' })); return; }
      const d = lineDiff(a, b), changed = d.filter(([op]) => op !== ' ').length;
      if (!changed) { box.replaceChildren(h('p', { className: 'nf-muted', textContent: 'The script did not change.' })); return; }
      // the changes with three lines of context; the unchanged stretches between them are counted
      const keep = d.map(([op], i) => op !== ' ' || d.slice(Math.max(0, i - CONTEXT), i + CONTEXT + 1).some(([o]) => o !== ' '));
      const lines = []; let skipped = 0, an = 0, bn = 0;
      d.forEach(([op, text], i) => {
        if (op !== '+') an++; if (op !== '-') bn++;
        if (!keep[i]) { skipped++; return; }
        if (skipped) { lines.push(h('div', { className: 'fw-skip', textContent: `… ${skipped} unchanged line${skipped === 1 ? '' : 's'}` })); skipped = 0; }
        lines.push(h('div', { className: `fw-line ${op === '+' ? 'add' : op === '-' ? 'del' : ''}` }, attrs(h('span', { className: 'fw-ln', textContent: op === '+' ? '' : String(an) }), { 'aria-hidden': 'true' }), attrs(h('span', { className: 'fw-ln', textContent: op === '-' ? '' : String(bn) }), { 'aria-hidden': 'true' }),
          h('span', { className: 'fw-op', textContent: op === '+' ? '+' : op === '-' ? '−' : ' ' }), h('span', { className: 'fw-code', textContent: text })));
      });
      if (skipped) lines.push(h('div', { className: 'fw-skip', textContent: `… ${skipped} unchanged line${skipped === 1 ? '' : 's'}` }));
      const adds = d.filter(([op]) => op === '+').length, dels = d.filter(([op]) => op === '-').length;
      box.replaceChildren(h('p', { className: 'nf-muted', textContent: `${adds} line${adds === 1 ? '' : 's'} added, ${dels} taken out${before ? ` since cycle ${before.n}` : ': the first cycle, so the whole script is new'}.` }), h('div', { className: 'fw-code-box' }, ...lines));
    }).catch((e) => box.replaceChildren(h('p', { className: 'fw-bad', textContent: `The script could not be read (${e.message}).` })));
    return box;
  }
  const placeText = (p) => {
    const at = Array.isArray(p.lo) && Array.isArray(p.hi) && typeof p.axes === 'string' ? ` at ${[...p.axes].map((ax, i) => `${ax} ${f3(p.lo[i])} to ${f3(p.hi[i])} m`).join(', ')}` : '';
    return `${p.view}: ${p.kind === 'missing' ? 'missing' : 'extra'} material, ${typeof p.share === 'number' ? `${(p.share * 100).toFixed(1)}% of the view` : 'some'}${at}`;
  };
  function cycleDetail(c) {
    if (details.has(c.n)) return details.get(c.n);
    const all = cycles(), before = all[all.findIndex((x) => x.n === c.n) - 1] || null, failed = c.built === false, hero = renderOf(c, 'hero'), concept = refOf('concept');
    const views = VIEWS.filter((v) => refOf(v) || renderOf(c, v));
    const open = h('div', { className: 'fw-open' });
    const box = h('div', { className: 'fw-cycle-detail' },
      h('div', { className: 'fw-row' }, h('h3', { textContent: `Cycle ${c.n} · ${c.stage}` }),
        h('span', { className: failed ? 'fw-bad' : '', textContent: failed ? 'Build failed' : `Mean ${f3(c.mean)}` }),
        h('span', { className: 'nf-muted', textContent: [typeof c.seconds === 'number' ? `${c.seconds} s` : '', c.at ? new Date(c.at).toLocaleString() : ''].filter(Boolean).join(' · ') }),
        h('span', { className: 'grow' }), open),
      h('p', { className: 'fw-note', textContent: c.note || '(no note)' }),
      failed ? h('div', { className: 'fw-error' }, h('p', { className: 'fw-bad', textContent: `Forma refused the script: ${firstLine(c.error) || 'no message'}` }), h('pre', { className: 'fw-pre', textContent: c.error || '' })) : null,
      ...(failed ? [] : [
        h('h4', { textContent: 'The references beside the lit renders' }),
        views.length ? h('div', { className: 'fw-views' }, ...views.map((v) => h('section', { className: 'fw-view' },
          h('div', { className: 'fw-row' }, h('b', { textContent: v }), h('span', { className: 'nf-muted', textContent: typeof c.scores?.[v] === 'number' ? `score ${f3(c.scores[v])}` : 'not scored' })),
          h('div', { className: 'fw-pair' }, figure(refOf(v), `${v}: reference`, 'No reference for this view'), figure(renderOf(c, v), `${v}: cycle ${c.n}, lit`, 'Not rendered'))))) : h('p', { className: 'nf-muted', textContent: 'This cycle has no renders of the reference views.' }),
        hero || concept ? h('div', { className: 'fw-pair' }, concept ? figure(concept, 'concept', '') : null, hero ? figure(hero, `hero: cycle ${c.n}, lit`, '') : null) : null,
        h('h4', { textContent: 'Compare sheet (forma-ref)' }),
        c.sheet ? figure(c.sheet, `compare sheet: cycle ${c.n}`, '') : h('p', { className: 'nf-muted', textContent: 'No compare sheet.' }),
        Array.isArray(c.places) && c.places.length ? h('div', {}, h('h4', { textContent: 'Where it is off' }), h('ul', { className: 'fw-places' }, ...c.places.map((p) => h('li', { textContent: placeText(p) })))) : null]),
      h('h4', { textContent: before ? `The script's change from cycle ${before.n}` : 'The script' }),
      diffView(c, before));
    box.fwOpen = open;
    details.set(c.n, box); return box;
  }
  function drawDetail() {
    const c = cycles().find((x) => x.n === sel);
    if (!c) { detail.replaceChildren(h('p', { className: 'nf-muted fw-empty', textContent: data ? 'No cycles yet: the agent is reading the references.' : '' })); return; }
    const box = cycleDetail(c), built = cycles().filter((x) => x.built !== false), current = built.at(-1), path = `${model().dir}/${model().slug}.glb`;
    put(box.fwOpen,
      current && current.n !== c.n ? h('span', { className: 'nf-muted', textContent: `The viewer shows the current model (cycle ${current.n}), not this cycle's.` }) : null,
      btn('Open in viewer', () => { if (window.nfWorkbench?.openView) window.nfWorkbench.openView('viewer', { model: path }); else window.open(`/viewer?model=${encodeURIComponent(path)}`, '_blank', 'noopener'); },
        { disabled: !current, title: current ? `Opens ${path}` : 'No cycle has built yet', label: current && current.n !== c.n ? 'Open the current model in the viewer' : 'Open this model in the viewer' }));
    if (detail.firstChild !== box) detail.replaceChildren(box);
  }

  function draw() {
    if (gone) return;
    drawTop();
    if (!data) { list.replaceChildren(); detail.replaceChildren(); ask.hidden = true; return; }
    drawAsk(); drawList(); drawDetail();
  }

  // live: every change of the build's state or cycles is an event; the tab reads the build again and keeps its place
  let pending = null;
  const sub = api.events.on('nfgames.forma-workflow/changed', (e) => {
    if (!e || e.id !== id) return;
    if (e.error) toast(`The agent did not start again: ${e.error}`, 'error');
    clearTimeout(pending); pending = setTimeout(load, 150);
  });
  draw(); load();
  return () => { gone = true; clearTimeout(pending); sub.dispose(); if (closeFull) closeFull(); };
}
