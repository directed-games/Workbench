// Finding the engines beside the workbench (plugins/forma-workflow/engines.mjs): files in a model-workflow layout, and how to set up what is missing.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findEngines, mcpServers } from '../plugins/forma-workflow/engines.mjs';
import { readManifest } from '../src/plugins/manifest.mjs';
import { REPO, WINDOWS, fakeCommand } from './helpers.mjs';

const X = WINDOWS ? '.exe' : '';
const PY_OK = 'process.exit(0);';
const PY_NO_NUMPY = 'process.stderr.write("ModuleNotFoundError: No module named numpy\\n"); process.exit(1);';

describe('finding the forma workflow engines', () => {
  let top, dir, undo;
  const touch = (...p) => { const f = join(dir, ...p); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, ''); return f; };
  const layout = () => {
    touch('forma-directed', 'target', 'release', `forma${X}`); touch('forma-directed', 'target', 'release', `forma-ref${X}`); touch('forma-directed', 'target', 'release', `forma-mcp${X}`);
    touch('jolteon', 'target', 'release', `jolteon${X}`); touch('bonedry', 'target', 'release', `bonedry${X}`);
    touch('hullyeah', 'target', 'release', `hullyeah${X}`); touch('hullyeah', 'target', 'release', `hullyeah-mcp${X}`);
  };
  const find = (o = {}) => findEngines({ workflowDir: dir, editorRoot: join(top, 'nowhere'), python: '', env: { PATH: join(top, 'bin') }, ...o });
  beforeEach(() => { top = mkdtempSync(join(tmpdir(), 'nfgames-forma-eng-')); dir = join(top, 'model workflow'); mkdirSync(dir); undo = null; });
  afterEach(() => { undo?.(); rmSync(top, { recursive: true, force: true }); });

  it('finds every engine in a model-workflow layout', async () => {
    layout(); undo = fakeCommand(join(top, 'bin'), 'python', PY_OK);
    const e = await find();
    assert.equal(e.dir, dir);
    assert.equal(e.forma, join(dir, 'forma-directed', 'target', 'release', `forma${X}`));
    assert.equal(e.formaRef, join(dir, 'forma-directed', 'target', 'release', `forma-ref${X}`));
    assert.equal(e.formaMcp, join(dir, 'forma-directed', 'target', 'release', `forma-mcp${X}`));
    assert.equal(e.jolteon, join(dir, 'jolteon', 'target', 'release', `jolteon${X}`));
    assert.equal(e.jolteonGpu, false);
    assert.equal(e.bonedry, join(dir, 'bonedry', 'target', 'release', `bonedry${X}`));
    assert.equal(e.hullyeah, join(dir, 'hullyeah', 'target', 'release', `hullyeah${X}`));
    assert.ok(e.python);
    assert.deepEqual(Object.keys(e.scripts), ['litReview', 'components', 'yaw', 'motion']);
    assert.equal(e.scripts.litReview, join(dir, 'forma-directed', 'workflow', 'lit_review.py'));
    assert.deepEqual(e.missing, []);
  });
  it('is found beside the workbench when the folder holds forma-directed', async () => {
    layout();
    const root = join(dir, 'Workbench'); mkdirSync(root);
    undo = fakeCommand(join(top, 'bin'), 'python', PY_OK);
    const e = await find({ workflowDir: '', editorRoot: root });
    assert.equal(e.dir, dir);
    assert.ok(e.forma);
  });
  it('prefers the GPU build of Jolteon', async () => {
    layout(); touch('jolteon', 'target-gpu', 'release', `jolteon${X}`);
    const e = await find();
    assert.equal(e.jolteon, join(dir, 'jolteon', 'target-gpu', 'release', `jolteon${X}`));
    assert.equal(e.jolteonGpu, true);
  });
  it('lists what is missing with the setup help', async () => {
    touch('forma-directed', 'target', 'release', `forma${X}`);
    const e = await find();
    assert.equal(e.forma !== null, true);
    const ids = e.missing.map((m) => m.id);
    for (const id of ['formaRef', 'jolteon', 'bonedry', 'hullyeah', 'python']) assert.ok(ids.includes(id), id);
    assert.ok(!ids.includes('forma'));
    const j = e.missing.find((m) => m.id === 'jolteon');
    assert.equal(j.help, `Not found at ${join(dir, 'jolteon', 'target', 'release', `jolteon${X}`)}. Set up the engines: use "Set up with my agent" (FOR-AGENTS.md), or build it with cargo as FOR-AGENTS.md says.`);
    assert.ok(j.text);
    assert.equal(e.jolteon, null);
  });
  it('python without numpy is missing with "pip install numpy pillow"', async () => {
    layout(); undo = fakeCommand(join(top, 'bin'), 'python', PY_NO_NUMPY);
    const e = await find();
    const p = e.missing.find((m) => m.id === 'python');
    assert.ok(p); assert.match(p.help, /pip install numpy pillow/);
    assert.equal(e.python, null);
  });
  it('a workflowDir with a space in its path works', async () => {
    layout(); undo = fakeCommand(join(top, 'bin'), 'python', PY_OK);
    assert.ok(dir.includes(' '));
    const e = await find();
    assert.ok(e.forma.includes(' '));
    assert.deepEqual(e.missing, []);
  });
  it('without a folder nothing is found and everything is missing', async () => {
    const e = await find({ workflowDir: '', editorRoot: join(top, 'x') });
    assert.equal(e.dir, null); assert.equal(e.forma, null);
    assert.ok(e.missing.length >= 5);
  });
  it('adds .exe on Windows only', async () => {
    touch('forma-directed', 'target', 'release', 'forma.exe'); touch('forma-directed', 'target', 'release', 'forma');
    assert.match((await find({ platform: 'win32' })).forma, /forma\.exe$/);
    assert.match((await find({ platform: 'linux' })).forma, /forma$/);
  });
  it('tries the python setting first, then the next candidate, and caches the probe', async () => {
    layout(); undo = fakeCommand(join(top, 'bin'), 'python', PY_OK);
    const e1 = await find(); const e2 = await find();
    assert.equal(e1.python, e2.python);
    const e3 = await find({ python: join(top, 'no', 'such', 'python') });
    assert.ok(e3.python, 'falls through to python on the PATH');
  });
  it('mcpServers uses jolteon-mcp when it is built', async () => {
    layout(); touch('jolteon', 'target', 'release', `jolteon-mcp${X}`);
    assert.deepEqual(mcpServers(await find()).jolteon, { command: join(dir, 'jolteon', 'target', 'release', `jolteon-mcp${X}`), args: [] });
  });
  it('mcpServers lists only the engines that were found', async () => {
    layout(); touch('jolteon', 'target-gpu', 'release', `jolteon${X}`);
    const e = await find();
    const s = mcpServers(e);
    assert.deepEqual(s.forma, { command: e.formaMcp, args: [] });
    assert.deepEqual(s.bonedry, { command: e.bonedry, args: ['mcp'] });
    assert.deepEqual(s.hullyeah, { command: join(dir, 'hullyeah', 'target', 'release', `hullyeah-mcp${X}`), args: [] });
    assert.equal(s.jolteon.command, e.jolteon);
    assert.deepEqual(s.jolteon.args, ['mcp']);
    assert.deepEqual(mcpServers({ forma: null, formaMcp: null, jolteon: null, bonedry: null, hullyeah: null }), {});
  });
});

describe('the forma-workflow manifest', () => {
  it('loads and is compatible', () => {
    const r = readManifest(join(REPO, 'plugins', 'forma-workflow'));
    assert.deepEqual(r.errors, []); assert.ok(r.compatible);
    assert.equal(r.manifest.id, 'nfgames.forma-workflow');
    assert.deepEqual(r.manifest.contributes.services[0].actions.map((a) => a.id), ['status', 'cycle', 'measure', 'setup']);
  });
});
