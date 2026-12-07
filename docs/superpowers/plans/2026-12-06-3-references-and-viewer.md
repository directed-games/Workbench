# References and the viewer: implementation plan (3 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `.glb` or `.fbx` dropped on the viewer opens at once and can be saved to the project. New model takes the user's own reference images with an optional concept. Any model with references can start a Forma build.

**Architecture:**
- The viewer parses dropped files in the browser with the loaders it already has.
- One new server route, `POST /api/model/import`, takes the file's bytes. It is the one write that is not JSON.
- `draft.mjs` gains a `source: 'own'` draft, whose views are set from images rather than generated.
- The forma-workflow plugin (plan 2) gains a route that makes a draft from an existing model's references and script.

**Tech Stack:** Node 20+, `node:test`, three.js `GLTFLoader.parseAsync` and `FBXLoader.parse`, no npm dependencies.

**Spec:** `docs/superpowers/specs/2026-12-06-forma-workflow-design.md` (sections 3, 6, and "Decided after review").

## Global Constraints

- Everything in plan 1's Global Constraints.
- The import route: `Content-Type: application/octet-stream`, the file name in `X-File-Name` (URI-encoded), the same Host and Origin checks as every POST, and at most 2 GB. The file must be `.glb` (bytes starting `glTF`) or `.fbx` (binary `Kaydara FBX Binary` or ASCII `; FBX`), checked by name and by bytes. It is written to `models/imported/<safe name>.<ext>`, with `-2`, `-3` … when the name is taken. It never overwrites.
- Opening a dropped file reads it in the browser only. Nothing is uploaded until **Save to project**.
- A file over 200 MB asks before it opens, as for project models.
- Pins on a model that is not in the project are refused with `Save it to the project to review it.`

## Review Focus

- **A dropped file that is not a model** (a `.png`, a `.zip`, a `.gltf` with separate files). It says what it is and that only `.glb` and `.fbx` open. A `.gltf` gets `A .gltf with separate files is not supported yet; export it as .glb.`
- **Several files dropped at once, one of them broken.** The others still open, and the broken one is named with its error.
- **Save to project with a name holding spaces, dots or non-ASCII characters.** It gets a safe name, never a path, and the saved model opens from the list.
- **A dropped model with the same name as a project model.** It is marked **Not in project**, so the two are never confused, and pins stay refused on the dropped one.
- **A draft of own images with no concept, then ComfyUI chosen.** The ComfyUI card says it needs a concept, and Build in Forma still works.

---

### Task 1: Drop a model on the viewer

**Files:** Modify `src/viewer.html` (around `openModel` at 851 and the model list), `scripts/viewer-check.mjs`.

**Interfaces:**
- `openDropped(file: File)`:
  - reads `await file.arrayBuffer()`;
  - parses `.glb` with `loader.parseAsync(buffer, '')` and `.fbx` with `fbxLoader.parse(buffer, '')`;
  - then goes the way of `openModel` after loading: framing, stats, materials, animation and shading.
  - The model's state has `dropped: true` and `name: file.name`.
  - The status line reads `<name> · not in project`.
- The page handles `dragover` and `drop` on the whole viewer while files are dragged in, with a full-window outline: `Drop .glb or .fbx to view`. Drops on the reference cards keep their own handler, which runs first.
- **Dropped group** at the top of the model list. It holds this session's dropped models, each with **Save to project** and **×** (forget).
- **Save to project.** It calls `fetch('/api/model/import', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file })`. On success, the list reloads and the saved model opens from the project. The toast reads `Saved as <path>`.
- Pin mode on a dropped model shows a toast with the refusal text and does nothing.

- [ ] **Step 1: Extend `scripts/viewer-check.mjs`.**
  - Drop a generated animated GLB, using a `DataTransfer` built in the page through `page.evaluate`. Expect its stats and clips to show and the status to say `not in project`.
  - Drop a PNG. Expect the refusal toast.
  - Drop two files, one of them truncated. Expect one to open and the other to be named with its error.
- [ ] **Step 2: Run it to see it fail.** Run: `npm run check:viewer`. Expected: FAIL.
- [ ] **Step 3: Implement the drop handling, `openDropped`, the Dropped group and the pin refusal.**
- [ ] **Step 4: Run it to see it pass.**
- [ ] **Step 5: Commit.** Message: `Viewer: a .glb or .fbx dropped on it opens at once, without being copied into the project`.

### Task 2: Save a dropped model to the project

**Files:** Modify `src/server.mjs` and `src/models.mjs`. Create `test/import.test.mjs`.

**Interfaces:**
- `importModel(project, name, stream, { limit = 2 * 1024 ** 3 }) → Promise<{ path }>` in `src/models.mjs`.
  - It streams to `models/imported/<safe>.<ext>.<random>.tmp`. Once complete, it checks the first bytes and renames.
  - It removes the temporary file on any error.
  - `<safe>` is the base name without its extension, lower case, with runs of other characters turned into `-`, at most 60 characters, or `model`.
  - `<ext>` comes from the name and must agree with the bytes.
  - Without a `models` folder, it uses `<root>/models/imported/`.
- Route `POST /api/model/import`. It is checked by `hostAllowed`, `origin === http://<host>`, and `content-type` starting `application/octet-stream`. That last check is a separate branch before the JSON-only POST check, and only for this path. It answers `{ path }`, with 400 for a bad name or bytes and 413 for a file that is too big.

- [ ] **Step 1: Write the failing tests:**
  - `imports a GLB under models/imported with a safe name`, using `makeGlb()`.
  - `a second import of the same name gets -2`.
  - `bytes that are not a GLB under a .glb name are refused and nothing is left behind`.
  - `a foreign Origin or a JSON content type is refused with 403 / 400`.
  - `the size limit refuses with 413 and leaves nothing`: inject a limit of 1 KB.
  - `an FBX, binary and ASCII, is accepted`, using `makeFbx()`.
- [ ] **Step 2: Run them to see them fail.** Run: `node --test test/import.test.mjs`. Expected: FAIL (404).
- [ ] **Step 3: Implement `importModel` and the route.**
- [ ] **Step 4: Run them to see them pass**, then `npm test` and `npm run check:viewer`. Expected: PASS.
- [ ] **Step 5: Commit, then document** the route in README "Security model" as the one write that is not JSON. Message: `Save to project: a dropped model is copied into models/imported through the one route that takes a file's bytes`.

### Task 3: New model with your own images

**Files:** Modify `plugins/model-maker/draft.mjs`, `plugins/model-maker/server.mjs`, `plugins/model-maker/web/steps.js` and `test/model-maker-draft.test.mjs`, `test/model-maker-server.test.mjs`.

**Interfaces:**
- `newDraft({ …, source = 'generate' | 'own' })`. An `own` draft starts at `status: 'views'`, with `concept: { rounds: [], pick: null, approved: null }` and `views.list` of the seven views.
- `setOwnImage(draft, step, path) → draft`. `step` is `'concept'` or a view in `ALL_VIEWS`.
  - A view's image is recorded as a round `{ id, folder: null, prompt: 'your image', state: 'done', images: [path], own: true }` and picked.
  - A concept image is recorded the same way and set as both `pick` and `approved`.
  - Setting any image after approval reopens the views, as `pickView` does.
- `approveViews(draft)` on an `own` draft needs at least the images of front, left, back and right, or of any three of the six orthographic views. It does not need a concept. The refusal names the missing views.
- `filesToKeep`, `modelViews` and the server's `save` work unchanged for own images: the images are copied to `concept.png` and `views/<view>.png` as today.
- Route `POST /draft/own { slug, step, data }`. `data` is a data URL (PNG, JPEG or WebP, at most 6 MB, checked by bytes as `decodeImage` does). It writes `<draft>/own/<step>.<ext>` and calls `setOwnImage`.
- Page: step ① gets **Use my own images**. It makes the draft with `source: 'own'` and goes to step ②. There, each view, and the concept (optional, marked so), is a drop target with a pick button. A whole folder or several files dropped at once are sorted by name: `front`, `back`, `left`, `right`, `top`, `bottom`, `three-quarter`, `concept`, in any case and with any extension. A file whose name matches none of them is refused, naming the file. On a draft without a concept, the ComfyUI card reads `ComfyUI needs a concept picture: add one in step ②.` and its button is off.

- [ ] **Step 1: Write the failing tests:**
  - `an own draft starts at views and approves with four sides and no concept`.
  - `approveViews on an own draft names the missing views`.
  - `setOwnImage after approval reopens the views`.
  - `POST /draft/own writes the image and keeps views/<view>.png once approved`.
  - `a file that is not the image its name says is refused`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement the draft rules, the route and the page.**
- [ ] **Step 4: Run `npm test` and `npm run check:browser`.** Expected: PASS.
- [ ] **Step 5: Commit.** Message: `New model takes your own reference images, with the concept optional`.

### Task 4: Build in Forma from a model that is already there

**Files:** Modify `plugins/forma-workflow/server.mjs`, `src/viewer.html` and `test/forma-server.test.mjs`.

**Interfaces:**
- Route `POST /api/p/nfgames.forma-workflow/draft-from-model { path }`. `path` is a project model path that `GET /api/models` lists. It:
  1. finds `<name>.refs/`, and refuses with `This model has no reference images (<name>.refs/).` when there is none;
  2. makes an `own` draft named after the model, through model-maker's route `POST /api/p/nfgames.model-maker/drafts`, with `source: 'own'`, then `/draft/own` for each reference whose name is a view or `concept`. Both are called in the server through `api.services` or a shared module: export `createOwnDraft(files, { name, images })` from `plugins/model-maker/draft-files.mjs`, and import it in both plugins, as `comfy-model` imports `src/match.mjs`;
  3. approves the views;
  4. sets `draft.startScript` to the model's `<name>.forma` when one is beside it;
  5. answers `{ slug }`.
- Viewer: a model with references shows **Build in Forma**, which calls the route and opens New model on that draft at step ③.

- [ ] **Step 1: Write the failing tests:**
  - `draft-from-model makes an approved own draft from the refs folder and keeps the .forma as the starting script`.
  - `a model without references is refused`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement `createOwnDraft`, the route and the viewer button.**
- [ ] **Step 4: Run `npm test`, `npm run check:viewer` and `npm run check:browser`.** Expected: PASS.
- [ ] **Step 5: Commit, and update README ("New model", "Reference images").** Message: `A model with reference images can be rebuilt in Forma from the viewer, starting from its own script`.
