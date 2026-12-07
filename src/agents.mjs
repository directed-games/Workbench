// Agents the workbench can start headless: how each CLI is called, and where its program is found.
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { commandFiles } from './services.mjs';

const json = (o) => JSON.stringify(o, null, 2);
const TOOLS = 'Bash,Read,Edit,Write,Glob,Grep,mcp__forma,mcp__jolteon,mcp__bonedry,mcp__hullyeah';

// command(run) → { args (each a whole argument), stdin: 'brief' | null, files: { absPath: text } written before the start }.
export const ADAPTERS = {
  claude: { id: 'claude', label: 'Claude Code', program: 'claude', confined: true, versionArgs: ['--version'],
    command: ({ addDirs, mcpServers, jobDir }) => { const mcp = join(jobDir, 'mcp.json');
      return { args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--allowedTools', TOOLS, '--mcp-config', mcp, '--strict-mcp-config', ...addDirs.flatMap((d) => ['--add-dir', d])],
        stdin: 'brief', files: { [mcp]: json({ mcpServers }) } }; } },
  // Gemini reads MCP servers from the work folder's .gemini/settings.json and cannot confine its writes.
  gemini: { id: 'gemini', label: 'Gemini CLI', program: 'gemini', confined: false, versionArgs: ['--version'],
    command: ({ workdir, addDirs, mcpServers }) => ({ args: ['-p', 'Follow the instructions given on standard input.', '--approval-mode', 'yolo', '--output-format', 'stream-json', '--include-directories', addDirs.join(',')],
      stdin: 'brief', files: { [join(workdir, '.gemini', 'settings.json')]: json({ mcpServers }) } }) },
  // Codex takes each MCP server as -c overrides (TOML values; a JSON string is a valid TOML string) and the brief on stdin (-).
  codex: { id: 'codex', label: 'Codex', program: 'codex', confined: true, versionArgs: ['--version'],
    command: ({ workdir, mcpServers }) => ({ args: ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-C', workdir,
      ...Object.entries(mcpServers).flatMap(([n, s]) => ['-c', `mcp_servers.${n}.command=${JSON.stringify(s.command)}`, '-c', `mcp_servers.${n}.args=${JSON.stringify(s.args || [])}`]), '-'],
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
