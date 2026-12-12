// The map editor's server: a map's plan (<maps>/<name>/layout.json) from above in the browser. Move, turn, size, add
// and remove pieces; move where the player arrives, the people, the things, the walkers' rounds; edit doors' and
// things' words; place plants (plants.json). Save checks the plan against its schema, writes it to a temporary file
// and renames it over the old one, keeping the old one as layout.prev.json. A project's Apply actions run its own
// steps and show their output.
//
// ONLY ON THIS MACHINE: bound to 127.0.0.1, never 0.0.0.0. A request whose Host is not this address is refused (so no
// other site, nor a DNS name pointed here, can read or write a plan), a write must come from this page (Origin) as
// JSON, and a map's name can only be a plain folder name under the maps folder. It serves its one page and its own
// API, no other file. Child processes are started with a fixed list of arguments from the project's config (and a
// checked map name): nothing from a request reaches a shell.
import { createServer } from 'node:http';
import { closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CONFIG_NAME, EDITOR_ROOT, loadProject } from './project.mjs';
import { NAME, plantEditing } from './plan.mjs';
import { view3d } from './view3d.mjs';
import { checkFit, checkPlants } from './check.mjs';
import { createJobs } from './jobs.mjs';
import { listRefs, resolveRef } from './models.mjs';
import { readMaterialLibrary, resolveMaterialFile } from './materials.mjs';
import { briefFor, createReview, failUnfinished, listReviews, publicWorkflows, reconcileRuns, stoppedSummary, LIMITS } from './reviews.mjs';
import { writeStatus } from './matchloop.mjs';
import { LOOP, createMatcher } from './match.mjs';
import { installThree, vendorBase, vendorFile, vendorState } from './vendor.mjs';
import { HOME, addRecent, browse, configTrust, insideHome, recentProjects, trustConfig } from './home.mjs';
import { createEvents } from './events.mjs';
import { createPluginManager } from './plugins/manager.mjs';
import { API_VERSION } from './plugins/manifest.mjs';
import { createVault } from './vault.mjs';
import { createSpend } from './spend.mjs';
import { createServices } from './services.mjs';
import { createRequestLoop, writeSafely } from './requests.mjs';
import { createAgents } from './agents.mjs';

/** The connected agent: the watcher's heartbeat (fresh, under 60 s, and its process alive), else a run the workbench launched. */
function agentStatus(reviewsDir, agents) {
  try {
    const a = JSON.parse(readFileSync(join(reviewsDir, '.agent.json'), 'utf8'));
    let alive = false; try { process.kill(a.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    if (Date.now() - a.at < 60000 && alive) return { connected: true, agent: String(a.agent || 'an agent'), via: 'watcher' };
  } catch { /* no heartbeat */ }
  const run = agents.running()[0];
  return run ? { connected: true, agent: String(run.label || run.agent), via: 'launched' } : { connected: false, via: null };
}
/** The same, with the default agent and whether it has passed its test (asked of the agents list, so asynchronous). */
async function agentStatusFull(reviewsDir, agents) {
  const d = await agents.defaultAgent();
  const row = d ? (await agents.list()).find((r) => r.id === d) : null;
  return { ...agentStatus(reviewsDir, agents), default: d, label: row?.label ?? null, ready: !!row?.ready };
}

const TYPES = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.glb': 'model/gltf-binary', '.wgsl': 'text/plain; charset=utf-8', '.ktx2': 'image/ktx2', '.yaml': 'text/yaml; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };

const MAX_BODY = 2 * 1024 * 1024;
export const HOST = '127.0.0.1';

/** Only this machine's own page: the Host header must be this server's loopback address. */
export const hostAllowed = (host, port) => host === `127.0.0.1:${port}` || host === `localhost:${port}`;
/** A write must come from this page, as JSON. */
export const writeAllowed = (headers, port) => hostAllowed(headers.host, port) && headers.origin === `http://${headers.host}` && String(headers['content-type'] || '').startsWith('application/json');

/** editor.html with the plant edits it shares with the server (plan.mjs plantEditing) and the 3D view's maths (view3d.mjs) written into it. */
const navHtml = () => readFileSync(join(EDITOR_ROOT, 'src', 'nav.html'), 'utf8');
const importMap = () => JSON.stringify({ imports: { three: `${vendorBase()}build/three.module.js`, 'three/addons/': `${vendorBase()}examples/jsm/` } });
export const page = () => readFileSync(join(EDITOR_ROOT, 'src', 'editor.html'), 'utf8').replace('/*@plantEditing*/ null', () => plantEditing.toString()).replace('/*@view3d*/ null', () => view3d.toString()).replace('<!--@nav-->', navHtml);

/** viewer.html with the import map for the pinned three.js written into it (served from /vendor once installed). */
export const viewerPage = () => readFileSync(join(EDITOR_ROOT, 'src', 'viewer.html'), 'utf8').replace('/*@importmap*/', importMap).replace('<!--@nav-->', navHtml);
/** The workbench (src/shell/index.html) with the import map and the nav bar written in. */
export const shellPage = () => readFileSync(join(EDITOR_ROOT, 'src', 'shell', 'index.html'), 'utf8').replace('/*@importmap*/', importMap).replace('<!--@nav-->', navHtml);
const SHELL = join(EDITOR_ROOT, 'src', 'shell');
/** A file of src/shell for /shell/<rest>: inside that folder (real paths compared), no hidden parts. */
function shellFile(rest) {
  let rel; try { rel = decodeURIComponent(rest); } catch { return null; }
  if (rel.includes('\0')) return null;
  const f = resolve(SHELL, rel), r = relative(SHELL, f);
  if (!r || r.startsWith('..') || isAbsolute(r) || r.split(sep).some((x) => x.startsWith('.'))) return null;
  try {
    const base = realpathSync(SHELL), real = realpathSync(f);
    return real.startsWith(base + sep) && statSync(real).isFile() ? real : null;
  } catch { return null; }
}
const DIRECTED_KIT = resolve(EDITOR_ROOT, '..', '..', 'directed-kit', 'directed-lighting');
/** Read-only local mount of sibling directed-kit/directed-lighting for WebGPU look-dev views (/directed-kit/<rest>). */
function directedKitFile(rest) {
  if (!existsSync(DIRECTED_KIT)) return null;
  let rel; try { rel = decodeURIComponent(rest); } catch { return null; }
  if (rel.includes('\0')) return null;
  const f = resolve(DIRECTED_KIT, rel), r = relative(DIRECTED_KIT, f);
  if (!r || r.startsWith('..') || isAbsolute(r) || r.split(sep).some((x) => x.startsWith('.'))) return null;
  try {
    const base = realpathSync(DIRECTED_KIT), real = realpathSync(f);
    return real.startsWith(base + sep) && statSync(real).isFile() ? real : null;
  } catch { return null; }
}

/** The plan compiled (when the project compiles) and checked, for the page: nothing is written. */
export async function preview(project, name, plan, plants = undefined, plugins = null) {
  const errors = await project.planErrors(plan, name);
  if (plugins) for (const list of await plugins.runHook('validate', { plan, name })) if (Array.isArray(list)) errors.push(...list.map(String));
  if (plants) errors.push(...(await project.plantsErrors(plants)));
  if (errors.length) return { errors, problems: [], seated: {}, overlays: null, status: null };
  const ctx = project.ctx, kinds = await project.kinds(name, plan), { hooks } = project;
  let built = null;
  if (hooks.compile) {
    try { built = (await hooks.compile({ plan, plants: plants ?? null, name, kinds }, ctx)) || null; } catch (e) { return { errors: [`the compile failed: ${e.message}`], problems: [], seated: {}, overlays: null, status: null }; }
  }
  const problems = [];
  if (project.builtInCheck) {
    problems.push(...checkFit(plan, kinds));
    if (plants && project.plants) problems.push(...checkPlants(plants, plan, kinds, { plantKinds: project.plants.kinds, clearance: project.plants.clearance, tall: project.plants.tall, tallClearance: project.plants.tallClearance }));
  }
  if (plugins) for (const list of await plugins.runHook('check', { plan, plants: plants ?? null, built, name, kinds })) if (Array.isArray(list)) problems.push(...list);
  for (const m of project.modelProblems ? project.modelProblems() : []) problems.push({ kind: 'model', text: `${m.file}: ${m.error} (drawn as 2 x 2 m)`, sel: [], at: null });
  if (hooks.check) problems.push(...((await hooks.check({ plan, plants: plants ?? null, built, name, kinds }, ctx)) || []));
  const status = hooks.status ? (await hooks.status({ plan, plants: plants ?? null, built, name }, ctx)) || [] : null;
  return { errors, problems, seated: (built && built.seated) || {}, overlays: (built && built.overlays) || null, status, log: (built && built.log) || [] };
}

/** The server for `project`. `port` is the one it will listen on (the Host check needs it). */
export function createEditor(initial, { port = initial.port, defaultMap = null, dryRun = false, editorRoot = EDITOR_ROOT, fetchImpl = fetch, home = HOME, stateDir = join(HOME, '.nfgames-editor'), pluginDirs = {}, securityBin = undefined, requestInterval = 2000, agents = null } = {}) {
  const events = createEvents();
  let project = initial, jobs = createJobs(project, { dryRun, events }), startMap = defaultMap, matcher = createMatcher(project);
  const dirs = { builtinDir: join(EDITOR_ROOT, 'plugins'), userDir: join(stateDir, 'plugins'), packagesDir: join(stateDir, 'packages'), ...pluginDirs };
  const providers = new Map(), vault = createVault({ stateDir, ...(securityBin !== undefined ? { securityBin } : {}) }), spend = createSpend({ stateDir });
  agents ??= createAgents({ stateDir, events });   // built once: a launched run outlives a project switch
  // the last 20 finished runs (runId -> metadata), so the Agent tab can show & read recent finished runs across reload
  const finished = new Map();
  const offExit = [agents.onExit(({ runId, jobDir, agent, label, startedAt, endedAt, code, reason }) => {
      finished.set(runId, { runId, jobDir, agent, label: label || agent, startedAt: startedAt ?? null, endedAt: endedAt ?? Date.now(), code: code ?? null, reason: reason || 'exit' });
      while (finished.size > 20) finished.delete(finished.keys().next().value);
    }),
    // A run in a job folder (one with job.json, whichever project is open now: the launch already kept it in a reviews folder) that ended before the job said it was finished leaves the job failed.
    agents.onExit(({ jobDir, ...end }) => { try { if (existsSync(join(jobDir, 'job.json'))) failUnfinished(jobDir, stoppedSummary(end)); } catch { /* the job folder is gone or unwritable: nothing to mark */ } })];
  const reconcile = () => { try { reconcileRuns(project.reviewsDir); } catch { /* no reviews folder */ } };
  reconcile();
  /** The agent a review starts: an id, null for the default, 'none' for a session the user started. Returns the id to launch, or null for 'none'. Throws 400 (bad value), 409 (nobody ready). */
  async function pickAgent(want) {
    if (want === 'none') return null;
    if (want !== undefined && want !== null && (typeof want !== 'string' || !want)) throw Object.assign(new Error('agent: an agent id, null for the default, or "none"'), { code: 400 });
    const rows = await agents.list(), row = want ? rows.find((r) => r.id === want) : rows.find((r) => r.isDefault && r.ready) ?? rows.find((r) => r.ready);
    if (want && !row) throw Object.assign(new Error(`unknown agent '${want}'`), { code: 400 });
    if (!row || !row.ready) throw Object.assign(new Error('No agent is ready: open Agents to connect one.'), { code: 409 });
    return row.id;
  }
  /** A job's folder from an id sent by the page (a plain name), else null. */
  const jobDirOf = (id) => (typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? join(project.reviewsDir, id) : null);
  /** Starts `agent` on job `id`: in the model's folder, with only the job folder added (the brief names bin/match.mjs by path: running it needs no write access), and no service grants. */
  async function startJob(agent, id, brief) {
    const dir = join(project.reviewsDir, id), job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')), asset = project.resolveAsset(job.model && job.model.path);
    return agents.launch({ agent, jobDir: dir, workdir: asset ? dirname(asset.file) : project.root, addDirs: [dir], brief, grants: [], label: `review ${id}` });
  }
  let services;
  const makePlugins = () => createPluginManager({ ...dirs, stateDir, project, jobs, events, providers, agents, services: () => services, port, fetchImpl, log: (...a) => console.error('plugins:', ...a) });
  let plugins = makePlugins();
  services = createServices({ listPlugins: () => plugins.list(), activate: (id) => plugins.activate(id), providers, vault, spend, events });
  const requestLoop = () => createRequestLoop({ reviewsDir: project.reviewsDir, services, events, interval: requestInterval, agentConnected: () => agentStatus(project.reviewsDir, agents).connected, grantsFor: (dir) => agents.grantsFor(dir) });
  let requests = requestLoop();
  const ready = plugins.fire('onStartup', 'onProject');
  project.ctx.dryRun = dryRun;
  const fallback = () => startMap || project.defaultMap || project.listMaps()[0] || null;
  let switching = false;
  /** Opens another project folder (inside home). A config not yet trusted is not run: { needsTrust, config }. */
  async function switchProject(root, { trust = false } = {}) {
    if (switching) throw Object.assign(new Error('already switching project'), { code: 409 });
    const dir = insideHome(home, root);
    if (!dir) throw Object.assign(new Error('only folders in your home folder can be opened'), { code: 400 });
    const running = jobs.current();
    if (running && running.state === 'running') throw Object.assign(new Error(`wait for ${running.kind} to finish`), { code: 409 });
    if (matcher.busy()) throw Object.assign(new Error('wait for reference match to finish'), { code: 409 });
    // a plugin's agent at work (a build) would lose its plugin, its routes and its request loop: refused. One waiting for the user has no live run.
    if (plugins.liveRuns().length) throw Object.assign(new Error('A build is running in this project: wait for its checkpoint or stop it first.'), { code: 409 });
    const t = configTrust(stateDir, dir);
    if (t === 'ask' && !trust) return { needsTrust: true, config: join(dir, CONFIG_NAME) };
    switching = true;
    try {
      if (t === 'ask') trustConfig(stateDir, dir);
      let next;
      try { next = await loadProject({ root: dir }); } catch (e) { throw Object.assign(new Error(e.message), { code: 400 }); }
      await plugins.close();
      matcher.stop();
      project = next; jobs = createJobs(project, { dryRun, events }); matcher = createMatcher(project); project.ctx.dryRun = dryRun; startMap = null; reconcile();
      plugins = makePlugins(); await plugins.fire('onStartup', 'onProject'); events.emit('project/changed', { root: dir });
      requests.stop(); requests = requestLoop();
      addRecent(stateDir, dir);
      return { ok: true, root: dir, maps: project.listMaps() };
    } finally { switching = false; }
  }
  const server = createServer(async (req, res) => {
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer' }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
    const sendFile = (file, type, size = null, missing = 'not here') => {
      let len = size;
      if (len === null) { try { len = statSync(file).size; } catch { return send(404, { error: missing }); } }
      const stream = createReadStream(file);
      stream.on('error', () => { if (!res.headersSent) send(404, { error: missing }); else res.destroy(); });
      res.on('close', () => stream.destroy());
      stream.on('open', () => {
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': len, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer' });
        stream.pipe(res);
      });
    };
    try {
      if (!hostAllowed(req.headers.host, port)) return send(403, { error: `local only: open http://127.0.0.1:${port}/` });
      const url = new URL(req.url, 'http://x'), path = url.pathname;
      const body = async (limit = MAX_BODY) => {
        // a body over the limit is read to its end and dropped (up to 64 MB more), so the connection stays usable for the
        // next request; leaving the loop early would destroy the request and hang the client's next request on that connection
        const parts = []; let size = 0, over = false;
        for await (const part of req) {
          size += part.length;
          if (size > limit) { over = true; if (size > limit + 64 * 1024 * 1024) { res.setHeader('Connection', 'close'); break; } continue; }
          parts.push(part);
        }
        if (over) throw Object.assign(new Error('too big'), { code: 413 });
        return JSON.parse(Buffer.concat(parts).toString('utf8'));
      };
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) return send(200, shellPage(), 'text/html; charset=utf-8');
      // the map editor and the model viewer are tabs of the workbench: a browser opening one at the top goes to the
      // workbench with that tab open (?alone keeps the bare page, for scripts); the workbench's own frames get the page
      const topLevel = req.headers['sec-fetch-dest'] === 'document' && !url.searchParams.has('alone');
      const asTab = (view) => { res.writeHead(302, { Location: `/?view=${view}`, 'Cache-Control': 'no-store' }); res.end(); };
      if (req.method === 'GET' && path === '/map') return topLevel ? asTab('map') : send(200, page(), 'text/html; charset=utf-8');
      { const m = req.method === 'GET' && /^\/shell\/(.+)$/.exec(path);
        if (m) { const f = shellFile(m[1]); return f ? send(200, readFileSync(f), TYPES[extname(f)] || 'application/octet-stream') : send(404, { error: 'not here' }); } }
      if (req.method === 'GET' && path === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (req.method === 'GET' && path === '/viewer') return topLevel ? asTab('viewer') : send(200, viewerPage(), 'text/html; charset=utf-8');
      if (req.method === 'GET' && path.startsWith('/vendor/')) { const f = vendorFile(editorRoot, path); return f ? send(200, readFileSync(f.file), f.type) : send(404, { error: 'not here' }); }
      { const m = req.method === 'GET' && /^\/directed-kit\/(.+)$/.exec(path);
        if (m) { const f = directedKitFile(m[1]); return f ? sendFile(f, TYPES[extname(f).toLowerCase()] || 'application/octet-stream') : send(404, { error: 'not here' }); } }
      { const m = req.method === 'GET' && /^\/p\/([a-z0-9.-]+)\/(.+)$/.exec(path);
        if (m) { let rest; try { rest = decodeURIComponent(m[2]); } catch { rest = ''; } const f = rest.includes('\0') ? null : plugins.asset(m[1], rest); return f ? send(200, readFileSync(f), TYPES[extname(f)] || 'application/octet-stream') : send(404, { error: 'not here' }); } }
      if (req.method === 'GET' && path === '/api/maps') return send(200, { maps: project.listMaps(), default: fallback() });
      if (req.method === 'GET' && path === '/api/job') {
        const wantId = url.searchParams.get('id');
        const job = wantId ? jobs.byId(wantId) : jobs.current();
        const from = Math.max(0, Number(url.searchParams.get('from')) || 0);
        const history = jobs.list();
        return send(200, job ? { ...job, log: job.log.slice(from), next: job.log.length, history } : { state: 'idle', log: '', next: 0, history });
      }
      if (req.method === 'POST' && path === '/directed/callback') {
        const parts = []; let size = 0;
        for await (const part of req) { size += part.length; if (size > 16384) { req.resume(); return send(413, 'Payload too large', 'text/plain; charset=utf-8'); } parts.push(part); }
        const raw = Buffer.concat(parts).toString('utf8');
        const ct = String(req.headers['content-type'] || '');
        const parsed = ct.includes('application/json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw));
        const r = await plugins.route('nfgames.directed-connect', 'POST', 'callback', req, res, () => parsed);
        const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        const cbCss = 'body{font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:#14171d;color:#d8dee9;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:28rem;padding:2rem;border:1px solid #2c3240;border-radius:10px;background:#1c2029}h1{margin:0 0 10px;font-size:20px;color:#ffb366}a{color:#ffb366;font-weight:600}';
        if (r.status === 200) {
          const who = esc(r.body?.user?.display_name || r.body?.user?.login || 'Directed');
          return send(200, `<!doctype html><meta charset="utf-8"><title>Connected to Directed</title><style>${cbCss}</style><main><h1>Connected as ${who}</h1><p>Your Directed Workbench is now linked to your Directed Games account. You can close this tab and return to the workbench.</p><p><a href="/">Open Directed Workbench</a></p></main>`, 'text/html; charset=utf-8');
        }
        return send(r.status, `<!doctype html><meta charset="utf-8"><title>Connection failed</title><style>${cbCss}</style><main><h1>Could not connect</h1><p>${esc(r.body?.error || 'Authorization failed.')}</p></main>`, 'text/html; charset=utf-8');
      }
      if (!path.startsWith('/api/')) return send(404, { error: 'not here' });
      if (req.method !== 'GET' && req.method !== 'POST') return send(405, { error: 'GET or POST' });
      if (req.method === 'POST' && !writeAllowed(req.headers, port)) return send(403, { error: 'a write must come from this page, as JSON' });

      // the model viewer and the open project: none of this is about a map
      if (req.method === 'POST' && path === '/api/maps') {
        const b = (await body()) || {};
        const name = String(b.name || '').trim().toLowerCase();
        if (!name || !/^[a-z][a-z0-9_-]*$/.test(name) || !NAME.test(name)) return send(400, { error: 'map name: start with a letter; lowercase letters, digits, _ and - only' });
        if (project.knownMap(name)) return send(409, { error: `map "${name}" already exists` });
        const width = Math.max(10, Math.min(2000, Number(b.width) || 60)), depth = Math.max(10, Math.min(2000, Number(b.depth) || 60));
        const layout = {
          id: name,
          name: String(b.title || name).trim() || name,
          frame: { units: 'metres', x: 'east', z: 'south', up: 'y', rot: 'degrees' },
          bounds: { min: [-width / 2, -depth / 2], max: [width / 2, depth / 2] },
          spawn: { at: [0, 0], yaw: 0 },
          pieces: [],
        };
        const errors = await project.planErrors(layout, name);
        if (errors.length) return send(400, { error: errors[0], errors });
        mkdirSync(dirname(project.planFile(name)), { recursive: true });
        project.writePlan(name, layout);
        return send(200, { ok: true, name, maps: project.listMaps() });
      }
      if (req.method === 'POST' && path === '/api/job/stop') {
        const b = (await body().catch(() => ({}))) || {};
        const stopped = jobs.stop(b.id ?? null);
        return send(200, { stopped, job: jobs.current() });
      }
      if (req.method === 'GET' && path === '/api/events') return events.handle(req, res);
      if (req.method === 'GET' && path === '/api/plugins') return send(200, { api: API_VERSION, plugins: plugins.list() });
      if (req.method === 'GET' && path === '/api/services') return send(200, { services: services.list(), vault: vault.where, threshold: spend.threshold() });
      if (req.method === 'GET' && path === '/api/services/requests') return send(200, { requests: requests.pending() });
      if (req.method === 'GET' && path === '/api/agent') return send(200, await agentStatusFull(project.reviewsDir, agents));
      if (req.method === 'GET' && path === '/api/agents') return send(200, { agents: await agents.list(), running: agents.running(), recent: [...finished.values()].reverse().slice(0, 15) });
      // the readable words of <jobDir>/agent.log of a live or recently finished run, from byte `from` (a `next` it gave), at most 1 MB of the log at a time.
      // While the run is live only whole lines are read (the rest comes next time); a finished run's last line is whole as it is, and so is one line longer than 1 MB.
      if (req.method === 'GET' && path === '/api/agents/log') {
        const id = url.searchParams.get('runId'), live = agents.running().find((r) => r.runId === id), run = live ?? finished.get(id);
        if (!run) return send(404, { error: 'no such run' });
        const from = Math.max(0, Math.floor(Number(url.searchParams.get('from'))) || 0), MAX = 1024 * 1024;
        let fd = null;
        try {
          fd = openSync(join(run.jobDir, 'agent.log'), 'r');
          const buf = Buffer.alloc(Math.min(MAX, Math.max(0, fstatSync(fd).size - from))), n = buf.length ? readSync(fd, buf, 0, buf.length, from) : 0;
          let cut = n; if (live && n) { const nl = buf.lastIndexOf(10, n - 1); cut = nl >= 0 ? nl + 1 : n < MAX ? 0 : n; }
          return send(200, { text: agents.readable(run.agent, buf.toString('utf8', 0, cut)), next: from + cut });
        } catch (e) { return e.code === 'ENOENT' ? send(200, { text: '', next: from }) : send(500, { error: e.message }); } finally { if (fd !== null) closeSync(fd); }
      }
      { const m = req.method === 'POST' && /^\/api\/agents\/(test|default|add|remove|stop)$/.exec(path);
        if (m) { const b = (await body()) || {}; try {
          if (m[1] === 'stop') return send(200, { stopped: agents.stop(String(b.runId)) });
          if (m[1] === 'test') { const result = await agents.test(String(b.id)); return send(200, { result, agents: await agents.list() }); }
          if (m[1] === 'default') agents.setDefault(b.id); else if (m[1] === 'add') agents.addCustom({ id: b.id, label: b.label, command: b.command }); else agents.remove(b.id);
          return send(200, { agents: await agents.list() });
        } catch (e) { return send(Number.isInteger(e.code) && e.code >= 400 && e.code < 500 ? e.code : 500, { error: e.message }); } } }
      { const m = req.method === 'POST' && /^\/api\/services\/(connect|disconnect|budget|call|requests\/answer)$/.exec(path);
        if (m) { const b = (await body()) || {}; try {
          if (m[1] === 'connect') return send(200, services.connect(b.key, b.name, b.value));
          if (m[1] === 'disconnect') return send(200, services.disconnect(b.key));
          if (m[1] === 'budget') return send(200, services.setBudget(b.key, b.amount ?? null));
          if (m[1] === 'call') return send(200, await services.call(b.key, b.action, b.input, { confirmed: b.confirmed === true }));
          await requests.answer(String(b.id), b.approve === true); return send(200, { ok: true });
        } catch (e) { return send(e.code || 500, { error: e.message, ...(typeof e.folder === 'string' ? { folder: e.folder } : {}) }); } } }   // a failed generation says where it was saving
      { const m = req.method === 'POST' && /^\/api\/plugins\/([a-z0-9.-]+)\/(trust|enable|disable|reload|activate)$/.exec(path);
        if (m) { try { const [, id, verb] = m; if (verb === 'trust') plugins.trust(id); else if (verb === 'reload') await plugins.reload(id); else if (verb === 'activate') await plugins.activate(id); else await plugins.setEnabled(id, verb === 'enable'); return send(200, { plugins: plugins.list() }); } catch (e) { return send(e.code || 500, { error: e.message, plugins: plugins.list() }); } } }
      { const m = /^\/api\/plugins\/([a-z0-9.-]+)\/settings$/.exec(path);
        if (m) { try { if (req.method === 'GET') return send(200, plugins.getSettings(m[1])); const { key, value } = await body(); return send(200, plugins.setSetting(m[1], key, value)); } catch (e) { return send(e.code || 500, { error: e.message }); } } }
      // a plugin's route; a POST route may have its own body limit (api.routes.post's { limit }), else MAX_BODY
      { const m = /^\/api\/p\/([a-z0-9.-]+)\/(.*)$/.exec(path);
        if (m) { const r = await plugins.route(m[1], req.method, m[2], req, res, (limit) => body(limit)); if (r.body && typeof r.body === 'object' && r.body.__sendFile && plugins.list().find((p) => p.id === m[1])?.source === 'builtin') return sendFile(r.body.__sendFile, r.body.__mime || 'application/octet-stream'); return r.file ? send(r.status, readFileSync(r.file.path), r.file.type) : send(r.status, r.body); } }
      if (req.method === 'GET' && path === '/api/projects') return send(200, { current: { root: project.root, name: basename(project.root), title: project.options.title || null, maps: project.listMaps().length }, recent: recentProjects(stateDir), home: insideHome(home, home) });
      if (req.method === 'GET' && path === '/api/browse') { try { return send(200, browse(home, url.searchParams.get('path') || home)); } catch (e) { return send(e.code === 400 ? 400 : 500, { error: e.message }); } }
      if (req.method === 'POST' && path === '/api/project') { const b = await body(); try { return send(200, await switchProject(b && b.root, { trust: !!b && b.trust === true })); } catch (e) { return send(e.code || 500, { error: e.message }); } }
      if (req.method === 'GET' && path === '/api/viewer') return send(200, { three: vendorState(editorRoot), models: project.assetsDir ? project.rel(project.assetsDir) || '.' : null, root: basename(project.root), modelsFolder: project.modelsDir ? project.rel(project.modelsDir) || '.' : null, reviews: project.rel(project.reviewsDir), workflows: publicWorkflows(project.reviewWorkflows), match: { limits: LOOP, last: matcher.settings() }, title: project.options.title || null });
      if (req.method === 'POST' && path === '/api/vendor/install') { try { return send(200, await installThree(editorRoot, { fetchImpl })); } catch (e) { return send(502, { error: e.message }); } }
      if (req.method === 'GET' && path === '/api/models') return send(200, { models: project.assets() });
      if (req.method === 'GET' && path === '/api/model') {
        const asset = project.resolveAsset(url.searchParams.get('path')), file = asset && asset.file;   // anywhere in the project; a path from the models folder still opens
        if (!file) return send(404, { error: 'no such model' });
        return sendFile(file, /\.fbx$/i.test(file) ? 'application/octet-stream' : 'model/gltf-binary', null, 'no such model');
      }
      // external PBR material sets (for engines that bind scanned textures by material name)
      if (req.method === 'GET' && path === '/api/materials') return send(200, readMaterialLibrary(project.materials));
      if (req.method === 'GET' && path === '/api/material/file') {
        const hit = resolveMaterialFile(project.materials, url.searchParams.get('set'), url.searchParams.get('file'));
        if (!hit) return send(404, { error: 'no such material texture' });
        return sendFile(hit.file, hit.type, hit.size, 'no such material texture');
      }
      // a model's reference images: only image files of the .refs folder beside it, named plainly (models.mjs)
      if (req.method === 'GET' && path === '/api/model/refs') { const asset = project.resolveAsset(url.searchParams.get('path')); return send(200, { refs: asset ? listRefs(project.assetsDir, asset.path) : [] }); }
      if (req.method === 'GET' && path === '/api/model/ref') {
        const asset = project.resolveAsset(url.searchParams.get('path')), ref = asset && resolveRef(project.assetsDir, asset.path, url.searchParams.get('name'));
        if (!ref) return send(404, { error: 'no such reference' });
        return sendFile(ref.file, ref.type, ref.size, 'no such reference');
      }
      // matching a model against its references: the scorer runs in Blender in the background; the page polls (match.mjs)
      if (req.method === 'GET' && path === '/api/model/match') { try { return send(200, matcher.status(url.searchParams.get('path'))); } catch (e) { return send(e.code === 400 ? 400 : 500, { error: e.message }); } }
      if (req.method === 'POST' && path === '/api/model/match') {
        const b = (await body()) || {};
        try { matcher.start(b.path); return send(200, matcher.status(b.path)); } catch (e) { return send(e.code === 400 || e.code === 409 ? e.code : 500, { error: e.message }); }
      }
      if (req.method === 'GET' && path === '/api/model/match/image') {
        const file = matcher.image(url.searchParams.get('key'), url.searchParams.get('name'));
        if (!file) return send(404, { error: 'no such picture' });
        return sendFile(file, 'image/png', null, 'no such picture');
      }
      if (req.method === 'POST' && path === '/api/match/settings') { const b = await body(); try { return send(200, matcher.saveSettings(b)); } catch (e) { return send(e.code === 400 ? 400 : 500, { error: e.message }); } }
      if (req.method === 'POST' && path === '/api/review') {
        const job = await body(LIMITS.body);
        try {
          const agent = await pickAgent(job && typeof job === 'object' ? job.agent : undefined), { id } = createReview(project, job, { matcher, agent: agent ?? 'none' });
          if (!agent) return send(200, { id, runId: null });
          try { return send(200, { id, runId: (await startJob(agent, id, briefFor(project, id))).runId }); }
          catch (e) { rmSync(join(project.reviewsDir, id), { recursive: true, force: true }); throw e; }   // not started: the job is not left waiting for nobody
        } catch (e) { return send([400, 409].includes(e.code) ? e.code : 500, { error: e.message }); }
      }
      // a run.json from before a restart whose pid is still alive: the user says the agent is gone. run.json is removed and the job failed; nothing is killed (the pid may have been reused)
      if (req.method === 'POST' && path === '/api/review/clear-run') {
        const b = (await body()) || {}, dir = jobDirOf(b.id);
        try {
          if (!dir) throw Object.assign(new Error('not a job id'), { code: 400 });
          if (!existsSync(join(dir, 'job.json'))) throw Object.assign(new Error(`no such job: ${b.id}`), { code: 404 });
          if (agents.running().some((r) => resolve(r.jobDir) === resolve(dir))) throw Object.assign(new Error('an agent of this workbench is working on this job: stop it instead'), { code: 409 });
          if (!existsSync(join(dir, 'run.json'))) return send(200, { ok: true, cleared: false });
          rmSync(join(dir, 'run.json'), { force: true }); failUnfinished(dir, stoppedSummary({ reason: 'restart' }));
          return send(200, { ok: true, cleared: true });
        } catch (e) { return send([400, 404, 409].includes(e.code) ? e.code : 500, { error: e.message }); }
      }
      if (req.method === 'POST' && path === '/api/review/answer') {
        const b = (await body()) || {}, id = b.id, dir = jobDirOf(id);
        try {
          if (!dir) throw Object.assign(new Error('not a job id'), { code: 400 });
          if (typeof b.answer !== 'string' || !b.answer.trim() || b.answer.length > LIMITS.note) throw Object.assign(new Error(`answer: text of 1 to ${LIMITS.note} characters`), { code: 400 });
          if (!existsSync(join(dir, 'job.json'))) throw Object.assign(new Error(`no such job: ${id}`), { code: 404 });
          const prev = existsSync(join(dir, 'status.json')) ? readFileSync(join(dir, 'status.json'), 'utf8') : null;
          let status = null; try { status = JSON.parse(prev); } catch { /* none, or unreadable */ }
          if (!status || typeof status !== 'object' || Array.isArray(status) || status.state !== 'needs-input') throw Object.assign(new Error('This job is not waiting for an answer.'), { code: 409 });
          if (agents.running().some((r) => resolve(r.jobDir) === resolve(dir))) throw Object.assign(new Error('an agent is already working on this job'), { code: 409 });
          const brief = `${briefFor(project, id)}

The user answered your question: ${b.answer}. Carry on from the files.`;   // before anything is written: a job with an unknown workflow is a 400
          const ran = (() => { try { return JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')).agent; } catch { return null; } })();
          let agent = null;   // the one picked, else the one that ran it while it is still ready, else the default
          if (b.agent !== undefined && b.agent !== null) agent = await pickAgent(b.agent);
          else { try { agent = await pickAgent(typeof ran === 'string' && ran !== 'none' ? ran : undefined); } catch { agent = await pickAgent(undefined); } }
          if (!agent) throw Object.assign(new Error('an answer needs an agent to carry it on'), { code: 400 });
          delete status.question;
          // the job folder is the agent's: nothing is written through a link it left there
          writeSafely(join(dir, 'answer.json'), `${JSON.stringify({ answer: b.answer, at: new Date().toISOString() }, null, 2)}
`);
          writeStatus(dir, { changedFiles: [], summary: '', ...status, state: 'working', updatedAt: new Date().toISOString() });
          try { return send(200, { id, runId: (await startJob(agent, id, brief)).runId }); }
          catch (e) { rmSync(join(dir, 'answer.json'), { force: true }); writeSafely(join(dir, 'status.json'), prev); throw e; }
        } catch (e) { return send([400, 404, 409].includes(e.code) ? e.code : 500, { error: e.message }); }
      }
      if (req.method === 'GET' && path === '/api/review/file') {
        const id = url.searchParams.get('id'), name = String(url.searchParams.get('name') || ''), dir = jobDirOf(id);
        if (!dir || !/^(?:overview|pin-\d+(?:-(?:after|ref-\d+))?|(?:match-0|round-\d+)-overlay-[a-z0-9_-]+)\.(png|jpe?g|webp)$/i.test(name)) return send(404, { error: 'no such review file' });
        const file = join(dir, name);
        try {
          const base = realpathSync(dir), real = realpathSync(file);
          if (!real.startsWith(base + sep) || !statSync(real).isFile()) return send(404, { error: 'no such review file' });
          return sendFile(real, TYPES[extname(real).toLowerCase()] || 'application/octet-stream', null, 'no such review file');
        } catch { return send(404, { error: 'no such review file' }); }
      }
      if (req.method === 'POST' && path === '/api/review/retry') {
        const b = (await body()) || {}, id = b.id, dir = jobDirOf(id);
        try {
          if (!dir) throw Object.assign(new Error('not a job id'), { code: 400 });
          if (!existsSync(join(dir, 'job.json'))) throw Object.assign(new Error(`no such job: ${id}`), { code: 404 });
          if (agents.running().some((r) => resolve(r.jobDir) === resolve(dir))) throw Object.assign(new Error('an agent is already working on this job'), { code: 409 });
          if (agents.staleRun?.(dir)) throw Object.assign(new Error('clear the stale run on this job before retrying'), { code: 409 });
          const prev = existsSync(join(dir, 'status.json')) ? readFileSync(join(dir, 'status.json'), 'utf8') : null;
          let status = null; try { status = JSON.parse(prev); } catch { /* none */ }
          if (status && ['working', 'done'].includes(status.state)) throw Object.assign(new Error(`Cannot retry a job in state "${status.state}".`), { code: 409 });
          const jobObj = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
          const brief = `${briefFor(project, id)}\n\nThe previous attempt stopped before finishing. Inspect the files in the job folder and continue cleanly.`;
          let agent = null;
          if (b.agent !== undefined && b.agent !== null) agent = await pickAgent(b.agent);
          else { try { agent = await pickAgent(typeof jobObj.agent === 'string' && jobObj.agent !== 'none' ? jobObj.agent : undefined); } catch { agent = await pickAgent(undefined); } }
          if (!agent) throw Object.assign(new Error('retrying needs a ready agent'), { code: 400 });
          const nextStatus = { changedFiles: [], ...(status && typeof status === 'object' ? status : {}), state: 'working', summary: '', updatedAt: new Date().toISOString() };
          delete nextStatus.question;
          writeStatus(dir, nextStatus);
          try { return send(200, { id, runId: (await startJob(agent, id, brief)).runId }); }
          catch (e) { if (prev !== null) writeSafely(join(dir, 'status.json'), prev); else rmSync(join(dir, 'status.json'), { force: true }); throw e; }
        } catch (e) { return send([400, 404, 409].includes(e.code) ? e.code : 500, { error: e.message }); }
      }
      if (req.method === 'GET' && path === '/api/reviews') return send(200, { reviews: listReviews(project, { staleRun: (dir) => agents.staleRun(dir) }) });

      // everything below is about one map, named in the query: a plain folder name under the maps folder, or the default
      const name = project.knownMap(url.searchParams.get('map') ?? fallback());
      if (!name) return send(400, { error: `no such map (a map is a folder of ${project.rel(project.mapsDir) || '.'}/ with a layout.json; its name is lower-case letters, digits, _ and -)` });

      if (req.method === 'GET' && path === '/api/state') {
        const plan = project.readPlan(name), plants = project.readPlants(name), kinds = await project.kinds(name, plan);
        const actions = Object.values(project.actions).filter((a) => !a.maps || a.maps.includes(name)).map((a) => ({ id: a.id, label: a.label, title: a.title || a.steps.map((s) => s.label).join(', then '), confirm: a.confirm, doneText: a.doneText, heavy: a.steps.some((s) => s.heavy) }));
        const p = project.plants;
        return send(200, {
          name, plan, plants, kinds, dryRun, file: project.rel(project.planFile(name)), plantsFile: plants ? project.rel(project.plantsFile(name)) : null,
          actions, ui: project.ui(name), stamps: project.stamps(name),
          plantKinds: p ? p.kinds : {}, plantLabels: p ? p.labels : {}, plantDraw: p ? p.draw : {}, pointKindOf: p ? (p.pointKindOf || Object.fromEntries(Object.entries(p.kinds).filter(([, [, f]]) => f === 1).reverse().map(([k, [b]]) => [b, k]))) : {},
          plantRules: p ? { excludeRadius: p.excludeRadius, debris: p.debris, follows: p.follows, ruleMade: !!project.hooks.ruleMade } : null,
          ...(await preview(project, name, plan, plants ?? undefined, plugins)),
        });
      }
      if (req.method === 'POST' && path === '/api/preview') { const { plan, plants } = await body(); return send(200, await preview(project, name, plan, plants ?? undefined, plugins)); }
      if (req.method === 'POST' && path === '/api/save') {
        const { plan, plants, stamps } = await body();
        const errors = await project.planErrors(plan, name);
        for (const list of await plugins.runHook('validate', { plan, name })) if (Array.isArray(list)) errors.push(...list.map(String));
        if (plants !== undefined && plants !== null) { if (!project.plants) errors.push('plants.json: this project has no plants'); else errors.push(...(await project.plantsErrors(plants))); }
        if (errors.length) return send(400, { error: 'not saved: the plan does not pass its schema', errors });
        // a file changed on disk since the page read it (another editor, a hand edit) is not overwritten
        const now = project.stamps(name);
        if (stamps) for (const what of ['layout', 'plants']) if (typeof stamps[what] === 'string' && stamps[what] !== now[what] && (what === 'layout' || plants)) return send(409, { error: `not saved: ${project.rel(what === 'layout' ? project.planFile(name) : project.plantsFile(name))} has changed on disk since this page read it (another editor open, or an edit by hand). Reload the page to see it (your changes here are lost on reload: note them first).` });
        const ctx = project.ctx, hooks = project.hooks;
        if (hooks.beforeSave) await hooks.beforeSave({ name, plan, plants: plants ?? null }, ctx);
        const planChanged = project.writePlan(name, plan).changed;
        const plantsChanged = plants ? project.writePlants(name, plants).changed : false;
        const savedPlan = project.readPlan(name), savedPlants = project.readPlants(name);
        const result = await preview(project, name, savedPlan, savedPlants ?? undefined, plugins);
        if (hooks.afterSave) await hooks.afterSave({ name, plan: savedPlan, plants: savedPlants, changed: planChanged || plantsChanged }, ctx);
        return send(200, { ok: true, changed: planChanged || plantsChanged, planChanged, plantsChanged, bytes: statSync(project.planFile(name)).size, plan: savedPlan, plants: savedPlants, stamps: project.stamps(name), ...result });
      }
      if (req.method === 'GET' && path === '/api/overlay') { // a layer the project draws from its own files: read-only on the page
        const id = url.searchParams.get('id');
        if (typeof id !== 'string' || !Object.hasOwn(project.overlays, id)) return send(400, { error: 'no such overlay' });
        const plan = project.readPlan(name);
        try { return send(200, { id, ...((await project.overlays[id].load({ name, plan }, project.ctx)) || { present: false }) }); } catch (e) { return send(200, { id, present: false, error: e.message }); }
      }
      if (req.method === 'GET' && path === '/api/rule-plants') { // the plants the project's rules made, where its hook says (movable on the page)
        if (!project.hooks.ruleMade) return send(200, { present: false });
        try { return send(200, (await project.hooks.ruleMade({ name, plan: project.readPlan(name) }, project.ctx)) || { present: false }); } catch (e) { return send(200, { present: false, error: e.message }); }
      }
      if (req.method === 'POST' && path === '/api/job') {
        const { job: kind } = await body();
        if (typeof kind !== 'string' || !Object.hasOwn(project.actions, kind)) return send(400, { error: 'no such action' });
        try { const started = jobs.start(kind, name); return send(200, { id: started.id, kind, state: started.state }); } catch (e) { return send(e.code || 500, { error: e.message }); }
      }
      return send(404, { error: 'not here' });
    } catch (e) { send(e.code === 413 ? 413 : e instanceof SyntaxError ? 400 : 500, { error: String(e.message || e) }); }
  });
  Object.defineProperty(server, 'jobs', { get: () => jobs });
  Object.defineProperty(server, 'project', { get: () => project });
  server.switchProject = switchProject;
  Object.defineProperty(server, 'plugins', { get: () => plugins });
  server.events = events; server.ready = ready; server.agents = agents;
  const closeServer = server.close.bind(server);
  // closing stops every run first (an agent never outlives the workbench), and lets go of the agents' exit listeners
  // (an `agents` a host passes in may lack stopAll or an unsubscribe: closing still finishes)
  server.close = (cb) => { matcher.stop(); requests.stop(); Promise.resolve().then(() => agents.stopAll?.()).catch(() => {}).finally(() => { for (const off of offExit) if (typeof off === 'function') off(); events.close(); plugins.close().finally(() => closeServer(cb)); }); return server; };
  return server;
}
