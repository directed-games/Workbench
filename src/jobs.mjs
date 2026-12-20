// Apply actions and plugin jobs: run one job at a time, their output streamed live over SSE (jobs/output) and kept
// for the page (with a rolling history of the last 10 jobs). Every command and argument comes from the config or
// plugin; nothing reaches a shell (shell: false). Active jobs can be cancelled cleanly via stop().
import { spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';

// --dry-run: a heavy step prints what it would run, slowly enough to watch, and touches nothing.
const DRY = 'const what = process.argv[1]; let n = 0; console.log("dry run: would run " + what); const t = setInterval(() => { console.log("dry run: step " + (++n) + " of 5 (nothing is being run)"); if (n === 5) { clearInterval(t); console.log("dry run: done"); } }, 400);';
const MAX_LOG = 1_500_000, KEEP_LOG = 1_000_000, MAX_HISTORY = 10;

function killTree(c) {
  if (!c) return;
  const direct = () => { try { c.kill('SIGKILL'); } catch { try { c.kill(); } catch { /* gone */ } } };
  try {
    if (process.platform === 'win32') {
      if (!c.pid) return direct();
      const tk = spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      tk.on('error', direct);
      tk.on('close', (code) => { if (code !== 0) direct(); });
    } else {
      try { process.kill(-c.pid, 'SIGKILL'); } catch { direct(); }
    }
  } catch { direct(); }
}

/** The program and arguments a step runs for map `name`. */
export function commandOf(step, name) {
  const args = step.argv.map((a) => (a === '{map}' ? name : a));
  if (step.node) {
    const [script, ...rest] = args;
    return { file: process.execPath, args: [script.startsWith('-') || isAbsolute(script) ? script : resolve(step.cwd, script), ...rest] };
  }
  const [file, ...rest] = args;
  return { file, args: rest };
}

export function createJobs(project, { dryRun = false, events = null, outputThrottleMs = 150 } = {}) {
  let job = null, count = 0, activeCancel = null;
  const history = [];
  const emit = (name, data) => { try { events?.emit?.(name, data); } catch { /* listener error */ } };
  const recordHistory = (mine) => {
    const idx = history.findIndex((x) => x.id === mine.id);
    if (idx >= 0) history.splice(idx, 1);
    history.unshift(mine);
    if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
  };
  const summaryOf = (j) => ({
    id: j.id, kind: j.kind, label: j.label, map: j.map, resource: j.resource || 'cpu',
    state: j.state, step: j.step, steps: j.steps, startedAt: j.startedAt, endedAt: j.endedAt, dryRun: !!j.dryRun,
  });
  const current = () => job;
  const list = () => history.map(summaryOf);
  const byId = (id) => history.find((j) => j.id === Number(id)) || (job && job.id === Number(id) ? job : null);

  function makeStream(mine) {
    let pending = '', lastEmit = 0, timer = null;
    const flush = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!pending) return;
      const chunk = pending; pending = ''; lastEmit = Date.now();
      emit('jobs/output', {
        id: mine.id, kind: mine.kind, label: mine.label, resource: mine.resource,
        step: mine.step, totalSteps: mine.steps.length, stepLabel: mine.steps[mine.step] || '',
        elapsedMs: Date.now() - mine.startedAt, chunk,
      });
    };
    const add = (text) => {
      const s = String(text);
      if (!s) return;
      mine.log += s;
      if (mine.log.length > MAX_LOG) mine.log = mine.log.slice(-KEEP_LOG);
      pending += s;
      if (outputThrottleMs <= 0 || Date.now() - lastEmit >= outputThrottleMs) flush();
      else if (!timer) { timer = setTimeout(flush, Math.max(10, outputThrottleMs - (Date.now() - lastEmit))); timer.unref?.(); }
    };
    return { add, flush };
  }

  /** Stops the currently running job (or a specific running job id). Returns true if a running job was stopped. */
  function stop(id = null) {
    if (!job || job.state !== 'running') return false;
    if (id !== null && id !== undefined && job.id !== Number(id)) return false;
    if (typeof activeCancel === 'function') { activeCancel(); return true; }
    return false;
  }

  /** Starts action `id` on map `name` (both checked by the caller). Throws when busy or unknown. */
  function start(id, name, { onDone = () => {} } = {}) {
    if (job && job.state === 'running') throw Object.assign(new Error(`busy: ${job.kind} is running`), { code: 409 });
    if (!Object.hasOwn(project.actions, id)) throw Object.assign(new Error('no such action'), { code: 400 });
    const action = project.actions[id];
    if (action.maps && !action.maps.includes(name)) throw Object.assign(new Error(`${action.label} is only for ${action.maps.join(', ')}`), { code: 400 });
    const ctx = { ...project.ctx, dryRun, map: name };
    const mine = job = { id: ++count, kind: id, label: action.label, map: name, resource: action.resource === 'gpu' ? 'gpu' : 'cpu', state: 'running', step: 0, steps: action.steps.map((s) => s.label), startedAt: Date.now(), endedAt: null, log: '', dryRun };
    recordHistory(mine);
    const { add, flush } = makeStream(mine);
    let currentChild = null;
    const finish = (state, text) => {
      if (mine.state !== 'running') return;
      mine.state = state; mine.endedAt = Date.now(); activeCancel = null; currentChild = null;
      add(text); flush();
      try { action.hooks.afterJob?.(mine, ctx); } catch (e) { add(`\n== afterJob: ${e.message}\n`); flush(); }
      emit('jobs/done', { id: mine.id, kind: mine.kind, label: mine.label, state: mine.state, resource: mine.resource });
      onDone(mine);
    };
    activeCancel = () => {
      const c = currentChild;
      finish('stopped', `\n== ${action.label}: stopped by user\n`);
      if (c) killTree(c);
    };
    emit('jobs/started', { id: mine.id, kind: mine.kind, label: mine.label, resource: mine.resource, steps: mine.steps });
    try { action.hooks.beforeJob?.(mine, ctx); } catch (e) { add(`== beforeJob: ${e.message}\n`); }
    const next = (i) => {
      if (mine.state !== 'running') return;
      if (i === action.steps.length) return finish('done', `\n== ${action.label}: done in ${((Date.now() - mine.startedAt) / 1000).toFixed(1)} s\n`);
      mine.step = i;
      const step = action.steps[i], stub = dryRun && step.heavy, { file, args } = commandOf(step, name);
      add(`\n== ${step.label}${stub ? '  [DRY RUN]' : ''}\n`);
      let memo;
      try { memo = stub ? undefined : action.hooks.beforeStep?.(step, ctx); } catch (e) { add(`== beforeStep: ${e.message}\n`); }
      const shown = [file === process.execPath ? 'node' : file, ...args].map((a) => a.replace(project.root, '.')).join(' ');
      const child = currentChild = spawn(stub ? process.execPath : file, stub ? ['-e', DRY, shown] : args, { cwd: step.cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32' });
      child.stdout.on('data', (d) => add(String(d)));
      child.stderr.on('data', (d) => add(String(d)));
      child.on('error', (e) => finish('failed', `\n== could not start: ${e.message}\n`));
      child.on('close', (code) => {
        if (currentChild === child) currentChild = null;
        if (mine.state !== 'running') return;
        if (code !== 0) return finish('failed', `\n== ${action.label} stopped: that step failed (exit ${code})\n`);
        try { if (!stub) action.hooks.afterStep?.(step, ctx, memo); } catch (e) { add(`== afterStep: ${e.message}\n`); }
        next(i + 1);
      });
    };
    next(0);
    return mine;
  }

  /** Runs a plugin's steps as the one job: each step { label, run(log, { signal }) } or { label, command: [program, ...args], cwd }. */
  function runSteps({ kind, label, steps, resource = 'cpu' }, { onDone = () => {} } = {}) {
    if (job && job.state === 'running') throw Object.assign(new Error(`busy: ${job.kind} is running`), { code: 409 });
    const mine = job = { id: ++count, kind, label, map: null, resource: resource === 'gpu' ? 'gpu' : 'cpu', state: 'running', step: 0, steps: steps.map((s) => s.label), startedAt: Date.now(), endedAt: null, log: '', dryRun: false };
    recordHistory(mine);
    const { add, flush } = makeStream(mine);
    const ac = new AbortController();
    let currentChild = null;
    const end = (state, text) => {
      if (mine.state !== 'running') return mine;
      mine.state = state; mine.endedAt = Date.now(); activeCancel = null; currentChild = null;
      add(text); flush();
      try { onDone(mine); } catch { /* a listener's problem */ }
      return mine;
    };
    activeCancel = () => {
      if (ac.signal.aborted) return;
      ac.abort(new Error('stopped by user'));
      if (currentChild) killTree(currentChild);
    };
    const command = (s) => new Promise((ok, no) => {
      if (ac.signal.aborted) return no(Object.assign(new Error('stopped by user'), { name: 'AbortError' }));
      const [file, ...args] = s.command;
      // no input: a program that reads standard input when it is open (codex exec does) must not wait for it
      const child = currentChild = spawn(file, args, { cwd: s.cwd || project.root, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      const onAbort = () => { killTree(child); no(Object.assign(new Error('stopped by user'), { name: 'AbortError' })); };
      ac.signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d) => add(String(d))); child.stderr.on('data', (d) => add(String(d)));
      child.on('error', (err) => { ac.signal.removeEventListener('abort', onAbort); if (currentChild === child) currentChild = null; no(err); });
      child.on('close', (code) => {
        ac.signal.removeEventListener('abort', onAbort);
        if (currentChild === child) currentChild = null;
        if (ac.signal.aborted) return;
        if (code === 0) ok(); else no(new Error(`exit ${code}`));
      });
    });
    const done = (async () => {
      for (let i = 0; i < steps.length; i++) {
        if (ac.signal.aborted) return end('stopped', `\n== ${label}: stopped by user\n`);
        const s = steps[i]; mine.step = i; add(`\n== ${s.label}\n`);
        try {
          if (typeof s.run === 'function') await s.run((t) => add(String(t)), { signal: ac.signal });
          else if (Array.isArray(s.command) && s.command.length && s.command.every((x) => typeof x === 'string')) await command(s);
          else throw new Error('a step is { label, run } or { label, command: [program, ...args] }');
        } catch (e) {
          if (ac.signal.aborted || e?.name === 'AbortError') return end('stopped', `\n== ${label} stopped at "${s.label}": stopped by user\n`);
          return end('failed', `\n== ${label} stopped at "${s.label}": ${e.message}\n`);
        }
      }
      if (ac.signal.aborted) return end('stopped', `\n== ${label}: stopped by user\n`);
      return end('done', `\n== ${label}: done in ${((Date.now() - mine.startedAt) / 1000).toFixed(1)} s\n`);
    })();
    return { job: mine, done, stop: () => stop(mine.id) };
  }

  return { current, list, byId, start, runSteps, stop };
}
