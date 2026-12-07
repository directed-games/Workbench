# Build in Forma: implementation plan (2 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** New model's step ③ offers **Build in Forma** first. An agent builds the model from the references in cycles the user can watch and steer, with checkpoints the user may bypass. Each cycle is built, scored and rendered by the workbench, never by the agent. ComfyUI stays beside it.

**Architecture:**
- A built-in plugin `plugins/forma-workflow/` holds four modules:
  - `engines.mjs` finds the engines;
  - `cycle.mjs` runs one cycle: Forma strict build, `forma-ref compare`, Jolteon lit renders, then the record;
  - `build.mjs` holds the job and its brief, the checkpoint rules and the resume;
  - `server.mjs` holds the service and the routes.
- Its page part adds the **Build** document tab.
- `bin/forma-cycle.mjs` is the agent's thin client. It sends request files that the editor answers through the `cycle` service, which runs in the one job slot.
- Agents are launched through `api.agents` (plan 1).
- Two small changes go into `forma-directed`: `lit_review.py --views refs`, and the BoneDry fix as a patch.
- `FOR-AGENTS.md` sets up the engines.

**Tech Stack:** Node 20+, `node:test`, no npm dependencies. Python 3 with numpy and Pillow for the workflow scripts. The Forma, forma-ref, Jolteon, BoneDry and hullyeah release binaries.

**Spec:** `docs/superpowers/specs/2026-12-06-forma-workflow-design.md` (sections 2, 4, 5, 8, "Agent runs and the job slot", "What the agent may run", "Setting up the engines", and "Decided after review").

## Global Constraints

- Everything in plan 1's Global Constraints.
- No triangle, texture or size limit anywhere in this workflow. `match.limits` does not apply to `forma-build` jobs. Lit renders use the workflow's quality: `lit_review.py` defaults, 128 spp on GPU and 384 on CPU.
- Model frame: Z up, metres, front −Y, left +X, standing on z = 0. One part per moving thing, named `COMPONENT__MATERIAL`. Reference pose = rest pose.
- Cycles: the default is 15, between 1 and 60. Checkpoints are on by default and can be switched while running. A failed build counts as a cycle.
- Checkpoints: the first cycle of a stage after `blockout`, the first cycle of a stage after `detail`, and the end (out of cycles, or `finish`).
- Stages, in order: `blockout`, `parts`, `detail`, `materials`.
- A model's folder: `models/<slug>/` with `<slug>.forma`, `<slug>.glb`, `<slug>.refs/` and `<slug>.cycles/<n>/`. When another method's result already holds `models/<slug>/`, the build goes to `models/<slug>-forma/`, and ComfyUI's goes to `models/<slug>-comfy/`. Nothing is renamed or replaced.
- `forma-directed` is public: no private paths or asset names in anything committed there, and `python scripts/check_local_paths.py` must pass. Commit there with the same identity rule and push nothing without asking.
- Never edit the engines (`forma`, `hullyeah`, `bonedry`, `jolteon`).

## Review Focus

- **A Forma script that fails strict.** The cycle is recorded as failed with Forma's message. The model's last good `.glb` stays in place, and the cycle view shows the failure in red, not a stale render as if it were new.
- **The GPU build of Jolteon missing.** The CPU build is used, the cycle view says how long the renders take, and the hero view renders first.
- **`forma-ref compare` finding no reference views** (only a concept): it is scored on no views, says so, and the cycle still renders and records.
- **The user switching checkpoints off while the agent is stopped at one.** The build resumes at once, as if **Approve and go on** had been pressed.
- **A reference folder or model name with spaces** in every command a cycle runs.

---

## File structure

| File | Responsibility |
|---|---|
| `forma-directed/workflow/lit_review.py` (modify) | `--views refs`: front, back, left, right, top, bottom framed like the references (long lens), plus hero |
| `forma-directed/workflow/test_lit_review.py` (create) | the views' camera directions (no Jolteon needed) |
| `forma-directed/workflow/patches/bonedry-quadruped-gait.patch` (create) | BoneDry fix, from `bonedry` commit 41ce913 |
| `forma-directed/workflow/README.md` (modify) | the new option and the patch |
| `plugins/forma-workflow/plugin.json` (create) | settings, service `forma` (status, cycle, measure), editor `forma-build`, commands |
| `plugins/forma-workflow/engines.mjs` (create) | find the engines and Python, and what is missing |
| `plugins/forma-workflow/cycle.mjs` (create) | one cycle's steps, its record, and the decision |
| `plugins/forma-workflow/build.mjs` (create) | the job, the brief, the resume brief, the target folder |
| `plugins/forma-workflow/server.mjs` (create) | service actions, routes, launching and resuming the agent |
| `plugins/forma-workflow/web/index.js`, `web/build.js`, `web/style.css` (create) | the Build tab |
| `bin/forma-cycle.mjs` (create) | the agent's command: `round`, `finish`, `status` |
| `skills/forma-build/SKILL.md` (create) | the brief's fixed part |
| `plugins/model-maker/web/steps.js`, `plugins/model-maker/server.mjs` (modify) | step ③: Build in Forma card first, ComfyUI second |
| `plugins/comfy-model/server.mjs` (modify) | `-comfy` folder when Forma holds `models/<slug>/` |
| `src/viewer.html`, `src/server.mjs` (modify) | pins on a model with a live build go to that build |
| `FOR-AGENTS.md` (create) | the setup an agent follows |
| `test/forma-*.test.mjs` (create) | engines, cycle, build, routes, CLI |

---

### Task 1: `lit_review.py --views refs` and the BoneDry patch (in forma-directed)

**Files:**
- Modify `forma-directed/workflow/lit_review.py:29-38,91-114,123,139-151` and `forma-directed/workflow/README.md`.
- Create `forma-directed/workflow/test_lit_review.py` and `forma-directed/workflow/patches/bonedry-quadruped-gait.patch`.

**Interfaces:**
- Produces:
  - `REF_VIEWS = { 'front': (0, 0), 'back': (180, 0), 'left': (90, 0), 'right': (-90, 0), 'top': (0, 90), 'bottom': (0, -90) }`: azimuth and elevation, with the same meaning as `VIEWS`.
  - `--views refs` expands to the six `REF_VIEWS` plus `hero`.
  - `--lens long`: a field of view of 4° for the six ref views, with the camera fitted from the bounding box the same way as for others, so the views read as orthographic. Jolteon has no orthographic camera. `refs` implies `--lens long` for those six.
  - Output names: `<out>/<view>.png` and `sheet.png`, unchanged.
  - Top: the front of the model is toward the top of the picture. Bottom: the front is also toward the top. Use `up=(0,1,0)` for top and `(0,-1,0)` for bottom, matching `forma-ref`'s plan views.
  - Left view: the model's left side (+X) faces the camera, and its front points to the picture's left. This matches the Workbench and forma-ref convention.
  - The camera stays above the floor. For `bottom`, the cyclorama floor is left out, and the clamp is skipped only for that view.

- [ ] **Step 1: Write the failing test** `test_lit_review.py` (unittest): `camera_for` with each `REF_VIEWS` entry on a unit box gives a camera direction along −Y (front), +Y (back), +X (left), −X (right), +Z (top) and −Z (bottom); `expand_views('refs')` returns the seven names in the order front, back, left, right, top, bottom, hero.
- [ ] **Step 2: Run it to see it fail.** Run: `python forma-directed/workflow/test_lit_review.py`. Expected: FAIL (`expand_views` not defined).
- [ ] **Step 3: Implement `REF_VIEWS`, `expand_views(spec) -> list[str]`, the long lens, the up vectors and the bottom view's floor.**
- [ ] **Step 4: Run it to see it pass**, then run it for real. Run `python forma-directed/workflow/lit_review.py <a model from run_examples> <out> --views refs --gpu --jolteon jolteon/target-gpu/release/jolteon.exe`. Expected: seven PNGs and `strict` passing on each. Look at `sheet.png` with the Read tool: the six views must read as straight-on drawings.
- [ ] **Step 5: Make the patch.** Run `git -C bonedry format-patch -1 41ce913 --stdout > forma-directed/workflow/patches/bonedry-quadruped-gait.patch`, then check it applies to upstream main with `git -C bonedry apply --check` on a clean checkout of `main`.
- [ ] **Step 6: Document both** in `workflow/README.md`, run `python scripts/check_local_paths.py`, and commit in `forma-directed`. Message: `lit_review renders the six reference views straight on, and the BoneDry gait fix ships as a patch`.

### Task 2: Finding the engines

**Files:** Create `plugins/forma-workflow/plugin.json`, `plugins/forma-workflow/engines.mjs` and `test/forma-engines.test.mjs`.

**Interfaces:**
- `plugin.json`:
  - `id`: `nfgames.forma-workflow`; `engines.nfgames`: `^1.2.0`.
  - `touches.files`: `["models/**", ".review/**", ".nfgames/drafts/**"]`. `touches.commands`: `["forma", "forma-ref", "jolteon", "python", "python3", "py"]`.
  - `contributes.settings`:
    - `workflowDir` (string, default `""`, title `The model-workflow folder (empty: found beside the workbench)`);
    - `python` (string, default `""`);
    - `cycles` (number, default 15);
    - `checkpoints` (boolean, default true).
  - `contributes.services`: one service `forma`, titled `Forma workflow`, with the actions `status`, `cycle`, `measure` and `setup` (all cost 0).
  - `contributes.editors`: `[{ id: 'build', title: 'Build' }]`.
  - `activation`: `["onService:forma", "onRoute", "onEditor:build"]`.
- `findEngines({ workflowDir, editorRoot, python, platform = process.platform, env = process.env }) → { dir, forma, formaRef, formaMcp, jolteon, jolteonGpu: boolean, bonedry, hullyeah, python, scripts: { litReview, components, yaw, motion }, missing: [{ id, text, help }] }`.
  - The folder is `workflowDir`, else the parent of `editorRoot` when it holds `forma-directed/`.
  - Binaries are `<dir>/forma-directed/target/release/forma(.exe)`, `forma-ref`, `forma-mcp`, `<dir>/hullyeah/target/release/hullyeah(-mcp)` and `<dir>/bonedry/target/release/bonedry`.
  - Jolteon is `<dir>/jolteon/target-gpu/release/jolteon` when present (`jolteonGpu: true`), else `target/release/jolteon`.
  - Python: the `python` setting, else `python`, `python3` or `py` found by `onPath`. It is checked with `-c "import numpy, PIL"` (10 s limit).
  - Each missing entry's `help` reads `Not found at <path>. Set up the engines: use "Set up with my agent" (FOR-AGENTS.md), or build it with cargo as FOR-AGENTS.md says.`
  - `mcpServers(engines) → { forma: { command, args: [] }, jolteon, bonedry: { command, args: ['mcp'] }, hullyeah }` for the agent launcher.

- [ ] **Step 1: Write the failing tests:**
  - `finds every engine in a model-workflow layout`: a temporary folder with empty stand-in files at the paths above, and a stand-in `python` that exits 0.
  - `prefers the GPU build of Jolteon`.
  - `lists what is missing with the setup help`.
  - `python without numpy is missing with "pip install numpy pillow"`.
  - `a workflowDir with a space in its path works`.
- [ ] **Step 2: Run them to see them fail.** Run: `node --test test/forma-engines.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement `findEngines` and `mcpServers`.**
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit.** Message: `Forma workflow plugin: it finds the engines beside the workbench and says how to set up any that are missing`.

### Task 3: One cycle

**Files:** Create `plugins/forma-workflow/cycle.mjs` and `test/forma-cycle.test.mjs`.

**Interfaces:**
- `runCycle({ engines, root, model: { dir, slug }, n, stage, note, log }) → Promise<record>`, where `dir` is relative to the project. The steps, in order, each logged:
  1. **Build.** `forma eval --scene --strict --out <dir>/<slug>.glb.tmp <dir>/<slug>.forma`. On success, rename over `<slug>.glb`. On failure, record `{ built: false, error: <last 40 lines> }`, keep the old `.glb`, and skip steps 2 and 3.
  2. **Score.** `forma-ref compare <dir>/<slug>.refs <dir>/<slug>.forma --json --out <dir>/<slug>.cycles/<n>/compare`. Its JSON gives `scores: { [view]: iou }` and `mean`. Its missing and extra places go into `places`, at most 12, largest first. With no scoreable views: `scores: {}`, `mean: null`, `note: 'no front/back/left/right/top/bottom references to score'`.
  3. **Render.** `<python> <litReview> <dir>/<slug>.glb <dir>/<slug>.cycles/<n>/lit --views refs --jolteon <jolteon> [--gpu]`.
  4. **Record.** Copy the script to `<slug>.cycles/<n>/<slug>.forma`, and write `<slug>.cycles/<n>/cycle.json`.
- `record = { n, stage, note, built, error, scores, mean, places, renders: [paths], sheet, script, seconds, at }`. Paths are relative to the project.
- `decide({ cycles, max, checkpoints, final = false }) → { next: 'continue' | 'checkpoint' | 'out-of-cycles', why }`:
  - `out-of-cycles` when `cycles.length >= max`.
  - Otherwise `checkpoint` when `checkpoints` is on, and either `final` is set or the last cycle's stage differs from the one before it, where that earlier stage is `blockout` or `detail`.
  - Otherwise `continue`.
  - `why` is one plain sentence.
- `STAGES = ['blockout', 'parts', 'detail', 'materials']`.

- [ ] **Step 1: Write the failing tests**, with `fakeCommand` stand-ins for `forma`, `forma-ref` and `python`. Each writes the files the real one would.
  - `a cycle builds, scores, renders and records`: check `cycle.json`, the copied script, and the `.glb` replaced.
  - `a strict failure keeps the last good model and records the error`.
  - `no scoreable references: scores {} and the note, renders still made`.
  - `decide: checkpoint after blockout and after detail, not after parts; out of cycles at max; nothing stops with checkpoints off but the count`.
  - `paths with spaces`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement `runCycle`, `decide` and `STAGES`.** Each command is a `{ label, command: [...] }` step for `api.jobs.run`, which Task 5 uses so cycles share the one job slot. Export `cycleSteps(...)` for that, and keep `runCycle` for tests: it runs the same steps directly.
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit.** Message: `Forma workflow: a cycle builds the script strict, scores it against the references and renders the reference views lit, and keeps all of it`.

### Task 4: The build job and its brief

**Files:** Create `plugins/forma-workflow/build.mjs`, `skills/forma-build/SKILL.md` and `test/forma-build.test.mjs`.

**Interfaces:**
- `targetFolder(root, slug) → { dir, slug }`. It returns `models/<slug>` when that folder is absent, or holds no `.glb` other than `<slug>.glb` with a `<slug>.forma` beside it. Otherwise it returns `models/<slug>-forma` (and slug `<slug>-forma`).
- `createBuild(project, { draft, form, now }) → { id, dir, model }`:
  - It writes `<reviews>/<id>/job.json` as `{ id, kind: 'forma-build', createdAt, model: { dir, slug }, form, cycles: { max }, checkpoints, references: [paths], measure, brief }` and `status.json` as `{ state: 'working', cycles: [], stage: 'blockout', updatedAt }`.
  - It copies the draft's `concept.png` (when there is one) and `views/*.png` into `<model.dir>/<slug>.refs/`.
  - It creates `<slug>.forma` with a header comment only, unless the draft has `startScript`; then it copies that.
  - `form` holds `{ kind: 'vehicle' | 'character' | 'creature' | 'object', length (> 0, metres), moves (text, at most 4000 characters), notes (at most 20000), cycles (1-60, default 15), checkpoints (boolean), agent (id | null) }`. Bad values are refused with 400 and plain messages.
- `measure(engines, refsDir) → { agreement, contradictions: [text] }` from `forma-ref measure <refs> --json`. When it fails, the result is `{ error }`, which never blocks.
- `briefText(job, { cli, root, editorRoot }) → string`. The filled part, in this order:
  1. what it is (kind, name, description) and its longest side;
  2. what moves or opens (each line);
  3. the user's notes;
  4. the reference files, and which to believe for what. Side and top views set the outline. The concept, when there is one, sets how surfaces meet and the colours. Without one, the views set colour;
  5. the contradictions;
  6. the cycle budget, and whether checkpoints are on;
  7. the commands: `<cli> round <id> --stage <stage> --note "<what you changed and what is still off, with numbers>"` after each change to the script, and `<cli> finish <id> --summary "<…>"`;
  8. `Never judge the model yourself: every score and render comes from that command. When it says checkpoint or out of cycles, write nothing more and exit.`

  Then the whole text of `skills/forma-build/SKILL.md`.
- `resumeText(job, status, { approved, notes, pins }) → string`. It holds the cycle history (n, stage, mean, note per cycle), the user's decision ("Approved: go on to the next stage" or "Sent back: more <stage>"), their notes, and the unread pins, each with its note, point, mesh and screenshot path.
- `skills/forma-build/SKILL.md` is written from `forma-directed/workflow/README.md`, `forma-directed/skills/forma-reference-images/SKILL.md` and the memory of what took an earlier ship 15+ cycles. It covers:
  - conventions;
  - the stages and their checks (blockout station by station: height at each y, width at each z from `forma-ref outline`/`grid`);
  - parts: one per moving thing, `COMPONENT__MATERIAL` names, insides of what opens;
  - detail: feature by feature from close crops of the references, using `forma-ref grid`/`regions`;
  - materials: sampled from the concept, with line weight no heavier than the reference;
  - crew and interior scale read off the reference;
  - never stopping on the score alone;
  - the kernel limits and the staging recipe for a strict failure;
  - what to write in a note;
  - working only inside the model's folder and the job folder.

  No private asset names.

- [ ] **Step 1: Write the failing tests:**
  - `createBuild writes job.json, status.json, the refs and an empty script`.
  - `targetFolder uses <slug>-forma when a ComfyUI model holds models/<slug>`.
  - `form values out of range are refused with plain words`.
  - `briefText contains the length, every "moves" line, the cycle command with the job id, and the skill`.
  - `briefText says the views set colour when there is no concept`.
  - `resumeText lists the cycles and the unread pins`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement `build.mjs` and write `SKILL.md`.**
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit.** Message: `Forma workflow: a build job carries a brief made from the form, the references and the build skill`.

### Task 5: Service, routes, launch and resume

**Files:** Create `plugins/forma-workflow/server.mjs` and `test/forma-server.test.mjs`. Modify `plugins/model-maker/server.mjs` (export the draft read for the plugin, through a route).

**Interfaces:**
- Consumes: `findEngines`, `mcpServers`, `cycleSteps`, `decide`, `createBuild`, `briefText`, `resumeText`, `api.agents` (plan 1), `api.jobs.run`.
- Service actions (`nfgames.forma-workflow/forma`):
  - `status → { ready, checks: [{ id, ok, text, help }], gpu }`;
  - `measure { slug } → measure(...)`;
  - `cycle { job, stage, note } → { record, decision, pins: [unread], left }`. It runs `cycleSteps` through `api.jobs.run` (waiting with `busy` retries every 3 s, up to 30 minutes), appends `record` to `status.json.cycles`, and sets `status.stage`. When the decision is `checkpoint` or `out-of-cycles`, it sets `state: 'needs-input'` with `question`: `Checkpoint after <stage>: approve to go on, or send back with notes.` (or `Out of cycles: approve to finish, or add cycles.`). It marks the pins read;
  - `finish { job, summary }`. With checkpoints on, it acts like the final checkpoint (`needs-input`). With them off, it sets `done`.
  - `setup → launches the default agent with FOR-AGENTS.md as the brief, in a job folder of kind 'setup'` (Task 8 writes the file).
- Routes (under `/api/p/nfgames.forma-workflow/`):

| Route | Body | Does |
|---|---|---|
| `POST /build` | `{ slug, form }` | reads the draft (`views` approved, or `source: 'own'` with views: plan 3), runs `measure`, `createBuild`, then launches with `api.agents.launch({ agent: form.agent, jobDir, workdir: <model dir>, addDirs: [jobDir, refsDir], mcpServers: mcpServers(engines), grants: ['nfgames.forma-workflow/forma'], brief: briefText(...), label: 'Build: <name>' })`; answers `{ id, runId }` |
| `GET /builds` | | `[{ id, name, slug, state, cycles: n, max, stage, mean }]` |
| `GET /build` | `?id=` | `job.json` and `status.json`, plus `running: boolean` |
| `POST /build/approve` | `{ id, notes?, addCycles? }` | `final` approved with no cycles left → `done`. Otherwise `working`, then launch with `resumeText(..., { approved: true })` |
| `POST /build/send-back` | `{ id, notes }` | `working`, then launch with `resumeText(..., { approved: false })` |
| `POST /build/settings` | `{ id, checkpoints?, max? }` | updates `job.json`. Switching checkpoints off while `needs-input` acts as approve |
| `POST /build/stop` | `{ id }` | `api.agents.stop`; the state becomes `failed` with `Stopped by you.` |
| `GET /build/file` | `?id=&path=` | a PNG or `.forma` under the build's `<slug>.cycles/` or its `.refs/` (`api.routes.file`), else 404 |

  The launched agent's exit is handled through `api.agents.onExit`. A run that exits while `working` with no checkpoint fails, as in plan 1.

- [ ] **Step 1: Write the failing tests** (over HTTP, with stand-ins for the engines and the agent). The stand-in agent runs `node bin/forma-cycle.mjs round` twice and exits.
  - `POST /build launches the agent and two cycles are recorded`.
  - `a cycle after blockout with a new stage sets needs-input and approve resumes the agent with the history`.
  - `turning checkpoints off while waiting resumes the build`.
  - `out of cycles asks; approve finishes the job done`.
  - `stop ends the agent and fails the job`.
  - `GET /build/file refuses a path outside the build`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement `server.mjs`.**
- [ ] **Step 4: Run them to see them pass**, and run `npm test`.
- [ ] **Step 5: Commit.** Message: `Build in Forma: a build starts the agent, each cycle runs in the workbench, and checkpoints wait for the user's approval`.

### Task 6: `bin/forma-cycle.mjs`

**Files:** Create `bin/forma-cycle.mjs` and `test/forma-cli.test.mjs`.

**Interfaces:**
- `node bin/forma-cycle.mjs round <job> --stage <stage> --note <text> [--project <dir>]`. The project defaults to the folder holding `.review` above the current folder.
  1. It reads the token from `<reviews>/.session.json`.
  2. It writes `<reviews>/<job>/requests/cycle-<n>-<time>.json` as `{ token, service: 'nfgames.forma-workflow/forma', action: 'cycle', input: { job, stage, note } }`.
  3. It polls `…answer.json` every 2 s until `ok` or `error`. While it is `waiting`, it prints the waiting text once.
  4. It prints the cycle's number of the maximum, the stage, built or the error, the mean and each view's score, the places that are off, the unread pins (number, note, mesh, screenshot path), and on the last line `NEXT: continue`, `NEXT: checkpoint, write nothing more and exit` or `NEXT: out of cycles, write nothing more and exit`.
  5. Exit codes: 0 on any answer, 2 on a refused request, 3 when the editor does not answer within 45 minutes.
- `finish <job> --summary <text>` (action `finish`) and `status <job>` (reads `status.json`, prints the cycles).
- A stage that is not in `STAGES` is refused before anything is written.

- [ ] **Step 1: Write the failing tests:**
  - `round writes a request with the session token and prints the answer's NEXT line`: a stand-in answers the request file.
  - `an unknown stage is refused with exit 2`.
  - `finish sends the summary`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit.** Message: `forma-cycle: the agent's one command for a cycle, answered by the workbench`.

### Task 7: The Build tab, step ③'s cards, and pins on a live build

**Files:** Create `plugins/forma-workflow/web/index.js`, `web/build.js` and `web/style.css`. Modify `plugins/model-maker/web/steps.js:270-330`, `plugins/comfy-model/server.mjs`, `src/viewer.html`, `src/server.mjs` and `scripts/browser-check.mjs`.

**Interfaces:**
- **Step ③** has two cards.
  - **Build in Forma** comes first. Its form has: What it is (select), Longest side (m), What moves or opens (textarea, one per line), Notes, Cycles (number, 15), Stop at checkpoints (switch, on), Agent (ready agents, default first). It also shows **What this step needs** (the `status` checks, with **Set up with my agent** and **Copy setup instructions** when something is missing) and **Check the references** (the `measure` result in plain words). The **Build** button is turned off with a reason until the checks pass.
  - **Generate with ComfyUI** comes second and is unchanged. Its folder rule: when `models/<slug>/` holds a Forma build (`<slug>.forma` there), it saves to `models/<slug>-comfy/<slug>-comfy.glb` with its own `.refs`.
- **Build tab** (`editor: nfgames.forma-workflow/build`, `uri: <job id>`, title `Build: <name>`):
  - Top: state, stage, `cycle n of max`, mean, the checkpoint switch, `max` (raise only), **Stop**. During `needs-input`: the question, a notes box, **Approve and go on** and **Send back**.
  - Left: the cycle list, newest first: stage, mean, a small hero render, the note's first line. A failed build shows in red with the first line of its error.
  - Right, for the selected cycle:
    - references beside the lit renders, view by view, at full size on click;
    - the compare sheet;
    - each view's score;
    - the script's change from the cycle before (a line diff with + and − lines, computed in the page);
    - **Open in viewer**, which opens the viewer on `<dir>/<slug>.glb` (the current model) or, for an older cycle, says it shows the current model.
  - The agent's output lives in plan 1's Agent tab; a link opens it.
  - Live: refreshed on `nfgames.forma-workflow/changed` events, emitted by `server.mjs` on every status change.
- **Pins on a model with a live build.** The viewer asks `GET /api/p/nfgames.forma-workflow/builds` and, for a model whose folder is a build in `working` or `needs-input`, shows the banner `Building: pins go to the build`. **Send** then posts to `POST /api/p/nfgames.forma-workflow/build/pins { id, pins, note }`, which writes `pins.json` (appending) and the screenshots, using plan 1's pin checks (`imageFromDataUrl` and the limits from `src/reviews.mjs`), and marks them unread. Body limit: 24 MB, as for reviews. The route uses the plugin's route limit: raise the plugin route body limit to `LIMITS.body` for this route through a `api.routes.post(path, fn, { limit })` option (new in plugin API 1.2.0).
- **`scripts/browser-check.mjs`.** It opens New model on a draft with approved views (fixture), checks that both cards render with Build in Forma first, and opens a Build tab on a fixture job with two cycles and no console errors.

- [ ] **Step 1: Write the failing tests:**
  - in `test/forma-server.test.mjs`: `pins posted to a live build are kept unread and printed by the next cycle`;
  - in `test/comfy-model.test.mjs`: `ComfyUI saves to models/<slug>-comfy when a Forma build holds models/<slug>`;
  - the browser-check additions.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement the cards, the Build tab, the pins route and banner, and the ComfyUI folder rule.** Use the workbench UI kit (`/shell/ui.js`, `nf-*` elements, theme variables).
- [ ] **Step 4: Run `npm test` and `npm run check:browser`.** Expected: PASS with no console errors.
- [ ] **Step 5: Commit.** Message: `New model offers Build in Forma first; a build's cycles are shown beside the references and pins on it go to the build`.

### Task 8: `FOR-AGENTS.md`, docs, and one real build

**Files:** Create `FOR-AGENTS.md`. Modify `README.md` ("New model", "Generating the model", a new "Build in Forma" section, "Plugins", "Security model"), `CLAUDE.md`, `todo.md`, `docs/plugins.md` (API 1.2.0: `api.agents`, the route `limit` option) and `../CLAUDE.md` and `../README.md` (the `model-workflow` folder's; these are not in any repo).

- [ ] **Step 1: Write `FOR-AGENTS.md`**, the setup an agent follows end to end on Windows, macOS and Linux.
  1. Check git, cargo (`rustup` if missing: say how, do not install without asking the user), Python 3 with `pip install numpy pillow`, and a Vulkan or Metal GPU.
  2. Next to the workbench folder, clone `https://github.com/directed-games/forma-directed`, `https://github.com/wrong-nebula/hullyeah`, `https://github.com/wrong-nebula/bonedry` and `https://github.com/wrong-nebula/jolteon`. Before writing this step, check each URL with `git ls-remote`; use the `origin` URL each local clone already has.
  3. Run `git -C bonedry apply ../forma-directed/workflow/patches/bonedry-quadruped-gait.patch`.
  4. Build: `cargo build --release` in each, plus `-p forma-build` in forma-directed. For Jolteon's GPU build: `cargo build --release --features gpu --bin jolteon --target-dir target-gpu`.
  5. Run `python forma-directed/workflow/examples/run_examples.py <tmp>` and expect 7 PASS.
  6. Report what was done and what failed. On a failure, stop and say what the user should do; never guess around it.
- [ ] **Step 2: Update the docs.** README: the Build in Forma flow, cycles, checkpoints, the folder rule, the setup button, and in the security model that a launched build may use the `forma` service without asking. `docs/plugins.md`: API 1.2.0. `todo.md`: what is left for phase 2.
- [ ] **Step 3: One real build, by hand.**
  1. In a test project, make a draft from the `run_examples` vehicle hatch references, or from a small set rendered from a Forma example. Do not use the private ship references in anything committed.
  2. Press Build with Claude Code, 4 cycles, checkpoints on.
  3. Expected: blockout cycles appear in the Build tab with lit renders, the run stops at the checkpoint, and **Approve and go on** resumes it.
  4. Look at the result close up in the viewer.
- [ ] **Step 4: Commit.** Message: `FOR-AGENTS.md sets up the engines, and the docs describe Build in Forma`.
