import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, normalize, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function isGlbBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 12 && buf.readUInt32LE(0) === 0x46546c67 && buf.readUInt32LE(4) === 2;
}

function safeSlug(raw) {
  const s = String(raw || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return s || '';
}

function pickPrimaryGlb(runDir) {
  for (const rel of [
    join('runtime', 'character_lod0.glb'),
    join('04_hair', 'character_final.glb'),
    join('03_skin', 'skin_baked.glb'),
  ]) {
    const p = join(runDir, rel);
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  const info = collectInspect(runDir);
  return info.glbs[0]?.path || '';
}

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.yaml': 'text/yaml; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.js': 'text/javascript; charset=utf-8',
};

function findCharbabyDir(api) {
  const custom = String(api.settings.get('charbabyDir') || '').trim();
  if (custom && existsSync(custom)) return resolve(custom);
  const sibling = resolve(dirname(api.dir), '..', '..', 'charbaby');
  return existsSync(sibling) ? sibling : '';
}

function pythonBin(api, cbDir) {
  const custom = String(api.settings.get('python') || '').trim();
  if (custom) return custom;
  if (cbDir) {
    for (const rel of [join('.venv', 'Scripts', 'python.exe'), join('.venv', 'bin', 'python')]) {
      const p = join(cbDir, rel);
      if (existsSync(p)) return p;
    }
  }
  return 'python';
}

function isAllowedPath(api, cbDir, target) {
  const abs = normalize(resolve(target));
  const roots = [cbDir, api.project?.root].filter(Boolean).map((r) => normalize(resolve(r)));
  return roots.some((r) => abs === r || abs.startsWith(r + '\\') || abs.startsWith(r + '/'));
}

async function runCharbabyCli(api, args) {
  const cbDir = findCharbabyDir(api);
  if (!cbDir) throw Object.assign(new Error('charbaby folder not found beside Workbench'), { code: 400 });
  const env = { ...process.env, PYTHONPATH: join(cbDir, 'src') };
  const { stdout, stderr } = await execFileAsync(pythonBin(api, cbDir), ['-m', 'charbaby.cli', ...args], {
    env,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

function listProjects(api, cbDir) {
  const found = [];
  const roots = [];
  if (api.project?.root) roots.push({ label: 'project', dir: resolve(api.project.root, '.nfgames', 'characters') });
  if (cbDir) {
    roots.push({ label: 'golden', dir: join(cbDir, 'quality', 'aaa2027', 'golden-assets') });
    roots.push({ label: 'out', dir: join(cbDir, 'out') });
    roots.push({ label: 'runs', dir: join(cbDir, 'runs') });
  }
  const seen = new Set();
  for (const { label, dir } of roots) {
    if (!existsSync(dir)) continue;
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const p = join(dir, ent.name);
      if (seen.has(p)) continue;
      const hasAsset = existsSync(join(p, 'recipe.json'))
        || existsSync(join(p, '03_skin', 'skin_baked.glb'))
        || existsSync(join(p, '04_hair', 'character_final.glb'))
        || existsSync(join(p, 'runtime', 'character_lod0.glb'));
      if (hasAsset) {
        seen.add(p);
        found.push({ id: `${label}/${ent.name}`, name: ent.name, source: label, dir: p });
      }
    }
  }
  return found;
}

function listAAA2027Assets(cbDir) {
  const assets = [];
  if (!cbDir) return assets;
  const addIf = (id, label, category, glbPath, extra = {}) => {
    if (glbPath && existsSync(glbPath)) {
      assets.push({ id, label, category, glbPath, sizeBytes: statSync(glbPath).size, ...extra });
    }
  };

  // Golden & candidate assets under quality/aaa2027/golden-assets/
  const gDir = join(cbDir, 'quality', 'aaa2027', 'golden-assets');
  if (existsSync(gDir)) {
    for (const ent of readdirSync(gDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      const base = join(gDir, ent.name);
      const rt = join(base, 'runtime');
      if (existsSync(rt)) {
        for (const f of readdirSync(rt).sort()) {
          if (/\.glb$/i.test(f)) {
            addIf(`golden/${ent.name}/${f}`, `${ent.name} (${f})`, 'golden', join(rt, f), { dir: base });
          }
        }
      }
      addIf(`golden/${ent.name}/skin_baked`, `${ent.name} (skin_baked)`, 'golden', join(base, '03_skin', 'skin_baked.glb'), { dir: base });
    }
  }

  // Known baseline builds under out/
  const baselines = [
    ['baseline/rex_thorbo', 'Baseline: Rex Thorbo (Bald v5)', 'baseline', join(cbDir, 'out', 'rexThorbo_bald_clean_v5', '03_skin', 'skin_baked.glb')],
    ['baseline/vela_marr', 'Baseline: Vela Marr (Bald v2)', 'baseline', join(cbDir, 'out', 'vela_marr_bald_v2_test', '03_skin', 'skin_baked.glb')],
    ['baseline/vela_vitruvian', 'Baseline: Vela Marr (Vitruvian CC0)', 'baseline', join(cbDir, 'out', 'vela_vitruvian', '03_skin', 'skin_baked.glb')],
  ];
  for (const [id, label, cat, fp] of baselines) addIf(id, label, cat, fp);

  // Any aaa2027_* builds under out/
  const outDir = join(cbDir, 'out');
  if (existsSync(outDir)) {
    for (const ent of readdirSync(outDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory() || !ent.name.startsWith('aaa2027_')) continue;
      const p = join(outDir, ent.name);
      addIf(`candidate/${ent.name}`, `Candidate: ${ent.name}`, 'candidate', join(p, '03_skin', 'skin_baked.glb'), { dir: p });
      const rt = join(p, 'runtime');
      if (existsSync(rt)) {
        for (const f of readdirSync(rt).sort()) {
          if (/\.glb$/i.test(f)) addIf(`candidate/${ent.name}/${f}`, `Candidate: ${ent.name} (${f})`, 'candidate', join(rt, f), { dir: p });
        }
      }
    }
  }
  return assets;
}

function readAAA2027State(cbDir) {
  const qroot = join(cbDir, 'quality', 'aaa2027');
  const readJson = (p) => {
    if (!existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return null; }
  };
  const state = readJson(join(qroot, 'state.json'));
  const reports = {};
  const sheets = [];
  const repDir = join(qroot, 'reports');
  if (existsSync(repDir)) {
    for (const ent of readdirSync(repDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const rj = readJson(join(repDir, ent.name, 'report.json'));
      if (rj) reports[ent.name] = rj;
    }
  }
  for (const sub of ['golden-assets', 'baselines', 'renders']) {
    const d = join(qroot, sub);
    if (!existsSync(d)) continue;
    const walk = (dir, prefix) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walk(full, `${prefix}/${ent.name}`);
        else if (/^contact_.*\.(png|jpg)$/i.test(ent.name) || /parity.*\.(png|jpg)$/i.test(ent.name) || /^macro_.*\.(png|jpg)$/i.test(ent.name)) {
          sheets.push({ name: `${prefix}/${ent.name}`, path: full });
        }
      }
    };
    walk(d, sub);
  }
  const nextIterState = readJson(join(cbDir, 'quality', 'next-iteration', 'state.json'));
  const niDir = join(cbDir, 'quality', 'next-iteration');
  if (existsSync(niDir)) {
    const walkNi = (dir, prefix) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walkNi(full, `${prefix}/${ent.name}`);
        else if (/^(contact_|compare_|sheet_|macro_).*\.(png|jpg)$/i.test(ent.name)) {
          sheets.unshift({ name: `${prefix}/${ent.name}`, path: full });
        }
      }
    };
    walkNi(niDir, 'next-iteration');
  }
  return {
    qroot,
    state,
    nextIterationState: nextIterState,
    reports,
    sheets,
    datasetManifest: readJson(join(qroot, 'dataset-manifest.json'))?.split_summaries || null,
    licenseSummary: readJson(join(qroot, 'license-manifest.json')) || null,
    auditSummary: readJson(join(qroot, 'baselines', 'g00_audit_summary.json')) || null,
  };
}

function collectInspect(runDir) {
  const out = { runDir, recipe: null, refs: [], outputs: [], glbs: [], metrics: {} };
  const recPath = join(runDir, 'recipe.json');
  if (existsSync(recPath)) {
    try {
      out.recipe = JSON.parse(readFileSync(recPath, 'utf-8'));
      const refsDir = out.recipe?.refs_dir || out.recipe?.references_dir;
      if (refsDir && existsSync(refsDir)) {
        for (const f of readdirSync(refsDir).sort()) {
          if (/\.(png|jpg|jpeg|webp)$/i.test(f)) out.refs.push({ name: f, path: join(refsDir, f) });
        }
      }
    } catch {}
  }
  for (const sub of ['05_eval', '04_hair', '03_skin', 'runtime', 'previews']) {
    const d = join(runDir, sub);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d).sort()) {
      const full = join(d, f);
      if (!statSync(full).isFile()) continue;
      if (/\.(png|jpg|jpeg|webp)$/i.test(f)) out.outputs.push({ name: `${sub}/${f}`, path: full });
      if (/\.glb$/i.test(f)) out.glbs.push({ name: `${sub}/${f}`, path: full });
      if (/\.json$/i.test(f) && (sub === '05_eval' || sub === 'validation')) {
        try { out.metrics[f] = JSON.parse(readFileSync(full, 'utf-8')); } catch {}
      }
    }
  }
  return out;
}

function annotationsFile(runDir) {
  const dir = join(runDir, '05_eval');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return join(dir, 'annotations.json');
}

function loadAnnotations(runDir) {
  const fp = annotationsFile(runDir);
  if (!existsSync(fp)) return [];
  try {
    const data = JSON.parse(readFileSync(fp, 'utf-8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function activate(api) {
  api.routes.get('/status', async () => {
    const cbDir = findCharbabyDir(api);
    if (!cbDir) return { ok: false, error: 'charbaby directory not found', charbabyDir: '' };
    try {
      const { stdout } = await runCharbabyCli(api, ['doctor']);
      return { ok: true, charbabyDir: cbDir, python: pythonBin(api, cbDir), doctor: JSON.parse(stdout) };
    } catch (e) {
      return { ok: false, charbabyDir: cbDir, error: e.message };
    }
  });

  api.routes.get('/projects', async () => {
    const cbDir = findCharbabyDir(api);
    return { ok: true, projects: listProjects(api, cbDir) };
  });

  api.routes.get('/aaa2027/state', async () => {
    const cbDir = findCharbabyDir(api);
    if (!cbDir) return { ok: false, error: 'charbaby directory not found' };
    return { ok: true, ...readAAA2027State(cbDir) };
  });

  api.routes.get('/aaa2027/assets', async () => {
    const cbDir = findCharbabyDir(api);
    return { ok: true, assets: listAAA2027Assets(cbDir) };
  });

  api.routes.post('/aaa2027/review', async ({ body }) => {
    const cbDir = findCharbabyDir(api);
    if (!cbDir) throw Object.assign(new Error('charbaby directory not found'), { code: 400 });
    const outFile = join(cbDir, 'quality', 'aaa2027', 'metrics', 'human_blind_reviews.jsonl');
    mkdirSync(dirname(outFile), { recursive: true });
    const rec = {
      timestamp: new Date().toISOString(),
      reviewer: String(body?.reviewer || 'anonymous'),
      pairId: String(body?.pairId || ''),
      choice: String(body?.choice || 'tie'),
      scores: body?.scores || {},
      notes: String(body?.notes || ''),
    };
    appendFileSync(outFile, JSON.stringify(rec) + '\n', 'utf-8');
    return { ok: true, saved: rec };
  });

  api.routes.get('/aaa2027/reviews', async () => {
    const cbDir = findCharbabyDir(api);
    if (!cbDir) return { ok: false, reviews: [] };
    const outFile = join(cbDir, 'quality', 'aaa2027', 'metrics', 'human_blind_reviews.jsonl');
    if (!existsSync(outFile)) return { ok: true, reviews: [] };
    const lines = readFileSync(outFile, 'utf-8').split(/\r?\n/).filter(Boolean);
    const reviews = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    return { ok: true, reviews };
  });

  api.routes.get('/inspect', async ({ query }) => {
    const cbDir = findCharbabyDir(api);
    const runDir = String(query?.dir || '').trim();
    if (!runDir || !existsSync(runDir) || !isAllowedPath(api, cbDir, runDir)) {
      throw Object.assign(new Error('invalid or inaccessible run directory'), { code: 400 });
    }
    return { ok: true, ...collectInspect(runDir), annotations: loadAnnotations(runDir) };
  });

  api.routes.get('/file', async ({ query }) => {
    const cbDir = findCharbabyDir(api);
    const target = String(query?.path || '').trim();
    if (!target || !existsSync(target) || !isAllowedPath(api, cbDir, target)) {
      throw Object.assign(new Error('file not found or outside allowed workspace'), { code: 404 });
    }
    const mime = MIME[extname(target).toLowerCase()] || 'application/octet-stream';
    return { __sendFile: resolve(target), __mime: mime };
  });

  api.routes.get('/annotations', async ({ query }) => {
    const cbDir = findCharbabyDir(api);
    const runDir = String(query?.dir || '').trim();
    if (!runDir || !existsSync(runDir) || !isAllowedPath(api, cbDir, runDir)) {
      throw Object.assign(new Error('invalid run directory'), { code: 400 });
    }
    return { ok: true, annotations: loadAnnotations(runDir) };
  });

  api.routes.post('/annotations', async ({ body }) => {
    const cbDir = findCharbabyDir(api);
    const runDir = String(body?.dir || '').trim();
    const comment = String(body?.comment || '').trim();
    if (!runDir || !existsSync(runDir) || !isAllowedPath(api, cbDir, runDir)) {
      throw Object.assign(new Error('invalid run directory'), { code: 400 });
    }
    if (!comment) throw Object.assign(new Error('comment is required'), { code: 400 });
    const list = loadAnnotations(runDir);
    const item = {
      id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      view: String(body?.view || 'general'),
      x: typeof body?.x === 'number' ? Number(body.x.toFixed(4)) : null,
      y: typeof body?.y === 'number' ? Number(body.y.toFixed(4)) : null,
      region: String(body?.region || 'face'),
      severity: String(body?.severity || 'note'),
      author: String(body?.author || 'director'),
      comment,
      status: 'open',
      refineSection: body?.refineSection || null,
      refinePatch: body?.refinePatch || null,
    };
    list.push(item);
    writeFileSync(annotationsFile(runDir), JSON.stringify(list, null, 2), 'utf-8');
    return { ok: true, annotation: item, annotations: list };
  });

  api.routes.post('/annotations/resolve', async ({ body }) => {
    const cbDir = findCharbabyDir(api);
    const runDir = String(body?.dir || '').trim();
    const id = String(body?.id || '').trim();
    if (!runDir || !existsSync(runDir) || !isAllowedPath(api, cbDir, runDir)) {
      throw Object.assign(new Error('invalid run directory'), { code: 400 });
    }
    const list = loadAnnotations(runDir);
    for (const a of list) {
      if (a.id === id) a.status = body?.status || 'resolved';
    }
    writeFileSync(annotationsFile(runDir), JSON.stringify(list, null, 2), 'utf-8');
    return { ok: true, annotations: list };
  });

  api.routes.post('/build', async ({ body }) => {
    const slug = String(body?.slug || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const refsDir = String(body?.refsDir || '').trim();
    const fromStage = String(body?.fromStage || 'ingest');
    const toStage = String(body?.toStage || 'eval');
    if (!slug) throw Object.assign(new Error('slug is required'), { code: 400 });
    const projDir = resolve(api.project.root, '.nfgames', 'characters', slug);

    const steps = [];
    if (refsDir && !existsSync(join(projDir, 'recipe.json'))) {
      const initArgs = ['init', projDir, refsDir, '--name', slug];
      if (body?.sourceBlend) initArgs.push('--source-blend', String(body.sourceBlend));
      steps.push({ label: `Init ${slug}`, run: async () => runCharbabyCli(api, initArgs) });
    }
    const buildArgs = ['build', projDir, '--from', fromStage, '--to', toStage];
    if (api.settings.get('cpuOnly') || body?.cpuOnly) buildArgs.push('--cpu-only');
    steps.push({ label: `Build ${fromStage} -> ${toStage}`, run: async () => runCharbabyCli(api, buildArgs) });

    const { job } = api.jobs.run(`charbaby: ${slug} (${fromStage} -> ${toStage})`, steps);
    return { started: true, jobId: job.id, projectDir: projDir };
  });

  api.routes.post('/refine', async ({ body }) => {
    const cbDir = findCharbabyDir(api);
    const slug = String(body?.slug || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const runDir = String(body?.dir || '').trim();
    const section = String(body?.section || '');
    const patch = body?.patch || {};
    const projDir = runDir && isAllowedPath(api, cbDir, runDir)
      ? runDir
      : resolve(api.project.root, '.nfgames', 'characters', slug);
    if (!projDir || !section) throw Object.assign(new Error('project dir/slug and section are required'), { code: 400 });
    const args = ['refine', projDir, section, JSON.stringify(patch)];
    const { job } = api.jobs.run(`charbaby refine ${slug || projDir}:${section}`, [
      { label: `Refine ${section}`, run: async () => runCharbabyCli(api, args) },
    ]);
    return { started: true, jobId: job.id };
  });

  api.routes.post('/publish', async ({ body }) => {
    const cbDir = findCharbabyDir(api);
    const runDirRaw = String(body?.dir || '').trim();
    const runDir = runDirRaw ? (isAbsolute(runDirRaw) ? resolve(runDirRaw) : resolve(api.project.root, runDirRaw)) : '';
    const explicitRaw = String(body?.glbPath || body?.path || '').trim();
    const explicitGlb = explicitRaw ? (isAbsolute(explicitRaw) ? resolve(explicitRaw) : resolve(api.project.root, explicitRaw)) : '';
    let glbFile = '';
    if (explicitGlb) {
      if (!existsSync(explicitGlb) || !isAllowedPath(api, cbDir, explicitGlb)) {
        throw Object.assign(new Error('invalid or inaccessible GLB path'), { code: 400 });
      }
      glbFile = resolve(explicitGlb);
    } else if (runDir) {
      if (!existsSync(runDir) || !isAllowedPath(api, cbDir, runDir)) {
        throw Object.assign(new Error('invalid or inaccessible run directory'), { code: 400 });
      }
      glbFile = pickPrimaryGlb(runDir);
    }
    if (!glbFile || !existsSync(glbFile)) {
      throw Object.assign(new Error('no character .glb found to publish'), { code: 404 });
    }
    const glbBuf = readFileSync(glbFile);
    if (!isGlbBuffer(glbBuf)) {
      throw Object.assign(new Error('selected file is not a valid glTF 2.0 binary (.glb)'), { code: 400 });
    }
    const fallbackName = runDir ? basename(runDir) : basename(glbFile, extname(glbFile));
    const slug = safeSlug(body?.slug || fallbackName);
    if (!slug) throw Object.assign(new Error('valid character slug is required'), { code: 400 });

    const relGlb = `models/characters/${slug}/${slug}.glb`;
    api.files.write(relGlb, glbBuf);

    // Copy any external sibling textures or reference images beside the published model
    let refsWritten = 0;
    let texturesWritten = 0;
    const seenRef = new Set();
    const writeRef = (name, fullPath) => {
      const cleanName = basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!cleanName || seenRef.has(cleanName) || !/\.(png|jpe?g|webp)$/i.test(cleanName)) return;
      seenRef.add(cleanName);
      try { api.files.write(`models/characters/${slug}/${slug}.refs/${cleanName}`, readFileSync(fullPath)); refsWritten++; } catch { /* non-fatal */ }
    };
    const inspectDir = runDir && existsSync(runDir) && isAllowedPath(api, cbDir, runDir) ? runDir : dirname(dirname(glbFile));
    if (inspectDir && existsSync(inspectDir) && isAllowedPath(api, cbDir, inspectDir)) {
      const info = collectInspect(inspectDir);
      for (const ref of info.refs) writeRef(ref.name, ref.path);
    }
    const glbDir = dirname(glbFile);
    if (existsSync(glbDir) && isAllowedPath(api, cbDir, glbDir)) {
      const writeTex = (name, fullPath) => {
        const cleanName = basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
        if (!cleanName || !/\.(png|jpe?g|webp|ktx2)$/i.test(cleanName)) return;
        try { api.files.write(`models/characters/${slug}/textures/${cleanName}`, readFileSync(fullPath)); texturesWritten++; } catch { /* non-fatal */ }
      };
      for (const f of readdirSync(glbDir)) {
        const full = join(glbDir, f);
        try {
          if (!statSync(full).isFile()) continue;
          if (/^(concept|front|back|left|right|top|bottom|three-quarter|ref[-_]?)/i.test(f)) writeRef(f, full);
          else writeTex(f, full);
        } catch { /* non-fatal */ }
      }
      const texSub = join(glbDir, 'textures');
      if (existsSync(texSub) && statSync(texSub).isDirectory()) {
        for (const f of readdirSync(texSub)) {
          const full = join(texSub, f);
          try { if (statSync(full).isFile()) writeTex(f, full); } catch { /* non-fatal */ }
        }
      }
    }

    api.events.emit('models/changed', { path: relGlb, source: 'charbaby', slug });
    return {
      ok: true,
      slug,
      path: relGlb,
      model: relGlb,
      modelParam: `characters/${slug}/${slug}.glb`,
      refsWritten,
      texturesWritten,
    };
  });
}

export function deactivate() {}
