# Writing a plugin

A plugin adds to the editor: tools, document editors, panels, commands, workflows, services, server routes and
checks. The editor's own tools are plugins too (from sub-project 2), under the same rules as yours.

This guide covers the **server part** (routes, files, jobs, hooks), the **page part** (tools, panels, commands and
documents in the workbench), installing and trust.

A complete small example is in [`examples/plugins/hello`](../examples/plugins/hello).

## A plugin is a folder

```
my-plugin/
  plugin.json        what it is, what it touches, what it adds, when it loads
  server.mjs         optional: activate(api) in the editor's server (Node)
  web/index.js       optional: activate(api) in the page (plan 1B)
  …                  anything else it serves from /p/<id>/…
```

## plugin.json

```jsonc
{
  "id": "studio.terrain-tools",            // lower case, reverse-domain style; namespaces everything the plugin adds
  "name": "Terrain tools",
  "version": "1.2.0",                       // x.y.z
  "engines": { "nfgames": "^1.0.0" },       // the plugin API it needs (this editor: 1.4.0); otherwise it stays off
  "server": "server.mjs",                   // optional, a path inside the folder
  "web": "web/index.js",                    // optional
  "touches": {                              // shown when the user is asked to trust it
    "files": ["maps/**", "art/terrain/**"], //   project-relative globs it may read and write through api.files
    "commands": ["blender"],                //   programs its jobs may run
    "network": false                        //   true: it may download through api.downloads
  },
  "contributes": {                          // what it adds (the workbench reads these without running the plugin)
    "tools": [{ "id": "terrain", "title": "Terrain", "icon": "⛰" }],
    "commands": [{ "id": "smooth", "title": "Smooth terrain", "keys": "Mod+Shift+S" }],
    "settings": { "strength": { "type": "number", "default": 1, "title": "Smoothing strength" } }
  },
  "activation": ["onTool:terrain", "onCommand:smooth", "onRoute"]
}
```

**API versions.** 1.2.x (`api.agents`, per-action grants, the provider's `{ by, jobDir }`, `nfWorkbench.on`) and
1.3.0 (`api.downloads`) were made on two branches at once, so neither has the other's additions. 1.4.0 is the first
with both: a plugin that uses both asks for `^1.4.0`. (1.3.0 also had `api.agent`, an inbox for build jobs; it went
with the code-built model method and is not in 1.4.0.)

Extension points: `tools`, `editors`, `panels`, `inspectors`, `commands`, `statusItems`, `workflows`, `services`, and
`settings`. Activation events: `onStartup`, `onProject` (each time a project opens), `onRoute` (a request to its
routes), and `onTool:<id>`, `onEditor:<id>`, `onCommand:<id>`, `onPanel:<id>`, `onInspector:<id>`,
`onService:<id>`. **A plugin's code runs only when one of its events happens.**

## The server part

```js
// server.mjs
export function activate(api) {
  api.routes.get('/greeting', ({ query }) => ({ text: `${api.settings.get('greeting')}, ${query.name || 'world'}` }));
  api.routes.post('/note', ({ body }) => { api.files.write('.hello/note.txt', body.text); return { saved: true }; });
  api.hooks.on('check', ({ plan, name }) => [{ kind: 'hello', text: `checked ${name}`, sel: [], at: null }]);
}
export function deactivate() {}   // optional
```

| `api.` | What it is |
|---|---|
| `id`, `dir`, `version` | the plugin's id, its folder, its version |
| `project` | `{ root, name, options }` of the open project |
| `files.read(rel)`, `.write(rel, data)`, `.exists(rel)`, `.list(rel)`, `.remove(rel)` | project files, **only** those matching `touches.files` and really in the project (a link that leads out of it is refused). `remove` takes a file, or a folder with what is in it; nothing there is not an error (since 1.1.0) |
| `jobs.run(label, steps)` | one job (the editor runs one at a time); a step is `{ label, run: async (log) => … }` or `{ label, command: [program, …args] }` with the program in `touches.commands`. Returns `{ job, done }` |
| `routes.get(path, fn)`, `.post(path, fn, { limit })` | served at `/api/p/<id><path>`; `fn({ query, body })` returns JSON. A POST's JSON body is at most 2 MB, or `limit` bytes when the route gives one (since 1.2.2; a whole number up to 64 MB); a larger body is refused with 413 before `fn` runs. To refuse, throw an error whose `code` is 400 to 499: the page gets that status and `{ error }` (and `needsConfirm: true` when the error has it). Any other throw counts as the plugin failing and turns it off |
| `routes.file(rel)` | for a route to return: the project file itself, sent as an image (`.png`, `.jpg`, `.webp`), JSON or text, anything else as bytes to save; a missing file is a 404 (since 1.1.0) |
| `downloads.github(repo, { ref, into, check })`, `.release(repo, { tag, asset, into, unpack, sha256, check })`, `.dir(into)` | since 1.3.0, for a plugin whose `touches.network` is `true`: a repository's branch from GitHub (its .tar.gz, no git), or one file of a release (`unpack`: `zip`, `none` for a single program, or `dmg`, a Mac disk image, which also needs `hdiutil` in `touches.commands`), checked against `sha256` when given. It is unpacked beside `<storage>/<into>` (`into` a plain folder name, else 400), handed to `check(folder)`, which may throw to keep what was there, and then takes that folder's place. Returns `{ dir, … }`. Only plain files and folders are written |
| `agents.list()`, `.defaultAgent()`, `.launch(options)`, `.stop(runId)`, `.running()`, `.touch(runId)`, `.staleRun(jobDir)`, `.onExit(fn)` | since 1.2.0: start a coding agent headless on a job folder of the reviews folder; see [Agents](#agents) below |
| `events.emit(name, data)` | to the page's live stream, as `<id>/<name>` |
| `hooks.on(name, fn)` | `check` (warnings for Problems: `[{ kind, text, sel, at }]`), `validate` (errors that stop a save) |
| `settings.get(key)`, `.set(key, value)` | its settings, with the manifest's defaults |
| `storage` | a private folder for its own files |
| `log(…)`, `onDispose(fn)` | write to the editor's log; run something when the plugin unloads |

### Agents

`api.agents` starts the user's coding agent (Claude Code, Codex, Gemini CLI or one they added) headless on a job
folder. Every run belongs to the workbench: it shows in the Agent tab, the user can stop it, and closing the editor
stops it.

- **`launch(options)`** → `Promise<{ runId, pid }>`. Options:
  - `jobDir` (required): the run's job folder. It must be inside the project's reviews folder (400 otherwise). Its
    `brief.md`, `agent.log` (the raw output), `run.json` (while it runs) and any tools file are written there, never
    through a link. One run per job folder at a time (409); a folder whose `run.json` names a live process from before a
    restart is also 409 until the user clears it in the viewer.
  - `agent`: an agent id; absent or `null` for the default when it is ready, else the first ready one. 400 when the id
    is unknown or not tested, and `No agent is ready: open Agents to connect one.` when none is ready.
  - `workdir`: the folder the agent works in (default: `jobDir`).
  - `addDirs`: more folders it may write (`--add-dir`), as absolute paths. The job folder is not added for you.
  - `brief`: the instructions, given on its standard input (or as `{brief}` for a custom agent).
  - `grants`: what the run may use without the user being asked first: a service (`"<plugin>/<service>"`, every action)
    or one action of it (`"<plugin>/<service>#<action>"`, since 1.2.1). Anything but a list of strings is 400. The spend
    guard still applies.
  - `mcpServers`: `{ name: { command, args, env } }`, the MCP servers it gets.
  - `label`: what the Agent tab calls it (default: the plugin id).
  - `idleMs`: how long it may be silent before it is stopped (default 20 minutes). Output, a change to the job's
    `status.json` or `requests` folder, or `touch(runId)` counts as activity.
- **`stop(runId)`** → `true` when the run was live: its process tree is killed and the run ends with reason `stopped`.
- **`running()`** → this plugin's own live runs: `[{ runId, agent, jobDir, pid, startedAt, label }]`.
- **`touch(runId)`** → `true` when the run is live: marks it as active, for a run that waits on the workbench (in a
  request, say) and prints nothing meanwhile.
- **`staleRun(jobDir)`** → since 1.2.3: `{ pid }` of a live agent in `jobDir` that is not one of this plugin's runs (a
  `run.json` from before a restart naming a live process, or a run of another load of the plugin), else `null`. A
  `run.json` whose process is gone is not one: a job left `working` with neither this nor a run of its own lost its agent.
  Since 1.4.0 a live run of this workbench (another load of the plugin) is `{ pid, workbench: true }`, and `run.json` is
  read only when it is a plain file of at most 64 KB (never through a link, a folder or a FIFO).
  `launch` refuses a file it cannot write in the job folder (a folder where `brief.md` goes, say) with a 409 in plain
  words, since 1.2.3.
- **`onExit(fn)`** → `{ dispose }`: `fn({ runId, agent, jobDir, code, reason, lastLines, idleMs })` after any run ends
  (not only this plugin's). `reason` is `exit` (it ended by itself; `code` is its exit code), `stopped`, `idle`, or
  `closed` (the editor closed); `lastLines` are its last 40 readable lines. Undone when the plugin unloads.
- **`list()`**, **`defaultAgent()`**: the agents the Agents screen shows, and the default's id.

When a run ends in a folder with a `job.json` whose job is still `working` (or has no `status.json`), the server marks
the job `failed`, with a plain summary of why, **before** plugin `onExit` listeners run. `stopAll()`, which stops every
run when the editor closes, is the server's own and is not given to plugins.

Everything a plugin registers is undone when it unloads, so it can be turned off or reloaded without restarting the
editor. A plugin whose `activate`, route or hook throws is turned off alone (the Plugins list says why); the rest of
the editor carries on. Its own files are served at `/p/<id>/<path>` (no hidden files, nothing outside its folder).

## The page part

The workbench (`http://127.0.0.1:<port>/`) loads a plugin's `web` module the first time one of its activation events
happens (its tool is opened, its command run, its panel shown, a document of its editor opened), or at start when it
contributes status items. Before that, it shows the plugin's tools and commands from `plugin.json` alone. The server
part, if there is one, is activated first.

```js
// web/index.js
export function activate(api) {
  api.tools.register('terrain', (el) => {                     // the side panel of the tool "terrain"
    const b = document.createElement('nf-button'); b.textContent = 'Smooth'; b.addEventListener('click', () => api.commands.execute('smooth'));
    el.append(b);
  });
  api.commands.register('smooth', async () => api.ui.toast((await api.fetch('/smooth', { method: 'POST', body: '{}' })).text));
}
```

| `api.` | What it is |
|---|---|
| `tools.register(id, factory)` | the side panel of a contributed tool: `factory(element)` fills it, and may return a clean-up function |
| `editors.register(id, factory)` | a document editor: `factory(element, doc)` where `doc` is `{ id, title, editor, uri, dirty }` |
| `panels.register(id, factory)` | a bottom (or side) panel |
| `inspectors.register(id, factory)` | an inspector section for a selection type (`for` in `plugin.json`): `factory(element, selection)` |
| `statusItems.register(id, factory)` | an item in the status bar |
| `commands.register(id, fn)`, `.execute(id, …)` | its commands (also in ⌘K and on their keys); other plugins' as `<plugin>/<command>` |
| `documents.open({ title, editor, uri })`, `.close(id)`, `.setDirty(id, dirty)`, `.setTitle(id, title)` | tabs in the centre; the same `editor` and `uri` focus the open one |
| `fetch(path, options)` | its own server routes (`/api/p/<id><path>`), JSON in and out |
| `events.on(name, fn)` | the editor's live events (`jobs/started`, `jobs/done`, `plugins/changed`, `<plugin>/<name>`…); `'*'` for all the page hears |
| `ui.toast(text, tone)`, `ui.dialog({ title, body, actions })`, `ui.confirm(title, text, ok)`, `ui.palette()` | messages and dialogs |
| `selection.get()`, `.set(type, items)`, `.on(fn)` | the one selection every tool shares; `type` like `"studio.terrain/tile"` |
| `problems.set(list)` | its entries in the Problems panel: `[{ kind, text }]` |
| `settings.get()`, `.set(key, value)` | its settings (the Settings screen edits them too) |
| `three()` | the editor's one three.js (`import('three')`) |

Everything registered is undone when the plugin is turned off or reloaded.

**Pages in frames.** A page the workbench shows in a frame (the map editor, the model viewer, a page a plugin serves)
has no `api`; it reaches the workbench through `window.top.nfWorkbench` (the same origin), and should check that it is
there (`window.top.nfWorkbench?.run`), since the page may also be opened alone:

| `window.top.nfWorkbench.` | What it is |
|---|---|
| `setProblems(source, list, goTo)` | the page's entries in the Problems panel: `[{ kind, text, error? }]`; `goTo(index)` shows one; an empty list clears |
| `openView(view, query)` | shows a core view (`'map'`, `'viewer'`), with a query (`{ model }`) |
| `run(id, …args)` | runs a workbench command, any plugin's as `<plugin>/<command>` (`'nfgames.forma-workflow/open-build', { id }`) |
| `on(name, fn)` | since 1.2.2: hears a workbench event (`'plugins/changed'`, `'<plugin>/<name>'`…), as `api.events.on` does; returns `{ dispose }` |

**The UI kit.** Use the shared parts so every tool looks and behaves alike: `import { h, toast, dialog, confirmDialog }
from '/shell/ui.js'`, and the elements `<nf-button variant="primary|danger|ghost">`, `<nf-field label>`,
`<nf-number label value step min max>`, `<nf-select label>` (`options = [{ value, label }]`), `<nf-tag tone>`,
`<nf-progress value>`, `<nf-panel title>`, `<nf-list>` (`items`, `render`), `<nf-tree>` (`items`), `<nf-tabs>`, and
`<nf-viewport>` (a three.js view: `await v.setObject(object3d)`, `v.frame()`, a `pick` event). Colours, type and
spacing are CSS variables (`--nf-accent`, `--nf-panel`, `--nf-s2`…) in `/shell/theme.css`.

**The rules every tool follows:** things open as documents in tabs; select, then inspect; the same verbs and keys
(⌘S save, ⌘Z undo, ⌘K commands, Del remove, F frame, Esc stop); long work is a job (`api.jobs.run` on the server);
problems go to the Problems panel; toasts say what happened.

## Services

A **service** is something a plugin can do for the user and for their agent: generate images, a voice line, a 3D
model. It runs in the editor, with keys the editor keeps (the macOS Keychain) and under the user's spend guard, so
neither the page nor an agent handles keys or endpoints. Declare it in `plugin.json` and provide its actions from the
server part:

```jsonc
"contributes": { "services": [{
  "id": "image", "title": "Image generation", "summary": "Makes images from a description",
  "provider": "Codex, with your ChatGPT login",
  "needs": [{ "kind": "cli", "command": "codex", "help": "Install the Codex app or CLI and sign in once" }],
  // or { "kind": "key", "name": "HF_TOKEN", "help": "Your Hugging Face token: huggingface.co/settings/tokens" }
  "actions": [{ "id": "generate", "title": "Generate images", "cost": { "estimate": 0, "note": "uses your ChatGPT plan" } }]
}] },
"activation": ["onService:image"]
```

```js
// server.mjs
export function activate(api) {
  api.services.provide('image', 'generate', async ({ prompt }, { secret, by, jobDir }) => {
    // secret('HF_TOKEN') reads this service's own key from the vault; nothing else can be read
    // by: 'you' (the page or the Services screen), 'agent' (a request file) or the calling plugin's id; jobDir (since 1.2.1):
    // for an agent, the job folder its request was written in, else null. A service that acts on a job should act on that one.
    // progress(text) (since 1.2.3): for an agent, rewrites its request's { waiting: text } answer; one that runs for minutes
    // should call it at least every minute, as the agent's wait counts from the newest. An error with retry: true (busy,
    // not ready yet) is answered { ok: false, error, retry: true }, so the agent waits and asks again instead of stopping.
    return { images: ['…'], cost: 0.04 };   // `cost` (dollars), when known, is what the spend guard records
  });
}
```

The user connects a service on the **🔌 Services** screen (a key is pasted once; a program is checked on the PATH),
and can set a monthly budget for it. A call estimated at the threshold (default $0.50) or more, or one that would
pass the budget, or any call once the budget is used up, asks the user first. From a page part, call a service with
`await api.services.call('<plugin>/<service>', '<action>', input)`; it asks the user when the spend guard says so.
Agents ask through request files (see `skills/nfgames/SKILL.md`); the first time an agent uses a service in a session,
the user is asked to allow it. The built-in `nfgames.codex-image` plugin is a complete example. The built-in `nfgames.comfy-model` plugin (3D model generation) is a second: no key, its own settings (an address, a folder, a program), an action that reports what is missing, a job with steps that talk to a local server and run a program, and rules it keeps for every caller (nothing queued behind other work, nothing replaced, unless the input says so). Its action `checkViews` compares a draft's approved views with each other before any GPU run: Blender runs the editor's own scorer on the CPU (`SCORER`, `refsVerdict` from `src/match.mjs`), the answer is kept with a hash of each view file and given again until a view changes, and the setting `viewsOutline` (0.5 to 0.99) sets how well opposite outlines must agree. It warns and never stops `generate`, which reports the kept answer as `report.views` (`null` when the views were never checked). The built-in `nfgames.model-maker` plugin (New model) shows a service called from a page part, with routes that keep files in the project and answer with images.

## Where plugins come from

| Source | Where | Trusted |
|---|---|---|
| built in | `NFGames-Map-Editor/plugins/` | yes |
| user | `~/.nfgames-editor/plugins/<folder>/` | asked once, and again when its files change |
| project | a folder named in the project's `nfgames.json` | asked once, and again when its files change |
| npm / git | named in `nfgames.json`, installed in `~/.nfgames-editor/packages/` | asked once for its exact pinned bytes (integrity, or commit) |

```jsonc
// <project>/nfgames.json
{ "plugins": {
    "thoon.bake-town": "./tools/editor-plugins/bake-town",
    "acme.terrain-tools": { "npm": "@acme/nfgames-terrain@2.1.0", "integrity": "sha512-…" },
    "jacek.comfy": { "git": "https://github.com/…/comfy-plugin.git", "commit": "4f2c9e1…" }
} }
```

The same id in several places: the project's wins, then the user's, then the built-in.

```sh
nfgames plugin add @acme/nfgames-terrain@2.1.0      # npm: checked against the registry's SHA-512, pinned
nfgames plugin add https://github.com/you/comfy.git # git: pinned at the current commit (or url#commit)
nfgames plugin install                              # after a fresh checkout: install everything pinned
nfgames plugin update acme.terrain-tools            # newest version or commit; shows old → new
nfgames plugin remove acme.terrain-tools
nfgames plugin list
nfgames plugin trust acme.terrain-tools             # approve one (shows what it touches and adds first)
```

## What trust means

A plugin is **trusted code**: once allowed, it runs with your rights, like a VS Code extension or a Blender add-on.
`touches` is shown when you are asked, and the editor holds a plugin to it **through its API** (`api.files` refuses
undeclared paths, `api.jobs` undeclared programs, `api.downloads` a plugin that did not declare the network), which stops mistakes; it cannot stop a plugin that deliberately
reaches around the API. Install plugins you trust.
