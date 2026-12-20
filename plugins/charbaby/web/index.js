// Charbaby plugin: lightweight character list rail panel + full-bleed Character Studio document tab.
// Zero raw innerHTML for dynamic values; uses Workbench --nf-* tokens throughout.
import { h } from '/shell/ui.js';

export function activate(api) {
  const base = `/api/p/${api.id}`;
  const fileUrl = (p) => `${base}/file?path=${encodeURIComponent(p)}`;

  async function publishCharacter({ dir, glbPath, slug }) {
    const res = await api.fetch('/publish', {
      method: 'POST',
      body: JSON.stringify({ dir, glbPath, slug }),
    });
    api.ui.toast(`Published to ${res.path}${res.refsWritten ? ` (+${res.refsWritten} refs)` : ''}`);
    if (window.nfWorkbench?.openView) {
      window.nfWorkbench.openView('viewer', { model: res.path });
    }
    return res;
  }

  function openStudioTab(args = {}) {
    const title = args?.name ? `Character Studio: ${args.name}` : 'Character Studio';
    const uri = args?.dir ? `charbaby:${args.dir}` : 'charbaby:studio';
    return api.documents.open({ title, editor: 'studio', uri });
  }

  async function checkDirectedKit() {
    try {
      const r = await fetch('/directed-kit/src/index.js');
      return r.ok;
    } catch {
      return false;
    }
  }

  // ---- 1. Lightweight rail panel (260px side panel): quick launch + character list
  function renderRail(container) {
    let gone = false;
    const statusEl = h('p', { className: 'nf-muted', style: 'margin:0;font-size:12px', textContent: 'Checking charbaby…' });
    const listEl = h('div', { style: 'display:grid;gap:6px' }, h('p', { className: 'nf-muted', textContent: 'Loading characters…' }));

    const openBtn = h('button', {
      type: 'button',
      className: 'nf-btn primary',
      style: 'width:100%',
      textContent: 'Open Character Studio',
      onclick: () => openStudioTab(),
    });
    const refreshBtn = h('button', {
      type: 'button',
      className: 'nf-btn',
      style: 'width:100%',
      textContent: 'Refresh list',
      onclick: () => load(),
    });

    container.replaceChildren(
      h('div', { style: 'display:grid;gap:8px;padding-top:4px' },
        openBtn,
        statusEl,
        h('div', { style: 'display:flex;justify-content:space-between;align-items:center' },
          h('strong', { style: 'font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--nf-dim)', textContent: 'Characters' })
        ),
        listEl,
        refreshBtn
      )
    );

    async function load() {
      fetch(`${base}/status`).then((r) => r.json()).then((d) => {
        if (gone) return;
        statusEl.textContent = d.ok
          ? `Ready · Blender: ${d.doctor?.blender || '?'}`
          : `Unavailable: ${d.error || 'set charbabyDir in Settings'}`;
      }).catch((e) => { if (!gone) statusEl.textContent = `Status error: ${e.message}`; });

      try {
        const d = await fetch(`${base}/projects`).then((r) => r.json());
        if (gone) return;
        const projects = d.projects || [];
        if (!projects.length) {
          listEl.replaceChildren(h('p', { className: 'nf-muted', style: 'font-size:12px;margin:0', textContent: 'No characters built yet. Open Character Studio to start a build.' }));
          return;
        }
        listEl.replaceChildren(...projects.map((p) => {
          const pubBtn = h('button', {
            type: 'button',
            className: 'nf-btn',
            style: 'font-size:11px;padding:2px 7px',
            textContent: 'Publish → models/',
            title: 'Copy GLB and refs into models/characters/<slug>/ and open in Models Viewer',
            onclick: async () => {
              pubBtn.disabled = true;
              pubBtn.textContent = 'Publishing…';
              try {
                await publishCharacter({ dir: p.dir, slug: p.name });
              } catch (e) {
                api.ui.toast(e.message, 'error');
              } finally {
                pubBtn.disabled = false;
                pubBtn.textContent = 'Publish → models/';
              }
            },
          });
          return h('div', { style: 'padding:7px 8px;border:1px solid var(--nf-line);border-radius:var(--nf-radius);background:var(--nf-raised);display:grid;gap:5px' },
            h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px' },
              h('b', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px', textContent: p.name }),
              h('nf-tag', { textContent: p.source })
            ),
            h('div', { style: 'display:flex;gap:4px;flex-wrap:wrap' },
              h('button', {
                type: 'button',
                className: 'nf-btn',
                style: 'font-size:11px;padding:2px 7px',
                textContent: 'Open Studio',
                onclick: () => openStudioTab({ name: p.name, dir: p.dir }),
              }),
              pubBtn
            )
          );
        }));
      } catch (e) {
        if (!gone) listEl.replaceChildren(h('p', { className: 'nf-muted', textContent: e.message }));
      }
    }

    load();
    return () => { gone = true; };
  }

  // ---- 2. Full-bleed document tab editor: WebGPU Studio + collapsible Build/Review/Publish tools
  function renderStudioDoc(container, doc) {
    let gone = false;
    let curInspect = null;
    let pendingPin = null;
    const initialDir = doc.uri && doc.uri.startsWith('charbaby:') && doc.uri !== 'charbaby:studio' ? doc.uri.slice(9) : '';

    const statusEl = h('span', { className: 'nf-muted', style: 'font-size:12px', textContent: 'Checking engines…' });
    const stageWrap = h('div', { style: 'background:var(--nf-panel);border:1px solid var(--nf-line);border-radius:var(--nf-radius);overflow:hidden;min-height:420px;flex:1 1 560px;display:flex;flex-direction:column' });

    const publishTopBtn = h('button', {
      type: 'button',
      className: 'nf-btn primary',
      textContent: 'Publish to project models/',
      title: 'Copy the selected character GLB and refs into models/characters/<slug>/ and open in Models Viewer',
      onclick: async () => {
        if (!curInspect?.runDir) {
          api.ui.toast('Select a character project below first.', 'warn');
          return;
        }
        publishTopBtn.disabled = true;
        publishTopBtn.textContent = 'Publishing…';
        try {
          const slug = projSel.selectedOptions[0]?.dataset?.name || '';
          await publishCharacter({ dir: curInspect.runDir, slug });
        } catch (e) {
          api.ui.toast(e.message, 'error');
        } finally {
          publishTopBtn.disabled = false;
          publishTopBtn.textContent = 'Publish to project models/';
        }
      },
    });

    const popoutLink = Object.assign(
      h('a', {
        className: 'nf-btn',
        href: '/p/nfgames.charbaby/web/studio.html?dl-debug=1',
        textContent: 'Open Studio in New Tab ↗',
        style: 'text-decoration:none',
      }),
      { target: '_blank', rel: 'noopener noreferrer' }
    );

    // Build controls
    const slugInput = h('input', { className: 'nf-input', placeholder: 'character slug (e.g. vela)' });
    const refsInput = h('input', { className: 'nf-input', placeholder: 'absolute path to reference images folder' });
    const fromSel = h('select', { className: 'nf-input' },
      ...['ingest', 'base', 'fit_face', 'skin', 'hair', 'eval'].map((v) => h('option', { value: v, textContent: v }))
    );
    const toSel = h('select', { className: 'nf-input' },
      h('option', { value: 'fit_face', textContent: 'Checkpoint 1: fit_face' }),
      h('option', { value: 'skin', textContent: 'Checkpoint 2: skin' }),
      h('option', { value: 'hair', textContent: 'Checkpoint 3: hair' }),
      h('option', { value: 'eval', textContent: 'Full + Eval', selected: true })
    );
    const outPre = h('pre', { className: 'nf-log', style: 'background:var(--nf-bg);border:1px solid var(--nf-line);border-radius:var(--nf-radius);padding:8px;min-height:30px;font-size:11px' });
    const buildBtn = h('button', {
      type: 'button',
      className: 'nf-btn primary',
      textContent: 'Run charbaby build',
      onclick: async () => {
        outPre.textContent = 'Starting build job…';
        try {
          const resp = await api.fetch('/build', {
            method: 'POST',
            body: JSON.stringify({
              slug: slugInput.value.trim(),
              refsDir: refsInput.value.trim(),
              fromStage: fromSel.value,
              toStage: toSel.value,
            }),
          });
          outPre.textContent = JSON.stringify(resp, null, 2);
        } catch (e) {
          outPre.textContent = e.message;
          api.ui.toast(e.message, 'error');
        }
      },
    });

    // Inspect & Annotate controls
    const projSel = h('select', { className: 'nf-input', style: 'flex:1' });
    const refSel = h('select', { className: 'nf-input', style: 'width:auto;min-width:140px' });
    const outSel = h('select', { className: 'nf-input', style: 'width:auto;min-width:140px' });
    const refImg = h('img', { alt: 'Reference view', style: 'max-width:100%;max-height:360px;display:block' });
    const outImg = h('img', { alt: 'Eval output', style: 'max-width:100%;max-height:360px;display:block' });
    const pinLayer = h('div', { style: 'position:absolute;inset:0;pointer-events:none' });
    const refWrap = h('div', {
      style: 'position:relative;background:var(--nf-bg);border:1px solid var(--nf-line);border-radius:var(--nf-radius);min-height:220px;display:flex;align-items:center;justify-content:center;overflow:hidden;cursor:crosshair',
    }, refImg, pinLayer);
    const pinHint = h('div', { className: 'nf-muted', style: 'font-size:11px', textContent: 'No pin selected (click reference image to attach normalized x,y pin).' });
    const annList = h('div', { style: 'display:grid;gap:4px;max-height:180px;overflow:auto;font-size:12px' });

    const annRegion = h('select', { className: 'nf-input', style: 'width:auto' },
      ...[['face', 'face'], ['eyes', 'eyes'], ['nose', 'nose'], ['lips', 'lips'], ['hair', 'hair'], ['body', 'body'], ['pbr', 'pbr / skin'], ['rig', 'rig / ROM']]
        .map(([v, t]) => h('option', { value: v, textContent: t }))
    );
    const annSev = h('select', { className: 'nf-input', style: 'width:auto' },
      h('option', { value: 'note', textContent: 'note' }),
      h('option', { value: 'fix', textContent: 'must-fix' }),
      h('option', { value: 'approved', textContent: 'approved' })
    );
    const annText = h('input', { className: 'nf-input', style: 'flex:1;min-width:220px', placeholder: 'Click reference image to pin (optional), write director comment…' });
    const annAddBtn = h('button', { type: 'button', className: 'nf-btn primary', textContent: 'Add Comment' });
    const refreshProjBtn = h('button', { type: 'button', className: 'nf-btn', textContent: 'Refresh' });

    function renderPins() {
      pinLayer.replaceChildren();
      const view = refSel.value || '';
      const anns = (curInspect?.annotations || []).filter((a) => a.view === view && a.x !== null && a.y !== null);
      for (const a of anns) {
        const dot = h('div', {
          title: `[${a.region}] ${a.comment}`,
          style: `position:absolute;left:${Number(a.x) * 100}%;top:${Number(a.y) * 100}%;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:${a.status === 'resolved' ? 'var(--nf-dim)' : a.severity === 'fix' ? 'var(--nf-error)' : 'var(--nf-ok)'};border:2px solid #fff`,
        });
        pinLayer.append(dot);
      }
      if (pendingPin) {
        pinLayer.append(h('div', {
          style: `position:absolute;left:${pendingPin.x * 100}%;top:${pendingPin.y * 100}%;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:var(--nf-accent);border:2px solid var(--nf-on-accent)`,
        }));
      }
    }

    function renderAnnotations() {
      const anns = curInspect?.annotations || [];
      if (!anns.length) {
        annList.replaceChildren(h('div', { className: 'nf-muted', textContent: 'No director annotations yet for this build.' }));
        renderPins();
        return;
      }
      annList.replaceChildren(...anns.map((a) => {
        const resolveBtn = h('button', {
          type: 'button',
          className: 'nf-btn',
          style: 'padding:2px 8px;font-size:11px',
          textContent: a.status === 'resolved' ? 'Reopen' : 'Resolve',
          onclick: async () => {
            const next = a.status === 'resolved' ? 'open' : 'resolved';
            try {
              const r = await api.fetch('/annotations/resolve', {
                method: 'POST',
                body: JSON.stringify({ dir: curInspect.runDir, id: a.id, status: next }),
              });
              if (r.ok && !gone) { curInspect.annotations = r.annotations; renderAnnotations(); }
            } catch (e) { api.ui.toast(e.message, 'error'); }
          },
        });
        const coords = a.x !== null && a.y !== null ? ` (${a.x}, ${a.y})` : '';
        return h('div', {
          style: `display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;background:var(--nf-bg);border:1px solid var(--nf-line);border-radius:var(--nf-radius);opacity:${a.status === 'resolved' ? '.55' : '1'}`,
        },
          h('div', {},
            h('strong', { textContent: `[${a.region}/${a.severity}] ` }),
            h('span', { className: 'nf-muted', textContent: `${a.view}${coords}` }),
            document.createTextNode(` — ${a.comment}`)
          ),
          resolveBtn
        );
      }));
      renderPins();
    }

    async function loadInspect(dir) {
      if (!dir) return;
      try {
        const d = await fetch(`${base}/inspect?dir=${encodeURIComponent(dir)}`).then((r) => r.json());
        if (!d.ok || gone) return;
        curInspect = d;
        pendingPin = null;
        pinHint.textContent = 'No pin selected (click reference image to attach normalized x,y pin).';
        refSel.replaceChildren(...(d.refs || []).map((r) => {
          const opt = h('option', { value: r.name, textContent: r.name });
          opt.dataset.path = r.path;
          return opt;
        }));
        outSel.replaceChildren(...(d.outputs || []).map((o) => {
          const opt = h('option', { value: o.name, textContent: o.name });
          opt.dataset.path = o.path;
          return opt;
        }));
        refImg.src = d.refs?.[0] ? fileUrl(d.refs[0].path) : '';
        outImg.src = d.outputs?.[0] ? fileUrl(d.outputs[0].path) : '';
        renderAnnotations();
      } catch (e) {
        if (!gone) api.ui.toast(e.message, 'error');
      }
    }

    async function loadProjects() {
      try {
        const d = await fetch(`${base}/projects`).then((r) => r.json());
        if (gone) return;
        const list = d.projects || [];
        projSel.replaceChildren(...list.map((p) => {
          const opt = h('option', { value: p.dir, textContent: p.id });
          opt.dataset.name = p.name;
          return opt;
        }));
        const chosen = (initialDir && list.find((p) => p.dir === initialDir)) || list[0];
        if (chosen) {
          projSel.value = chosen.dir;
          loadInspect(chosen.dir);
        }
      } catch { /* ignore */ }
    }

    refSel.onchange = () => {
      const opt = refSel.selectedOptions[0];
      if (opt?.dataset?.path) refImg.src = fileUrl(opt.dataset.path);
      pendingPin = null;
      renderPins();
    };
    outSel.onchange = () => {
      const opt = outSel.selectedOptions[0];
      if (opt?.dataset?.path) outImg.src = fileUrl(opt.dataset.path);
    };
    projSel.onchange = () => loadInspect(projSel.value);
    refreshProjBtn.onclick = loadProjects;

    refWrap.onclick = (ev) => {
      const rect = refImg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const y = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
      pendingPin = { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
      pinHint.textContent = `Pinned at (${pendingPin.x}, ${pendingPin.y}) on ${refSel.value || 'view'}`;
      renderPins();
    };

    annAddBtn.onclick = async () => {
      if (!curInspect) return;
      const comment = annText.value.trim();
      if (!comment) return;
      try {
        const r = await api.fetch('/annotations', {
          method: 'POST',
          body: JSON.stringify({
            dir: curInspect.runDir,
            view: refSel.value || 'general',
            x: pendingPin ? pendingPin.x : null,
            y: pendingPin ? pendingPin.y : null,
            region: annRegion.value,
            severity: annSev.value,
            comment,
          }),
        });
        if (r.ok && !gone) {
          curInspect.annotations = r.annotations;
          annText.value = '';
          pendingPin = null;
          pinHint.textContent = 'Comment saved to 05_eval/annotations.json.';
          renderAnnotations();
        }
      } catch (e) { api.ui.toast(e.message, 'error'); }
    };

    const buildSection = h('details', { style: 'background:var(--nf-panel);padding:10px 12px;border-radius:var(--nf-radius);border:1px solid var(--nf-line)' },
      h('summary', { style: 'cursor:pointer;font-weight:600', textContent: 'Build / Run Pipeline' }),
      h('div', { style: 'display:grid;gap:8px;max-width:520px;margin-top:8px' },
        slugInput,
        refsInput,
        h('div', { style: 'display:flex;gap:8px' }, fromSel, toSel),
        h('div', { style: 'display:flex;gap:8px;align-items:center' }, buildBtn),
        outPre
      )
    );

    const reviewSection = h('details', { open: true, style: 'background:var(--nf-panel);padding:10px 12px;border-radius:var(--nf-radius);border:1px solid var(--nf-line)' },
      h('summary', { style: 'cursor:pointer;font-weight:600', textContent: 'Inspect, Annotate & Publish to Project' }),
      h('div', { style: 'display:grid;gap:10px;margin-top:8px' },
        h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
          h('strong', { style: 'font-size:12px', textContent: 'Character:' }),
          projSel,
          refreshProjBtn
        ),
        h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px' },
          h('div', { style: 'display:grid;gap:4px' },
            h('div', { style: 'display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--nf-dim)' },
              h('span', { textContent: 'Reference View' }),
              refSel
            ),
            refWrap
          ),
          h('div', { style: 'display:grid;gap:4px' },
            h('div', { style: 'display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--nf-dim)' },
              h('span', { textContent: 'Eval Output / Overlay / Turntable' }),
              outSel
            ),
            h('div', { style: 'background:var(--nf-bg);border:1px solid var(--nf-line);border-radius:var(--nf-radius);min-height:220px;display:flex;align-items:center;justify-content:center;overflow:hidden' }, outImg)
          )
        ),
        h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' }, annRegion, annSev, annText, annAddBtn),
        pinHint,
        annList
      )
    );

    const root = h('div', { style: 'padding:12px 16px;display:flex;flex-direction:column;gap:12px;min-height:100%' },
      h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap' },
        h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
          h('h2', { style: 'margin:0;font-size:15px', textContent: 'Charbaby — Digital Human Studio' }),
          statusEl
        ),
        h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
          publishTopBtn,
          popoutLink
        )
      ),
      stageWrap,
      buildSection,
      reviewSection
    );

    container.replaceChildren(root);

    // Mount WebGPU studio iframe only when /directed-kit is available; otherwise show graceful fallback
    checkDirectedKit().then((ok) => {
      if (gone) return;
      if (ok) {
        stageWrap.replaceChildren(h('iframe', {
          src: '/p/nfgames.charbaby/web/studio.html?dl-debug=1',
          style: 'width:100%;height:640px;border:0;display:block;flex:1',
          title: 'charbaby WebGPU directed-lighting Studio',
        }));
      } else {
        popoutLink.hidden = true;
        stageWrap.style.minHeight = '160px';
        stageWrap.style.flex = '0 0 auto';
        stageWrap.replaceChildren(
          h('div', { style: 'padding:20px;display:grid;gap:8px' },
            h('strong', { textContent: 'Optional WebGPU Studio (directed-lighting) is not installed beside Workbench' }),
            h('p', { className: 'nf-muted', style: 'margin:0', textContent: 'To enable the live WebGPU look-dev viewport, place directed-kit/directed-lighting beside the model-workflow folder. You can still build characters, review contact sheets, annotate references, and click "Publish to project models/" to inspect any character GLB in Workbench\'s built-in Models Viewer (with Charbaby skin/eye shaders and Portrait studio lighting).' }),
            h('div', { style: 'display:flex;gap:8px;margin-top:4px' },
              h('button', { type: 'button', className: 'nf-btn', textContent: 'Open Models Viewer', onclick: () => window.nfWorkbench?.openView('viewer') })
            )
          )
        );
      }
    });

    fetch(`${base}/status`).then((r) => r.json()).then((d) => {
      if (gone) return;
      statusEl.textContent = d.ok
        ? `Ready · Blender: ${d.doctor?.blender || '?'} · Adapters: ${(d.doctor?.adapters || []).join(', ')}`
        : `Unavailable: ${d.error || 'check charbabyDir setting'}`;
    }).catch((e) => { if (!gone) statusEl.textContent = `Error: ${e.message}`; });

    loadProjects();
    return () => { gone = true; };
  }

  api.tools.register('charbaby', renderRail);
  api.editors.register('studio', renderStudioDoc);
  api.commands.register('open-charbaby', (args) => openStudioTab(args && typeof args === 'object' ? args : {}));
}
