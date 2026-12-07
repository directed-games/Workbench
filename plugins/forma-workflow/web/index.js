// Build in Forma, the page part: the Build tab (a build's cycles beside its references), opened by Build in New model's
// step 3, by the command "Open a build" and from the viewer's banner on a model being built.
import { h } from '/shell/ui.js';
import { createBuildTab } from './build.js';

export function activate(api) {
  if (!document.getElementById('fw-style')) document.head.append(Object.assign(document.createElement('link'), { id: 'fw-style', rel: 'stylesheet', href: `/p/${api.id}/web/style.css` }));
  const open = ({ id, name }) => api.documents.open({ title: `Build: ${name || id}`, editor: 'build', uri: id });
  // with a build named, its tab; without one (the palette), a list of the builds to pick from, the newest first
  api.commands.register('open-build', async (args) => {
    if (args && typeof args.id === 'string') return open(args);
    const builds = await api.fetch('/builds');
    if (!builds.length) { api.ui.toast('No builds yet: start one from New model, step ③.'); return null; }
    const pick = await api.ui.dialog({ title: 'Open a build', body: h('div', { className: 'fw-pick' }, ...builds.slice(0, 30).map((b) => h('button', { className: 'nf-btn', type: 'button', textContent: `${b.name} · ${b.state} · ${b.cycles} of ${b.max} cycles`,
      onclick: (e) => { e.target.closest('dialog').close(); open(b); } }))), actions: [{ label: 'Close', value: null }] });
    return pick;
  });
  api.editors.register('build', (el, doc) => createBuildTab({ el, api, id: doc.uri, docId: doc.id }));
}
