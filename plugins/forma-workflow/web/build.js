// The Build tab: one build of a model in Forma. At the top its state (in words and colour), stage, cycles, mean score, the
// checkpoints switch, the most cycles it may take (raised only) and Stop; while it waits, the question with Approve and Send
// back, one line once read. On the left a narrow list of the cycles, newest first (it folds away); on the right the selected
// cycle, one view at a time: the reference beside the lit render, each up to its own size, with a full-size comparison (side
// by side, flip, or a slider), or all the views at once; then forma-ref's places and the script's change from the cycle before.
// Renders are never scaled up, only narrowed to the pane (CSS max-width). What the agent wrote (notes, errors, the script)
// is shown as text, never as markup. Images come through the plugin's /build/file route.
import { h, toast, confirmDialog } from '/shell/ui.js';
import { MAX_DIFF_LINES, lineDiff } from './diff.js';

const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];
const STATE = { working: ['Working', 'working'], 'needs-input': ['Waiting for you', 'waiting'], done: ['Done', 'done'], failed: ['Failed', 'failed'] };
const MODES = [['side', 'Side by side'], ['flip', 'Flip'], ['slider', 'Slider']];
const CONTEXT = 3;   // unchanged lines shown around a change
const firstLine = (t) => String(t ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
/** Sets attributes (aria-*, role) as attributes, which h() would set as properties. */
const attrs = (e, map) => { for (const [k, v] of Object.entries(map)) e.setAttribute(k, v); return e; };
const f3 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(3) : '–');
const typing = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
const remembered = (key) => { try { return localStorage.getItem(key) === '1'; } catch { return false; } };
const remember = (key, on) => { try { if (on) localStorage.setItem(key, '1'); else localStorage.removeItem(key); } catch { /* private window: not kept */ } };

export function createBuildTab({ el, api, id, docId }) {
  // every picture and script comes from the workbench's own copies (by cycle and view, or the reference by name), never the model's folder
  const file = (q) => `/api/p/${api.id}/build/file?id=${encodeURIComponent(id)}&${q}`;
  const post = (path, body) => api.fetch(path, { method: 'POST', body: JSON.stringify({ id, ...body }) });
  let data = null, sel = null, view = null, gone = false, acting = false, loadError = null;
  // replaceChildren writes a null as the text "null": the parts left out are dropped first
  const put = (e, ...kids) => e.replaceChildren(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  const details = new Map(), rows = new Map();        // per cycle number: its detail and its row, made once (a cycle never changes)
  const shown = new Map();                             // "<n>|<view>" -> that view of that cycle, made once (an image is fetched once)
  const scripts = new Map();                           // script path -> its text (a promise; dropped when it fails, so it is asked again)
  const read = new Set();                              // the checkpoint questions already read: their box is one line
  let closeFull = null;

  // the frame: made once, so the list and the cycle keep their scroll positions across live redraws
  const FOLD = `fw-list-folded:${id}`;
  const top = h('div', { className: 'fw-top' }), ask = h('div', { className: 'fw-ask', hidden: true });
  const list = attrs(h('div', { className: 'fw-list', tabIndex: 0 }), { role: 'listbox', 'aria-label': 'Cycles, newest first' });
  const detail = attrs(h('div', { className: 'fw-detail', tabIndex: 0 }), { 'aria-label': 'The selected cycle: ← and → change the view' });
  const fold = h('button', { type: 'button', className: 'nf-btn ghost fw-fold' });
  const body = h('div', { className: 'fw-body' }, h('div', { className: 'fw-side' }, fold, list), detail);
  const setFold = (on) => { body.classList.toggle('folded', on); fold.textContent = on ? '»' : '«'; attrs(fold, { 'aria-label': on ? 'Show the cycles' : 'Hide the cycles', 'aria-expanded': String(!on) }); fold.title = on ? 'Show the cycles' : 'Hide the cycles'; };
  fold.onclick = () => { const on = !body.classList.contains('folded'); remember(FOLD, on); setFold(on); };
  setFold(remembered(FOLD));
  el.replaceChildren(h('div', { className: 'fw' }, top, ask, body));

  const cycles = () => (data ? data.status.cycles.filter((c) => c && typeof c === 'object') : []);
  const model = () => data.job.model;
  const refOf = (v) => ((data.job.references || []).some((r) => r.endsWith(`/${v}.png`)) ? file(`ref=${encodeURIComponent(v)}`) : null);
  const renderOf = (c, v) => (Array.isArray(c.renders) && c.renders.some((r) => r.endsWith(`/lit/${v}.png`)) ? file(`cycle=${c.n}&view=${encodeURIComponent(v)}`) : null);
  const sheetOf = (c) => (c.sheet ? file(`cycle=${c.n}&view=sheet`) : null), scriptOf = (c) => (c.script ? file(`cycle=${c.n}&view=script`) : null);
  /** The views a cycle can show, in order: the six sides that have a reference or a render, the hero, the compare sheet. */
  const viewsOf = (c) => (c.built === false ? [] : [...VIEWS.filter((v) => refOf(v) || renderOf(c, v)), ...(renderOf(c, 'hero') ? ['hero'] : []), ...(c.sheet ? ['sheet'] : [])]);
  /** A view's two pictures: the reference (the concept for the hero) and the cycle's lit render; the sheet is one picture. */
  const pairOf = (c, v) => (v === 'sheet' ? { a: null, b: sheetOf(c) ? { src: sheetOf(c), label: `compare sheet, cycle ${c.n}` } : null }
    : { a: (v === 'hero' ? refOf('concept') : refOf(v)) && { src: v === 'hero' ? refOf('concept') : refOf(v), label: v === 'hero' ? 'concept (reference)' : `${v}: reference` },
      b: renderOf(c, v) && { src: renderOf(c, v), label: `${v}: cycle ${c.n}, lit` } });
  const btn = (text, onclick, { cls = '', disabled = false, title = '', label = '' } = {}) => attrs(h('button', { type: 'button', className: `nf-btn ${cls}`, textContent: text, onclick, disabled, title }), label ? { 'aria-label': label } : {});

  async function load() {
    try { data = await api.fetch(`/build?id=${encodeURIComponent(id)}`); loadError = null; }
    catch (e) { loadError = e.message; }
    if (gone) return;
    if (data) api.documents.setTitle(docId, `Build: ${data.job.draft?.name || data.job.model.slug}`);
    draw();
  }

  // ---- a view whole, over the tab. With two pictures: side by side (both at their own size, scrolled together), flip
  // (one at a time: Space shows the other) or a slider (the reference wiped over the render). Esc closes.
  function openFull({ a, b, caption }) {
    if (closeFull) closeFull();
    const was = document.activeElement, both = !!(a && b);
    let mode = 'side', showing = 'b', at = 50;
    const stage = h('div', { className: 'fw-full-body' }), modes = attrs(h('div', { className: 'fw-seg' }), { role: 'radiogroup', 'aria-label': 'How to compare' });
    const img = (p) => h('img', { src: p.src, alt: p.label });
    const fig = (p) => h('figure', { className: 'fw-full-fig' }, img(p), h('figcaption', { textContent: p.label }));
    function drawStage() {
      for (const m of modes.children) { const on = m.dataset.mode === mode; m.classList.toggle('on', on); m.setAttribute('aria-checked', String(on)); }
      if (!both) { put(stage, fig(a || b)); return; }
      if (mode === 'side') { put(stage, h('div', { className: 'fw-full-side' }, fig(a), fig(b))); return; }
      if (mode === 'flip') {
        const p = showing === 'a' ? a : b;
        put(stage, h('p', { className: 'fw-full-hint', textContent: `${p.label}. Space shows the ${showing === 'a' ? 'render' : 'reference'}.` }), h('div', { className: 'fw-full-one' }, img(p)),
          btn(showing === 'a' ? 'Show the render' : 'Show the reference', () => { showing = showing === 'a' ? 'b' : 'a'; drawStage(); }, { cls: 'fw-flip' }));
        return;
      }
      // the slider: the render underneath, the reference over it up to the line, fitted to the render's size
      const over = img(a), under = img(b), range = attrs(h('input', { type: 'range', min: 0, max: 100, value: at, className: 'fw-range' }), { 'aria-label': 'Reference on the left, render on the right' });
      const wipe = () => { over.style.clipPath = `inset(0 ${100 - at}% 0 0)`; line.style.left = `${at}%`; };
      const line = h('div', { className: 'fw-wipe-line' }), box = h('div', { className: 'fw-wipe' }, under, over, line);
      range.oninput = () => { at = Number(range.value); wipe(); };
      box.onpointerdown = (e) => { box.setPointerCapture(e.pointerId); const move = (ev) => { const r = box.getBoundingClientRect(); at = Math.max(0, Math.min(100, ((ev.clientX - r.left) / r.width) * 100)); range.value = at; wipe(); }; move(e); box.onpointermove = move; box.onpointerup = () => { box.onpointermove = null; }; };
      wipe();
      put(stage, h('p', { className: 'fw-full-hint', textContent: `Left of the line: ${a.label}. Right: ${b.label}.` }), box, range);
    }
    for (const [m, label] of MODES) modes.append(attrs(h('button', { type: 'button', className: 'nf-btn fw-seg-b', textContent: label, onclick: () => { mode = m; drawStage(); } }), { role: 'radio', 'data-mode': m }));
    const close = () => { wrap.remove(); removeEventListener('keydown', key, true); closeFull = null; if (was && was.isConnected) was.focus(); };
    const key = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === ' ' && both && mode === 'flip' && !typing(e)) { e.preventDefault(); e.stopPropagation(); showing = showing === 'a' ? 'b' : 'a'; drawStage(); }
    };
    const shut = btn('Close', close, { label: 'Close (Esc)' });
    const wrap = attrs(h('div', { className: 'fw-full' },
      h('div', { className: 'fw-full-bar' }, h('span', { className: 'fw-full-cap', textContent: caption }), both ? modes : null, h('span', { className: 'grow' }),
        ...[a, b].filter(Boolean).map((p) => Object.assign(h('a', { className: 'nf-btn', textContent: both ? `Open the ${p === a ? 'reference' : 'render'} alone` : 'Open in a new tab', href: p.src }), { target: '_blank', rel: 'noopener' })), shut),
      stage), { role: 'dialog', 'aria-modal': 'true', 'aria-label': caption });
    stage.onclick = (e) => { if (e.target === stage) close(); };
    drawStage();
    el.append(wrap); addEventListener('keydown', key, true); shut.focus();
    closeFull = close;
  }
  const full = (c, v) => { const p = pairOf(c, v); if (p.a || p.b) openFull({ ...p, caption: `Cycle ${c.n} · ${v}` }); else toast(`Cycle ${c.n} has no picture of ${v}.`, 'warn'); };

  // ---- the top: state, stage, cycles, mean, the switches, Stop
  async function act(fn, what) {
    if (acting) return;
    acting = true; draw();
    try { await fn(); } catch (e) { toast(`${what}: ${e.message}`, 'error'); }
    acting = false; await load();
  }
  async function clearRun() {
    const pid = data?.stale;
    if (await confirmDialog('Is the agent gone?', `This build's run.json names pid ${pid}, and a process with that number is running. Clear it only when you know it is not the build's agent (the machine was restarted, say). Nothing is stopped; Resume then starts a new agent.`, 'Clear it'))
      act(() => post('/build/clear-run', {}), 'Clear');
  }
  function drawTop() {
    if (!data) { top.replaceChildren(h('p', { className: loadError ? 'fw-bad' : 'nf-muted', textContent: loadError ? `This build cannot be shown: ${loadError}` : 'Loading…' })); return; }
    const s = data.status, [word, cls] = STATE[s.state] || [s.state, 'failed'], all = cycles(), scored = all.filter((c) => typeof c.mean === 'number').at(-1), open = s.state === 'working' || s.state === 'needs-input';
    const settable = open || s.state === 'failed';   // a failed build takes more cycles and the switch, for its Resume
    const name = data.job.draft?.name || model().slug;
    const sw = h('input', { type: 'checkbox', checked: data.job.checkpoints === true, disabled: !settable || acting,
      onchange: (e) => act(() => post('/build/settings', { checkpoints: e.target.checked }), 'Stop at checkpoints') });
    const max = h('input', { type: 'number', min: data.max, max: 60, step: 1, value: data.max, disabled: !settable || acting, className: 'fw-max' });
    attrs(sw, { role: 'switch' }); attrs(max, { 'aria-label': 'Max cycles (can only be raised)' });
    max.onchange = () => { const v = Number(max.value); if (!Number.isInteger(v) || v <= data.max || v > 60) { toast(`Max cycles can only be raised, up to 60 (it is ${data.max}).`, 'warn'); max.value = data.max; return; } act(() => post('/build/settings', { max: v }), 'Max cycles'); };
    put(top,
      h('div', { className: 'fw-row' },
        h('h2', { textContent: name }),
        h('span', { className: `fw-state ${cls}`, textContent: word, title: `State: ${word}` }),
        h('span', { textContent: `Stage: ${s.stage}` }),
        h('span', { textContent: `Cycle ${all.length} of ${data.max}` }),
        h('span', { textContent: scored ? `Mean ${f3(scored.mean)}` : 'Mean –', title: 'forma-ref\'s overlap with the references, averaged over the views (1 is a perfect match)' }),
        h('span', { className: 'grow' }),
        h('label', { className: 'fw-switch' }, sw, ' Stop at checkpoints'),
        h('label', { className: 'fw-switch' }, 'Max cycles ', max),
        data.resumable ? btn('Resume', () => act(() => post('/build/resume', {}), 'Resume'), { cls: 'primary fw-resume', disabled: acting, title: 'Starts the agent again, with the brief and what happened so far; it carries on from the files', label: 'Resume the build: start the agent again' }) : null,
        btn('Agent output', () => api.commands.execute('core/show-agent', { runId: data.runId }), { disabled: !data.runId, title: data.runId ? 'The agent\'s words, live, in the Agent tab below' : 'No agent is running', label: 'Open the agent\'s output in the Agent tab' }),
        btn('Stop', async () => { if (await confirmDialog('Stop this build?', 'The agent is stopped, a cycle that is running is cut off, and the build ends as failed. Its cycles and model stay.', 'Stop it')) act(() => post('/build/stop', {}), 'Stop'); },
          { cls: 'danger', disabled: !open || acting, label: 'Stop the build' })),
      data.cycling ? h('p', { className: 'fw-wait', textContent: `Cycle ${all.length + 1} is running: building the script, scoring it and rendering it lit.` }) : null,
      // a live pid named in run.json that is no agent of this workbench: from before a restart, or a pid reused after a reboot.
      // The user who knows it is gone clears it (nothing is stopped), and Resume is offered
      data.stale && !data.running && !data.cycling ? h('p', { className: 'nf-muted fw-stale' }, `An agent from before the restart may still be running on this build (pid ${data.stale}): wait for it to end, then resume. `,
        btn('The agent is gone? Clear it', clearRun, { cls: 'fw-clear', disabled: acting, title: 'Forgets that agent (nothing is stopped), so the build can be resumed', label: 'The agent is gone? Clear it' })) : null,
      // working with no agent: starting, or gone (Resume)
      s.state === 'working' && !data.running && !data.cycling && !data.stale ? h('p', { className: 'nf-muted', textContent: data.resumable ? 'The agent is not running: Resume starts it again.' : 'Starting the agent…' }) : null,
      s.state === 'failed' && data.resumable ? h('p', { className: 'nf-muted', textContent: `${data.left} cycle${data.left === 1 ? ' is' : 's are'} left: Resume starts the agent again, carrying on from the files.` }) : null,
      s.state === 'failed' && !data.resumable && data.left <= 0 ? h('p', { className: 'nf-muted', textContent: 'No cycles are left: raise Max cycles to resume it.' }) : null,
      // a later build of the same model, say: going on here would write over its cycle folders
      s.state === 'failed' && !data.resumable && data.left > 0 && !data.stale && data.whyNot ? h('p', { className: 'nf-muted fw-why-not', textContent: data.whyNot }) : null,
      s.summary && s.state !== 'needs-input' ? h('p', { className: s.state === 'failed' ? 'fw-bad' : 'fw-summary', textContent: s.summary }) : null);
  }

  // ---- the checkpoint: the question, notes, cycles to add, Approve and Send back. Made once and patched, so what is typed
  // (and the caret) stays; one line once the question is read (a click on it opens it again); the notes grow on focus.
  const q = h('button', { type: 'button', className: 'fw-question' }), summary = h('p', { className: 'fw-summary' });
  const notes = attrs(h('textarea', { className: 'fw-notes', rows: 1, placeholder: 'Notes for the agent: what to change (optional)' }), { 'aria-label': 'Notes for the agent' });
  const add = attrs(h('input', { type: 'number', min: 0, step: 1, placeholder: '0', className: 'fw-max' }), { 'aria-label': 'Add cycles' });
  const more = () => { const n = Number(add.value || 0); return Number.isInteger(n) && n > 0 ? n : 0; };
  const clear = () => { notes.value = ''; add.value = ''; notes.classList.remove('filled'); };
  notes.oninput = () => notes.classList.toggle('filled', !!notes.value);
  const back = btn('Send back', () => act(async () => { if (more()) await post('/build/settings', { max: data.max + more() }); await post('/build/send-back', { notes: notes.value }); clear(); }, 'Send back'),
    { title: 'The agent does more of the same stage, with your notes', label: 'Send back: more of the same stage, with your notes' });
  const go = btn('Approve and go on', () => act(async () => { await post('/build/approve', { notes: notes.value, ...(more() ? { addCycles: more() } : {}) }); clear(); }, 'Approve'), { cls: 'primary', label: 'Approve and go on' });
  /** What approving does now: Finish (no cycles left and none added, or the agent finished), Add cycles and go on, or Approve and go on. */
  const goWord = () => { go.textContent = more() ? 'Add cycles and go on' : data && (data.left <= 0 || data.final === 'finish') ? 'Finish' : 'Approve and go on'; go.setAttribute('aria-label', go.textContent); };
  add.oninput = goWord;
  ask.append(h('div', { className: 'fw-ask-line' }, q, notes, h('label', { className: 'fw-switch' }, 'Add cycles ', add), back, go), summary);
  const askKey = () => `${data.status.question}|${cycles().length}`;
  q.onclick = () => { if (ask.classList.contains('short')) { read.delete(askKey()); ask.classList.remove('short'); } else { read.add(askKey()); ask.classList.add('short'); } };
  function drawAsk() {
    ask.hidden = !data || data.status.state !== 'needs-input';
    if (ask.hidden) return;
    const s = data.status;
    q.textContent = q.title = s.question || 'The build is waiting for you.';   // the whole question in the title too, for when it is one line
    summary.textContent = s.summary ? `The agent's summary: ${s.summary}` : ''; summary.hidden = !s.summary;
    add.max = String(Math.max(0, 60 - data.max)); back.disabled = go.disabled = acting; goWord();
    ask.classList.toggle('short', read.has(askKey()));
  }
  /** The question has been read once the user goes on to the cycles (picks one, or steps through the views): its box becomes
   *  one line. Never on a pointer press, which would move what is under the pointer before the click lands. */
  const readAsk = () => { if (data && data.status.state === 'needs-input' && !read.has(askKey())) { read.add(askKey()); ask.classList.add('short'); } };

  // ---- the cycles, newest first: n, stage, mean and a small hero; the note is in the title (and in the detail)
  function row(c) {
    if (rows.has(c.n)) return rows.get(c.n);
    const failed = c.built === false, hero = renderOf(c, 'hero');
    const r = h('div', { className: `fw-cycle${failed ? ' failed' : ''}`, id: `fw-${docId}-c${c.n}`, title: failed ? `Build failed: ${firstLine(c.error) || 'no message'}` : firstLine(c.note) || '(no note)', onclick: () => choose(c.n) },
      hero ? h('img', { src: hero, alt: '', loading: 'lazy', decoding: 'async' }) : h('div', { className: 'fw-thumb-none', textContent: failed ? '✕' : '–' }),
      h('div', { className: 'fw-cycle-text' },
        h('div', { className: 'fw-cycle-head' }, h('b', { textContent: `Cycle ${c.n}` })),
        h('div', { className: 'nf-muted', textContent: c.stage }),
        h('div', { className: failed ? 'fw-bad fw-cycle-err' : '', textContent: failed ? `Failed: ${firstLine(c.error) || 'no message'}` : typeof c.mean === 'number' ? `Mean ${f3(c.mean)}` : 'Not scored' })));
    attrs(r, { role: 'option' }); rows.set(c.n, r); return r;
  }
  function drawList() {
    const all = cycles();
    if (!all.length) { list.replaceChildren(h('p', { className: 'nf-muted fw-empty', textContent: data && data.status.state === 'working' ? 'No cycles yet: the agent is reading the references.' : 'No cycles.' })); list.removeAttribute('aria-activedescendant'); return; }
    const newest = [...all].reverse();
    if (!newest.some((c) => c.n === sel)) sel = newest[0].n;
    list.replaceChildren(...newest.map(row));
    for (const c of newest) { const r = rows.get(c.n), on = c.n === sel; r.classList.toggle('on', on); r.setAttribute('aria-selected', String(on)); }
    list.setAttribute('aria-activedescendant', `fw-${docId}-c${sel}`);
  }
  function choose(n, { focus = true } = {}) {
    sel = n; readAsk(); drawList(); drawDetail();
    rows.get(n)?.scrollIntoView({ block: 'nearest' });
    if (focus) list.focus();
  }
  list.addEventListener('keydown', (e) => {
    const newest = [...cycles()].reverse(), i = newest.findIndex((c) => c.n === sel);
    if (!newest.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const j = Math.max(0, Math.min(newest.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))); choose(newest[j].n); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); choose(newest[e.key === 'Home' ? 0 : newest.length - 1].n); }
    else if (e.key === 'Enter') {   // the selected view of this cycle, whole
      e.preventDefault(); const c = newest[i]; if (!c) return;
      const vs = viewsOf(c), v = vs.includes(view) ? view : vs[0];
      if (v) full(c, v); else toast(`Cycle ${c.n} has no render${c.built === false ? ': its build failed' : ''}.`, 'warn');
    }
  });
  detail.addEventListener('keydown', (e) => {   // ← and → step through the views (All is the last)
    if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || typing(e) || e.target.closest('.fw-code-box')) return;
    const c = cycles().find((x) => x.n === sel), vs = c ? [...viewsOf(c), ...(viewsOf(c).length > 1 ? ['all'] : [])] : [];
    if (!vs.length) return;
    e.preventDefault();
    const i = Math.max(0, vs.indexOf(view)), j = (i + (e.key === 'ArrowRight' ? 1 : -1) + vs.length) % vs.length;
    view = vs[j]; readAsk(); drawDetail();
  });

  // ---- the selected cycle
  const scriptText = (path) => {
    if (!scripts.has(path)) scripts.set(path, fetch(path).then((r) => { if (!r.ok) throw new Error(`${r.status}`); return r.text(); }).catch((e) => { scripts.delete(path); throw e; }));
    return scripts.get(path);
  };
  function diffView(c, before, slot) {
    const box = h('div', { className: 'fw-diff' }, h('p', { className: 'nf-muted', textContent: 'Comparing…' }));
    slot.failed = false;
    if (!c.script) { box.replaceChildren(h('p', { className: 'nf-muted', textContent: 'This cycle kept no script.' })); return box; }
    Promise.all([scriptText(scriptOf(c)), before?.script ? scriptText(scriptOf(before)) : Promise.resolve('')]).then(([now, was]) => {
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
    }).catch((e) => { slot.failed = true; box.replaceChildren(h('p', { className: 'fw-bad', textContent: `The script could not be read (${e.message}). It is asked for again when this cycle is shown again.` })); });
    return box;
  }
  const placeText = (p) => {
    // forma-ref gives the axes as a list (['y', 'z']); a string ('yz') reads the same
    const axes = Array.isArray(p.axes) ? p.axes.map(String) : typeof p.axes === 'string' ? [...p.axes] : null;
    const at = Array.isArray(p.lo) && Array.isArray(p.hi) && axes ? ` at ${axes.map((ax, i) => `${ax} ${f3(p.lo[i])} to ${f3(p.hi[i])} m`).join(', ')}` : '';
    return `${p.view}: ${p.kind === 'missing' ? 'missing' : 'extra'} material, ${typeof p.share === 'number' ? `${(p.share * 100).toFixed(1)}% of the view` : 'some'}${at}`;
  };
  /** A picture at its own size (the pane narrows it, nothing else) that opens the view whole; a failed one is made again next time. */
  const pic = (p, onOpen, key) => {
    const img = h('img', { src: p.src, alt: p.label, decoding: 'async' });
    img.onerror = () => shown.delete(key);
    return h('figure', { className: 'fw-fig' }, attrs(h('button', { type: 'button', className: 'fw-pic', title: `${p.label}: click to compare at full size`, onclick: onOpen }, img), { 'aria-label': `${p.label}: compare at full size` }), h('figcaption', { textContent: p.label }));
  };
  const none = (text) => h('figure', { className: 'fw-fig' }, h('div', { className: 'fw-none', textContent: text }));
  const score = (c, v) => (typeof c.scores?.[v] === 'number' ? `score ${f3(c.scores[v])}` : v === 'hero' || v === 'sheet' ? '' : 'not scored');
  /** One view of one cycle: the reference beside the render, each up to its own size, filling the pane between them. */
  function single(c, v) {
    const key = `${c.n}|${v}`;
    if (shown.has(key)) return shown.get(key);
    const p = pairOf(c, v), open = () => full(c, v);
    const e = h('section', { className: `fw-single${v === 'sheet' ? ' fw-sheet' : ''}` },
      h('div', { className: 'fw-row' }, h('b', { textContent: v === 'sheet' ? 'compare sheet (forma-ref)' : v }), h('span', { className: 'nf-muted', textContent: score(c, v) }), h('span', { className: 'grow' }),
        btn('Compare at full size', open, { label: `Compare ${v} at full size` })),
      h('div', { className: 'fw-pair' }, ...(v === 'sheet' ? [p.b ? pic(p.b, open, key) : none('No compare sheet')]
        : [p.a ? pic(p.a, open, key) : none(v === 'hero' ? 'No concept image' : 'No reference for this view'), p.b ? pic(p.b, open, key) : none('Not rendered')])));
    shown.set(key, e); return e;
  }
  /** All the views of a cycle, smaller; a view's name picks it. */
  function every(c) {
    const key = `${c.n}|all`;
    if (shown.has(key)) return shown.get(key);
    const e = h('div', { className: 'fw-all' }, ...viewsOf(c).map((v) => {
      const p = pairOf(c, v), open = () => full(c, v);
      return h('section', { className: 'fw-view' },
        h('div', { className: 'fw-row' }, btn(v, () => { view = v; drawDetail(); }, { cls: 'ghost', label: `Show ${v} alone` }), h('span', { className: 'nf-muted', textContent: score(c, v) })),
        h('div', { className: 'fw-pair' }, ...[p.a, p.b].filter(Boolean).map((x) => pic(x, open, key))));
    }));
    shown.set(key, e); return e;
  }
  function cycleDetail(c) {
    if (details.has(c.n)) {   // a script that could not be read is asked for again
      const d = details.get(c.n);
      if (d.diffSlot.failed) { const all = cycles(); d.diffSlot.replaceChildren(diffView(c, all[all.findIndex((x) => x.n === c.n) - 1] || null, d.diffSlot)); }
      return d;
    }
    const all = cycles(), before = all[all.findIndex((x) => x.n === c.n) - 1] || null, failed = c.built === false;
    const open = h('div', { className: 'fw-open' }), seg = attrs(h('div', { className: 'fw-seg' }), { role: 'radiogroup', 'aria-label': 'The view shown (← and →)' }), viewSlot = h('div', { className: 'fw-view-slot' }), diffSlot = h('div', {});
    diffSlot.append(diffView(c, before, diffSlot));
    const box = h('div', { className: 'fw-cycle-detail' },
      h('div', { className: 'fw-row' }, h('h3', { textContent: `Cycle ${c.n} · ${c.stage}` }),
        h('span', { className: failed ? 'fw-bad' : '', textContent: failed ? 'Build failed' : `Mean ${f3(c.mean)}` }),
        h('span', { className: 'nf-muted', textContent: [typeof c.seconds === 'number' ? `${c.seconds} s` : '', typeof c.times?.render === 'number' ? `renders ${c.times.render} s` : '', c.at ? new Date(c.at).toLocaleString() : ''].filter(Boolean).join(' · '),
          title: c.times ? `build ${c.times.build} s, score ${c.times.score} s, lit renders ${c.times.render} s (seven views; on the CPU they take minutes)` : '' }),
        h('span', { className: 'grow' }), open),
      h('p', { className: 'fw-note', textContent: c.note || '(no note)' }),
      // the references stand on shading or a floor: the scores are rough
      typeof c.background === 'string' && c.background ? h('p', { className: 'fw-bad fw-background', textContent: c.background }) : null,
      failed ? h('div', { className: 'fw-error' }, h('p', { className: 'fw-bad', textContent: `Forma refused the script: ${firstLine(c.error) || 'no message'}` }), h('pre', { className: 'fw-pre', textContent: c.error || '' })) : null,
      failed ? null : seg, failed ? null : viewSlot,
      Array.isArray(c.places) && c.places.length ? h('div', {}, h('h4', { textContent: 'Where it is off' }), h('ul', { className: 'fw-places' }, ...c.places.map((p) => h('li', { textContent: placeText(p) })))) : null,
      h('h4', { textContent: before ? `The script's change from cycle ${before.n}` : 'The script' }), diffSlot);
    Object.assign(box, { open, seg, viewSlot, diffSlot });
    details.set(c.n, box); return box;
  }
  function drawViews(c, box) {
    const vs = viewsOf(c), choices = [...vs, ...(vs.length > 1 ? ['all'] : [])];
    if (!vs.length) { put(box.seg); put(box.viewSlot, h('p', { className: 'nf-muted', textContent: 'This cycle has no renders.' })); return; }
    if (!choices.includes(view)) view = vs[0];
    put(box.seg, ...choices.map((v) => {
      const b = attrs(h('button', { type: 'button', className: `nf-btn fw-seg-b${v === view ? ' on' : ''}`, textContent: v === 'all' ? 'All' : v, onclick: () => { view = v; drawDetail(); detail.focus({ preventScroll: true }); } }), { role: 'radio', 'aria-checked': String(v === view), 'data-view': v });
      b.tabIndex = v === view ? 0 : -1; return b;
    }));
    const e = view === 'all' ? every(c) : single(c, view);
    if (box.viewSlot.firstChild !== e) box.viewSlot.replaceChildren(e);
  }
  function drawDetail() {
    const c = cycles().find((x) => x.n === sel);
    if (!c) { detail.replaceChildren(h('p', { className: 'nf-muted fw-empty', textContent: data ? 'No cycles yet: the agent is reading the references.' : '' })); return; }
    const box = cycleDetail(c), built = cycles().filter((x) => x.built !== false), current = built.at(-1), path = `${model().dir}/${model().slug}.glb`;
    put(box.open,
      current && current.n !== c.n ? h('span', { className: 'nf-muted', textContent: `The viewer shows the current model (cycle ${current.n}), not this cycle's.` }) : null,
      btn('Open in viewer', () => { if (window.nfWorkbench?.openView) window.nfWorkbench.openView('viewer', { model: path }); else window.open(`/viewer?model=${encodeURIComponent(path)}`, '_blank', 'noopener'); },
        { disabled: !current, title: current ? `Opens ${path}` : 'No cycle has built yet', label: current && current.n !== c.n ? 'Open the current model in the viewer' : 'Open this model in the viewer' }));
    if (c.built !== false) drawViews(c, box);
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
