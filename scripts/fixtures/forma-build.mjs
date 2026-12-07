// A fixture for scripts/browser-check.mjs: a New model draft with approved views (step ③ opens on it) and a Build in Forma build
// of it with two cycles, waiting at a checkpoint, as the workbench leaves them on disk. The pictures are drawn here (a small
// PNG writer, no dependency): a hull's outline for each reference view, the same shape shaded for each lit render.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BACKGROUND } from '../../plugins/forma-workflow/background.mjs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { newDraft, startRound, settleRound, pickConcept, approveConcept, viewPrompt, pickView, approveViews } from '../../plugins/model-maker/draft.mjs';

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4), sum = Buffer.alloc(4), td = Buffer.concat([Buffer.from(type, 'latin1'), data]); len.writeUInt32BE(data.length); sum.writeUInt32BE(crc(td)); return Buffer.concat([len, td, sum]); };
/** A w×h RGB PNG; `px(x, y)` gives each pixel's [r, g, b]. */
export function png(w, h, px) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const [r, g, b] = px(x, y), i = y * (w * 3 + 1) + 1 + x * 3; raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; } }
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** A GLB of one box, w×d×h metres standing on y = 0 (glTF is Y up): the model a build leaves, small but real. */
function glb(w, d, h) {
  const x = w / 2, z = d / 2, p = [[-x, 0, -z], [x, 0, -z], [x, h, -z], [-x, h, -z], [-x, 0, z], [x, 0, z], [x, h, z], [-x, h, z]];
  const tri = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5];
  const bin = Buffer.alloc(p.length * 12 + tri.length * 2); p.flat().forEach((v, i) => bin.writeFloatLE(v, i * 4)); tri.forEach((v, i) => bin.writeUInt16LE(v, p.length * 12 + i * 2));
  const gltf = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: 'hull' }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: bin.length }], bufferViews: [{ buffer: 0, byteLength: p.length * 12 }, { buffer: 0, byteOffset: p.length * 12, byteLength: tri.length * 2 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: p.length, type: 'VEC3', min: [-x, 0, -z], max: [x, h, z] }, { bufferView: 1, componentType: 5123, count: tri.length, type: 'SCALAR' }] };
  const pad = (b, fill) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, fill)]), js = pad(Buffer.from(JSON.stringify(gltf)), 0x20), bn = pad(bin, 0);
  const head = (n, type) => { const b = Buffer.alloc(8); b.writeUInt32LE(n, 0); b.writeUInt32LE(type, 4); return b; };
  const all = Buffer.concat([head(js.length, 0x4e4f534a), js, head(bn.length, 0x004e4942), bn]), top = Buffer.alloc(12);
  top.writeUInt32LE(0x46546c67, 0); top.writeUInt32LE(2, 4); top.writeUInt32LE(12 + all.length, 8);
  return Buffer.concat([top, all]);
}
/** The skiff seen from `view`, as a function (u, v in 0..1 across the picture) -> inside or not; `grow` widens it (a later cycle). */
const shape = (view, grow = 0) => {
  const side = (u, v) => v > 0.45 - grow && v < 0.7 && Math.abs(u - 0.5) < 0.38 - (v - 0.45) * 0.6 + grow || (v > 0.3 && v < 0.46 && u > 0.42 && u < 0.6);   // hull and cabin
  const end = (u, v) => ((u - 0.5) / (0.2 + grow)) ** 2 + ((v - 0.55) / 0.16) ** 2 < 1 || (v > 0.3 && v < 0.46 && Math.abs(u - 0.5) < 0.08);
  const top = (u, v) => ((u - 0.5) / (0.4 + grow)) ** 2 + ((v - 0.5) / 0.18) ** 2 < 1;
  return { front: end, back: end, left: side, right: (u, v) => side(1 - u, v), top, bottom: top, hero: (u, v) => side(u, v) || top(u, v + 0.15), concept: (u, v) => side(u, v) || top(u, v + 0.15) }[view];
};
const W = 640, H = 420;
const ref = (view) => png(W, H, (x, y) => (shape(view)(x / W, y / H) ? [70, 92, 120] : [238, 238, 232]));
const lit = (view, grow) => png(W, H, (x, y) => { const inside = shape(view, grow)(x / W, y / H), l = 0.55 + 0.45 * (1 - y / H) * (0.6 + 0.4 * Math.sin(x / 37)); return inside ? [Math.round(176 * l), Math.round(120 * l), Math.round(72 * l)] : [Math.round(36 + 20 * (y / H)), 40, 48]; });
const sheet = (grow) => png(W * 2, H, (x, y) => { const u = (x % W) / W, v = y / H, view = x < W ? 'left' : 'top', r = shape(view)(u, v), m = shape(view, grow)(u, v);
  return r && m ? [200, 200, 200] : r ? [220, 60, 60] : m ? [60, 110, 230] : [24, 26, 32]; });

const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];
const SCRIPT1 = ['# Check skiff: built in Forma, cycle by cycle (NFGames Workbench).', '# Frame: Z up, metres, front -Y, left +X, standing on z = 0. Longest side 4.2 m.', '',
  '_hull = box(4.2, 1.6, 0.7) | translate(0, 0, 0.35)', 'hull__wood = _hull | bevel(0.1)', 'cabin__paint = box(1.2, 1.0, 0.6) | translate(0, 0.3, 1.0)', ''];
const SCRIPT2 = ['# Check skiff: built in Forma, cycle by cycle (NFGames Workbench).', '# Frame: Z up, metres, front -Y, left +X, standing on z = 0. Longest side 4.2 m.', '',
  '# the side view sets the sheer line: the bow rises 0.18 m over the last metre', '_hull = box(4.2, 1.7, 0.7) | translate(0, 0, 0.35) | taper(0.55, axis: "y")', 'hull__wood = _hull | bevel(0.12)',
  'cabin__paint = box(1.2, 1.0, 0.6) | translate(0, 0.35, 1.0)', 'rail__steel = tube(4.0, 0.03) | translate(0, 0, 0.72)', ''];

/**
 * Writes the fixture into project `root`: the draft `check-skiff` (ready: concept and views approved) and the build
 * `ID` of it in models/check-skiff/, two cycles, waiting at the checkpoint after blockout. Returns { slug, name, id }.
 */
export function writeFormaFixture(root, { reviews = '.review' } = {}) {
  const slug = 'check-skiff', name = 'Check skiff', id = '2026-12-06T120000-check-skiff', at = '2026-12-06T12:00:00.000Z';
  const put = (path, bytes) => { const f = join(root, ...path.split('/')); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, bytes); };
  // the draft, as New model leaves it once the views are approved
  const img = (folder) => `.nfgames/images/${folder}/image-1.png`;
  let d = newDraft({ slug, name, description: 'a small wooden skiff with a cabin, for a harbour scene' });
  ({ draft: d } = startRound(d, 'concept', { prompt: 'p', count: 1, folder: `${slug}-c1`, at: 1 }));
  d = approveConcept(pickConcept(settleRound(d, 'concept', d.concept.rounds[0].id, { images: [img(`${slug}-c1`)] }), img(`${slug}-c1`)));
  put(img(`${slug}-c1`), ref('concept'));
  for (const v of d.views.list) {
    let r; ({ draft: d, round: r } = startRound(d, v, { prompt: viewPrompt(d, v), count: 1, folder: `${slug}-v-${v}`, at: 2 }));
    d = pickView(settleRound(d, v, r.id, { images: [img(`${slug}-v-${v}`)] }), v, img(`${slug}-v-${v}`)); put(img(`${slug}-v-${v}`), ref(v));
  }
  d = approveViews(d);
  put(`.nfgames/drafts/${slug}/draft.json`, `${JSON.stringify(d, null, 2)}\n`); put(`.nfgames/drafts/${slug}/concept.png`, ref('concept'));
  for (const v of d.views.list) put(`.nfgames/drafts/${slug}/views/${v}.png`, ref(v));

  // the build: the model's folder with its references and two cycles, the workbench's own record (with its own copies of the
  // references and of each cycle's pictures and script, which the Build tab shows), and the job folder
  const dir = `models/${slug}`, refs = [...d.views.list.filter((v) => VIEWS.includes(v)), 'concept'], own = `.nfgames/builds/${id}`, model = glb(4.2, 1.7, 1.3);
  for (const v of refs) { put(`${dir}/${slug}.refs/${v}.png`, ref(v)); put(`${own}/refs/${v}.png`, ref(v)); }
  put(`${dir}/${slug}.forma`, SCRIPT2.join('\n'));
  const cycles = [[1, 'blockout', 0.02, 'First masses: hull box and cabin from the side and top outlines. The bow is still blunt: 0.3 m short of the reference.', SCRIPT1, { front: 0.71, back: 0.69, left: 0.78, right: 0.77 }],
    [2, 'parts', 0.05, 'Hull tapered to the bow and the sheer line raised 0.18 m; the rail is its own part.\nStill off: the cabin roof is 4 cm too high.', SCRIPT2, { front: 0.83, back: 0.81, left: 0.88, right: 0.87 }]].map(([n, stage, grow, note, script, scores]) => {
    const c = `${dir}/${slug}.cycles/${n}`, views = Object.keys(scores);
    for (const to of [c, `${own}/cycles/${n}`]) {
      for (const v of [...views, 'hero']) put(`${to}/lit/${v}.png`, lit(v, grow));
      put(`${to}/compare/sheet.png`, sheet(grow)); put(`${to}/${slug}.forma`, script.join('\n'));
    }
    const mean = Math.round((Object.values(scores).reduce((a, b) => a + b, 0) / views.length) * 1000) / 1000;
    // the places as forma-ref writes them: the axes a list
    return { n, stage, note, built: true, error: null, scores, mean, places: [{ view: 'left', kind: 'missing', share: 0.04 / n, axes: ['y', 'z'], lo: [1.6, 0.4], hi: [2.1, 0.7] }],
      renders: [...views, 'hero'].map((v) => `${c}/lit/${v}.png`), sheet: `${c}/compare/sheet.png`, script: `${c}/${slug}.forma`, folder: join(root, ...c.split('/')),
      glbSha256: n === 2 ? createHash('sha256').update(model).digest('hex') : null, background: n === 2 ? BACKGROUND : null, times: { build: 0.4, score: 1.1, render: 36.9 + n }, seconds: 38.4 + n, at };
  });
  put(`${dir}/${slug}.glb`, model);
  const form = { kind: 'vehicle', length: 4.2, moves: 'the cabin door hinges on its left side', notes: '', cycles: 15, checkpoints: true, agent: null };
  const job = { id, kind: 'forma-build', createdAt: at, draft: { slug, name, description: d.description }, model: { dir, slug }, form, cycles: { max: 15 }, checkpoints: true,
    references: refs.map((v) => `${dir}/${slug}.refs/${v}.png`), measure: { agreement: { 'front/back': 0.97, 'left/right': 0.95 }, contradictions: [] }, brief: 'the brief' };
  const state = { stage: 'parts', state: 'needs-input', question: 'Checkpoint after blockout: approve to go on, or send back with notes.', updatedAt: at };
  put(`.nfgames/builds/${id}/job.json`, `${JSON.stringify(job, null, 2)}\n`); put(`.nfgames/builds/${id}/cycles.json`, `${JSON.stringify(cycles, null, 2)}\n`); put(`.nfgames/builds/${id}/state.json`, `${JSON.stringify(state, null, 2)}\n`);
  put(`${reviews}/${id}/job.json`, `${JSON.stringify(job, null, 2)}\n`); put(`${reviews}/${id}/status.json`, `${JSON.stringify({ ...state, cycles }, null, 2)}\n`);
  return { slug, name, id };
}
