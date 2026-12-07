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
    touch('jolteon', 'target', 'release', `jolteon${X}`); touch('jolteon', 'target', 'release', `jolteon-mcp${X}`); touch('bonedry', 'target', 'release', `bonedry${X}`);
    touch('hullyeah', 'target', 'release', `hullyeah${X}`); touch('hullyeah', 'target', 'release', `hullyeah-mcp${X}`);
    for (const n of ['lit_review', 'glb_components', 'glb_yaw', 'gltf_motion']) touch('forma-directed', 'workflow', `${n}.py`);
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
    // BoneDry and hullyeah are for rigging and finishing, not for a build: missing, they are listed as optional, saying so
    for (const id of ['bonedry', 'hullyeah']) { const m = e.missing.find((x) => x.id === id); assert.equal(m.optional, true, id); assert.match(m.text, /needed for rig and finish, not for a build/); }
    assert.ok(!e.missing.find((m) => m.id === 'jolteon').optional);
    const j = e.missing.find((m) => m.id === 'jolteon');
    assert.equal(j.help, `Not found at ${join(dir, 'jolteon', 'target', 'release', `jolteon${X}`)}. Set up the engines: use "Set up with my agent" (FOR-AGENTS.md), or build it with cargo as FOR-AGENTS.md says.`);
    assert.ok(j.text);
    // the page shows each missing engine by its place in the model-workflow folder; the full path is kept beside it
    assert.equal(j.path, join(dir, 'jolteon', 'target', 'release', `jolteon${X}`)); assert.equal(j.where, `jolteon/target/release/jolteon${X}`);
    assert.equal(e.missing.find((m) => m.id === 'scripts').where, 'forma-directed/workflow');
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
  it('an MCP program that is not built is left out of mcpServers and listed as optional', async () => {
    layout(); rmSync(join(dir, 'jolteon', 'target', 'release', `jolteon-mcp${X}`)); rmSync(join(dir, 'forma-directed', 'target', 'release', `forma-mcp${X}`));
    undo = fakeCommand(join(top, 'bin'), 'python', PY_OK);
    const e = await find(); const s = mcpServers(e);
    assert.ok(!s.jolteon && !s.forma && s.bonedry && s.hullyeah);
    assert.deepEqual(e.missing.map((m) => [m.id, m.optional]), [['forma-mcp', true], ['jolteon-mcp', true]]);
    assert.match(e.missing[0].help, /^Not found at /);
  });
  it('a failed python probe is not remembered: installing numpy is seen on the next check', async () => {
    layout(); const bin = join(top, 'bin');
    undo = fakeCommand(bin, 'python', PY_NO_NUMPY);
    assert.equal((await find()).python, null);
    undo(); undo = fakeCommand(bin, 'python', PY_NO_NUMPY.replace('process.exit(1)', 'process.exit(0)'));   // same size and mtime is not needed: a failure is never cached
    assert.ok((await find()).python);
  });
  it('a missing workflow script is listed', async () => {
    layout(); rmSync(join(dir, 'forma-directed', 'workflow', 'glb_yaw.py')); undo = fakeCommand(join(top, 'bin'), 'python', PY_OK);
    const m = (await find()).missing; assert.deepEqual(m.map((x) => x.id), ['scripts']); assert.match(m[0].text, /glb_yaw.py/); assert.ok(!m[0].optional);
  });
  it('without a folder the help says to set workflowDir', async () => {
    const e = await find({ workflowDir: '', editorRoot: join(top, 'x') });
    assert.match(e.missing.find((m) => m.id === 'forma').help, /workflowDir setting, or put the Workbench beside the engines/);
  });
  it('a python setting that does not exist is noted, and the next python is used', async () => {
    layout(); undo = fakeCommand(join(top, 'bin'), 'python', PY_OK);
    const bad = join(top, 'nope', 'python');
    const e = await find({ python: bad });
    assert.deepEqual(e.missing, [{ id: 'python-setting', optional: true, text: `The python setting points to ${bad}, which does not exist; using ${e.python} instead.`, help: 'Fix or clear the python setting.' }]);
  });
  it('mcpServers lists only the engines that were found', async () => {
    layout(); touch('jolteon', 'target-gpu', 'release', `jolteon${X}`);
    const e = await find();
    const s = mcpServers(e);
    assert.deepEqual(s.forma, { command: e.formaMcp, args: [] });
    assert.deepEqual(s.bonedry, { command: e.bonedry, args: ['mcp'] });
    assert.deepEqual(s.hullyeah, { command: join(dir, 'hullyeah', 'target', 'release', `hullyeah-mcp${X}`), args: [] });
    assert.equal(s.jolteon.command, e.jolteonMcp);
    assert.deepEqual(s.jolteon.args, []);
    assert.deepEqual(mcpServers({ forma: null, formaMcp: null, jolteon: null, bonedry: null, hullyeah: null }), {});
  });
});

describe('the forma-workflow manifest', () => {
  it('loads and is compatible', () => {
    const r = readManifest(join(REPO, 'plugins', 'forma-workflow'));
    assert.deepEqual(r.errors, []); assert.ok(r.compatible);
    assert.equal(r.manifest.id, 'nfgames.forma-workflow');
    assert.deepEqual(r.manifest.contributes.services[0].actions.map((a) => a.id), ['status', 'cycle', 'finish', 'measure']);   // setup is a page route: no agent request reaches it
    assert.equal(r.manifest.server, 'server.mjs');
  });
});
