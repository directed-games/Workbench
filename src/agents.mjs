// Agents the workbench can start headless: how each CLI is called, and where its program is found.
import { existsSync, mkdirSync, statSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { writeSafely } from './requests.mjs';
import { commandFiles } from './services.mjs';

const json = (o) => JSON.stringify(o, null, 2);
const TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,mcp__forma,mcp__jolteon,mcp__bonedry,mcp__hullyeah';

// command(run) → { args (each a whole argument), stdin: 'brief' | null, files: { absPath: text } written before the start }.
export const ADAPTERS = {
  // Not confined: its Bash tool is unrestricted and can write anywhere (only codex's sandbox holds writes to the work folder).
  claude: { id: 'claude', label: 'Claude Code', program: 'claude', confined: false, versionArgs: ['--version'],
    command: ({ addDirs, mcpServers, jobDir }) => { const mcp = join(jobDir, 'mcp.json');
      return { args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--allowedTools', TOOLS, '--mcp-config', mcp, '--strict-mcp-config', ...addDirs.flatMap((d) => ['--add-dir', d])],
        stdin: 'brief', files: { [mcp]: json({ mcpServers }) } }; } },
  // Gemini reads MCP servers from the work folder's .gemini/settings.json and cannot confine its writes.
  gemini: { id: 'gemini', label: 'Gemini CLI', program: 'gemini', confined: false, versionArgs: ['--version'],
    command: ({ workdir, addDirs, mcpServers }) => ({ args: ['-p', 'Follow the instructions given on standard input.', '--approval-mode', 'yolo', '--output-format', 'stream-json', ...(addDirs.length ? ['--include-directories', addDirs.join(',')] : [])],
      stdin: 'brief', files: { [join(workdir, '.gemini', 'settings.json')]: json({ mcpServers }) } }) },
  // Codex takes each MCP server as -c overrides (TOML values; a JSON string is a valid TOML string) and the brief on stdin (-).
  codex: { id: 'codex', label: 'Codex', program: 'codex', confined: true, versionArgs: ['--version'],
    command: ({ workdir, mcpServers }) => ({ args: ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-C', workdir,
      ...Object.entries(mcpServers).flatMap(([n, s]) => ['-c', `mcp_servers.${n}.command=${JSON.stringify(s.command)}`, '-c', `mcp_servers.${n}.args=${JSON.stringify(s.args || [])}`, ...Object.entries(s.env || {}).flatMap(([k, v]) => ['-c', `mcp_servers.${n}.env.${k}=${JSON.stringify(String(v))}`])]), '-'],
      stdin: 'brief', files: {} }) },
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
const ORDER = ['claude', 'codex', 'gemini'], BARE = /^[A-Za-z0-9._-]+$/, ID = /^[a-z][a-z0-9-]{0,30}$/;
const tail = (text, n) => text.length > n ? text.slice(-n) : text;
const killTree = (c) => { try { if (process.platform === 'win32' && c.pid) spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }); else c.kill('SIGKILL'); } catch { /* gone already */ } };

// A custom agent's adapter: its command with {brief} {workdir} {mcpConfig} replaced where they are a whole argument; never confined.
function customAdapter({ id, label, command }) {
  return { id, label, program: command[0], confined: false, versionArgs: ['--version'], custom: true,
    command: ({ briefFile, workdir, mcpServers, jobDir }) => { const mcp = join(jobDir, 'mcp.json'); let usesMcp = false, usesBrief = false;
      const args = command.slice(1).map((a) => { if (a === '{brief}') { usesBrief = true; return briefFile; } if (a === '{workdir}') return workdir; if (a === '{mcpConfig}') { usesMcp = true; return mcp; } return a; });
      return { args, stdin: usesBrief ? null : 'brief', files: usesMcp ? { [mcp]: json({ mcpServers }) } : {} }; } };
}
const resolveProgram = (a, env) => BARE.test(a.program) ? findProgram(a.program, { env }) : (isAbsolute(a.program) && existsSync(a.program) ? { file: a.program, args: [] } : null);

// The saved list (<stateDir>/agents.json): which agent is the default, the custom ones, and the last test of each with the program it ran.
// `env` may be a function, read at each use (so a changed PATH is seen).
export function createAgents({ stateDir, events, env: envOpt = process.env, spawnImpl = spawn, now = Date.now, testTimeoutMs = 60000 } = {}) {
  const file = join(stateDir, 'agents.json'), versions = new Map();
  const E = () => typeof envOpt === 'function' ? envOpt() : envOpt;
  const load = () => { try { const s = JSON.parse(readFileSync(file, 'utf8')); return { default: s.default ?? null, custom: Array.isArray(s.custom) ? s.custom : [], tested: s.tested || {} }; } catch { return { default: null, custom: [], tested: {} }; } };
  const save = (s) => { mkdirSync(stateDir, { recursive: true }); writeSafely(file, `${JSON.stringify(s, null, 2)}\n`); events?.emit?.('agents/changed', {}); };
  const adapters = (s) => [...ORDER.map((id) => ADAPTERS[id]), ...s.custom.map(customAdapter)];
  const adapterFor = (id) => ADAPTERS[id] || (load().custom.filter((c) => c.id === id).map(customAdapter)[0] ?? null);
  // A version is asked of the program once per change of its file (path, size, modified time): CLIs can take seconds to start.
  const stamp = (p) => [p.file, ...p.args].map((f) => { try { const t = statSync(f); return `${f}:${t.size}:${t.mtimeMs}`; } catch { return f; } }).join('|');
  // Asked without blocking the server (10 s limit, then the process is killed); the answer is kept in `versions`.
  const versionOf = (prog, a) => { const key = `${stamp(prog)}|${a.versionArgs}`; if (versions.has(key)) return Promise.resolve(versions.get(key));
    return new Promise((resolve) => { let out = '', done = false, child;
      const end = (v) => { if (done) return; done = true; clearTimeout(timer); versions.set(key, v); resolve(v); };
      const timer = setTimeout(() => { if (child) killTree(child); end(null); }, 10000);
      try { child = spawn(prog.file, [...prog.args, ...a.versionArgs], { windowsHide: true, env: E(), shell: false, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return end(null); }
      child.stdout.on('data', (d) => { out += d; }); child.on('error', () => end(null));
      child.on('close', (code) => end(code === 0 ? (out.trim().split(/\r?\n/)[0] || null) : null)); }); };
  const chosen = (s, out) => (s.default && out.some((r) => r.id === s.default)) ? s.default : (out.find((r) => r.ready)?.id ?? null);
  async function rows(s) {
    const out = await Promise.all(adapters(s).map(async (a) => { const prog = resolveProgram(a, E()), t = s.tested[a.id], version = prog ? await versionOf(prog, a) : null;
      const tested = t ? { ok: !!t.ok, at: t.at, answer: t.answer, error: t.error } : null;
      return { id: a.id, label: a.label, found: !!prog, file: prog?.file ?? null, version, confined: a.confined, tested,
        ready: !!(prog && t?.ok && t.file === prog.file && t.version === version), isDefault: false, custom: !!a.custom, help: prog ? '' : (HELP[a.id] || `Not found: ${a.program}`) }; }));
    const d = chosen(s, out); for (const r of out) r.isDefault = r.id === d; return out;
  }

  async function test(id) {
    const a = adapterFor(id); if (!a) throw new Error(`unknown agent '${id}'`);
    const prog = resolveProgram(a, E()); if (!prog) return { ok: false, answer: '', error: HELP[id] || `Not found: ${a.program}` };
    const dir = mkdtempSync(join(tmpdir(), 'agent-test-')), briefFile = join(dir, 'brief.md'), version = await versionOf(prog, a);
    let result;
    try {
      writeFileSync(briefFile, 'Reply with the single word READY and nothing else.');
      const c = a.command({ briefFile, workdir: dir, addDirs: [], mcpServers: {}, jobDir: dir });
      for (const [f, text] of Object.entries(c.files)) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
      result = await new Promise((resolve) => {
        let out = '', done = false, child;
        const end = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
        const timer = setTimeout(() => { killTree(child); end({ ok: false, answer: tail(out, 500), error: 'did not answer within 60 s' }); }, testTimeoutMs);
        try { child = spawnImpl(prog.file, [...prog.args, ...c.args], { cwd: dir, env: E(), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return end({ ok: false, answer: '', error: e.message }); }
        child.stdout?.on('data', (d) => { out += d; }); child.stderr?.on('data', (d) => { out += d; });
        child.on('error', (e) => end({ ok: false, answer: tail(out, 500), error: e.message }));
        child.on('close', (code) => { const ok = code === 0 && out.includes('READY'), lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          end({ ok, answer: tail(out.trim(), 500), error: ok ? '' : (tail(lines.slice(-5).join('\n'), 500) || (code === 0 ? 'did not answer READY' : `exited with code ${code}`)) }); });
        child.stdin?.on('error', () => {}); child.stdin?.end(c.stdin === 'brief' ? readFileSync(briefFile) : undefined);
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const s = load(); s.tested[id] = { file: prog.file, version, ok: result.ok, at: now(), answer: result.answer, error: result.error }; save(s);
    return result;
  }
  return {
    list: () => rows(load()), test, adapterFor,
    defaultAgent: async () => { const s = load(); return chosen(s, await rows(s)); },
    setDefault(id) { const s = load(); if (!adapters(s).some((a) => a.id === id)) throw new Error(`unknown agent '${id}'`); s.default = id; save(s); },
    addCustom({ id, label, command }) {
      const s = load();
      if (typeof id !== 'string' || !ID.test(id)) throw new Error('the id is lowercase letters, digits and dashes, starting with a letter (31 characters at most)');
      if (ADAPTERS[id]) throw new Error(`'${id}' is a built-in agent id`);
      if (s.custom.some((c) => c.id === id)) throw new Error(`agent '${id}' already exists`);
      if (!Array.isArray(command) || !command.length || !command.every((x) => typeof x === 'string' && x)) throw new Error('the command is a list of strings: the program, then its arguments');
      s.custom.push({ id, label: typeof label === 'string' && label ? label : id, command: [...command] }); save(s);
    },
    remove(id) { const s = load(); if (!s.custom.some((c) => c.id === id)) throw new Error(`'${id}' is not a custom agent`);
      s.custom = s.custom.filter((c) => c.id !== id); delete s.tested[id]; if (s.default === id) s.default = null; save(s); },
  };
}
