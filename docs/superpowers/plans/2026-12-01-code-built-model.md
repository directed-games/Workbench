Removed on 2026-12-07: the code-built method was too slow and costly to keep.

# A model built in code by your agent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Step ③ of New model offers a second way to make the model: a build job that the connected agent carries
out with img2threejs, ending in the same `models/<name>/<name>.glb` the ComfyUI path makes.

**Architecture:** A new built-in plugin, `nfgames.code-model`, checks what the path needs and writes a **build job**
into the review inbox through one new plugin capability, `api.agent`. The agent follows the job's instructions and
ends with `bin/build.mjs finish`, where the editor checks the GLB, saves it with its references and source, and
scores it. Step ③'s page chooses between the two paths and follows the job through `/api/reviews`.

**Tech Stack:** Node ≥ 20 with no dependencies (`node --test`); pages are plain script; Blender only for the score.

**Spec:** `docs/superpowers/specs/2026-12-01-code-built-model-design.md`

## Global Constraints

- No npm dependency. Nothing is started through a shell. The editor starts and works without Python, img2threejs,
  Blender, ComfyUI or Codex.
- Nothing of img2threejs is copied into the editor, and the editor never runs its installer.
- A build job is written only by the service action `build`. The page calls it from a button; an agent that asks
  for it goes through the same confirmation as any service call.
- The score shown anywhere comes from the editor's scorer (`createMatcher(project).start(path).done`).
- The ComfyUI path (`plugins/comfy-model/`, its tests) is not changed.
- The plugin does not import from `src/`. Core does not import from `plugins/`.
- A model's place is `models/<slug>/<slug>.glb`, its references `models/<slug>/<slug>.refs/`, its source
  `models/<slug>/<slug>.src/`. `<slug>` matches `/^[a-z0-9][a-z0-9-]{0,45}$/`.
- Limits: longest side within `match.limits.size` (0.02) of the job's length; origin within `match.limits.pivot`
  (0.02) of the middle of the box on each axis. A limit set to `null` in the config falls back to these defaults
  here: a build is never unchecked.
- Python: 3.10 or later. Token estimate shown as written: "about 80k to 180k tokens for an object (img2threejs's
  own estimate)".
- Commit messages are one plain sentence saying what is now true. No Claude attribution anywhere.
- Code is dense, with comments that say what is true. Follow the file you are in.

## Review Focus

1. A session calls `finish` twice, or after the job is already done: the second call must refuse and leave the
   saved model, references and status as they are. (Task 2)
2. The user approves different views while the job runs: `finish` must refuse, and the earlier model, if any, must
   be untouched. (Task 2)
3. `job.json` in the inbox is edited to point `build.draft` at `../..` or at another model: `finish` derives every
   path from a slug it checks itself and writes nowhere else. (Task 2)
4. Two build jobs for one draft: `build` refuses the second while the first is queued, working or waiting for the
   user, and allows it after done, failed or withdrawn. (Task 3)
5. A project whose config keeps models somewhere other than `models/`, or has `models: false`: `build` refuses
   with the same words the ComfyUI path uses, before any job is written. (Task 3)

---

### Task 1: A plugin can send a job to the agent's inbox

**Files:**
- Create: `src/inbox.mjs`, `test/inbox.test.mjs`
- Modify: `src/plugins/manifest.mjs` (`touches.agent`, `API_VERSION` to `1.2.0`), `src/plugins/manager.mjs` (`api.agent`),
  `src/server.mjs` (`agentStatus` moves to `src/inbox.mjs`; the manager gets `agent`), `src/reviews.mjs` (`listReviews`)
- Test: `test/inbox.test.mjs`, `test/plugins-basics.test.mjs`, `test/plugins-manager.test.mjs`, `test/reviews.test.mjs`,
  `test/review-watch.test.mjs`

**Interfaces:**
- Produces, in `src/inbox.mjs`:
  - `agentStatus(reviewsDir) -> { connected: boolean, agent?: string }` (moved from `src/server.mjs`, unchanged).
  - `sendJob(project, { kind, by, title, name, workflow: { id, label, instructions }, data, files }, { now }) -> { id }`.
    `instructions` is `({ id, folder, cli }) => string`: `folder` is the job folder from the project root, `cli` is
    `node <editorRoot>/bin/build.mjs`. `files` is `{ <name>: Buffer }`, at most 20, each at most `LIMITS.image`,
    names relative with no `..`, ending `.png`, `.jpg`, `.webp`, `.json` or `.md`.
  - `jobsOf(project, by) -> [{ id, kind, state, title, data, step, question, summary }]`, newest first, only jobs whose `by` matches.
  - `withdrawJob(project, id, by) -> {}`: removes the folder; throws (code 409) when a `status.json` is there, (404) when it is not that plugin's job.
  - `stopJob(project, id, by, why) -> status`: for a job that is `working` or `needs-input`, writes `{ state: 'failed', stopped: true, summary: why, updatedAt, changedFiles }`; (409) for any other state, (404) when it is not that plugin's job.
- `job.json` of a sent job: `{ id, createdAt, kind, by, title, note: '', workflow, references: [], pins: [], match: null, [kind]: data }`.
  The id is `jobId(project.reviewsDir, name, now)`. Written to `<id>.tmp`, then renamed, as `createReview` does.
- `api.agent` in a plugin: `{ status(), send(job), jobs(), withdraw(id), stop(id, why) }`, with `by` set to the plugin's id by the host.
- `listReviews` entries gain `kind` (`'review'` when the job has none), `title`, `step`, and `build` (the status's `build`, or null).

- [ ] **Step 1: Write the failing tests** in `test/inbox.test.mjs`:
  - `sendJob writes a job the watcher announces`: after `sendJob`, `newJobs(project.reviewsDir, new Set())` lists its id; `job.json` has `kind: 'build'`, `by`, `build` equal to `data`, and `workflow.instructions` contains the id and `bin/build.mjs`; the named files are in the folder.
  - `sendJob refuses a file named ../x.png, a .glb, a 21st file and one over LIMITS.image` (each: throws, and no folder and no `.tmp` folder is left).
  - `jobsOf lists only that plugin's jobs, with queued until a status is written`.
  - `withdrawJob removes a queued job, refuses one with a status (409) and another plugin's (404)`.
  - `stopJob marks a working job failed with stopped: true and the reason, and refuses a queued or a done one (409)`.
  In `test/plugins-basics.test.mjs`: `touches.agent` must be a boolean (`assert.match(bad({ touches: { agent: 'yes' } }), /touches\.agent/)`).
  In `test/plugins-manager.test.mjs`: a plugin without `touches.agent` calling `api.agent.send` throws `/did not declare agent in touches/`; one with it gets `{ id }`.
  In `test/reviews.test.mjs`: with one review job and one build job in the inbox, `listReviews` returns both; the build entry has `kind: 'build'`, `model: null`, `pins: 0`, its `title`; the review entry is as before with `kind: 'review'`.
  In `test/review-watch.test.mjs`: the watcher prints `NEW JOB` for a build job.
- [ ] **Step 2: Run** `node --test test/inbox.test.mjs test/plugins-basics.test.mjs test/plugins-manager.test.mjs test/reviews.test.mjs test/review-watch.test.mjs`. Expected: the new tests fail (`src/inbox.mjs` not found; `api.agent` undefined).
- [ ] **Step 3: Implement.** `src/inbox.mjs` as above, reusing `jobId` and `LIMITS` from `src/reviews.mjs`. In the manager, `createPluginManager` takes `agent = null` (the three functions bound to the open project, passed by `src/server.mjs` the way `services` is) and `makeApi` exposes `api.agent`, throwing `${p.id} did not declare agent in touches` unless `p.manifest.touches?.agent === true`. `listReviews` tolerates a job with no `model`.
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `A plugin that declares it can send a job to the agent's inbox, and the Reviews list shows it`.

### Task 2: `bin/build.mjs`: the editor takes the finished model, checks it, saves it and scores it

**Files:**
- Create: `src/builds.mjs`, `bin/build.mjs`, `test/builds.test.mjs`
- Test: `test/builds.test.mjs` (uses `makeGlb`, `glbOf`, `boxScene`, `sampleCopy` from `test/helpers.mjs`)

**Interfaces:**
- Consumes: `openJob`, `writeStatus` from `src/matchloop.mjs`; `glbJson`, `sceneBounds` from `src/glb.mjs`; `normaliseMatch`, `DEFAULTS`, `createMatcher` from `src/match.mjs`.
- `job.build` (written by Task 3): `{ draft: <slug>, name, length, replace: boolean, views: { <view>: <sha256 hex> }, python, skill }`.
- Produces, in `src/builds.mjs`:
  - `checkGlb(file, { length, limits }) -> { longest, origin: [x, y, z], meshes }`; throws (code 400) with the numbers in the text. `origin` is where (0,0,0) sits in the box, 0 to 1 per axis, as the scorer's `shape.origin` is; it must be within `limits.pivot` of 0.5.
  - `startBuild(project, id) -> status` (`working`; takes a queued job, or one already `working` with no `step`, since both skills have a session write that by hand first; refuses a job that is not `kind: 'build'`, or is done or failed).
  - `buildStatus(project, id, { state, step, question }) -> status` (`working` or `needs-input`; `step` at most 200 characters, kept as `status.step`).
  - `finishBuild(project, id, { glb, sources = [], summary = '', matcher, onProgress }) -> Promise<status>`.
  - `failBuild(project, id, { summary }) -> status` (`failed`; nothing else is touched).
- `status.json` when done: `{ state: 'done', summary, updatedAt, changedFiles, step: '', build: { model, length, shape: { longest, origin, triangles?, pieces?, floating? }, score: { mean: <combined>, means: { silhouette, colour, combined }, views: { <view>: <combined> } } | null, scoreError: string | null, warnings: string[] } }`.
- CLI: `build.mjs start|status|finish|fail --project <dir> <job id>`, with `--step`, `--state`, `--question`, `--glb`, `--source` (repeatable), `--summary`. Prints the status as JSON; errors as `build: <text>` with exit 1 (2 for bad usage), as `bin/match.mjs` does.

`finishBuild`, in this order (each refusal throws with code 400 and changes nothing):
1. The job is `kind: 'build'` and its state is `working` or `needs-input`. A job with `stopped: true` is refused with `this job was stopped: <summary>. Stop working on it.`; `buildStatus` refuses it with the same words.
2. `slug = job.build.draft` matches the slug pattern. Every later path is built from `slug`, never read from the job.
3. For each view in `job.build.views`: `.nfgames/drafts/<slug>/views/<view>.png` exists and has that SHA-256. Else: `the views changed after this was sent`.
4. `models/<slug>/<slug>.glb` exists and `job.build.replace` is not true: `… is already there: send the job again to replace it`.
5. `checkGlb(glb, { length: job.build.length, limits })`.
6. Each source is a file under 2 MB whose name does not end `.glb` or `.fbx`; at most 20.
7. Save: the GLB to `<slug>.glb.tmp`, renamed; `<slug>.refs/` removed and written from the job folder's `concept.png` and `views/*.png`; `<slug>.src/` removed and written from the sources (base names).
8. Score with `matcher.start('models/<slug>/<slug>.glb', { onProgress }).done`. A throw becomes `scoreError`; the model stays. When the result's `orientation.turn` is not 0, `build.warnings` gets `the model's front is not toward +Z (the scorer turned it <turn>°)`.
9. Write the status.

- [ ] **Step 1: Write the failing tests** in `test/builds.test.mjs`, on a copy of the sample project with a draft folder holding four view files and a build job written by `sendJob`:
  - `checkGlb`: a 1 m box centred on the origin with `length: 1` passes; `length: 1.1` throws `/longest side is 1 m, the job says 1.1 m/`; a box moved 0.1 m along x throws `/origin/`; a file that is not a GLB throws; a GLB with no mesh throws `/no mesh/`; `limits: { size: null, pivot: null }` still refuses the 10% one.
  - `finishBuild saves the model, its references and its source`: `models/<slug>/<slug>.glb`, `<slug>.refs/concept.png`, `<slug>.refs/front.png` and `<slug>.src/spec.json` exist; status is `done` with `build.model` and `build.shape.longest`.
  - `finishBuild with a scorer that throws keeps the model and says why` (a stub `matcher` whose `start` throws `Blender was not found`): `build.score === null`, `build.scoreError` matches `/Blender/`.
  - `finishBuild with a scorer` (stub returning `{ result: { mean: { silhouette: 0.83, colour: 0.75, combined: 0.8 }, views: { front: { combined: 0.86 } }, shape: { triangles: 12, pieces: 1, floating: 0, longest: 1, origin: [0.5, 0.5, 0.5] } } }`): the status carries `score.mean === 0.8`, `score.views.front === 0.86`, `shape.triangles === 12`.
  - `finishBuild refuses`: a view file changed after sending; a model already there without `replace` (and that model's bytes are unchanged afterwards); a `.glb` named as a source; a job that is queued; a job that is already done (**Review Focus 1**: the saved files' mtimes and `status.json` are unchanged).
  - `with Blender` (skipped when it is not found): a cube and pictures of it, scored by `createMatcher(project)`: a score above 0.9 for each of the four views, `shape.triangles === 12`.
  - `a stopped job`: after `stopJob`, `buildStatus` and `finishBuild` throw `/this job was stopped/`, and nothing under `models/` is written.
  - `a model the scorer turned` (stub result with `orientation: { turn: 90 }`): the status is done and `build.warnings[0]` matches `/not toward \+Z/`.
  - `startBuild takes a job a session already marked working by hand, and refuses a done one`.
  - `a job whose build.draft is ../../x is refused and nothing is written outside models/` (**Review Focus 3**).
  - `the CLI`: `node bin/build.mjs start --project <dir> <id>` prints `"state": "working"`; `status --step "pass 3 of 8: form"` keeps the step; `finish` with no `--glb` exits 2.
- [ ] **Step 2: Run** `node --test test/builds.test.mjs`. Expected: fails, `src/builds.mjs` not found.
- [ ] **Step 3: Implement** `src/builds.mjs` and `bin/build.mjs`. Limits come from `normaliseMatch(project.options.match).limits`, each falling back to `DEFAULTS.limits` when null.
- [ ] **Step 4: Run** `node --test test/builds.test.mjs`, then `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `Build jobs: the editor checks, saves and scores the model a session built`.

### Task 3: The plugin: what the path needs, and the job it sends

**Files:**
- Create: `plugins/code-model/plugin.json`, `plugins/code-model/server.mjs`, `plugins/code-model/needs.mjs`,
  `plugins/code-model/instructions.md`, `test/code-model.test.mjs`

**Interfaces:**
- Consumes: `api.agent` (Task 1); `api.files`, `api.settings`, `api.project.options`.
- `plugin.json`: id `nfgames.code-model`, name `3D model built in code (img2threejs)`, `engines: { nfgames: '^1.2.0' }`,
  `touches: { files: ['.nfgames/drafts/**', 'models/**'], commands: ['python', 'python3', 'py'], agent: true }`,
  settings `skillDir` (string, default `''`, title "img2threejs folder (your checkout of img2threejs)") and `python`
  (string, default `''`, title "Python program (empty: found on the PATH)"), service `model` with actions `status`,
  `build` (`cost: { estimate: 0, note: "uses your agent: about 80k to 180k tokens for an object" }`), `withdraw` and `giveUp`,
  `activation: ['onService:model']`.
- Produces, in `needs.mjs` (pure, the test injects `env`, `platform`, `exists`, `run`):
  - `findPython(setting, { env, platform, exists }) -> string | null`: the setting when it exists; else the first on the PATH of `python3`, `python` (`python.exe`, `py.exe` on Windows).
  - `pythonVersion(program, { run }) -> [major, minor] | null`, from `<program> --version` started without a shell.
  - `readSkill(dir, { exists, read }) -> { ok, version, text }`: `SKILL.md` whose front matter has `name: img2threejs`, and a `forge` folder.
  - `checksOf({ skill, skillDir, python, version, agent }) -> { ready, checks: [{ id, ok, text, help }] }`, ids `skill`, `python`, `agent`.
- Service actions:
  - `status {}` → `{ ready, checks }`.
  - `build { draft, length, replace = false }` → `{ job }`.
  - `withdraw { job }` → `{}`.
  - `giveUp { job, why = 'given up' }` → `{}` (`api.agent.stop`).

`build` refuses, before anything is written, with these texts: `draft: no such draft`; `draft: approve the views first`;
`draft: a model needs the front, left, back and right views; missing <views>` (the ComfyUI path's rule and words);
`length: the longest side in metres, more than 0`; the ComfyUI path's `models: this project keeps its models in …`
sentence (**Review Focus 5**); `<model> is already there: say replace to make it again`;
`this draft already has a build job (<id>): wait for it, or withdraw it` (**Review Focus 4**);
`Not ready: <the failed checks' texts>`. Then it calls `api.agent.send` with `name: slug`,
`title: 'New model: <name>'`, `workflow: { id: 'code', label: 'Built in code', instructions }`, `data` as
`job.build` in Task 2, and files `concept.png` and `views/<view>.png` for every view of `draft.views.list` that has a file.

`instructions.md` holds the eight steps of the spec's "The instructions", with `{{name}}`, `{{length}}`, `{{skill}}`,
`{{python}}`, `{{job}}`, `{{folder}}`, `{{cli}}`, `{{project}}` and `{{views}}` filled in. It ends with: on any
failure you cannot get past, `{{cli}} fail --project {{project}} {{job}} --summary "<why>"`.

- [ ] **Step 1: Write the failing tests** in `test/code-model.test.mjs`:
  - `findPython`: the setting wins when it exists; `python3` before `python`; on `win32`, `python.exe` then `py.exe`; nothing found gives null.
  - `pythonVersion` reads `Python 3.12.1` as `[3, 12]`; `checksOf` with `[3, 9]` fails `python` with text `/Python 3\.9 is too old: 3\.10 or later/`.
  - `checksOf`: no `skillDir` (`help` names Settings); a folder without `SKILL.md`; a skill named something else; no agent watching (`help`: `In your agent's terminal, say "watch the review inbox".`): one failed check each, the others ok.
  - Through a server started on a sample copy with a ready draft, a fake skill folder and a fake `python3` (`fakeCommand`): `build` returns `{ job }`; the job folder has `concept.png` and four views; `job.json`'s `build.views` are the files' SHA-256; its instructions contain the fake Python's full path, the skill folder and `bin/build.mjs finish`.
  - `build` refuses each case in the list above; after each, the inbox holds no new folder.
  - `build` a second time for the same draft refuses while the first is queued, and succeeds after `withdraw`; it refuses while the first is working, and succeeds after `giveUp`.
- [ ] **Step 2: Run** `node --test test/code-model.test.mjs`. Expected: fails, the plugin does not exist.
- [ ] **Step 3: Implement** the plugin. `server.mjs` reads the draft as `plugins/comfy-model/server.mjs`'s `draftOf` does (same checks, its own copy).
- [ ] **Step 4: Run** `node --test test/code-model.test.mjs`, then `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `A build job for img2threejs is sent by a service that first checks the checkout, Python and the agent`.

### Task 4: One real build by hand (Jacek starts it)

This task spends the agent's tokens. Do not start it without Jacek saying so in the session.

**Files:**
- Create: `scripts/send-build.mjs` (calls a running editor's service route for `nfgames.code-model/model` `build`:
  `node scripts/send-build.mjs --url http://127.0.0.1:8793/ --draft <slug> --length <metres>`; prints the job id)
- Modify: `plugins/code-model/instructions.md`, `todo.md`

- [ ] **Step 1:** With Jacek: clone img2threejs, set **img2threejs folder** in Settings, open a project with a draft whose views are approved, start a watching session.
- [ ] **Step 2:** Run `scripts/send-build.mjs`. Expected: the watching session prints `NEW JOB` and takes it.
- [ ] **Step 3:** Let it run to `finish`. Record: minutes, tokens, whether the bare checkout worked without img2threejs's installer, how it rendered and exported, every place it stopped or guessed, and the editor's score.
- [ ] **Step 4:** Change `instructions.md` for what went wrong. Put the numbers in `todo.md` under a new heading "Built in code", with one line on whether an editor preview page is needed.
- [ ] **Step 5: Commit** `Built in code: the instructions after one real build, and what it reached`.

If the build cannot be finished at all, stop here and tell Jacek what blocked it: Tasks 5 and 6 are not worth building on a path that does not work.

### Task 5: Step ③ chooses the way, sends the job and follows it

**Files:**
- Modify: `plugins/model-maker/draft.mjs` (`setMaker`, `setBuild`), `plugins/model-maker/server.mjs` (`/draft/maker`, `/draft/build`),
  `plugins/model-maker/web/steps.js` (step 3), `plugins/model-maker/web/style.css`, `scripts/browser-check.mjs`
- Test: `test/model-maker-draft.test.mjs`, `test/model-maker-server.test.mjs`, `npm run check:browser`

**Interfaces:**
- Consumes: service `nfgames.code-model/model` (`status`, `build`, `withdraw`, `giveUp`); `GET /api/reviews` entries (`id`, `kind`, `state`, `step`, `question`, `summary`, `build`).
- Produces: `setMaker(draft, maker) -> draft` (`'comfy'` or `'code'`; anything else refuses; a draft without the field reads as `'comfy'`);
  `setBuild(draft, { job, length, at }) -> draft` (`null` clears it; refuses unless the draft is ready).
  Routes `POST /draft/maker { slug, maker }` and `POST /draft/build { slug, job, length }` (`job: null` clears).

The page, for **Built in code**:
- The radio pair **Made by** above "What this step needs"; choosing saves it with `/draft/maker` and asks that path's `status`.
- ComfyUI's Triangles, Quads, UltraShape and Clean up controls are not drawn. Longest side and the views check stay.
- Under the button, always: `Uses your agent: about 80k to 180k tokens for an object (img2threejs's own estimate).`
- **Send to your agent** is disabled, with the reason as its title, when a check fails, when `draft.build` names a job that is queued, working or needs-input, or when the length is not above 0. A draft with a model asks `Make the model again?` and sends `replace: true`.
- While `draft.build` is set, the page reads `/api/reviews` every 3 seconds and shows one of: `Waiting for your agent` with **Withdraw**; `Working: <step> (<minutes> min)` with **Give up**; the session's question, with **Give up**; the failure's summary; or, when done, the saved line and the score line of the spec's sketch. On done it calls `/draft/model { path, length }` and then `/draft/build { job: null }`, once. On withdraw or failure it clears `draft.build`.
- A done job found when the draft is opened is settled the same way.
- No score in the status (`build.score` null) shows `Not scored: <scoreError>` in place of the score line. Each of `build.warnings` shows under it.
- In step ②, generating or picking a view while `draft.build` names an open job first asks `Your agent is building from these views. Changing one stops that build.` (button **Change the view**); yes calls `giveUp` with `the views were changed`, clears `draft.build`, then does what was asked (**Review Focus 2**, on the page's side).

- [ ] **Step 1: Write the failing tests.** `test/model-maker-draft.test.mjs`: `setMaker` and `setBuild` as above, and a draft from before this change reads as ComfyUI. `test/model-maker-server.test.mjs`: the two routes save and return the draft; `/draft/build` on a draft that is not ready is refused (400).
- [ ] **Step 2: Run** `node --test test/model-maker-draft.test.mjs test/model-maker-server.test.mjs`. Expected: the new tests fail.
- [ ] **Step 3: Implement** the draft functions and the routes. Run the two test files. Expected: pass.
- [ ] **Step 4: Extend `scripts/browser-check.mjs`** after its step ③ checks: choosing **Built in code** hides the Triangles field and shows three checks; with no agent heartbeat the button is disabled; then the check writes a job folder by hand (a `job.json` with `kind: 'build'` and a `status.json` that is done, with `build.model`, `build.shape` and `build.score.mean: 0.81`), records it with `/draft/build`, and expects the text `Score 0.81` and a link **Open in Models**.
- [ ] **Step 5: Implement the page.** Run `npm run check:browser`. Expected: `ok` on every line, no console errors.
- [ ] **Step 6: Run** `npm test`. Expected: all pass. **Commit** `New model: step 3 can send the model to your agent to be built in code, and shows how far it is`.

### Task 6: The Reviews list and the documents

**Files:**
- Modify: `src/viewer.html` (`drawJobs`), `README.md`, `skills/nfgames/SKILL.md`, `skills/model-review/SKILL.md`, `CLAUDE.md`, `todo.md`, `scripts/viewer-check.mjs`

- [ ] **Step 1:** In `drawJobs`, a job with `kind: 'build'` shows its `title` where a review shows its model, no pin count, and its `step` while working. A done build job's row opens `build.model`.
- [ ] **Step 2:** `scripts/viewer-check.mjs`: with one build job in the inbox, the Reviews list shows `New model: …` and no console error. Run `npm run check:viewer`. Expected: `ok`.
- [ ] **Step 3: Documents.**
  - `README.md`, "Generating the model": the two ways, what Built in code needs (the checkout, Python 3.10, an agent watching), what is saved (`.src/`), that the score is the editor's, the token estimate, and that Windows is supported because the editor names the Python program. "Plugins": the new plugin and `touches.agent`.
  - `skills/model-review/SKILL.md`: a section "Build jobs (`job.kind` is `build`)": no `model`; take it with `build.mjs start`; follow `workflow.instructions`; never write `status.json` by hand for one; end with `finish` or `fail`.
  - `skills/nfgames/SKILL.md`: one paragraph pointing at that section.
  - `CLAUDE.md`: a row in the pipeline table (`plugins/code-model/`, `bin/build.mjs`, `src/builds.mjs`, `src/inbox.mjs`) and a rule: "A build job never starts without the user pressing a button."
  - `todo.md`: "Rebuild in code" as the next review workflow; an agent that asks for `build` (or ComfyUI's `generate`) is asked once per session, not per call; an editor preview page, if Task 4 argued for one.
- [ ] **Step 4: Run** `npm test`. Expected: all pass. **Commit** `Built in code: the Reviews list, the README and the skills say how a build job works`.

### Task 7: Your own image as the concept or a view (done before Task 4: it gives the real build its draft)

**Spec:** `docs/superpowers/specs/2026-12-01-own-images-design.md`

**Files:**
- Modify: `plugins/model-maker/draft.mjs` (`ownRound`), `plugins/model-maker/server.mjs` (`POST /draft/own`),
  `plugins/model-maker/web/shrink.js` (`toPng`), `plugins/model-maker/web/steps.js`, `scripts/browser-check.mjs`, `README.md`
- Test: `test/model-maker-draft.test.mjs`, `test/model-maker-server.test.mjs`, `npm run check:browser`

**Interfaces:**
- `ownRound(draft, step, { folder, image, at }) -> { draft, round }`: a round `{ id, folder, prompt: '', count: 1, state: 'done', images: [image], error: null, at, own: true }`
  (a view's also has `concept`), picked in its step. Refuses a view while no concept is approved with
  `concept: approve a concept image before adding views`, and a step that is not the draft's.
- `POST /draft/own { slug, step, data }` → what `/draft/pick` answers. `data` is a PNG data URL; the file is `.nfgames/images/<folder>/image-1.png`.
- `toPng(file) -> Promise<string>`: a PNG data URL of at most 1.8 million characters, alpha kept, sides stepped down through 2048, 1536, 1024, 768 and 512 px.

- [ ] **Step 1: Write the failing tests** (the spec's Tests, draft and route). **Step 2: Run** the two test files: the new tests fail.
- [ ] **Step 3: Implement** `ownRound` and the route. **Step 4: Run** the two files, then `npm test`: all pass.
- [ ] **Step 5:** Extend `scripts/browser-check.mjs`: a new draft with no image service, taken to step ③ on own pictures. Implement `toPng` and the buttons. Run `npm run check:browser`: `ok` on every line.
- [ ] **Step 6:** The README's New model section. **Commit** `New model: your own picture can be the concept or a view, with nothing generated`.

