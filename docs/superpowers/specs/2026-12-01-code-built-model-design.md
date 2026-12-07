Removed on 2026-12-07: the code-built method was too slow and costly to keep.

# New model: a model built in code by your agent (img2threejs)

Date: 2026-12-01. Status: waiting for approval. Size: a project.

## Why

Step ③ of New model has one way to make the model: ComfyUI on a graphics card. A computer without that card (the
Mac this was written on) can make a concept and views and then stops. Jacek wants a second way in the same step,
built on [img2threejs](https://github.com/img2threejs/img2threejs) (Apache 2.0, version 2.0.1 when this was
written): an agent rebuilds the object as Three.js code from parts, pass by pass.

What img2threejs is decides the shape of this change:

- It is an agent skill, not a program. `SKILL.md` tells a Claude Code or Codex session what to do; about ninety
  Python scripts in `forge/` (standard library only, Python 3.10 or later) validate, gate and generate. Its npm
  package is only an installer that links the checkout into an agent's skills folder.
- It writes TypeScript (a `THREE.Group` factory) and a spec file, not a `.glb`. No public exporter exists yet. Its
  generator emits standard and physical materials with canvas textures and no custom shaders, all of which a GLB
  can hold.
- It starts from one image and reviews its own renders, 5 to 8 times per object. Its own estimate is 80k to 180k
  tokens for an object, 150k to 350k for a character.
- Its installer refuses Windows (folder links, and a program called `python3`). The scripts themselves do not care.

## Goals

- Step ③ offers **ComfyUI** or **Built in code**. Either makes `models/<name>/<name>.glb` with `<name>.refs/` beside
  it, so the viewer, the palette, the scorer and review jobs treat the model the same whichever way it was made.
- Built in code needs no graphics card and no ComfyUI: a connected agent, Python and a checkout of img2threejs.
- The code the model was built from is kept beside it, so it can be built again.
- The number the page shows comes from the editor's scorer.

## Not in this change

- Improving a code-built model in rounds toward a target. That is a review workflow ("Rebuild in code", beside
  Build from measurements) and comes next; the source kept beside the model is what it will edit.
- A preview or an export page of the editor's own. The session renders and exports in its own preview. See
  Approaches for why, and What would make it a failure for the risk.
- img2threejs's plugins (`img2`, character rigging, CS2, the hosted TRELLIS mesh). Rigs and animation clips.
- The editor starting an agent itself.
- Asking the user every time an agent, not the page, asks for a build. An agent's first use of a service in a
  session is asked about, as today; ComfyUI's Generate works the same way. Noted in `todo.md`.
- Installing img2threejs. The user clones it and names the folder in Settings.

## What would make it a failure

- A build starts without the user pressing the button, or an agent's tokens are spent on a draft the user has since
  changed.
- The page shows the session's own opinion of its work as the score.
- A code-built model is the wrong size, or sits off its origin, and the map shows it so.
- The ComfyUI path changes for a user who never picks the other one.
- Every session invents a different way to render and export, and half of them fail. One real build by hand,
  before the page is built, is how we find out (see Order of work).

## Approaches

1. **A build job from step ③, carried out by the connected agent. Chosen by Jacek.** It reuses the inbox, the
   watcher and the scorer. The earlier design already names this kind of step: *agent, through the inbox: work that
   needs judgement*. Cost: a job that names a draft and no model, which is new.
2. Only a review workflow. Smallest, but it needs a model to exist first, so it is not a step ③ path and the Mac
   still cannot make a first model.
3. The editor starts the agent itself, as the image service starts Codex. Same feel as the ComfyUI run, but it is
   a long unattended run with nobody there when the skill stops to ask.

Within 1, who renders and exports (my call, not Jacek's): **the session, in its own preview, and the editor checks
what comes back.** The alternative is an editor page that loads the generated code with the editor's pinned
three.js and exports it. That is more certain, but the generated code imports post-processing modules the editor
does not ship, the page would have to strip TypeScript (Node 22.13 or later; the editor supports 20), and
img2threejs's own review scripts expect a preview they control. One real run should say what that page would need
before it is built.

## Design

### What the user sees

```
③ Model
  Made by:  ( ) ComfyUI, on the graphics card     (•) Built in code, by your agent

  What this step needs
    ✓ img2threejs: ~/src/img2threejs (2.0.1)
    ✓ Python 3.12
    ✓ Agent: Claude Code · watching
  Longest side (metres) [ 1.2 ]                      [ Send to your agent ]
  Uses your agent: about 80k to 180k tokens for an object (img2threejs's own estimate).

  Waiting for your agent  [ Withdraw ]
  Working: pass 3 of 8, form (14 min)
  Saved as models/crate/crate.glb, 1.2 m on its longest side: 4,212 triangles, 9 pieces.
  Score 0.81 (front 0.86, back 0.84, left 0.77, right 0.78)          [ Open in Models ]
```

- **Made by** is kept per draft and starts on ComfyUI. Triangles, UltraShape and Clean up into quads show for
  ComfyUI only. **Check the views against each other** shows for both.
- The button is off, with the reason, while a check fails, while this draft has a job that is not finished, or with
  no agent watching. A draft that has a model asks "Make the model again?" first, as today.
- **Withdraw** shows while no session has taken the job, and removes it. Once a session has it the button is
  **Give up**: the job is marked failed ("given up"), the draft is free again, and the session is told to stop the
  next time it reports a pass or tries to finish. A session that never comes back costs nothing more.
- Changing a view while this draft has an open job asks first ("Your agent is building from these views. Changing
  one stops that build."), as approving another concept does today. Yes gives the job up.
- Built in code needs the front, left, back and right views, as ComfyUI does: they are what it is scored against.
- A session that needs the user shows its question here, as the Reviews list does.
- A failed job shows its reason and leaves any earlier model as it was.

### The parts

- **A built-in plugin, `plugins/code-model/` (`nfgames.code-model`, "3D model built in code (img2threejs)").**
  Settings: `skillDir` (the checkout) and `python` (empty: found). Service `model`, with `status`
  (`{ ready, checks }`, the same shape the ComfyUI service answers) and `build`
  (`{ draft, length, replace }` gives `{ job }`). The same rules hold for an agent that asks for the service.
- **Python is found by the editor, per system:** the setting; else `python3` then `python` on the PATH; on Windows
  `python.exe` then `py.exe`. Its `--version` must say 3.10 or later. The job names the program by its full path,
  so the session never guesses.
- **The checkout is checked, not installed:** `SKILL.md` with `name: img2threejs`, and `forge/` beside it. The
  version in `SKILL.md` is shown. Nothing of it is copied into the editor.
- **One new thing a plugin may use: `api.agent`,** allowed by `"touches": { "agent": true }` and shown in Plugins
  with the other things a plugin touches. `status()` says who is watching; `send(job)` writes a job to the inbox;
  `jobs()` lists the plugin's own jobs and how far each is; `withdraw(id)` removes one nobody took; `stop(id, why)`
  marks a taken one failed. This keeps the plugin from importing
  `src/` (the known wart of `nfgames.comfy-model`).
- **The job** is a folder in the inbox like a review job, so today's watcher announces it. `job.json` has
  `kind: "build"`, no `model`, the usual `workflow: { id: "code", label, instructions }`, and
  `build: { draft, name, length, model, refs, replace, views: { <view>: <sha256> }, python, skill }`. The concept
  and the approved views are copied into the job folder: the session works from those, whatever the draft does
  later.
- **The instructions** are a file of the plugin, with the job's values filled in. In order:
  1. Work in `.nfgames/builds/<name>/`. Take the job first: `build.mjs start`.
  2. Read `SKILL.md` in the named folder and follow it. Run its scripts with the named Python. Do not run its
     installer and add none of its plugins.
  3. The front view is the reference image. The other views are the truth for the sides it cannot show: use them
     for the turntable checks. The concept gives colours and materials. Intended use: a real-time game prop.
  4. The result is a GLB: standard or physical materials and image textures only, nothing whose look needs a
     custom shader or a running animation.
  5. Say where you are after each pass: `build.mjs status --step "pass 3 of 8: form"`. If it answers that the job
     was stopped, stop: do not finish it and do not start it again.
  6. When the skill needs the user (`request-input`), ask through `build.mjs status --state needs-input`.
  7. Export from the preview with three.js's `GLTFExporter`: binary, +Y up, the front toward +Z, the longest side the
     job's length, the origin at the middle of its box.
  8. `build.mjs finish --glb <file> --source <spec> --source <factory> [--source …] --summary "…"`. The score it
     prints is the result. Report those numbers and no others.
- **`bin/build.mjs` (`start`, `status`, `finish`), with `src/builds.mjs`.** `finish`:
  1. Refuses unless the job is a build job a session has taken, and says so when it was given up. (`start` takes a
     job that is waiting, or one a session marked working by hand, as both skills tell it to.)
  2. Refuses when the draft is no longer ready or its views are not the ones the job was sent with ("the views
     changed after this was sent"), and when a model is there and the job did not say replace.
  3. Checks the file: a GLB with at least one mesh; its longest side within `match.limits.size` of the length; its
     origin within `match.limits.pivot` of the middle of its box. A refusal says the numbers, and the session fixes
     and exports again. This needs no Blender (`src/glb.mjs` reads the bounds). A limit the
     config turned off (`null`) counts as its default here: a build is never unchecked.
  4. Saves the model (to a temporary name, then renamed), writes `<name>.refs/` from the job's copies, and replaces
     `models/<name>/<name>.src/` with the named source files. A folder, not files beside the model: a
     `<name>.json` beside a `.glb` would make it a level. A `.glb` or `.fbx` is not accepted as a source.
  5. Scores it with the editor's scorer, as `match.mjs score` does (Blender from the config's `blender` or the
     PATH). With no Blender, or a scorer that fails, the model stays and the status says why it was not scored. A
     model the scorer had to turn to match its views is saved, with a warning that its front is not toward +Z.
  6. Writes `status.json`: done, the summary, the changed files, and
     `build: { model, length, shape, score, scoreError }`.
- **The draft** records `build: { job, length, at }` when the job is sent. The page follows the job through the
  list the Reviews panel already reads, and when it is done records the model on the draft as it does after a
  ComfyUI run. Opened later, a draft whose job has finished is settled the same way.
- **The Reviews list** shows a build job as "New model: <name>", with its state, step and question.
- **img2threejs's own reviews** stay as its way of working. Nothing of them is shown as a score.

### Order of work

1. `api.agent`, the job, `bin/build.mjs` and the instructions, with tests.
2. **One real build by hand**, on a draft with approved views: a job written by a small script, carried out by a
   watching session. Jacek starts it; it spends his agent's tokens. It also shows whether a bare checkout works,
   since img2threejs describes being entered through an installed link. What it shows about rendering, exporting
   and time goes into the instructions, and into `todo.md` if it argues for an editor preview page.
3. The plugin's settings and `status`, then step ③'s choice and the job's progress on the page.
4. The README (New model, Agents and services), `skills/nfgames/SKILL.md` and `skills/model-review/SKILL.md` (a
   build job has `build` and no `model`), `CLAUDE.md`'s table, `todo.md` ("Rebuild in code" as the next workflow).

## Left to the builder

- The exact shapes of `api.agent`, of `job.build` and of `status.json`'s `build`, within what is said above.
- Where `findPython` lives, and how the page words each check and its help.
- How the page polls a job (the events it already listens to, or the list on a timer).
- Whether `build.mjs status --step` is a field of its own in `status.json` or the summary.
- The text of the instructions file, after the real build.

## Tests

- `findPython`: the setting wins; `python3` before `python`; on Windows `python.exe` then `py.exe`; 3.9 is refused
  with its version named.
- `status`: a folder without `SKILL.md`, one whose skill has another name, no Python, no agent watching: one failed
  check each, with what to do.
- `build`: refuses a draft that is not ready, a draft with a job still open, and a model that is there without
  replace. The job folder holds the concept and the views, and `job.json` names their hashes.
- `api.agent` is refused to a plugin whose manifest does not declare it.
- `finish`: refuses a file that is not a GLB, one with no mesh, one 10% too long, one a tenth of its length off its
  origin, and a draft whose views changed. On a good file the model, its references and `.src/` are there, a
  `.glb` named as a source is refused, and an earlier model is untouched after any refusal.
- A job that was given up: `status` and `finish` refuse and say it was stopped; the draft can send a new one, and the
  old session's late `finish` changes nothing.
- `finish` with no Blender: the model is saved and the status says why there is no score. With Blender (skipped
  when it is not found): the status has a score per view.
- A build job in the inbox does not break the Reviews list or a review job beside it; the watcher prints it.
- The browser check: step ③ shows the choice, ComfyUI's options hide for Built in code, the button is off with no
  agent, and a job folder marked done by the check shows the saved line and the score.
- The ComfyUI path's tests pass unchanged.
