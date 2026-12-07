# The Forma workflow in the workbench: design

Date: 2026-12-06. Status: draft for the user's approval.

## Why

The workbench is to become an open-source tool that rivals AAA game-development software: anyone installs it and turns
reference images into a finished, rigged, animated game model through a visual editor, with no terminal. The workflow
that gets there already exists, as command-line tools in the sibling folders of `model-workflow/` (Forma for the model,
`forma-ref` for measuring it against its references, BoneDry for rig and motion, hullyeah for finishing, Jolteon for
path-traced renders; `forma-directed/workflow/README.md` describes it). Today only an agent at a terminal can drive it.
This design puts it behind the workbench's buttons.

The user's priorities, in their words: focus on usability; never limit or minimise the visual fidelity of the end
product. On the ship it took about 15 build cycles, sometimes more, to get from reference images to a good model, so
the cycles are the core of the product, not an afterthought.

## Goals

1. **One button starts an agent.** No terminal, no "watch the inbox" step. Any agent the user has (Claude Code, Gemini
   CLI, Codex, or another command) can do the work. Connecting one is a screen, not a procedure.
2. **Our workflow is the primary way to make a model.** New model's step ③ offers **Build in Forma** first and
   ComfyUI's image-to-3D beside it, as a fallback or a parallel path.
3. **References from anywhere**: generated in New model (Codex/GPT images, ComfyUI) or dropped in from disk.
4. **The build runs in cycles the user can see and steer.** The user sets the number of cycles (default 15) before
   starting. The agent stops at checkpoints for approval; the user may bypass them. Pins and notes can be added at any
   time and are read at the next cycle.
5. **The viewer opens any model dropped on it** (`.glb`, `.fbx`), whether or not it is in the project.
6. After the model is approved, the rest of the workflow (moving parts, rig and animation, finishing, lit review) is
   reachable as further steps (phase 2, below).

## Non-goals

- The workbench does not call a model API itself. Agents are the programs the user already has, signed in their way.
- No Forma script editor with a live preview in this design (the user chose agent-driven building). The script is
  readable in the cycle view and can be opened in the user's own editor.
- No change to Forma, BoneDry, hullyeah or Jolteon. A bug that blocks the workflow is fixed in that repo's
  `model-workflow-fixes` branch, as `model-workflow/CLAUDE.md` says.

## Anti-goals (a failure even if it works)

- Anything that lowers the fidelity of the model: a triangle budget, a texture size cap, a decimation step, a preview
  quality taken for the result, `match.limits.triangles` applied to a Forma build.
- The agent judging its own result. Every score and every render of a cycle comes from the workbench's own command.
- A GPU run, or an agent run, that starts without the user pressing a button.
- A setup step that needs a terminal.
- An agent that hangs forever, or a job that silently waits for an agent that is not there.

## Constraints

- Workbench rules (`CLAUDE.md`): Node 20+, no npm dependencies, nothing started through a shell (`shell: false`), dense
  code with comments that say what is true, commit messages one plain sentence, `npm test` green.
- Security model (README): loopback only, Host/Origin/JSON checks, files only inside the project, fixed commands. An
  agent's job may write only inside its job folder and the model's own folder.
- Windows, macOS and Linux. On Windows, npm shims (`gemini.ps1`, `.cmd`) cannot be started without a shell: the
  launcher must find the real program (for an npm CLI, its JavaScript entry run with Node's own path).
- Optional programs stay optional: the editor starts and works without any agent, engine or GPU; each step's
  "What this step needs" box says what is missing and how to get it.
- `model-workflow/` layout: engines at `<folder>/<repo>/target/release/`, Jolteon's GPU build at
  `jolteon/target-gpu/release/jolteon.exe`, workflow scripts in `forma-directed/workflow/` (Python 3 with numpy and
  Pillow). The conventions every model follows: Z up, metres, front −Y, left +X, standing on z = 0, one part per moving
  thing named `COMPONENT__MATERIAL`, reference pose = rest pose.
- One job at a time stays true for heavy work (Apply actions, ComfyUI, renders). An agent run lasts hours, so it is not
  itself the one job: see "Agent runs and the job slot".

## Approaches considered

| | Who starts the agent | Trade-off |
|---|---|---|
| **1. The workbench starts the agent (chosen)** | Build launches the user's agent headless (`claude -p`, `gemini -p`, `codex exec`, or a custom command) with the skill and the engine connections written for that agent | One button, works for any user. Needs an agent installed and signed in, checked like ComfyUI and Blender are |
| 2. Watched inbox only | The user starts a session that watches the inbox (today's way) | Already built; but a terminal step before every build, which is what a new user gets stuck on |
| 3. The workbench calls a model API | The workbench runs its own agent loop over the engines | Rebuilds what agents already do, and puts API keys in the workbench, for no gain in quality. Dropped |

The user picked 1, for every agent ("claude, gemini, gpt, whatever agent is connected"), and asked for a better way to
connect agents: "I type it in a terminal window to watch, it's just an unnecessary step if the user can press a single
button". A session started by hand can still take jobs (approach 2 survives as a way in, not as the way).

## Design

### 1. Agents (core, `src/agents.mjs`, screen **🤖 Agents** beside 🔌 Services)

- **Found, not configured.** On opening the screen and on start, the workbench looks for `claude`, `gemini` and
  `codex` on the PATH and in their usual install places, and lists each: found or not (with where to get it), version,
  and **Test**, which runs a one-line headless prompt with a 60 s limit and shows the answer. A passing test is what
  "connected" means; the result is kept with the program's path and version and redone when either changes.
- **Add another agent**: a name and a command template (program and arguments, with `{prompt}`, `{mcpConfig}`,
  `{workdir}` placeholders as whole arguments). No shell, ever.
- **Default agent**, chosen on the screen. Every agent job (build, review, rig) shows the default with a list to pick
  another for that job.
- **Adapters, one per known agent.** Each knows: the headless command; how to pass the instructions (the prompt as
  standard input or a file argument, never a long command line); how to give it the engine connections (Claude
  `--mcp-config <file>`; Gemini a `.gemini/settings.json` in the job's work folder; Codex `-c mcp_servers…` overrides
  or a `CODEX_HOME` in the job folder); how to allow it to edit files and run the cycle command without asking, limited
  to the work folder (Claude `--permission-mode` and `--allowedTools`; Codex `--sandbox workspace-write`; Gemini its
  approval mode); and how to read its output as it streams. The exact flags are checked against each CLI's current
  help when built, and the adapter's test proves them.
- **What the agent gets**, written into the job folder per run: the job's brief (below), the skill text for the job's
  kind, and an MCP config naming the engines (`forma`, `jolteon`, `bonedry`, `hullyeah`, from the same paths as
  `model-workflow/.mcp.json`). Nobody copies skill folders.
- **Live and stoppable.** The agent's output streams to the bottom panel (**Agent** tab) and to the job's `agent.log`.
  **Stop** ends the process tree. A run with no output and no new cycle for a set time (default 20 minutes) is marked
  `failed` with "the agent stopped responding"; a run that exits without `finish` is marked `failed` with its last
  lines. Nothing waits forever.
- **Sessions still work.** `review-watch --agent <name>` keeps working; a watching session is listed on the screen as
  a live agent and can take jobs. The top bar shows the default agent and whether it is ready, or the watching
  session.
- **Cost.** An agent run uses the user's own plan. The screen says so; the workbench does not meter it.

### 2. The Forma workflow plugin (`plugins/forma-workflow/`, built in)

- **Settings**: the `model-workflow` folder (found when the workbench itself sits in it, as it does now), or each
  program by path; Python. **Check what it needs** lists: `forma`, `forma-ref`, `forma-mcp`, Jolteon (GPU build
  preferred, CPU build used with a note), BoneDry, hullyeah, Python with numpy and Pillow, an agent that passed its
  test. Each missing one says what to do, as the ComfyUI step does.
- **Services** (for pages and agents, under the same rules as others): `status`, `cycle` (below), `components`,
  `review` (Jolteon lit review sheet).
- `touches`: `models/**`, `.review/**`, `.nfgames/drafts/**`; commands: the engines and Python.

### 3. References

- New model's steps ① and ② stay as they are (Codex images; ComfyUI where set up).
- **Bring your own**: step ② gets a drop target per view (front, back, left, right, top, bottom, three-quarter) and
  for the concept; a dropped or pasted image fills that view as an approved image, the same file a generated one
  would be. A whole folder dropped at once is sorted by file name (`front.png` …). This lets a user skip generation.
- **Check the references** before building: `forma-ref measure` on the approved views (no Blender, no GPU), shown as
  the views' agreement per pair and the places where views contradict each other, in plain words. It warns and never
  blocks, like today's views check. Its findings go into the brief.

### 4. Build in Forma (step ③, first card)

The form, filled before pressing **Build**:

| Field | Default | |
|---|---|---|
| What it is | from the draft's description, else asked | vehicle, character, creature, object (drives pose, scale and rig choices, per the reference-image skill's table) |
| Longest side, metres | from the draft (the ComfyUI card asks the same) | the model is built at true size |
| What moves or opens | empty | free text, one line per thing: "canopy hinges at the back". Decides the parts and which insides are modelled |
| Notes | empty | anything else for the agent |
| Cycles | 15 | 1 to 60 |
| Stop at checkpoints | on | off = run without stopping. Can be turned off or on while running |
| Agent | the default | any agent that passed its test |

**Build** writes a job of kind `forma-build` (same folder shape as review jobs: `<reviews>/<time>-<slug>/job.json`,
`status.json`) and starts the agent. The model's folder is `models/<slug>/`: `<slug>.forma` (the script, the source
of truth), `<slug>.glb`, `<slug>.refs/` (the approved views and concept, as today), and `<slug>.cycles/` (one folder
per cycle).

**The brief** (written into the job, the agent's first instructions) has a filled part and a fixed part.
Filled from the form and the draft: what it is, the size, what moves, the notes, the reference files and which to
believe for what (side and top views for the outline, the concept for how surfaces meet), and `forma-ref measure`'s
contradictions. Fixed, from the skill `skills/forma-build/SKILL.md` (written from `forma-directed/workflow/README.md`
and the reference-image skill, and kept in step with them):
- the conventions (frame, units, parts and names, rest pose);
- the stages, in order: **blockout** (outline compared station by station: height at each y, width at each z) →
  **parts** (one per moving thing, insides of what opens) → **detail** (feature by feature from close crops of the
  references) → **materials** (colours sampled from the concept; line weight no stronger than the reference);
- each cycle: change the script, then run the cycle command, read its output, write what changed and what is still
  off, with numbers;
- never stop on the score alone; check interior and crew scale against the reference; Forma's known kernel limits and
  how to work round them (the strict-build failure staging recipe).

**The cycle command** (`bin/forma-cycle.mjs`, used by the agent; also the `cycle` service) is to this workflow what
`bin/match.mjs` is to the match loop. `forma-cycle round <job> --stage <stage> --note <text>`:
1. builds `<slug>.forma` with `forma eval --scene --strict` into `<slug>.glb` (a failed build is a failed cycle,
   recorded with Forma's message, and does not use up a cycle's model);
2. scores it with `forma-ref compare` against `<slug>.refs/` (per-view overlap and where material is missing or extra,
   in model coordinates; `sheet.png`);
3. renders the lit review with Jolteon (`lit_review.py`, GPU when present) at full quality: the six views and the
   hero view;
4. copies the script into `<slug>.cycles/<n>/`, with the score, the sheet, the renders and the agent's note, and
   appends the cycle to `status.json` (`cycles: [{ n, stage, note, scores, mean, renders, script, at, seconds }]`);
5. prints the scores, the places that are off, any pins and notes the user added since the last cycle, and what to
   do next: go on, **checkpoint** (stop and wait), or **out of cycles**.

Cycles are counted when the agent runs `round`; a failed build counts as a cycle (it used the agent's time), so a
script that never builds still ends.

**Checkpoints.** A checkpoint is due when a cycle reports a new stage after **blockout**, after **detail**, and at
the end (out of cycles, or the agent's `finish`). With checkpoints on, `round` sets `needs-input` and tells the agent
to stop; the agent exits. The user sees the cycle view at that point and presses **Approve and go on** (optionally
with notes, more cycles), or **Send back** (notes and pins: the agent does more of the same stage). Either starts the
agent again on the same job, with the brief, the cycle history and the new notes: each run resumes from the files, so
nothing depends on an agent keeping its memory. With checkpoints off, `round` reports the checkpoint and the agent
carries on.

**Pins while building.** The viewer opened on a model with a running or waiting build job shows the job's banner; pins
and notes placed then are attached to that job (`pins.json` in its folder, with screenshots as today), not sent as a
new review job. `round` prints those added since the last cycle and marks them read.

**The cycle view** (a document tab, **Build: <name>**, opened by Build and from Jobs):
- a row per cycle: stage, mean score, the agent's note, a small render; the current cycle at the top;
- the selected cycle large: references beside the lit renders of the same views, the `forma-ref` difference sheet,
  the script's change from the cycle before;
- **Open in viewer** (the model as of that cycle), **Stop**, the checkpoint buttons, the checkpoints switch, the
  remaining cycles (raise it while running);
- the agent's live output in the bottom panel.

**Finish**: when the user approves the final checkpoint, the job is `done`, and the draft's step ③ shows the model with
its scores and renders. The model is in the viewer list as usual, with its references.

### 5. ComfyUI beside it

Step ③ shows **Generate with ComfyUI** as the second card, unchanged in what it does. Both may be used on one draft;
the ComfyUI model is saved as `models/<slug>/<slug>.comfy.glb` when a Forma build exists (and the other way round),
so neither replaces the other. Either result can be opened in the viewer and compared.

### 6. Drag and drop in the viewer

- Dropping a `.glb` or `.fbx` anywhere on the viewer opens it at once, read in the browser (nothing is uploaded), in
  a tab marked **Not in project**, with stats, materials, animation and shading as for any model. Several files
  dropped together open one after another in the list under **Dropped**.
- **Save to project** copies it into `models/imported/<name>.<ext>` through a route that takes the bytes (size limit
  as for opening, 200 MB asks first), after which pins, references and review jobs work as for any project model.
- Pins on a model not in the project are refused with "Save it to the project to review it."
- A `.gltf` with separate files is not handled (it is in `todo.md` already).

### 7. Phase 2: from approved model to game-ready

After the build is approved, step ③ continues with steps that use the same agent and cycle mechanism where judgement
is needed, and plain jobs where it is not:
- **Parts** (plain job): `glb_components.py` merges part nodes into one node per component.
- **Rig and animate** (agent job, a few cycles): the agent writes the BoneDry `.bd` (skeleton for characters and
  creatures, joints for vehicles and objects) and the clips; the workbench handles the +X frame turn with
  `glb_yaw.py` itself, so neither the user nor the agent can forget it; each cycle shows the clip playing in the viewer
  and `gltf_motion.py`'s numbers.
- **Finish** (plain job): hullyeah (weld, UVs, AO bake, LODs, collision hulls), never decimating the full-detail mesh.
- **Lit review** (plain job): Jolteon's sheet, at full quality.

Phase 1 is sections 1 to 6, engine setup through `FOR-AGENTS.md`, and review and match jobs on the launcher. Phase 2 is designed in its own document once phase 1 has built a real model.

### 8. Fidelity, everywhere

- No triangle, texture or size limit anywhere in this workflow. `match.limits` does not apply to `forma-build` jobs.
- The lit renders shown in the cycle view are Jolteon's path-traced output, not the browser's preview; their quality
  settings are the workflow's (`lit_review.py` defaults), not lowered for speed.
- The viewer's preview stays as good as three.js allows (PBR, environment light); where it falls short of the lit
  render, the cycle view's renders are the authority.

### Agent runs and the job slot (decided after review)

`bin/forma-cycle.mjs` is a thin client of the editor: it does no building itself. It writes a request file into the
job folder (the existing `src/requests.mjs` channel) and waits for the answer; the editor runs the cycle's heavy steps
(the Forma build, the Jolteon render) through the one job slot, so a cycle never runs beside an Apply action or a
ComfyUI generation, and a cycle that finds the slot busy waits for it and says so. The editor must be running, which it
is whenever it launched the agent.

A launched agent counts as connected for the request loop while its process lives (the launcher tracks it, as the
watcher's heartbeat does today), and pressing **Build** is the user's permission for that run to use the `cycle`
service: no "Allow?" prompt per session interrupts a run of many cycles. Other services still ask. The request needs
the session token the launcher writes into the job folder (owner-only), as today.

The agent process itself is outside the slot, so a long build does not block the map editor's Apply buttons between
cycles. One `forma-build` job runs at a time; a build parked at a checkpoint does not block a new Build of another
draft.

### What the agent may run (decided after review)

Inside its work folder (the job folder and the model's folder): read and write files, run the cycle command, the
engines through MCP, and `forma`, `forma-ref` (all its commands: `outline`, `grid`, `regions`, `hull`, `measure`,
`compare`) and Python for crops and measurements. Each adapter's allow-list says exactly this. Writes outside the work
folder are refused where the agent's CLI can enforce it (Codex's sandbox, Claude's permission rules); an agent that
cannot is allowed with a warning (below).

### Setting up the engines (the user's answer)

"For us cargo is fine, for others it should be a foragents.md the user posts in a terminal window, or sends it to
their agent once it's connected: one time, when setting up or running the workflow for the first time. The agent sets
the environment up."

- **`FOR-AGENTS.md`** at the top of the workbench: instructions an agent follows to set up the whole workflow on the
  user's machine: check for git, Rust (cargo), Python 3 with numpy and Pillow, and a GPU driver; clone forma-directed,
  hullyeah, bonedry and jolteon beside the workbench (the `model-workflow/` layout); apply the workflow's BoneDry fix;
  build each in release (Jolteon's GPU build too, when a Vulkan GPU is there); write the paths into the Forma
  workflow plugin's settings (a settings file the plugin reads); run `run_examples.py` and report its 7 checks. It
  says what to do when a step fails and to stop and ask rather than guess. It names no private paths or assets.
- **Two ways to use it**, both shown in the Forma workflow's "What this step needs" box when an engine is missing:
  **Set up with my agent** (a connected agent that passed its test runs `FOR-AGENTS.md` as a job, with its output
  live in the Agent panel, and the box re-checks when it ends), and **Copy setup instructions** (for pasting into a
  terminal agent by hand).
- **The BoneDry fix ships as a patch**, `forma-directed/workflow/patches/bonedry-quadruped-gait.patch` (with its
  regression test), applied by `git apply` during setup. Engine branches are still not pushed anywhere.
- For us: the engines in `model-workflow/` as built with cargo; the plugin finds them by the layout.

### Review jobs and the match loop use the launcher too (the user's answer: yes)

**Send to Claude** becomes **Send to agent** (the default agent, or one picked for the job), and **Improve to
target** launches the agent for the loop; both start at once instead of waiting for a watching session. The skills
(`skills/model-review`, `skills/nfgames`) are written into the job as the brief, as for builds. A watching session can
still take them. Checkpoint-style resume does not apply: these jobs run to their end, `needs-input` asks the user in
the page and resumes the agent with the answer.

### Agents that cannot be kept in their folder (the user's answer: allow with a warning)

An agent whose CLI cannot confine writes to the work folder (Gemini CLI outside its container sandbox, a custom
command) is allowed, and marked on the Agents screen and in every job's agent picker: "can write outside the model's
folder". The user decides whether to make it the default.

### Decided after review (the builder's questions)

- **Lit renders of the reference views.** `forma-directed/workflow/lit_review.py` is our workflow, not an engine, and
  may change: it gains `--views refs`, orthographic front, back, left, right, top and bottom framed as the references
  are, plus the hero view. GPU Jolteon makes a cycle's seven views in seconds; on the CPU build the cycle view says
  how long they take and renders the hero view first.
- **ComfyUI and Forma results never share a file.** Each method writes its own folder with its own copy of the
  references: the first result of a draft takes `models/<slug>/`, a second method's result goes to
  `models/<slug>-forma/` or `models/<slug>-comfy/`. Nothing is renamed or replaced, and the viewer finds each one's
  references as it does today.
- **The concept is optional.** Step ① gets **Use my own images**, which skips generation and goes to step ② with drop
  targets; a dropped concept is optional. Without a concept the brief names the views as the authority for colour and
  how surfaces meet, and ComfyUI's card says it needs a concept.
- **Build from a model that is already there.** A model in the viewer with a `<name>.refs/` folder has **Build in
  Forma**; it makes a draft from the model's references (and its `<name>.forma`, when there is one, as the starting
  script), so the ship and Directed Meshes imports can be rebuilt or improved.
- **Save to project for a dropped model** uses one route that takes the file's bytes (`POST /api/model/import`,
  `Content-Type: application/octet-stream`, the file name in a header, `.glb`/`.fbx` by name and by bytes) with the
  same Host and Origin checks as every route and a limit of 2 GB. The README's security model lists it as the one
  write that is not JSON.

## Left to the builder

- The exact CLI flags for each agent adapter (checked against current help, proven by the adapter's test).
- The idle timeout's default and whether it is a setting.
- How the cycle view lays out on narrow windows; the workbench's UI kit and rules apply.
- File names inside `<slug>.cycles/<n>/`, and how much of each cycle is kept (all of it, by default: the user may
  want to go back to any cycle).
- Whether `forma-ref compare`'s sheet or the workbench's own overlay style is shown (the scores must be forma-ref's).
- Tests: stand-ins for the agent CLIs and the engines (the `fakeCommand` helper), so `npm test` needs none of them.
