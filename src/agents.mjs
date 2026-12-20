// Agents the workbench can start headless: how each CLI is called, and where its program is found.
import { closeSync, constants as fsc, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, statSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { inTheWay, writeSafely } from './requests.mjs';
import { commandFiles } from './services.mjs';

const json = (o) => JSON.stringify(o, null, 2);
const TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,mcp__forma,mcp__jolteon,mcp__bonedry,mcp__hullyeah';

// where gemini-cli keeps the machine's own settings when no variable says otherwise
const GEMINI_SYSTEM_DIR = { win32: 'C:\\ProgramData\\gemini-cli', darwin: '/Library/Application Support/GeminiCli', linux: '/etc/gemini-cli' };
const geminiSystemDir = () => GEMINI_SYSTEM_DIR[process.platform] ?? GEMINI_SYSTEM_DIR.linux;
/** JSON with // and /* *\/ comments taken out (outside strings), as gemini-cli reads its settings. */
const stripComments = (t) => { let out = '', i = 0, str = false;
  while (i < t.length) { const c = t[i];
    if (str) { out += c; if (c === '\\') { out += t[i + 1] ?? ''; i += 2; continue; } if (c === '"') str = false; i++; continue; }
    if (c === '"') { str = true; out += c; i++; } else if (c === '/' && t[i + 1] === '/') { while (i < t.length && t[i] !== '\n') i++; } else if (c === '/' && t[i + 1] === '*') { const e = t.indexOf('*/', i + 2); i = e < 0 ? t.length : e + 2; } else { out += c; i++; } }
  return out; };
/** The machine's own Gemini system settings: {} when there is no file; throws when there is one that cannot be read as settings. */
const readGeminiSystem = (file) => { let t; try { t = readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return {}; throw e; }
  const o = JSON.parse(stripComments(t.replace(/^\uFEFF/, ''))); if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not a settings object'); return o; };
// One line of output → the words a person reads, or null for bookkeeping. A line that is not a JSON object is the
// program's own words (an error on stderr, say) and passes through; `pick` reads the agent's text from a JSON event.
const short = (t, max = 120) => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const words = (pick) => (line, state = null) => { const t = String(line).trim(); if (!t) return null; if (t[0] !== '{') return t;
  let o; try { o = JSON.parse(t); } catch { return t; }
  let r; try { r = pick(o, state); } catch { r = null; } return typeof r === 'string' && r.trim() ? r.trim() : null; };
const texts = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x && x.type !== 'tool_use' && typeof x.text === 'string' ? x.text : '')).join('') : null);
function formatClaudeTool(block) {
  const name = String(block?.name || 'tool'), inp = block?.input && typeof block.input === 'object' ? block.input : {};
  if (name === 'Bash') return `▸ Running ${short(inp.command || inp.description || 'command')}`;
  if (name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') return `▸ Editing ${short(inp.file_path || inp.path || inp.notebook_path || 'file')}`;
  if (name === 'Read') return `▸ Reading ${short(inp.file_path || inp.path || 'file')}`;
  if (name === 'Glob' || name === 'Grep') return `▸ Searching ${short(inp.pattern || inp.path || name)}`;
  if (name.startsWith('mcp__')) return `▸ Tool ${name.slice(5).replace(/__/g, '.')}`;
  const arg = inp.file_path || inp.path || inp.command || inp.query || '';
  return `▸ ${name}${arg ? ` ${short(arg)}` : ''}`;
}
function formatClaudeContent(c, state) {
  if (typeof c === 'string') { if (state && c.trim()) state.lastAssistant = c.trim(); return c; }
  if (!Array.isArray(c)) return null;
  const parts = [], plain = [];
  for (const x of c) {
    if (typeof x === 'string' && x.trim()) { parts.push(x.trim()); plain.push(x.trim()); }
    else if (x && x.type === 'tool_use') parts.push(formatClaudeTool(x));
    else if (x && typeof x.text === 'string' && x.text.trim()) { parts.push(x.text.trim()); plain.push(x.text.trim()); }
  }
  if (state && plain.length) state.lastAssistant = plain.join('\n');
  return parts.length ? parts.join('\n') : null;
}
function formatCodexEvent(o, state) {
  if (o.type === 'error' || o.type === 'turn.failed') {
    const msg = o.message || o.error?.message || (typeof o.error === 'string' ? o.error : '');
    return msg ? `✕ ${short(msg, 200)}` : null;
  }
  if ((o.type !== 'item.completed' && o.type !== 'item.started') || !o.item || typeof o.item !== 'object') return null;
  const item = o.item, kind = item.type ?? item.item_type, id = item.id ?? null;
  if (kind === 'agent_message') return o.type === 'item.completed' && typeof item.text === 'string' ? item.text : null;
  if (kind === 'command_execution') {
    const cmd = short(item.command || 'command');
    if (o.type === 'item.started') { if (state && id) (state.started ||= new Set()).add(id); return `▸ Running ${cmd}`; }
    if (typeof item.exit_code === 'number' && item.exit_code !== 0) return `✕ Command failed (exit ${item.exit_code}): ${cmd}`;
    if (state?.started?.has(id)) return null;
    return `▸ Running ${cmd}`;
  }
  if (kind === 'file_change') {
    if (o.type !== 'item.completed') return null;
    const files = Array.isArray(item.changes) ? item.changes.map((c) => c?.path).filter(Boolean) : item.path ? [item.path] : [];
    return `▸ Editing ${short(files.join(', ') || 'files')}`;
  }
  if (kind === 'mcp_tool_call') {
    const who = [item.server, item.tool || item.name].filter(Boolean).join('.') || 'mcp';
    if (o.type === 'item.started') { if (state && id) (state.started ||= new Set()).add(id); return `▸ Tool ${who}`; }
    if (item.error) return `✕ Tool ${who}: ${short(item.error.message || item.error, 160)}`;
    if (state?.started?.has(id)) return null;
    return `▸ Tool ${who}`;
  }
  if (kind === 'reasoning') {
    const body = item.text || item.summary || '';
    return o.type === 'item.completed' && body ? `… ${short(body, 140)}` : null;
  }
  if (kind === 'error') {
    const msg = item.message || item.text || '';
    return msg ? `✕ ${short(msg, 200)}` : null;
  }
  return null;
}
function formatGeminiEvent(o) {
  if (o.type === 'message' && o.role !== 'user') return texts(o.content);
  if (o.type === 'tool_use') {
    const name = String(o.tool_name || o.name || 'Tool'), p = o.parameters && typeof o.parameters === 'object' ? o.parameters : {};
    const arg = p.command || p.file_path || p.path || p.pattern || '';
    return `▸ ${name}${arg ? ` ${short(arg)}` : ''}`;
  }
  if (o.type === 'tool_result' && (o.status === 'error' || o.is_error)) return `✕ ${short(o.output || o.error || 'tool failed', 180)}`;
  if (o.type === 'error') return `✕ ${short(o.message || o.error || 'error', 200)}`;
  if (o.type === 'result' && (o.status === 'error' || o.error)) return `✕ ${short(o.error?.message || o.error || 'failed', 200)}`;
  return null;
}
/** The readable text of a run's raw output: each whole line through `parse`, each kept one ending in a newline. */
export function readableText(parse, raw, state = {}) {
  const lines = String(raw).split('\n'); if (lines.at(-1) === '') lines.pop();
  return lines.map((l) => parse(l.replace(/\r$/, ''), state)).filter((x) => typeof x === 'string').map((x) => `${x}\n`).join('');
}

// command(run) → { args (each a whole argument), stdin: 'brief' | null, files: { absPath: text } written before the start,
//   env: variables set for the run, envDefaults: variables set only when the environment has none }.
// refuse({ workdir, env }) → why it must not start there, or null. Both are given the environment the run starts from (env).
// parse(line) → string | null: the readable words of one line of its output (agent.log keeps the raw lines).
export const ADAPTERS = {
  // Not confined: its Bash tool is unrestricted and can write anywhere (only codex's sandbox holds writes to the work folder).
  // Its Bash tool gets 10 minutes by default and at most (Claude's own default is 2): a build round waits on the workbench that long.
  claude: { id: 'claude', label: 'Claude Code', program: 'claude', confined: false, versionArgs: ['--version'],
    command: ({ addDirs, mcpServers, jobDir }) => { const mcp = join(jobDir, 'mcp.json');
      return { args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--allowedTools', TOOLS, '--mcp-config', mcp, '--strict-mcp-config', ...addDirs.flatMap((d) => ['--add-dir', d])],
        stdin: 'brief', files: { [mcp]: json({ mcpServers }) }, env: { BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '600000' } }; },
    // assistant messages (text + structured tool calls), and the final result (deduplicated against the last assistant message)
    parse: words((o, state) => {
      if (o.type === 'assistant') return formatClaudeContent(o.message && o.message.content, state);
      if (o.type === 'result') {
        const res = typeof o.result === 'string' ? o.result.trim() : '';
        if (!res) return null;
        if (o.is_error) return `✕ ${res}`;
        if (state && state.lastAssistant && (state.lastAssistant === res || state.lastAssistant.endsWith(res))) return null;
        return res;
      }
      return null;
    }) },
  // Gemini cannot confine its writes. Its MCP servers go in a settings file of the job folder that it reads as its system
  // settings (GEMINI_CLI_SYSTEM_SETTINGS_PATH, gemini-cli 0.29: merged last, MCP servers added to the user's own); the model's
  // folder is never written. That file replaces the machine's own system settings (machineSettings: the variable when the
  // workbench has it, else gemini-cli's place for this platform), so it is that file's settings with our MCP servers over
  // its own (ours win on a name clash); one that cannot be read is not dropped: Gemini is not started. A .gemini/settings.json
  // or .gemini/extensions already in the model's folder would be read too, and can start programs with nobody asked (yolo):
  // Gemini is not started there. The machine's system defaults file stays where it is.
  gemini: { id: 'gemini', label: 'Gemini CLI', program: 'gemini', confined: false, versionArgs: ['--version'],
    machineSettings: (env = {}) => env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || join(geminiSystemDir(), 'settings.json'),
    refuse: ({ workdir, env }) => {
      const has = (...p) => { try { lstatSync(join(workdir, ...p)); return true; } catch { return false; } };
      if (has('.gemini', 'settings.json')) return "This model's folder has its own Gemini settings (.gemini/settings.json), which can start programs. Remove that file or choose another agent.";
      if (has('.gemini', 'extensions')) return "This model's folder has Gemini extensions (.gemini/extensions), which can start programs. Remove that folder or choose another agent.";
      const file = ADAPTERS.gemini.machineSettings(env);
      try { readGeminiSystem(file); } catch (e) { return `The Gemini settings of this machine (${file}) cannot be read (${e.message}), and a run would leave them out. Fix that file or choose another agent.`; }
      return null; },
    command: ({ addDirs, mcpServers, jobDir, env }) => { let machine = {}; try { machine = readGeminiSystem(ADAPTERS.gemini.machineSettings(env)); } catch { /* refuse stops a launch; a Test runs with ours alone */ }
      const own = machine.mcpServers && typeof machine.mcpServers === 'object' && !Array.isArray(machine.mcpServers) ? machine.mcpServers : {};
      return { args: ['-p', 'Follow the instructions given on standard input.', '--approval-mode', 'yolo', '--output-format', 'stream-json', ...(addDirs.length ? ['--include-directories', addDirs.join(',')] : [])],
        stdin: 'brief', files: { [join(jobDir, 'gemini-settings.json')]: json({ ...machine, mcpServers: { ...own, ...mcpServers } }) }, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(jobDir, 'gemini-settings.json') },
        envDefaults: { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(geminiSystemDir(), 'system-defaults.json') } }; },
    // stream-json messages, tool calls and errors
    parse: words((o) => formatGeminiEvent(o)) },
  // Codex takes each MCP server as -c overrides (TOML values; a JSON string is a valid TOML string) and the brief on stdin (-).
  codex: { id: 'codex', label: 'Codex', program: 'codex', confined: true, versionArgs: ['--version'],
    command: ({ workdir, addDirs = [], mcpServers }) => ({ args: ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-C', workdir, ...addDirs.flatMap((d) => ['--add-dir', d]),
      ...Object.entries(mcpServers).flatMap(([n, s]) => ['-c', `mcp_servers.${n}.command=${JSON.stringify(s.command)}`, '-c', `mcp_servers.${n}.args=${JSON.stringify(s.args || [])}`, ...Object.entries(s.env || {}).flatMap(([k, v]) => ['-c', `mcp_servers.${n}.env.${k}=${JSON.stringify(String(v))}`])]), '-'],
      stdin: 'brief', files: {}, env: { CODEX_COMMAND_TIMEOUT_MS: '600000', BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '600000' } }),
    // agent messages, command executions, file edits, MCP tool calls, reasoning and errors
    parse: words((o, state) => formatCodexEvent(o, state)) },
};

// PATH first, then the usual install places. A real executable wins; on win32 an npm .cmd shim is run as node + its JavaScript entry (no shell).
export function findProgram(name, { env = process.env, platform = process.platform } = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const win = platform === 'win32', home = env.USERPROFILE || env.HOME || homedir();
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  if (win) dirs.push(join(home, '.local', 'bin'), ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin')] : []), ...(env.APPDATA ? [join(env.APPDATA, 'npm')] : []));
  else dirs.push(join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin');
  for (const d of dirs) for (const f of commandFiles(name, platform)) if (existsSync(join(d, f))) return { file: join(d, f), args: [] };
  if (win) for (const d of dirs) {
    let text; try { text = readFileSync(join(d, `${name}.cmd`), 'utf8'); } catch { continue; }
    const m = /"%dp0%\\(node_modules\\[^"]+?\.js)"/i.exec(text);
    if (m) return { file: process.execPath, args: [join(d, ...m[1].split('\\'))] };
  }
  return null;
}

const HELP = { claude: 'Install Claude Code (claude.com/claude-code) and sign in once.', gemini: 'Install Gemini CLI (npm install -g @google/gemini-cli) and sign in once.', codex: 'Install Codex (the app or the CLI) and sign in once.' };
const ORDER = ['claude', 'codex', 'gemini'], BARE = /^[A-Za-z0-9._-]+$/, ID = /^[a-z][a-z0-9-]{0,30}$/, RUN_MAX = 64 * 1024;
const own = (o, k) => Object.hasOwn(o, k);
const tail = (text, n) => text.length > n ? text.slice(-n) : text;
const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const staleRunMessage = (pid) => `An agent from before the restart may still be running on this job (pid ${pid}). Clear it first.`;
const directKill = (c) => { try { c.kill('SIGKILL'); } catch { try { c.kill(); } catch { /* gone already */ } } };
const killTree = (c) => {
  try {
    if (process.platform === 'win32' && c.pid) {
      const r = spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true });
      if (r.error || r.status !== 0) directKill(c);
    } else c.kill('SIGKILL');
  } catch { directKill(c); }
};

// A custom agent's adapter: its command with {brief} {workdir} {mcpConfig} replaced where they are a whole argument; never confined.
function customAdapter({ id, label, command }) {
  return { id, label, program: command[0], confined: false, versionArgs: ['--version'], custom: true, parse: (line) => line,   // its lines pass through as they are
    command: ({ briefFile, workdir, mcpServers, jobDir }) => { const mcp = join(jobDir, 'mcp.json'); let usesMcp = false, usesBrief = false;
      const args = command.slice(1).map((a) => { if (a === '{brief}') { usesBrief = true; return briefFile; } if (a === '{workdir}') return workdir; if (a === '{mcpConfig}') { usesMcp = true; return mcp; } return a; });
      return { args, stdin: usesBrief ? null : 'brief', files: usesMcp ? { [mcp]: json({ mcpServers }) } : {} }; } };
}
const resolveProgram = (a, env) => BARE.test(a.program) ? findProgram(a.program, { env }) : (isAbsolute(a.program) && existsSync(a.program) ? { file: a.program, args: [] } : null);

// The saved list (<stateDir>/agents.json): which agent is the default, the custom ones, and the last test of each with the program it ran.
// `env` may be a function, read at each use (so a changed PATH is seen).
export function createAgents({ stateDir, events, env: envOpt = process.env, spawnImpl = spawn, now = Date.now, testTimeoutMs = 60000, idleCheckMs = 30000, outputThrottleMs = 250, drainMs = 2000, forceFinishMs = 10000, stopAllMs = 5000, killImpl, platform = process.platform } = {}) {
  const file = join(stateDir, 'agents.json'), versions = new Map(), probing = new Map();   // probing: a probe in flight, shared by concurrent callers
  const E = () => typeof envOpt === 'function' ? envOpt() : envOpt;
  const load = () => { try { const s = JSON.parse(readFileSync(file, 'utf8')); return { default: s.default ?? null, custom: Array.isArray(s.custom) ? s.custom : [], tested: s.tested || {} }; } catch { return { default: null, custom: [], tested: {} }; } };
  const save = (s) => { mkdirSync(stateDir, { recursive: true }); writeSafely(file, `${JSON.stringify(s, null, 2)}\n`); events?.emit?.('agents/changed', {}); };
  const adapters = (s) => [...ORDER.map((id) => ADAPTERS[id]), ...s.custom.map(customAdapter)];
  const adapterFor = (id) => (own(ADAPTERS, id) ? ADAPTERS[id] : null) || (load().custom.filter((c) => c.id === id).map(customAdapter)[0] ?? null);
  // A version is asked of the program once per change of its file (path, size, modified time): CLIs can take seconds to start.
  const stamp = (p) => [p.file, ...p.args].map((f) => { try { const t = statSync(f); return `${f}:${t.size}:${t.mtimeMs}`; } catch { return f; } }).join('|');
  // Asked without blocking the server (30 s limit, then the process is killed); the answer is kept in `versions`, and one probe serves every caller waiting for it.
  const versionOf = (prog, a) => { const key = `${stamp(prog)}|${a.versionArgs}`; if (versions.has(key)) return Promise.resolve(versions.get(key));
    if (probing.has(key)) return probing.get(key);
    const p = new Promise((resolve) => { let out = '', done = false, child;
      const end = (v) => { if (done) return; done = true; clearTimeout(timer); if (v !== null) versions.set(key, v); resolve(v); };   // a failed probe is asked again next time
      const timer = setTimeout(() => { if (child) killTree(child); end(null); }, 30000);
      try { child = spawn(prog.file, [...prog.args, ...a.versionArgs], { windowsHide: true, env: E(), shell: false, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return end(null); }
      child.stdout.on('data', (d) => { out += d; }); child.on('error', () => end(null));
      child.on('close', (code) => end(code === 0 ? (out.trim().split(/\r?\n/)[0] || null) : null)); });
    probing.set(key, p); p.finally(() => probing.delete(key)); return p; };
  // A custom agent's version is its program file's size and modified time (its JavaScript entry when it is run with node): any program may be added, so none is started just to ask.
  const fileVersion = (prog) => { try { const t = statSync(prog.args[0] ?? prog.file); return `${t.size} bytes, ${new Date(t.mtimeMs).toISOString()}`; } catch { return null; } };
  const versionFor = (prog, a) => (a.custom ? Promise.resolve(fileVersion(prog)) : versionOf(prog, a));
  const chosen = (s, out) => (s.default && out.some((r) => r.id === s.default)) ? s.default : (out.find((r) => r.ready)?.id ?? null);
  async function rows(s) {
    const out = await Promise.all(adapters(s).map(async (a) => { const prog = resolveProgram(a, E()), t = Object.hasOwn(s.tested, a.id) ? s.tested[a.id] : null, version = prog ? await versionFor(prog, a) : null;
      const tested = t ? { ok: !!t.ok, at: t.at, answer: t.answer, error: t.error } : null;
      return { id: a.id, label: a.label, found: !!prog, file: prog?.file ?? null, version, confined: a.confined, tested,
        ready: !!(prog && t?.ok && t.file === prog.file && t.version === version), isDefault: false, custom: !!a.custom, help: prog ? '' : ((own(HELP, a.id) && HELP[a.id]) || `Not found: ${a.program}`) }; }));
    const d = chosen(s, out); for (const r of out) r.isDefault = r.id === d; return out;
  }

  async function test(id) {
    const a = adapterFor(id); if (!a) throw fail(400, `unknown agent '${id}'`);
    const prog = resolveProgram(a, E()); if (!prog) return { ok: false, answer: '', error: (own(HELP, id) && HELP[id]) || `Not found: ${a.program}` };
    const dir = mkdtempSync(join(tmpdir(), 'agent-test-')), briefFile = join(dir, 'brief.md'), version = await versionFor(prog, a);
    let result;
    try {
      writeFileSync(briefFile, 'Reply with the single word READY and nothing else.');
      const c = a.command({ briefFile, workdir: dir, addDirs: [], mcpServers: {}, jobDir: dir, env: E() });
      for (const [f, text] of Object.entries(c.files)) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }   // a new temporary folder: nothing is there
      result = await new Promise((resolve) => {
        let out = '', done = false, child;
        const end = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
        const timer = setTimeout(() => {
          const res = { ok: false, answer: tail(readableText(a.parse, out).trim(), 500), error: 'did not answer within 60 s' };
          killTree(child);
          if (!child || child.exitCode !== null || child.killed) return end(res);
          const settle = setTimeout(() => end(res), 400); settle.unref?.();
          child.once('close', () => { clearTimeout(settle); end(res); });
        }, testTimeoutMs);
        try { child = spawnImpl(prog.file, [...prog.args, ...c.args], { cwd: dir, env: { ...c.envDefaults, ...E(), ...c.env }, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return end({ ok: false, answer: '', error: e.message }); }
        child.stdout?.on('data', (d) => { out += d; }); child.stderr?.on('data', (d) => { out += d; });
        child.on('error', (e) => end({ ok: false, answer: tail(readableText(a.parse, out).trim(), 500), error: e.message }));
        // the answer is the agent's own words (its stream-json read), and it passes when READY is a whole word of them
        child.on('close', (code) => { const said = readableText(a.parse, out).trim(), ok = code === 0 && /\bREADY\b/.test(said), lines = said.split('\n').map((l) => l.trim()).filter(Boolean);
          end({ ok, answer: tail(said, 500), error: ok ? '' : (tail(lines.slice(-5).join('\n'), 500) || (code === 0 ? 'did not answer READY' : `exited with code ${code}`)) }); });
        child.stdin?.on('error', () => {}); child.stdin?.end(c.stdin === 'brief' ? readFileSync(briefFile) : undefined);
      });
    } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch { /* Windows temp dir cleanup */ } }
    const s = load(); s.tested[id] = { file: prog.file, version, ok: result.ok, at: now(), answer: result.answer, error: result.error }; save(s);
    return result;
  }

  // Live runs by run id; a job folder (resolved, lower-cased on win32) has at most one.
  const runs = new Map(), listeners = [], jobKey = (d) => { const r = resolve(d); return process.platform === 'win32' ? r.toLowerCase() : r; };
  // An event subscriber that throws must not take the server down or skip the rest of a run's bookkeeping.
  const emit = (name, payload) => { try { events?.emit?.(name, payload); } catch { /* a subscriber's failure is its own */ } };
  const fail = (code, message) => Object.assign(new Error(message), { code });
  // Signs of life besides output: the newest change to status.json, to the requests folder, or to any entry in it (a run waiting on the workbench writes requests and prints nothing).
  const mtime = (f) => { try { return lstatSync(f).mtimeMs; } catch { return 0; } };
  const activity = (d) => { let m = Math.max(mtime(join(d, 'status.json')), mtime(join(d, 'requests')));
    try { for (const n of readdirSync(join(d, 'requests'))) m = Math.max(m, mtime(join(d, 'requests', n))); } catch { /* no requests folder */ }
    return m; };
  // A run.json naming a live process that is not one of this workbench's runs: an agent from before a restart (or a reused pid). It is never killed from here.
  // The job folder is the agent's, so run.json is read only as a plain file of at most 64 KB, through one descriptor opened
  // without following a link (where the platform can say so) and without waiting on a FIFO: anything else is no run.
  const staleRun = (d) => { let r;
    try { const f = join(d, 'run.json'), s = lstatSync(f); if (!s.isFile() || s.isSymbolicLink() || s.size > RUN_MAX) return null;
      const fd = openSync(f, fsc.O_RDONLY | (fsc.O_NOFOLLOW || 0) | (fsc.O_NONBLOCK || 0));
      try { const t = fstatSync(fd); if (!t.isFile() || t.size > RUN_MAX) return null; r = JSON.parse(readFileSync(fd, 'utf8')); } finally { closeSync(fd); } }
    catch { return null; }
    return r && alive(r.pid) && ![...runs.values()].some((x) => x.pid === r.pid) ? { pid: r.pid } : null; };
  async function launch({ agent, jobDir, workdir, brief, addDirs = [], mcpServers = {}, grants = [], idleMs = 20 * 60 * 1000, label } = {}) {
    if (typeof jobDir !== 'string' || !jobDir) throw fail(400, 'a job folder is needed');
    const key = jobKey(jobDir), live = () => [...runs.values()].some((r) => r.key === key);
    if (live()) throw fail(409, 'an agent is already working in this job folder');
    { const s = staleRun(resolve(jobDir)); if (s) throw fail(409, staleRunMessage(s.pid)); }
    if (!Array.isArray(grants) || !grants.every((g) => typeof g === 'string')) throw fail(400, 'grants: a list of services ("<plugin>/<service>") or of their actions ("<plugin>/<service>#<action>")');
    // no agent named: the default when it is ready, else the first ready one
    const all = await rows(load()), id = agent ?? (all.find((r) => r.isDefault && r.ready) ?? all.find((r) => r.ready))?.id, row = typeof id === 'string' ? all.find((r) => r.id === id) : null;
    if (agent == null && !row) throw fail(400, 'No agent is ready: open Agents to connect one.');
    if (!row) throw fail(400, `unknown agent '${id}'`); if (!row.ready) throw fail(400, `agent '${id}' is not ready: test it first`);
    if (live()) throw fail(409, 'an agent is already working in this job folder');   // another launch got in while the list was read
    const a = adapterFor(id), prog = resolveProgram(a, E()); if (!prog) throw fail(400, row.help || `Not found: ${a.program}`);
    const jd = resolve(jobDir), wd = resolve(workdir || jobDir), briefFile = join(jd, 'brief.md'), logFile = join(jd, 'agent.log');
    { const why = a.refuse?.({ workdir: wd, env: E() }); if (why) throw fail(409, why); }
    // The job folder can be written by the agent (a confined one too), so nothing here is written through a link it left:
    // the files are made new and renamed into place (writeSafely), and agent.log is removed and made anew (wx), then written by its descriptor.
    // A file it cannot write there (a folder in the way, say) is a 409 in plain words, never an uncoded throw.
    const text = String(brief ?? ''), c = a.command({ briefFile, workdir: wd, addDirs, mcpServers, jobDir: jd, env: E() });
    let log;
    try {
      mkdirSync(jd, { recursive: true }); writeSafely(briefFile, text);
      for (const [f, t] of Object.entries(c.files)) { mkdirSync(dirname(f), { recursive: true }); writeSafely(f, t); }
      rmSync(logFile, { force: true, recursive: true }); log = openSync(logFile, 'wx');
    } catch (e) { throw inTheWay(e, [[jd, 'the job folder'], [wd, "the model's folder"]]); }
    const runId = randomBytes(6).toString('hex'), startedAt = now(), win = process.platform === 'win32';
    let child; try { child = spawnImpl(prog.file, [...prog.args, ...c.args], { cwd: wd, env: { ...c.envDefaults, ...E(), ...c.env }, shell: false, windowsHide: true, stdio: [c.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: !win }); } catch (e) { closeSync(log); throw e; }
    const run = { runId, key, agent: id, jobDir: jd, pid: child.pid, startedAt, label, grants: new Set(grants), child, reason: 'exit', active: now() };
    runs.set(runId, run);
    // Output: the raw lines to agent.log; the readable words (each whole line through the adapter's parse) kept as the last
    // lines and sent as one agents/output event per throttle window. Nothing after the run has finished.
    let recent = '', pending = '', lastEmit = 0, timer = null, seenAt = activity(jd), ended = false;
    const parseState = {};
    const flush = () => { clearTimeout(timer); timer = null; if (!pending) return; const text = pending; pending = ''; lastEmit = Date.now(); emit('agents/output', { runId, text }); };
    const say = (words) => { if (!words) return; recent = tail(recent + words, 16384); pending += words;
      if (Date.now() - lastEmit >= outputThrottleMs) flush(); else if (!timer) { timer = setTimeout(flush, outputThrottleMs - (Date.now() - lastEmit)); timer.unref?.(); } };
    const partial = new Map();   // per stream: the start of a line not yet ended
    const onData = (st) => (d) => { if (ended) return; const raw = String(d); run.active = now(); try { writeSync(log, raw); } catch { /* the log is a convenience */ }
      const all = (partial.get(st) || '') + raw, cut = all.lastIndexOf('\n'); partial.set(st, all.slice(cut + 1)); if (cut >= 0) say(readableText(a.parse, all.slice(0, cut + 1), parseState)); };
    // the workbench's own words about a run: in agent.log and the readable output alike
    const note = (words) => { if (ended) return; try { writeSync(log, words); } catch { /* the log is a convenience */ } say(words); };
    run.note = note;
    for (const st of [child.stdout, child.stderr]) { st?.setEncoding?.('utf8'); st?.on('data', onData(st)); }
    // Idle: no output, no touch() and no change to status.json or the requests folder for idleMs.
    const idle = setInterval(() => { const m = activity(jd); if (m !== seenAt) { seenAt = m; run.active = now(); } if (now() - run.active >= idleMs) stop(runId, 'idle'); }, idleCheckMs);
    const finish = (code, extra = '') => { if (ended) return; for (const rest of partial.values()) if (rest) say(readableText(a.parse, rest, parseState)); if (extra) note(extra); ended = true; flush(); try { closeSync(log); } catch { /* closed */ }
      for (const t of [idle, run.forceTimer, run.drainTimer, ...(run.stopping ? [] : [run.killTimer])]) { clearInterval(t); clearTimeout(t); }   // a stopped run's SIGKILL still fires
      // elsewhere the run is its own process group: what it left behind (MCP servers and the like) is told to stop too
      if (!win && !killImpl && Number.isInteger(run.pid)) { try { process.kill(-run.pid, 'SIGTERM'); } catch { /* the group is gone */ } }
      runs.delete(runId); try { rmSync(join(jd, 'run.json'), { force: true }); } catch { /* gone */ }
      const lastLines = recent.split('\n').filter((l) => l.trim()).slice(-40), endedAt = now();
      emit('agents/exit', { runId, code, reason: run.reason });
      for (const fn of [...listeners]) { try { fn({ runId, agent: id, label, jobDir: jd, startedAt, endedAt, code, reason: run.reason, lastLines, idleMs }); } catch { /* a listener's failure is its own */ } } };   // a copy: a listener may unsubscribe as it runs
    run.finish = finish;
    // The process ending finishes the run once its pipes have closed ('close'), or after a bounded wait when a descendant still holds them.
    child.on('error', (e) => { if (child.pid === undefined) finish(null, `${e.message}\n`); });   // only a failed start ends the run; a failed kill does not
    child.on('exit', (code) => { run.drainTimer = setTimeout(() => finish(code), drainMs); run.drainTimer.unref?.(); });
    child.on('close', (code) => finish(code));
    child.stdin?.on('error', () => {}); if (c.stdin) child.stdin?.end(text);
    try { writeSafely(join(jd, 'run.json'), `${JSON.stringify({ runId, agent: id, pid: child.pid, startedAt }, null, 2)}
`); }
    catch (e) { stop(runId); finish(null); throw inTheWay(e, [[jd, 'the job folder'], [wd, "the model's folder"]]); }   // the process is killed; the run is gone at once and the caller learns it did not start, in plain words
    emit('agents/started', { runId, agent: id, label });
    return { runId, pid: child.pid };
  }
  // The whole process tree: taskkill /T on win32 (falling back to child.kill if taskkill fails); elsewhere the process group, SIGTERM then SIGKILL after 5 s.
  const taskkill = (run) => {
    const fallback = () => directKill(run.child);
    try {
      if (!run.pid) return fallback();
      const tk = spawn('taskkill', ['/pid', String(run.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      tk.on('error', fallback);
      tk.on('close', (code) => { if (code !== 0) fallback(); });
    } catch { fallback(); }
  };
  const sig = (run, g) => { try { process.kill(-run.pid, g); } catch { try { run.child.kill(g); } catch { /* gone */ } } };
  const kill = (run) => {
    if (killImpl) return killImpl(run.child, run);
    if (process.platform === 'win32') return taskkill(run);
    sig(run, 'SIGTERM'); run.killTimer = setTimeout(() => sig(run, 'SIGKILL'), 5000); run.killTimer.unref?.();
  };
  const hardKill = (run) => { if (killImpl) return; if (process.platform === 'win32') taskkill(run); else sig(run, 'SIGKILL'); };
  // A run whose process will not die (or whose end is never reported) is finished anyway after forceFinishMs, so its job folder is not locked.
  function stop(runId, reason = 'stopped') {
    const run = runs.get(runId); if (!run) return false;
    if (run.stopping) return true; run.stopping = true; run.reason = reason;
    run.forceTimer = setTimeout(() => { hardKill(run); run.finish(null); }, forceFinishMs); run.forceTimer.unref?.();
    kill(run); return true;
  }
  // Every live run's tree is killed (reason "closed"); resolves when all have finished, or after about stopAllMs, when the rest are hard-killed and finished.
  async function stopAll() {
    const left = [...runs.values()]; if (!left.length) return;
    for (const r of left) stop(r.runId, 'closed');
    const end = Date.now() + stopAllMs; while (left.some((r) => runs.has(r.runId)) && Date.now() < end) await new Promise((res) => setTimeout(res, 25));
    for (const r of left) if (runs.has(r.runId)) { hardKill(r); r.finish(null); }
  }
  return {
    list: () => rows(load()), test, adapterFor, launch, stop, stopAll,
    touch: (runId) => { const r = runs.get(runId); if (!r) return false; r.active = now(); return true; },   // a run waiting on the workbench is not idle
    staleRun: (jobDir) => staleRun(resolve(jobDir)),
    readable: (agentId, raw) => readableText(adapterFor(agentId)?.parse ?? ((l) => l), raw),   // the words of agent.log's whole lines, as the run's output events gave them   // { pid } of an agent from before a restart still named in run.json, else null
    running: () => [...runs.values()].map(({ runId, agent, jobDir, pid, startedAt, label }) => ({ runId, agent, jobDir, pid, startedAt, label })),
    grantsFor: (jobDir) => { const key = jobKey(jobDir); return new Set([...runs.values()].filter((r) => r.key === key).flatMap((r) => [...r.grants])); },
    onExit: (fn) => { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; },   // returns its unsubscribe
    defaultAgent: async () => { const s = load(); return chosen(s, await rows(s)); },
    setDefault(id) { const s = load(); if (!adapters(s).some((a) => a.id === id)) throw fail(400, `unknown agent '${id}'`); s.default = id; save(s); },
    addCustom({ id, label, command }) {
      const s = load();
      if (typeof id !== 'string' || !ID.test(id)) throw fail(400, 'the id is lowercase letters, digits and dashes, starting with a letter (31 characters at most)');
      if (own(ADAPTERS, id)) throw fail(400, `'${id}' is a built-in agent id`);
      if (s.custom.some((c) => c.id === id)) throw fail(400, `agent '${id}' already exists`);
      if (!Array.isArray(command) || !command.length || !command.every((x) => typeof x === 'string' && x)) throw fail(400, 'the command is a list of strings: the program, then its arguments');
      if (platform === 'win32' && win32.isAbsolute(command[0]) && /\.(cmd|bat)$/i.test(command[0])) throw fail(400, 'Windows cannot start a .cmd or .bat file without a shell. Point to the program it runs (often node and a .js file).');
      s.custom.push({ id, label: typeof label === 'string' && label ? label : id, command: [...command] }); save(s);
    },
    remove(id) { const s = load(); if (!s.custom.some((c) => c.id === id)) throw fail(400, `'${id}' is not a custom agent`);
      s.custom = s.custom.filter((c) => c.id !== id); delete s.tested[id]; if (s.default === id) s.default = null; save(s); },
  };
}
