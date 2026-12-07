// Drives the editor's page in a headless Chrome: it loads without console errors, a piece dragged with the mouse
// and saved with Ctrl+S changes layout.json and leaves layout.prev.json, the Report action runs from its button, and
// a request with a foreign Host or Origin is refused.
//
//   node scripts/browser-check.mjs                          a copy of examples/sample in a temporary folder, its own server
//   node scripts/browser-check.mjs --screenshot docs/editor.png      also pictures of the sample map, before any edit
//                                                           (docs/editor.png from above, docs/editor-3d.png in 3D)
//   node scripts/browser-check.mjs --shots <folder>                 also pictures of New model's step 3 and of a Build tab
//                                                           (step3.png, step3-needs.png, build-tab.png, full.png), from the fixture in scripts/fixtures/
//   node scripts/browser-check.mjs --url http://127.0.0.1:8794/ --project examples/sample
//                                                           a server already running (npm start -- --port 8794) on that project
//
// Needs playwright-core, which is not a dependency: `npm i --no-save playwright-core`, or PLAYWRIGHT_MODULE=<path to its
// folder>. Chrome: CHROME=<path>, else the usual install places, else Playwright's own browser.
import { chmodSync, existsSync, readFileSync, readdirSync, cpSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter } from 'node:path';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadProject } from '../src/project.mjs';
import { createEditor } from '../src/server.mjs';
import { fakeCommand } from '../test/helpers.mjs';
import { writeFormaFixture } from './fixtures/forma-build.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const shot = value('--screenshot'), external = value('--url'), shots = value('--shots');
const fail = (text) => { console.error(`browser check: FAILED: ${text}`); process.exitCode = 1; };

async function playwright() {
  const where = process.env.PLAYWRIGHT_MODULE;
  try {
    if (where) { const file = existsSync(join(where, 'index.mjs')) ? join(where, 'index.mjs') : existsSync(join(where, 'index.js')) ? join(where, 'index.js') : where; return await import(pathToFileURL(file).href); }
    return await import('playwright-core');
  } catch (e) { throw new Error(`playwright-core not found (${e.message}): npm i --no-save playwright-core, or set PLAYWRIGHT_MODULE`); }
}
const CHROMES = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
const statusOf = (port, headers, method = 'GET', path = '/api/state') => new Promise((done, no) => { const r = request({ host: '127.0.0.1', port, path, method, headers }, (res) => { res.resume(); done(res.statusCode); }); r.on('error', no); r.end(method === 'POST' ? '{}' : undefined); });

let root, temp = null, server = null, url, fixture = null;
if (external) { root = resolve(value('--project') || join(REPO, 'examples', 'sample')); url = external; }
else {
  temp = mkdtempSync(join(tmpdir(), 'nfgames-map-editor-check-'));
  cpSync(join(REPO, 'examples', 'sample'), temp, { recursive: true, filter: (src) => !/[\\/](out|\.review|\.nfgames)([\\/]|$)|\.prev\.json$/.test(src.slice(join(REPO, 'examples', 'sample').length)) });
  root = temp;
  // Build in Forma: a draft with approved views and a build with two cycles; the engines are looked for in an empty folder, so
  // nothing real runs and step 3 says what is missing
  fixture = writeFormaFixture(root);
  process.env.FORMA_SETUP_FILE = join(`${temp}-state`, 'no-setup', 'FOR-AGENTS.md');   // step 3 as it is before the setup instructions are installed, whatever this checkout has
  mkdirSync(join(`${temp}-state`, 'no-engines'), { recursive: true });
  writeFileSync(join(`${temp}-state`, 'plugin-settings.json'), JSON.stringify({ 'nfgames.forma-workflow': { workflowDir: join(`${temp}-state`, 'no-engines') } }));
  const port = Number(value('--port') || 18890);
  // its own state folder: the check must not read, or depend on, the settings of whoever runs it
  server = createEditor(await loadProject({ root }), { port, defaultMap: 'plaza', stateDir: `${temp}-state` });
  await new Promise((done, no) => { server.once('error', no); server.listen(port, '127.0.0.1', done); });
  url = `http://127.0.0.1:${port}/`;
}
const port = Number(new URL(url).port);
const layout = join(root, 'maps', 'plaza', 'layout.json'), prev = join(root, 'maps', 'plaza', 'layout.prev.json');
const { chromium } = await playwright();
const executablePath = CHROMES.find((p) => p && existsSync(p));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(String((e && e.stack) || e)));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`); });
  await page.goto(new URL('map?alone', url).href);
  await page.waitForFunction(() => window.__map && window.__map.ready, null, { timeout: 30000 });
  await page.waitForTimeout(400);
  const state = await page.evaluate(() => ({ pieces: window.__map.plan.pieces.length, errors: window.__map.problems.errors.length, problems: window.__map.problems.problems.length, palette: document.querySelectorAll('#palette button').length, layers: document.querySelectorAll('#layers input').length, actions: document.querySelectorAll('#actions button').length }));
  console.log(`loaded: ${state.pieces} pieces, ${state.palette} palette buttons, ${state.layers} layers, ${state.actions} actions, ${state.errors} schema errors, ${state.problems} warnings`);
  if (state.errors || state.problems) fail(`the sample map should load with no errors and no warnings: ${await page.evaluate(() => JSON.stringify(window.__map.problems.problems.slice(0, 3)))}`);

  if (shot) {
    await page.evaluate(() => window.__map.select(['piece:tower']));
    await page.waitForTimeout(300);
    mkdirSync(dirname(resolve(shot)), { recursive: true });
    await page.screenshot({ path: resolve(shot) });
    console.log(`screenshot: ${shot}`);
    const shot3d = shot.replace(/\.png$/, '') + '-3d.png'; // the same, in the 3D view
    await page.evaluate(() => window.__map.setMode('3d'));
    await page.waitForTimeout(300);
    await page.screenshot({ path: resolve(shot3d) });
    console.log(`screenshot: ${shot3d}`);
    await page.evaluate(() => { window.__map.setMode('top'); window.__map.select([]); });
  }

  // drag the crate two metres east with the mouse, then Ctrl+S
  const before = readFileSync(layout, 'utf8'), from = JSON.parse(before).pieces.find((p) => p.id === 'crate').at;
  const k = await page.evaluate(() => window.__map.view.k);
  const [sx, sy] = await page.evaluate((at) => window.__map.toScreen(at), from);
  await page.mouse.move(sx, sy); await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(sx + (2 * k * i) / 8, sy);
  await page.mouse.up();
  const moved = await page.evaluate(() => window.__map.plan.pieces.find((p) => p.id === 'crate').at);
  console.log(`dragged crate from ${from} to ${moved}`);
  if (Math.abs(moved[0] - from[0] - 2) > 0.26 || moved[1] !== from[1]) fail(`the crate should have moved 2 m east, it is at ${moved}`);
  if (!(await page.evaluate(() => window.__map.isDirty()))) fail('the page should say there are unsaved changes');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => window.__map.saves > 0, null, { timeout: 10000 });
  const after = readFileSync(layout, 'utf8');
  const saved = JSON.parse(after).pieces.find((p) => p.id === 'crate').at;
  console.log(`saved: layout.json crate at ${saved}; layout.prev.json ${existsSync(prev) ? 'kept' : 'MISSING'}; status "${await page.textContent('#status')}"`);
  if (after === before || saved[0] !== moved[0]) fail('layout.json did not change as dragged');
  if (!existsSync(prev) || readFileSync(prev, 'utf8') !== before) fail('layout.prev.json should hold the file as it was');

  // the Report action, from its button
  const report = await page.$('#job-report');
  if (report) {
    await report.click();
    await page.waitForFunction(() => window.__map.job && ['done', 'failed'].includes(window.__map.job.state), null, { timeout: 30000 });
    await page.waitForFunction(() => /up to date/.test(document.querySelector('#statusPanels').textContent), null, { timeout: 10000 }).catch(() => {});
    const job = await page.evaluate(() => ({ state: window.__map.job.state, panel: document.querySelector('#statusPanels').textContent }));
    console.log(`Report: ${job.state}; status panel: "${job.panel}"`);
    if (job.state !== 'done' || !/up to date/.test(job.panel)) fail('Report should finish and the status panel say up to date');
  }

  // the 3D view: it draws, its camera's target is the middle of the map, and it survives a resize
  await page.evaluate(() => window.__map.setMode('3d'));
  await page.waitForTimeout(300);
  const centreOf3d = () => page.evaluate(() => { const r = document.querySelector('#map').getBoundingClientRect(), t = window.__map.cam.target; return { mid: [r.left + r.width / 2, r.top + r.height / 2], at: window.__map.toScreen3(t) }; });
  const offCentre = (c) => Math.hypot(c.mid[0] - c.at[0], c.mid[1] - c.at[1]);
  if ((await page.evaluate(() => window.__map.mode)) !== '3d') fail('the page should be in the 3D view');
  else {
    let c = await centreOf3d();
    if (offCentre(c) > 2) fail(`the 3D camera's target should be in the middle of the map, it is ${offCentre(c).toFixed(1)} px off`);
    // a pixel of the WebGL canvas at the top of the tower is not the background
    const px = await page.evaluate(() => {
      const gl = document.querySelector('#gl'), [x, y] = window.__map.toScreen3([6, 12, -10]), r = gl.getBoundingClientRect(), d = gl.width / r.width;
      const c = document.createElement('canvas'); c.width = c.height = 1; const g = c.getContext('2d');
      g.drawImage(gl, (x - r.left) * d, (y - r.top) * d, 1, 1, 0, 0, 1, 1); return Array.from(g.getImageData(0, 0, 1, 1).data);
    });
    const bg = [0x8a, 0x6a, 0x4c];
    console.log(`3D: the tower's top is drawn rgb(${px.slice(0, 3)})`);
    if (Math.hypot(px[0] - bg[0], px[1] - bg[1], px[2] - bg[2]) < 30) fail('the 3D view should draw the tower');
    await page.setViewportSize({ width: 1200, height: 700 }); await page.waitForTimeout(300);
    c = await centreOf3d();
    if (offCentre(c) > 2) fail(`after a resize the 3D camera's target should still be in the middle, it is ${offCentre(c).toFixed(1)} px off`);
    await page.setViewportSize({ width: 1600, height: 900 }); await page.waitForTimeout(300);

    // moving in 3D: the Y arrow lifts, the X arrow moves along x only, nothing goes below the ground
    const crate = () => page.evaluate(() => { const p = window.__map.plan.pieces.find((q) => q.id === 'crate'); return { at: [...p.at], y: p.y, hasY: 'y' in p }; });
    const dragFrom = async (from, dx, dy, steps = 8) => { await page.mouse.move(from[0], from[1]); await page.mouse.down(); for (let i = 1; i <= steps; i++) await page.mouse.move(from[0] + (dx * i) / steps, from[1] + (dy * i) / steps); await page.mouse.up(); };
    await page.evaluate(() => window.__map.select(['piece:crate'])); await page.waitForTimeout(100);
    let g = await page.evaluate(() => window.__map.gizmo());
    const c0 = await crate();
    if (!g || !g.y) fail('a selected piece should have a Y arrow in 3D');
    else {
      await dragFrom(g.y, 0, -60);
      const c1 = await crate();
      console.log(`3D: the Y arrow lifted the crate to y ${c1.y}`);
      if (!(c1.y > 0) || Math.abs(c1.y / 0.25 - Math.round(c1.y / 0.25)) > 1e-9 || c1.at.join() !== c0.at.join()) fail(`the Y arrow should lift the crate on the snap grid and not move it sideways: ${JSON.stringify(c1)}`);
      await page.keyboard.press('Control+z');
      if ((await crate()).hasY) fail('undo should put the crate back on the ground (no y)');
      g = await page.evaluate(() => window.__map.gizmo());
      const ux = [g.x[0] - g.at[0], g.x[1] - g.at[1]], n = Math.hypot(...ux);
      await dragFrom(g.x, (ux[0] / n) * 50, (ux[1] / n) * 50);
      const c2 = await crate();
      console.log(`3D: the X arrow moved the crate to ${c2.at}`);
      if (!(c2.at[0] > c0.at[0]) || c2.at[1] !== c0.at[1] || c2.hasY) fail(`the X arrow should move the crate east only: ${JSON.stringify(c2)}`);
      g = await page.evaluate(() => window.__map.gizmo());
      await dragFrom(g.y, 0, 400);
      const c3 = await crate();
      if (c3.hasY) fail(`the Y arrow dragged down should stop on the ground (no y), the crate has y ${c3.y}`);
      await page.keyboard.press('Control+z');
      // Page Down lowers the tank one snap step at a time
      await page.evaluate(() => window.__map.select(['piece:tank']));
      await page.keyboard.press('PageDown'); await page.keyboard.press('PageDown');
      const ty = await page.evaluate(() => window.__map.plan.pieces.find((q) => q.id === 'tank').y);
      if (ty !== 3) fail(`Page Down twice should take the tank from 3.5 to 3, it is at ${ty}`);
      await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
      // switching views in the middle of a drag leaves the plan as it was, with nothing to undo
      await page.evaluate(() => window.__map.select(['piece:crate'])); await page.waitForTimeout(100);
      g = await page.evaluate(() => window.__map.gizmo());
      const planBefore = await page.evaluate(() => JSON.stringify(window.__map.plan)), undosBefore = await page.evaluate(() => window.__map.undos);
      await page.mouse.move(g.y[0], g.y[1]); await page.mouse.down();
      for (let i = 1; i <= 5; i++) await page.mouse.move(g.y[0], g.y[1] - i * 10);
      await page.evaluate(() => window.__map.setMode('top'));
      await page.mouse.up();
      if ((await page.evaluate(() => JSON.stringify(window.__map.plan))) !== planBefore || (await page.evaluate(() => window.__map.undos)) !== undosBefore) fail('a drag cut short by switching views should leave the plan and the undo stack as they were');
      await page.evaluate(() => window.__map.setMode('3d'));
      // what has no height gets no Y arrow, and nothing becomes NaN
      await page.evaluate(() => window.__map.select(['spawn'])); await page.waitForTimeout(100);
      g = await page.evaluate(() => window.__map.gizmo());
      if (!g || g.y !== null || !g.x) fail(`where the player arrives should have X and Z arrows and no Y arrow: ${JSON.stringify(g)}`);
      await page.evaluate(() => window.__map.select(['piece:beacon'])); await page.waitForTimeout(100);
      if (!(await page.evaluate(() => window.__map.gizmo()))) fail('the beacon mark should have handles');
      if (/NaN|null/.test(await page.evaluate(() => JSON.stringify(window.__map.plan.pieces)))) fail('a NaN or null got into the plan');
      await page.evaluate(() => window.__map.select([]));

      // placing in 3D: a crate clicked onto h2's roof lands on it (and the fit check agrees); on open ground it has no y
      const count = () => page.evaluate(() => window.__map.plan.pieces.length);
      const n0 = await count();
      await page.click('#palette button[data-kind="kit:crate"]');
      const roof = await page.evaluate(() => window.__map.toScreen3([4, 3.5, 12]));
      await page.mouse.click(roof[0], roof[1]);
      const onRoof = await page.evaluate(() => window.__map.plan.pieces.at(-1));
      console.log(`3D: placed ${onRoof.id} at ${onRoof.at}, y ${onRoof.y}`);
      if ((await count()) !== n0 + 1 || onRoof.y !== 3.5 || Math.hypot(onRoof.at[0] - 4, onRoof.at[1] - 12) > 0.25) fail(`a crate clicked onto h2's roof should stand on it at y 3.5: ${JSON.stringify(onRoof)}`);
      const previews = await page.evaluate(() => window.__map.previews);
      await page.waitForFunction((n) => window.__map.previews > n, previews, { timeout: 10000 });
      const floats = await page.evaluate((id) => window.__map.problems.problems.filter((p) => p.kind === 'float' && p.sel.includes(`piece:${id}`)), onRoof.id);
      if (floats.length) fail(`the fit check should accept the crate on the roof: ${floats[0].text}`);
      const ground = await page.evaluate(() => window.__map.toScreen3([15, 0, -3]));
      await page.mouse.click(ground[0], ground[1]);
      const onGround = await page.evaluate(() => window.__map.plan.pieces.at(-1));
      if ((await count()) !== n0 + 2 || 'y' in onGround) fail(`a crate clicked on open ground should have no y: ${JSON.stringify(onGround)}`);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
      if ((await count()) !== n0) fail('undo should take both placed crates away');

      // a selection lowered to the ground keeps its heights apart: the lowest stops at 0, the rest stop with it
      const heights = () => page.evaluate(() => { const y = (id) => window.__map.plan.pieces.find((q) => q.id === id).y || 0; return [y('crate'), y('tank')]; });
      await page.evaluate(() => { window.__map.plan.pieces.find((q) => q.id === 'crate').y = 1; window.__map.select(['piece:crate', 'piece:tank']); });
      await page.keyboard.press('Shift+PageDown'); await page.keyboard.press('Shift+PageDown');
      let hs = await heights();
      if (hs[0] !== 0 || hs[1] !== 2.5) fail(`Shift Page Down twice should leave crate 0 and tank 2.5 (2.5 apart), they are at ${hs}`);
      await page.keyboard.press('Control+z');
      await page.evaluate(() => window.__map.select(['piece:crate', 'piece:tank'])); await page.waitForTimeout(100);
      g = await page.evaluate(() => window.__map.gizmo());
      await dragFrom(g.y, 0, 400);
      hs = await heights();
      if (hs[0] !== 0 || hs[1] !== 2.5) fail(`the Y arrow dragged down should leave crate 0 and tank 2.5, they are at ${hs}`);
      await page.keyboard.press('Control+z');
      await page.evaluate(() => { const p = window.__map.plan.pieces.find((q) => q.id === 'crate'); delete p.y; window.__map.select([]); });

      // a key pressed in the middle of a drag edits nothing and leaves one undo step
      await page.evaluate(() => window.__map.select(['piece:crate'])); await page.waitForTimeout(100);
      g = await page.evaluate(() => window.__map.gizmo());
      let undos0 = await page.evaluate(() => window.__map.undos);
      const planAt0 = await page.evaluate(() => JSON.stringify(window.__map.plan));
      await page.mouse.move(g.y[0], g.y[1]); await page.mouse.down();
      for (let i = 1; i <= 6; i++) await page.mouse.move(g.y[0], g.y[1] - i * 10);
      await page.keyboard.press('r'); await page.keyboard.press('PageUp'); await page.keyboard.press('Delete');
      await page.mouse.move(g.y[0], g.y[1] - 70); await page.mouse.up();
      if ((await page.evaluate(() => window.__map.undos)) !== undos0 + 1) fail('a drag with keys pressed during it should leave exactly one undo step');
      if (!(await page.evaluate(() => window.__map.plan.pieces.some((q) => q.id === 'crate')))) fail('Delete during a drag should not remove what is dragged');
      await page.keyboard.press('Control+z');
      if ((await page.evaluate(() => JSON.stringify(window.__map.plan))) !== planAt0) fail('one undo after a drag should give the plan as it was before it');

      // orbiting keeps the selection; a click on empty ground clears it
      const yaw0 = await page.evaluate(() => window.__map.cam.yaw), empty = await page.evaluate(() => window.__map.toScreen3([15, 0, -3]));
      await dragFrom(empty, 90, 0);
      if ((await page.evaluate(() => window.__map.cam.yaw)) === yaw0) fail('a drag on empty ground should orbit');
      if ((await page.evaluate(() => window.__map.sel.join())) !== 'piece:crate') fail('orbiting should keep the selection');
      const empty2 = await page.evaluate(() => window.__map.toScreen3([15, 0, -3]));
      await page.mouse.click(empty2[0], empty2[1]);
      if ((await page.evaluate(() => window.__map.sel.length)) !== 0) fail('a click on empty ground should clear the selection');

      // with the camera low, a point near the horizon is far off the map: nothing is placed, slid or zoomed out there
      await page.evaluate(() => { const c = window.__map.cam; c.pitch = 8; c.dist = 40; c.target = [0, 0, 0]; window.__map.select([]); });
      const farPx = await page.evaluate(() => { const c = window.__map.cam, y = (c.yaw * Math.PI) / 180; return window.__map.toScreen3([Math.sin(y) * 3000, 0, -Math.cos(y) * 3000]); });
      const inMap = (p) => Math.hypot(p[0], p[1]) < 60;
      const n1 = await count();
      await page.click('#palette button[data-kind="kit:crate"]');
      await page.mouse.click(farPx[0], farPx[1]);
      await page.keyboard.press('Escape');
      if ((await count()) !== n1) { fail(`a click near the horizon should place nothing: ${JSON.stringify(await page.evaluate(() => window.__map.plan.pieces.at(-1)))}`); await page.keyboard.press('Control+z'); }
      await page.mouse.move(farPx[0], farPx[1]); await page.mouse.wheel(0, -100); await page.waitForTimeout(100);
      const tgt = await page.evaluate(() => window.__map.cam.target);
      if (!inMap([tgt[0], tgt[2]])) fail(`zooming at the horizon should not fling the camera off the map: target ${tgt}`);
      await page.evaluate(() => { const c = window.__map.cam; c.target = [0, 0, 0]; c.dist = 40; window.__map.select([]); }); // nothing selected: no handles over the box, so the press grabs the box
      const c2px = await page.evaluate(() => window.__map.toScreen3([3.25, 0.5, 2.5]));
      await dragFrom(c2px, farPx[0] - c2px[0], farPx[1] - c2px[1], 12);
      const slid = await page.evaluate(() => ({ far: window.__map.plan.pieces.filter((q) => Math.hypot(q.at[0], q.at[1]) >= 60).map((q) => `${q.id} at ${q.at}`) })); // whichever box was under the mouse
      if (slid.far.length) fail(`sliding a piece toward the horizon should not fling it off the map: ${slid.far.join(', ')}`);
      await page.keyboard.press('Control+z');

      // markers behind the camera are not drawn (they used to land in the canvas's top left corner)
      await page.evaluate(() => { const c = window.__map.cam, y = (c.yaw * Math.PI) / 180, s = window.__map.plan.spawn.at; c.pitch = 5; c.dist = 3; c.target = [s[0] + Math.sin(y) * 10, 0, s[1] - Math.cos(y) * 10]; window.__map.select([]); });
      const corner = await page.evaluate(() => { const m = document.querySelector('#map'), d = m.width / m.getBoundingClientRect().width; return Array.from(m.getContext('2d').getImageData(0, 0, Math.round(14 * d), Math.round(14 * d)).data).filter((v, i) => i % 4 === 3 && v > 0).length; });
      if (corner) fail(`nothing should be drawn in the top left corner when the markers are behind the camera (${corner} pixels are)`);
      await page.evaluate(() => window.__map.setMode('3d')); await page.keyboard.press('f');

      // a lost WebGL context: back to the top view, the 3D button disabled and saying why
      const seen = errors.length;
      await page.evaluate(() => document.querySelector('#gl').getContext('webgl').getExtension('WEBGL_lose_context').loseContext());
      await page.waitForTimeout(300);
      const lost = await page.evaluate(() => ({ mode: window.__map.mode, disabled: document.querySelector('#view3d').disabled, title: document.querySelector('#view3d').title, status: document.querySelector('#status').textContent }));
      console.log(`3D: after a lost context: ${JSON.stringify(lost)}`);
      if (lost.mode !== 'top' || !lost.disabled || !/lost/.test(lost.title)) fail('a lost WebGL context should put the page in the top view and disable the 3D button, saying the view was lost');
      errors.splice(seen, errors.length - seen, ...errors.slice(seen).filter((m) => !/CONTEXT_LOST_WEBGL/.test(m))); // the browser's own note about the context we lost on purpose
    }
  }
  await page.evaluate(() => window.__map.setMode('top'));

  // foreign Host and Origin
  const host = await statusOf(port, { Host: 'evil.example' });
  const origin = await statusOf(port, { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, 'POST', '/api/save');
  console.log(`foreign Host: ${host}; foreign Origin on a write: ${origin}`);
  if (host !== 403 || origin !== 403) fail('a foreign Host and a foreign Origin must get 403');

  // through the workbench: Save sits in a bar over the map, Selected in the Inspector, and a problem is listed once,
  // in the bottom panel, where a click selects it on the map
  {
    const wb = await context.newPage();
    wb.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`workbench: ${m.text()}`); });
    wb.on('pageerror', (e) => errors.push(`workbench: ${e}`));
    await wb.goto(new URL('?view=map', url).href);
    await wb.waitForFunction(() => { try { return document.querySelector('iframe').contentWindow.__map.ready; } catch { return false; } }, null, { timeout: 15000 });
    const inFrame = (fn, arg) => wb.evaluate(([f, a]) => new Function('w', 'a', `return (${f})(w, a)`)(document.querySelector('iframe').contentWindow, a), [fn.toString(), arg]);
    const lentIn = (region, sel) => wb.evaluate(([r, q]) => { const host = document.querySelector(`#${r} .lent`); return !!(host && host.shadowRoot && host.shadowRoot.querySelector(q)); }, [region, sel]);
    if (!(await inFrame((w) => !!w.document.querySelector('#toolbar #save') && !!w.document.querySelector('#toolbar #viewBar')))) fail('in the workbench, Save and Top/3D should be in the bar over the map');
    if (!(await lentIn('inspectorBody', '#sel')) || !(await lentIn('sideBody', '#palette'))) fail('in the workbench, Selected should be in the Inspector and the palette in the side panel');
    if ((await wb.locator('#inspectorTitle').textContent()) !== 'Map') fail('with nothing selected the Inspector should be titled Map');
    const text = await wb.evaluate(() => document.querySelector('#inspectorBody .lent').shadowRoot.querySelector('#sel').textContent);
    if (/null/.test(text)) fail(`the Inspector should not print "null": ${text}`);
    const mapW = await inFrame((w) => w.document.querySelector('#map').getBoundingClientRect().width), winW = await wb.evaluate(() => innerWidth);
    console.log(`workbench: the map is ${Math.round(mapW)} px of ${winW}`);
    if (mapW < winW * 0.5) fail(`in the workbench the map should have at least half the window (${Math.round(mapW)} of ${winW} px)`);
    // a piece moved far outside the map is a problem
    await inFrame((w) => w.__map.select(['piece:crate']));
    if ((await wb.locator('#inspectorTitle').textContent()) !== 'Selected') fail('with a piece selected the Inspector should be titled Selected');
    const before = await inFrame((w) => w.__map.previews);
    await wb.evaluate(() => { const i = document.querySelector('#inspectorBody .lent').shadowRoot.querySelector('#sel input[type=number]'); i.value = '500'; i.dispatchEvent(new Event('change')); });
    await wb.waitForFunction((n) => document.querySelector('iframe').contentWindow.__map.previews > n, before, { timeout: 10000 });
    const want = await inFrame((w) => w.__map.problems.errors.length + w.__map.problems.problems.length);
    await wb.locator('#bottomTabs .nf-tab', { hasText: 'Problems' }).click();
    const rows = await wb.locator('#bottomBody .nf-problems li').count();
    console.log(`workbench: ${want} problems on the map, ${rows} in the Problems tab`);
    if (!want || rows !== want) fail('the Problems tab should list the map\'s problems');
    if (await inFrame((w) => w.document.querySelector('#problems').children.length)) fail('in the workbench the map should not list its problems a second time');
    // keys pressed while the Inspector has the focus still reach the map: undo takes the move back, and the page's own save runs
    const moved = await inFrame((w) => w.__map.plan.pieces.find((q) => q.id === 'crate').at[0]);
    await wb.evaluate(() => document.querySelector('#inspectorBody .lent').shadowRoot.querySelector('#sel button').focus());
    await wb.keyboard.press('Control+z');
    const undone = await inFrame((w) => w.__map.plan.pieces.find((q) => q.id === 'crate').at[0]);
    if (moved !== 500 || undone === 500) fail(`Ctrl+Z with the focus in the Inspector should undo on the map (x was ${moved}, is ${undone})`);
    await wb.keyboard.press('Control+y');
    if ((await inFrame((w) => w.__map.plan.pieces.find((q) => q.id === 'crate').at[0])) !== 500) fail('Ctrl+Y with the focus in the Inspector should redo on the map');
    await wb.evaluate(() => { const i = document.querySelector('#inspectorBody .lent').shadowRoot.querySelector('#sel input[type=number]'); i.focus(); });
    await wb.keyboard.press('Delete');   // typing in a field is typing: the piece stays
    if (!(await inFrame((w) => w.__map.plan.pieces.some((q) => q.id === 'crate')))) fail('Delete typed in an Inspector field should not remove the piece');
    await inFrame((w) => w.__map.select([]));
    await wb.locator('#bottomBody .nf-problems li').first().click();
    if ((await inFrame((w) => w.__map.sel.join())) !== 'piece:crate') fail('a click on a problem should select it on the map');
    await wb.close({ runBeforeUnload: false });
  }

  // New model, with a stand-in for the codex CLI (our own server only): describe it, generate, pick a concept, make
  // and pick the views, approve; the draft's folder then holds concept.png and the four views, and reopens on step 3
  if (server) {
    const bin = mkdtempSync(join(tmpdir(), 'nfgames-check-bin-'));
    const restorePath = fakeCommand(bin, 'codex', `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), a = process.argv.slice(2);
const prompt = a.find((x, i) => i > 0 && /^Use your image generation tool/.test(x));
const m = /into \\.\\/(\\S+)\\/ named/.exec(prompt), n = Number(/make (\\d+) image/.exec(prompt)[1]);
const dir = path.join(a[a.indexOf('-C') + 1], m[1]); fs.mkdirSync(dir, { recursive: true });
for (let i = 1; i <= n; i++) fs.writeFileSync(path.join(dir, 'image-' + i + '.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
`);
    const wb = await context.newPage();
    wb.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`new model: ${m.text()}`); });
    wb.on('pageerror', (e) => errors.push(`new model: ${e}`));
    wb.on('response', (r) => { if (r.status() >= 400) errors.push(`new model: ${r.status()} ${new URL(r.url()).pathname}`); });
    try {
      await wb.goto(new URL('?view=viewer', url).href);
      const side = (q) => wb.locator('#sideBody .lent').locator(q);
      await wb.waitForFunction(() => { const b = document.querySelector('#sideBody .lent')?.shadowRoot?.querySelector('#newModel'); return b && !b.hidden; }, null, { timeout: 15000 });
      await side('#newModel').click();
      await wb.locator('.mm [data-key="name"]').fill('Check lantern');
      await wb.locator('.mm [data-key="description"]').fill('a small brass street lantern');
      await wb.locator('.mm [data-key="count"]').fill('2');
      await wb.locator('.mm-btn.primary', { hasText: 'Generate' }).click();
      await wb.waitForSelector('.mm-grid .mm-pic', { timeout: 20000 });
      if ((await wb.locator('.mm-grid .mm-pic').count()) !== 2) fail('New model: two concept candidates were asked for');
      // an image opens large, steps to its neighbour, closes with Esc; picking is its own control
      await wb.locator('.mm-grid .mm-pic .mm-open').first().click();
      await wb.waitForSelector('.mm-large');
      const shown = await wb.locator('.mm-large-img').getAttribute('src');
      await wb.locator('.mm-large-next').click();
      if ((await wb.locator('.mm-large-img').getAttribute('src')) === shown) fail('New model: → in the large view shows the next image');
      await wb.keyboard.press('Escape');
      if (await wb.locator('.mm-large').count()) fail('New model: Esc closes the large view');
      if (await wb.locator('.mm-pic.on').count()) fail('New model: looking at an image does not pick it');
      // notes on an image send it back: a new round, revised from it
      await wb.locator('.mm-grid .mm-pic .mm-open').first().click();
      if (!(await wb.locator('.mm-notes-send').isDisabled())) fail('New model: nothing to send back before a note is written');
      await wb.locator('.mm-notes-add').click();
      await wb.locator('.mm-large-img').click({ position: { x: 20, y: 20 } });
      await wb.locator('.mm-notes-pin textarea').fill('no antenna');
      if ((await wb.locator('.mm-large-stage .mm-pin').count()) !== 1) fail('New model: a click on the image in notes mode drops a pin');
      await wb.locator('.mm-notes-send').click();
      await wb.waitForFunction(() => !document.querySelector('.mm-large') && document.querySelector('.mm-from') && !document.querySelector('.mm-wait'), null, { timeout: 20000 });
      if (!/no antenna/.test(await wb.locator('.mm-from').first().textContent())) fail('New model: a revised round shows the notes it was made from');
      await wb.locator('.mm-grid .mm-pic .mm-open').first().click();
      await wb.locator('.mm-large-pick').click();
      await wb.waitForSelector('.mm-pic.on');
      if (await wb.locator('.mm-large').count()) fail('New model: picking in the large view closes it');
      await wb.locator('.mm-btn', { hasText: 'Use this one' }).click();
      await wb.waitForSelector('.mm-views');
      await wb.locator('.mm-btn.primary', { hasText: 'Generate views' }).click();
      await wb.waitForFunction(() => document.querySelectorAll('.mm-view .mm-grid').length === 4 && !document.querySelector('.mm-wait'), null, { timeout: 40000 });
      if (!(await wb.locator('.mm-btn', { hasText: 'Approve views' }).isDisabled())) fail('New model: the views cannot be approved before each has a pick');
      for (let i = 0; i < 4; i++) { await wb.locator('.mm-view').nth(i).locator('.mm-pick').first().click(); await wb.waitForFunction((n) => document.querySelectorAll('.mm-view .mm-pic.on').length === n, i + 1); }
      await wb.locator('.mm-btn', { hasText: 'Approve views' }).click();
      // step 3 says what it needs: here no workflows folder is set, so it names that and Generate model stays off
      // (the ComfyUI card is step 3's second: Build in Forma, first, has its own needs)
      const comfy = wb.locator('.mm-card').nth(1);
      await comfy.locator('.mm-needs .mm-need.bad').first().waitFor({ timeout: 20000 });
      if (!/workflows folder/i.test(await comfy.locator('.mm-needs').textContent())) fail('New model: step 3 names the workflows folder as missing');
      await wb.locator('.mm [data-key="length"]').fill('0.4');
      if (!(await wb.locator('.mm-go').isDisabled())) fail('New model: Generate model is off until everything it needs is there');
      // the views check sits under the views: off when Blender is missing, else pressing it ends in an answer (a warning, a note or "agree") and never in a generated model
      const compare = wb.locator('.mm-btn', { hasText: 'Check the views against each other' });
      if ((await compare.count()) !== 1) fail('New model: step 3 has one button to check the views against each other');
      const blenderMissing = await wb.locator('.mm-need.bad', { hasText: /Blender/ }).count();
      if (blenderMissing !== (await compare.isDisabled() ? 1 : 0)) fail('New model: the views check is off exactly when Blender is missing');
      if (!blenderMissing) {
        await compare.click();
        await wb.waitForFunction(() => !!document.querySelector('.mm-views-check, .mm-bad:not(.mm-need)') || /views agree/.test(document.querySelector('.mm')?.textContent || ''), null, { timeout: 60000 });
        if (!(await wb.locator('.mm-go').isDisabled())) fail('New model: the views check does not turn Generate model on');
      }
      const kept = join(root, '.nfgames', 'drafts', 'check-lantern');
      const views = existsSync(join(kept, 'views')) ? readdirSync(join(kept, 'views')).sort().join() : '';
      console.log(`new model: concept.png ${existsSync(join(kept, 'concept.png')) ? 'kept' : 'MISSING'}; views: ${views}`);
      if (!existsSync(join(kept, 'concept.png')) || views !== 'back.png,front.png,left.png,right.png') fail('New model: an approved draft keeps concept.png and its four views');
      await wb.reload();
      await wb.locator('#nfnav .view[data-view="viewer"]').click();
      await wb.waitForFunction(() => document.querySelector('#sideBody .lent')?.shadowRoot?.querySelector('#drafts button.model'), null, { timeout: 15000 });
      await side('#drafts button.model').first().click();
      await wb.waitForSelector('.mm-step.on');
      if (!/Model/.test(await wb.locator('.mm-step.on').textContent())) fail('New model: an approved draft reopens on its Model step');
      // step 3, the other way to make it: built in code by your agent. What the editor can fetch has a Get it button
      // (not pressed here: it downloads from GitHub), ComfyUI's controls go, and with no agent watching Send stays off.
      // All of it is in step 3's second card (Build in Forma, the first, has its own needs list)
      const lantern = () => JSON.parse(readFileSync(join(kept, 'draft.json'), 'utf8'));
      const other = wb.locator('.mm-card').nth(1);
      await other.locator('.mm-needs .mm-need.bad').first().waitFor({ timeout: 20000 });
      if ((await other.locator('.mm-need.bad .mm-get').count()) !== 1) fail(`New model: the missing workflows folder has a Get it button (${await other.locator('.mm-need.bad .mm-get').count()})`);
      // the clean-up's program too: where AutoRemesher is missing, its line has the same button
      await wb.locator('.mm [data-key="cleanup"]').check();
      await other.locator('.mm-need:has-text("AutoRemesher")').first().waitFor({ timeout: 20000 });
      if ((await other.locator('.mm-need.bad:has-text("AutoRemesher")').count()) && !(await other.locator('.mm-need.bad:has-text("AutoRemesher") .mm-get').count())) fail('New model: a missing AutoRemesher has a Get it button');
      await wb.locator('.mm [data-key="cleanup"]').uncheck();
      await wb.waitForFunction(() => !/AutoRemesher/.test(document.querySelectorAll('.mm-card')[1]?.querySelector('.mm-needs ul')?.textContent || ''), null, { timeout: 20000 });
      await wb.locator('.mm-maker input[value="code"]').check();
      await wb.waitForFunction(() => /img2threejs/.test(document.querySelectorAll('.mm-card')[1]?.querySelector('.mm-needs ul')?.textContent || '') && !document.querySelector('.mm [data-key="faces"]'), null, { timeout: 20000 });
      if ((await other.locator('.mm-card-title').textContent()) !== 'Built in code, by your agent') fail('New model: the second card is titled by the way it makes the model');
      const codeNeeds = await other.locator('.mm-needs li.mm-need').count(), sendOff = await wb.locator('.mm-go').isDisabled();
      await wb.locator('.mm [data-key="length"]').fill('0.4');
      console.log(`new model, built in code: ${codeNeeds} things needed; Send to your agent is ${sendOff && await wb.locator('.mm-go').isDisabled() ? 'off' : 'ON'} with no agent watching; kept as ${lantern().maker}`);
      if (codeNeeds !== 3 || (await other.locator('.mm-need.bad .mm-get').count()) !== 1) fail('New model: built in code needs three things, and the missing img2threejs has a Get it button');
      if (!/Send to your agent/.test(await wb.locator('.mm-go').textContent()) || !(await wb.locator('.mm-go').isDisabled())) fail('New model: Send to your agent is off while something it needs is missing');
      if (!/80k to 180k tokens/.test(await wb.locator('.mm-cost').textContent())) fail('New model: built in code says what it costs');
      if (lantern().maker !== 'code') fail('New model: the way the model is made is kept with the draft');
      // a build job that ended while the tab was closed (written here by hand, as a session and the editor would leave it)
      // is settled when the draft is opened: the model is recorded, the draft is free, and the editor's score is shown
      const jobId = '20260101-0000-check-lantern', jobDir = join(root, '.review', jobId), glb = 'models/check-lantern/check-lantern.glb';
      mkdirSync(jobDir, { recursive: true });
      writeFileSync(join(jobDir, 'job.json'), JSON.stringify({ id: jobId, createdAt: new Date().toISOString(), kind: 'build', by: 'nfgames.code-model', title: 'New model: Check lantern', note: '', workflow: { id: 'code', label: 'Built in code' }, references: [], pins: [], match: null, build: { draft: 'check-lantern', length: 0.4 } }));
      writeFileSync(join(jobDir, 'status.json'), JSON.stringify({ state: 'done', summary: 'built', updatedAt: new Date().toISOString(), changedFiles: [glb], step: '',
        build: { model: glb, length: 0.4, shape: { longest: 0.4, origin: [0.5, 0.5, 0.5], triangles: 4212, pieces: 9 }, score: { mean: 0.81, views: { front: 0.86, back: 0.84 } }, scoreError: null, warnings: ['the model\'s front is not toward +Z (the scorer turned it 90°)'] } }));
      const recorded = await wb.evaluate(async (job) => (await fetch('/api/p/nfgames.model-maker/draft/build', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug: 'check-lantern', job, length: 0.4 }) })).status, jobId);
      if (recorded !== 200) fail(`New model: a build job is recorded with its draft, the editor answered ${recorded}`);
      await wb.reload();
      await wb.locator('#nfnav .view[data-view="viewer"]').click();
      await wb.waitForFunction(() => document.querySelector('#sideBody .lent')?.shadowRoot?.querySelector('#drafts button.model'), null, { timeout: 15000 });
      await side('#drafts button.model').first().click();
      await wb.waitForSelector('.mm-score', { timeout: 20000 });
      const scoreLine = await other.locator('.mm-score').textContent(), savedLine = await other.locator('.mm-made p').first().textContent();
      console.log(`new model, built in code: "${savedLine}" "${scoreLine}"`);
      if (scoreLine !== 'Score 0.81 (front 0.86, back 0.84)' || !/4,212 triangles, 9 pieces/.test(savedLine)) fail('New model: a finished build shows its mesh and the editor\'s score');
      if ((await other.locator('.mm-made a', { hasText: 'Open in Models' }).count()) !== 1 || !(await wb.locator('.mm-bad', { hasText: 'not toward +Z' }).count())) fail('New model: a finished build opens in Models, and its warnings are shown');
      if (lantern().build !== undefined || lantern().model?.path !== glb) fail('New model: a finished build is recorded as the draft\'s model, and the draft is free again');
      rmSync(jobDir, { recursive: true, force: true });
      // a second draft from the user's own pictures alone, taken as a set in step 1: each goes where its file name says,
      // nothing is generated, and with a side missing it stops in Views, where the last one is added on its row
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'), named = (name) => ({ name, mimeType: 'image/png', buffer: png });
      const newDraft = async (name) => {
        await wb.locator('#nfnav .view[data-view="viewer"]').click();
        await wb.waitForFunction(() => { const b = document.querySelector('#sideBody .lent')?.shadowRoot?.querySelector('#newModel'); return b && !b.hidden; }, null, { timeout: 15000 });
        await side('#newModel').click();
        await wb.locator('.mm:visible [data-key="name"]').fill(name);
      };
      const places = () => wb.locator('.mm-ownset:visible select').evaluateAll((all) => all.map((s) => s.value));
      const onStep = (title) => wb.waitForFunction((t) => [...document.querySelectorAll('.mm-step.on')].some((b) => b.offsetParent && b.textContent.includes(t)), title, { timeout: 20000 });
      const draftOf = (slug) => { const dir = join(root, '.nfgames', 'drafts', slug), d = JSON.parse(readFileSync(join(dir, 'draft.json'), 'utf8')); return { dir, d, rounds: [...d.concept.rounds, ...Object.values(d.views.rounds).flat()] }; };
      const isPng = (f) => existsSync(f) && readFileSync(f).subarray(0, 4).toString('latin1') === '\x89PNG';
      await newDraft('Own crate');
      if ((await wb.locator('.mm:visible .mm-btn', { hasText: 'Use your own images' }).count()) !== 1) fail('New model: step 1 has one button to use your own images');
      await wb.locator('.mm:visible .own-set').setInputFiles(['concept.png', 'crate_front.png', 'crate-back.png', 'left.png', 'drawing.png'].map(named));
      await wb.waitForSelector('.mm-ownset:visible .mm-own-item');
      if ((await places()).join() !== 'concept,front,back,left,') fail(`New model: your own pictures take the places their names say, they took ${await places()}`);
      if (!/Views/.test(await wb.locator('.mm-use-own:visible').textContent())) fail('New model: a set without the right view goes on to Views');
      await wb.locator('.mm-use-own:visible').click();
      await onStep('Views');
      await wb.waitForFunction(() => [...document.querySelectorAll('.mm-bad')].some((p) => p.offsetParent && /Still without a picture: right/.test(p.textContent)), null, { timeout: 15000 });
      await wb.locator('.mm:visible .own-right').setInputFiles(named('drawing.png'));
      await wb.waitForFunction(() => [...document.querySelectorAll('.mm-view .mm-pic.on')].filter((p) => p.offsetParent).length === 4, null, { timeout: 15000 });
      await wb.locator('.mm:visible .mm-btn', { hasText: 'Approve views' }).click();
      await onStep('Model');
      const crate = draftOf('own-crate');
      console.log(`new model, own pictures: ${crate.d.status}; ${crate.rounds.length} rounds, ${crate.rounds.filter((r) => r.own).length} of them the user's own`);
      if (crate.d.status !== 'ready' || crate.rounds.length !== 5 || !crate.rounds.every((r) => r.own === true && r.images.length === 1)) fail('New model: a draft of your own pictures is ready, with nothing generated');
      if (!isPng(join(crate.dir, 'concept.png')) || !['front', 'back', 'left', 'right'].every((v) => isPng(join(crate.dir, 'views', `${v}.png`)))) fail('New model: your own pictures are kept as concept.png and the four views');
      // a third: a whole set with no concept among it goes straight to the model step, the three-quarter view standing in
      // as the concept. One of its pictures was added as a reference first: the list offers it, and the user says what it shows
      await newDraft('Own set');
      await wb.locator('.mm:visible .mm-drop input[type=file]').setInputFiles(named('shot-01.png'));
      await wb.waitForSelector('.mm:visible .mm-drop .mm-pic', { timeout: 15000 });
      await wb.locator('.mm:visible .mm-btn', { hasText: 'Use your own images' }).click();
      await wb.waitForSelector('.mm-ownset:visible .mm-own-item');
      await wb.locator('.mm:visible .own-set').setInputFiles(['front.png', 'back.png', 'left.png', 'right.png', 'top.png'].map(named));
      await wb.waitForFunction(() => [...document.querySelectorAll('.mm-own-item')].filter((p) => p.offsetParent).length === 6, null, { timeout: 15000 });
      if ((await places()).join() !== ',front,back,left,right,top') fail(`New model: a reference is listed with no place yet, the set took ${await places()}`);
      if (!/Model/.test(await wb.locator('.mm-use-own:visible').textContent())) fail('New model: a set with all four sides goes straight to the model step');
      await wb.locator('.mm-ownset:visible select').nth(0).selectOption('three-quarter');
      await wb.locator('.mm-use-own:visible').click();
      await onStep('Model');
      const set = draftOf('own-set');
      console.log(`new model, a set of own pictures: ${set.d.status}; views ${set.d.views.list.join(', ')}`);
      if (set.d.status !== 'ready' || set.d.views.list.join() !== 'front,back,left,right,three-quarter,top' || set.rounds.length !== 7 || !set.rounds.every((r) => r.own === true)) fail('New model: a whole set of your own pictures is ready at once, with its extra views listed');
      if (!isPng(join(set.dir, 'concept.png')) || !set.d.views.list.every((v) => isPng(join(set.dir, 'views', `${v}.png`)))) fail('New model: a set keeps concept.png and a file for each of its views');
    } catch (e) { fail(`New model: ${e.message}`); }
    await wb.close(); restorePath(); rmSync(bin, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });   // Windows: a fake that is still exiting holds its .exe a moment
  }

  // New model's step 3 on a draft with approved views: Build in Forma first, Generate with ComfyUI second; the Build button
  // is off and says why. Then a Build tab on the fixture's build: its two cycles, the references beside the renders, the
  // script's change, keyboard, and the whole picture on Enter.
  if (fixture) {
    const wb = await context.newPage();
    wb.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`build in forma: ${m.text()}`); });
    wb.on('pageerror', (e) => errors.push(`build in forma: ${e}`));
    wb.on('response', (r) => { if (r.status() >= 400) errors.push(`build in forma: ${r.status()} ${new URL(r.url()).pathname}`); });
    try {
      // the agent list is held back at first: Set up with my agent stays off while it loads
      let letAgents; const agentsHeld = new Promise((r) => { letAgents = r; });
      await wb.route('**/api/agents', async (r) => { await agentsHeld; await r.continue().catch(() => {}); });   // handled already once unrouted: fine
      await wb.goto(new URL('?view=home', url).href);
      await wb.waitForFunction(() => window.__workbench && window.__workbench.plugins.length, null, { timeout: 15000 });
      await wb.evaluate((f) => window.__workbench.commands.execute('nfgames.model-maker/new-model', { slug: f.slug, name: f.name }), fixture);
      await wb.waitForFunction(() => /not built/.test(document.querySelector('.mm-card')?.textContent || '') && !document.querySelector('.mm-card .mm-wait') && document.querySelector('.mm-card .mm-setup'), null, { timeout: 30000 });
      const loading = { off: await wb.locator('.mm-card .mm-setup').first().isDisabled(), why: await wb.locator('.mm-card .mm-setup').first().getAttribute('title') };
      if (!loading.off || !/Looking for your agents/.test(loading.why || '')) fail(`step 3: Set up with my agent is off while the agent list loads (${JSON.stringify(loading)})`);
      letAgents(); await wb.unroute('**/api/agents');
      await wb.waitForSelector('.mm-card .mm-card-title', { timeout: 20000 });
      const cards = await wb.locator('.mm-card .mm-card-title').allTextContents();
      console.log(`step 3: cards ${cards.join(', ')}`);
      if (cards.join('|') !== 'Build in Forma|Generate with ComfyUI') fail(`step 3: Build in Forma comes first and Generate with ComfyUI second (${cards.join(', ')})`);
      await wb.waitForFunction(() => /not built/.test(document.querySelector('.mm-card')?.textContent || '') && /forma-ref/.test(document.querySelector('.mm-card')?.textContent || '') && !document.querySelector('.mm-card .mm-wait'), null, { timeout: 30000 });
      const card = wb.locator('.mm-card').first();
      // a build of this model waits: the card is that build, and the form is behind "New build anyway"
      if (!/A build of this model is waiting for you/.test(await card.locator('.mm-made').textContent())) fail('step 3: a live build of this model is said first');
      if (await card.locator('#fw-kind').isVisible()) fail('step 3: the form is folded away while a build of this model is open');
      await card.locator('.mm-another > summary').click();
      if (!(await card.locator('.mm-build').isDisabled())) fail('step 3: Build is off while the engines are missing');
      const why = await card.locator('.mm-why').textContent();
      console.log(`step 3: Build is off: ${why}`);
      if (!/^Not ready: [0-9]+ engines are missing \(see What this step needs\) · no agent is ready · .*already being built/.test(why)) fail(`step 3: every reason Build is off, once each, in plain words (${why})`);
      // each missing engine once: its name and where it was looked for, from the model-workflow folder (the whole path in the title)
      const where = await card.locator('.mm-needs .mm-need.bad .mm-where').evaluateAll((es) => es.map((e) => [e.textContent, e.title]));
      // BoneDry and hullyeah are listed too, as not needed for a build (a !, not a ✕)
      const optional = await card.locator('.mm-needs .mm-need.unknown').evaluateAll((es) => es.map((e) => e.textContent));
      if (optional.filter((t) => /needed for rig and finish, not for a build/.test(t)).length !== 2) fail(`step 3: BoneDry and hullyeah are listed as not needed for a build: ${JSON.stringify(optional)}`);
      if (where.length !== 4 || where.some(([t, full]) => !full.endsWith(t.replace(/\//g, full.includes('\\') ? '\\' : '/')) || /Set up the engines/.test(t))) fail(`step 3: a missing engine shows where it was looked for, short, with the whole path in its title: ${JSON.stringify(where)}`);
      if ((await card.locator('.mm-needs').first().textContent()).split('Set up with my agent').length > 3) fail('step 3: how to set up is said once, not on every row');
      const setup = card.locator('.mm-setup');
      if (!(await setup.isDisabled()) || !/Setup instructions are not installed yet\./.test(await card.locator('.mm-setup-why').textContent())) fail('step 3: Set up with my agent is off, and says why, while FOR-AGENTS.md is missing');
      if (!(await card.locator('.mm-btn', { hasText: 'Copy setup instructions' }).isDisabled())) fail('step 3: Copy setup instructions is off while there are none');
      if ((await card.locator('#fw-kind').inputValue()) !== 'vehicle') fail('step 3: What it is is guessed from the description (a skiff is a vehicle)');
      for (const id of ['fw-kind', 'fw-length', 'fw-moves', 'fw-notes', 'fw-cycles', 'fw-checkpoints', 'fw-agent']) if (!(await wb.locator(`label[for="${id}"]`).count())) fail(`step 3: ${id} has a label`);
      const named = await wb.locator('.mm-grid .mm-pic-label').allTextContents();
      if (named[0] !== 'concept' || named.length < 5) fail(`step 3: the reference pictures are named (${named})`);
      await card.locator('#fw-length').fill('4.2'); await wb.locator('.mm h2').click();
      await card.locator('.mm-another > summary').click();   // folded again, for the picture
      // the pictures: the bottom panel is put away while they are taken (back after the comparison)
      const toggleBottom = () => wb.evaluate(() => window.__workbench.commands.execute('core/toggle-bottom'));
      if (shots) {
        mkdirSync(resolve(shots), { recursive: true }); await toggleBottom(); await wb.waitForTimeout(500); await wb.screenshot({ path: join(resolve(shots), 'step3.png') }); console.log(`screenshot: ${join(shots, 'step3.png')}`);
        await card.locator('.mm-another > summary').click(); await card.locator('.mm-needs').first().evaluate((e) => e.scrollIntoView({ block: 'start' })); await wb.waitForTimeout(300);
        await wb.screenshot({ path: join(resolve(shots), 'step3-needs.png') }); console.log(`screenshot: ${join(shots, 'step3-needs.png')}`); await card.locator('.mm-another > summary').click();
      }

      await wb.evaluate((f) => window.__workbench.commands.execute('nfgames.forma-workflow/open-build', { id: f.id, name: f.name }), fixture);
      await wb.waitForFunction(() => document.querySelectorAll('.fw-cycle').length === 2 && document.querySelector('.fw-line.add'), null, { timeout: 20000 });
      const tab = await wb.evaluate(() => ({ title: [...document.querySelectorAll('.doc-tab')].map((t) => t.textContent).find((t) => /^Build:/.test(t)), state: document.querySelector('.fw-state').textContent,
        top: document.querySelector('.fw-top').textContent, question: document.querySelector('.fw-question')?.textContent, first: document.querySelector('.fw-cycle.on b').textContent,
        seg: [...document.querySelectorAll('.fw-detail .fw-seg-b')].map((b) => b.textContent), on: document.querySelector('.fw-detail .fw-seg-b.on')?.textContent,
        pair: document.querySelectorAll('.fw-single .fw-pair img').length, adds: document.querySelectorAll('.fw-line.add').length, dels: document.querySelectorAll('.fw-line.del').length,
        list: Math.round(document.querySelector('.fw-list').getBoundingClientRect().width), output: document.querySelector('.fw-top button[aria-label^="Open the agent"]').disabled }));
      console.log(`build tab: ${JSON.stringify(tab)}`);
      if (!/^Build: Check skiff/.test(tab.title || '')) fail('the Build tab is titled Build: <name>');
      if (tab.state !== 'Waiting for you' || !/Cycle 2 of 15/.test(tab.top) || !/Stage: parts/.test(tab.top) || !/Mean 0\.848/.test(tab.top) || !/Max cycles/.test(tab.top)) fail('the Build tab says the state in words, the stage, the cycle of the max cycles and the mean');
      if (!tab.output) fail('Agent output is off when no agent is running');
      const bg = await wb.evaluate(() => document.querySelector('.fw-cycle-detail .fw-background')?.textContent || '');
      if (!/^The backgrounds are not plain \(shading or a floor\)/.test(bg)) fail(`a cycle scored against references on shading or a floor says so (${bg})`);
      if (!/Checkpoint after blockout/.test(tab.question || '') || !/Add cycles/.test(await wb.locator('.fw-ask').textContent())) fail('a waiting build shows its question, with Add cycles');
      const cue = () => wb.evaluate(() => { const q = document.querySelector('.fw-question'); return { short: q.closest('.fw-ask').classList.contains('short'), title: q.title, text: q.textContent, mark: getComputedStyle(q, '::before').content }; });
      const opened = await cue();
      if (opened.short || opened.title !== opened.text || !/▾/.test(opened.mark)) fail(`the open question carries its whole text as its title and a ▾ (${JSON.stringify(opened)})`);
      if (tab.first !== 'Cycle 2' || !tab.adds || !tab.dels) fail('the newest cycle is shown first, with the script\'s change');
      if (tab.seg.join() !== 'front,back,left,right,hero,sheet,All' || tab.on !== 'front') fail(`the view selector offers the views there are and All, the first view chosen: ${tab.seg} (${tab.on})`);
      if (tab.pair !== 2) fail('one view shows the reference and the render side by side');
      if (tab.list > 210) fail(`the cycle list is a narrow column (${tab.list} px)`);
      await wb.waitForFunction(() => [...document.querySelectorAll('.fw-detail img, .fw-list img')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 20000 });
      const sized = await wb.evaluate(() => [...document.querySelectorAll('.fw-detail .fw-pic img, .fw-list img')].map((i) => [i.naturalWidth, Math.round(i.getBoundingClientRect().width)]));
      if (!sized.length || sized.some(([n, w]) => w > n + 1)) fail(`renders are never scaled up: ${JSON.stringify(sized)}`);
      for (const b of await wb.locator('.fw-top button, .fw-ask button, .fw-detail button').all()) if (!((await b.getAttribute('aria-label')) || (await b.textContent()).trim())) fail('every button of the Build tab has a label');
      // → and ← step through the views while the cycle has the focus; All shows every view
      await wb.locator('.fw-detail').focus(); await wb.keyboard.press('ArrowRight');
      if ((await wb.locator('.fw-detail .fw-seg-b.on').textContent()) !== 'back') fail('→ shows the next view');
      const folded = await cue();   // read once the user goes on to the views: one line, the whole question in its title, and a ▸ to say there is more
      if (!folded.short || folded.title !== opened.text || !/▸/.test(folded.mark)) fail(`the read question is one line with its whole text as its title and a ▸ (${JSON.stringify(folded)})`);
      await wb.keyboard.press('ArrowLeft'); await wb.keyboard.press('ArrowLeft');
      if ((await wb.locator('.fw-detail .fw-seg-b.on').textContent()) !== 'All' || (await wb.locator('.fw-all .fw-view').count()) !== 6) fail('← from the first view goes round to All, which shows every view');
      await wb.locator('.fw-detail .fw-seg-b', { hasText: 'front' }).click();
      if (shots) { await wb.waitForTimeout(600); await wb.screenshot({ path: join(resolve(shots), 'build-tab.png') }); console.log(`screenshot: ${join(shots, 'build-tab.png')}`); }
      // the full-size comparison: side by side first (both at their own size), then Flip (Space shows the other), Esc out
      await wb.locator('.fw-single .nf-btn', { hasText: 'Compare at full size' }).click();
      await wb.waitForFunction(() => [...document.querySelectorAll('.fw-full img')].length === 2 && [...document.querySelectorAll('.fw-full img')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 5000 });
      const side = await wb.evaluate(() => ({ mode: document.querySelector('.fw-full .fw-seg-b.on')?.textContent, imgs: [...document.querySelectorAll('.fw-full img')].map((i) => [i.naturalWidth, Math.round(i.getBoundingClientRect().width)]) }));
      if (side.mode !== 'Side by side' || side.imgs.some(([n, w]) => n !== w)) fail(`the full-size comparison opens side by side, both at their own size: ${JSON.stringify(side)}`);
      if (shots) { await wb.screenshot({ path: join(resolve(shots), 'full.png') }); console.log(`screenshot: ${join(shots, 'full.png')}`); }
      await wb.locator('.fw-full .fw-seg-b', { hasText: 'Flip' }).click();
      const flip = async () => wb.evaluate(() => [...document.querySelectorAll('.fw-full img')].map((i) => i.alt).join());
      const before = await flip(); await wb.keyboard.press(' '); const after = await flip();
      if (!/reference/.test(after) || before === after || (await wb.locator('.fw-full img').count()) !== 1) fail(`Flip shows one picture and Space shows the other (${before} -> ${after})`);
      await wb.locator('.fw-full .fw-seg-b', { hasText: 'Slider' }).click();
      if ((await wb.locator('.fw-full .fw-wipe img').count()) !== 2) fail('Slider lays the reference over the render');
      await wb.keyboard.press('Escape');
      if (await wb.locator('.fw-full').count()) fail('Esc closes the comparison');
      if (shots) await toggleBottom();
      // the list: ↓ selects the cycle before; it folds away and stays folded
      await wb.locator('.fw-list').focus(); await wb.keyboard.press('ArrowDown');
      if ((await wb.locator('.fw-cycle.on b').textContent()) !== 'Cycle 1') fail('↓ in the cycle list selects the cycle before');
      if (!/first cycle/.test(await wb.locator('.fw-diff').textContent())) fail('the first cycle\'s script is shown whole, as new');
      await wb.keyboard.press('Enter');
      await wb.waitForSelector('.fw-full img', { timeout: 5000 }); await wb.keyboard.press('Escape');
      await wb.locator('.fw-fold').click();
      if (await wb.locator('.fw-list').isVisible()) fail('the cycle list folds away');
      const kept = await wb.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('fw-list-folded:')));
      if (!kept) fail('a folded cycle list is remembered');
      await wb.locator('.fw-fold').click();
      if (!(await wb.locator('.fw-list').isVisible())) fail('the cycle list comes back');
      // the approve button says what it does: cycles added → Add cycles and go on
      const goText = () => wb.locator('.fw-ask .nf-btn.primary').textContent();
      if ((await goText()) !== 'Approve and go on') fail(`with cycles left, the button reads Approve and go on (${await goText()})`);
      await wb.locator('.fw-ask input[type=number]').fill('3'); await wb.locator('.fw-ask input[type=number]').dispatchEvent('input');
      if ((await goText()) !== 'Add cycles and go on') fail(`with cycles added, the button reads Add cycles and go on (${await goText()})`);
      await wb.locator('.fw-ask input[type=number]').fill(''); await wb.locator('.fw-ask input[type=number]').dispatchEvent('input');
      // a build ended with cycles left (stopped here) offers Resume, and Max cycles stays open for it
      const stopped = await wb.evaluate(async (f) => (await fetch('/api/p/nfgames.forma-workflow/build/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: f.id }) })).status, fixture);
      await wb.evaluate((f) => window.__workbench.commands.execute('nfgames.forma-workflow/open-build', { id: f.id, name: f.name }), fixture);
      await wb.waitForFunction(() => document.querySelector('.fw-state')?.textContent === 'Failed' || !!document.querySelector('.fw-resume'), null, { timeout: 10000 }).catch(() => {});
      const resumable = await wb.evaluate(() => ({ resume: !!document.querySelector('.fw-resume'), max: document.querySelector('.fw-top input.fw-max')?.disabled, starting: /Starting the agent/.test(document.querySelector('.fw-top').textContent), top: document.querySelector('.fw-top').textContent }));
      console.log(`build tab, stopped (${stopped}): ${JSON.stringify(resumable)}`);
      if (stopped !== 200 || !resumable.resume || resumable.max !== false || resumable.starting) fail('a build stopped with cycles left shows Resume, Max cycles open and no "Starting the agent…"');
    } catch (e) { fail(`Build in Forma: ${e.message}`); }
    await wb.close();
  }

  // the Agents screen (🤖): one card per agent and the form to add another; the top bar says whether an agent is ready
  {
    const wb = await context.newPage();
    wb.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`agents: ${m.text()}`); });
    wb.on('pageerror', (e) => errors.push(`agents: ${e}`));
    try {
      await wb.goto(new URL('?view=home', url).href);
      await wb.locator('#activityCore button[title="Agents"]').click();
      await wb.waitForFunction(() => /Add another agent/.test(document.querySelector('.doc-page')?.textContent || ''), null, { timeout: 45000 });   // a slow CLI takes seconds to report its version
      const cards = await wb.locator('.doc-page .plugin-row').count(), bar = await wb.locator('#agent').textContent();
      console.log(`agents: ${cards} cards on the screen; top bar: ${bar}`);
      if (cards < 4) fail('the Agents screen should show a card for each agent and the form to add another');
      if (!/Agent|No agent/.test(bar)) fail('the top bar should say whether an agent is ready');
    } catch (e) { fail(`Agents screen: ${e.message}`); }
    await wb.close();
  }

  if (errors.length) fail(`console errors:\n  ${errors.join('\n  ')}`); else console.log('console: no errors or warnings');
  await context.close();
} finally {
  await browser.close();
  if (server) await new Promise((done) => server.close(done));
  if (temp) { rmSync(temp, { recursive: true, force: true }); rmSync(`${temp}-state`, { recursive: true, force: true }); }
}
console.log(process.exitCode ? 'browser check: FAILED' : 'browser check: passed');
