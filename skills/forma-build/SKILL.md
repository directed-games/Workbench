---
name: forma-build
description: Use when building a model in Forma from reference images for an NFGames Workbench build job - a vehicle, character, creature or object - in cycles that the workbench builds, scores and renders, from blockout through parts and detail to materials, to an AA/AAA standard seen up close.
---

# Building a model in Forma from reference images

You write one Forma script. The workbench builds it, scores it against the reference images and renders it lit,
once per cycle, when you run `round`. You change the script, run `round`, read what it says and look at what it made,
and change the script again.

## The bar

- **AA/AAA, seen up close.** A player can walk up to this model or fly beside it. There is no triangle budget and no
  texture budget: spend geometry wherever it makes the model read better.
- **Features are geometry, not paint.** Panel lines are grooves, insets are pockets, plates stand proud of the skin,
  intakes have depth and a liner, windows have frames, lights have lenses. A feature painted on a flat surface fails
  the close-up look even when every score is high.
- **A good score proves the outline, nothing more.** The silhouette score does not change when you delete a window,
  fill an intake or make the seats twice too big. A model at 0.96 had its roof 0.5-1 % of its length too high, crew
  seats twice the reference size standing through the canopy, and a nose intake of the wrong kind. Never stop, and
  never call a stage done, because the score is good. Check the renders close up against the references.

## Conventions

| Rule | What it means |
|---|---|
| Frame | Z up, metres, the front faces -Y, the model's own left is +X, it stands on z = 0 (its lowest point at z = 0, centred on x = 0 and y = 0). |
| Size | True size: the longest side is the number in your brief. Never build at 1 and scale. |
| Rest pose | The pose of the references is the rest pose the rig binds to: vehicles and objects closed and at rest; characters in an A-pose; creatures standing on all legs, legs apart. Limbs that touch cannot be skinned apart. |
| Parts | One named part per thing that moves. Several materials on one moving thing: one part each, named `COMPONENT__MATERIAL` (`body__paint`, `body__glass`, `door_L__paint`, `door_L__glass`). They are merged later into one node per moving thing, by the name before the double underscore. |
| Names | Identifiers only, unique: `canopy`, `wheel_FL`, `thigh_BL`. `_name` is a helper: it is not exported. Every name without `_` becomes a part in the `.glb`, so name only real parts. |
| Pivots | Every hinge, axle and joint point is a named number at the top of the script, in the model's own coordinates, with a comment: `door_L_hinge = (0.9, -1.2, 0.4)   # front edge of the door, left view`. |
| Measurements | Every number you read off a reference is a named number at the top, with where it came from: `roof_z = 1.42   # left outline at y = -0.8`. |
| Insides | Anything that opens (door, canopy, hatch, lid, mouth) has its inside modelled to the standard of its outside. |

Forma basics you will use (`forma spec` prints the language; `forma spec --topic lang` macros, lists and logic;
`--topic deform` `offset`; `--topic curves` sweeps):

- Primitives are centred on the origin: `box(2,4,1)` spans z -0.5..0.5. Use `z0=` or `| move(...)` to stand things on
  z = 0.
- `extrude2d([(x,y),...], z0, z1)` makes a prism from an outline; `| rot(90,0,0)` turns it to stand along another
  axis. `loft([(z, [(x,y),...]), ...])` joins sections; `revolve([(r,z),...])` turns a profile.
- `a | add(b)`, `a | cut(b)`, `a | intersect(b)`; `| mirror(x)` keeps both halves (symmetric); `| scale(-1,1,1)` flips.
- `| mat("paint", color=(r,g,b), metallic=0, roughness=0.5)`; colours are sRGB from 0 to 1.

## Your folders, and the programs

- **The model's folder** (your working folder): `<slug>.forma`, the script and the only source of the model;
  `<slug>.refs/`, your copy of the references; `<slug>.glb` and a folder per cycle under `<slug>.cycles/`, written by
  `round` (the cycle's `cycle.json`, `compare/sheet.png`, `lit/<view>.png` and a copy of the script). `round` names
  that folder (`kept in "…"`): use the path it gives, never one made from the cycle's number, because a model built
  before numbers its folders after the earlier build's. Put your own working files
  (probe scripts, crops, grids) in `<slug>.work/`, and never a `.glb` there.
- **The job folder**: the workbench's. Read `job.json` there if you need the form again. Never write `status.json` or
  `job.json` (the workbench writes them) or anything under `requests/` yourself: `round`, `wait` and `finish` write the
  requests there and read the workbench's answers.
- **Nowhere else.** Do not read or write outside these two folders, except to run the programs your brief names.
- **The references are the workbench's ground truth, not yours to change.** Editing or replacing a picture changes
  nothing that is scored; it only misleads you.
- Programs: `forma` (build and probe the script), `forma-ref` (read the references), Python with Pillow (crops and
  colour samples). Your brief gives their paths. Quote every path in a command.

## Before the first cycle: read the references

`<refs>` is your `<slug>.refs` folder; its `refs.json` sets the longest side, so every number below is in metres.

```
forma-ref measure "<refs>"                                     # size, how far each view is off, warnings
forma-ref outline "<refs>" --view left --json                  # each silhouette as a polygon in model coordinates
forma-ref grid "<refs>" --out "<slug>.work/grid" --step 0.1    # each picture ruled in metres; step about 1/50 of the longest side
forma-ref regions "<refs>" --outlines --json                   # paint, dark and glass areas as polygons
forma-ref hull "<refs>" --out "<slug>.work/hull.forma"         # the outlines extruded and intersected: a first solid
```

Read `measure` in this order: `size` (does it match the brief's longest side and the subject's proportions?);
`stretch w,h` per view (over about 3 % the picture is the wrong shape, not only the wrong size); `pair ... overlap`
(opposite views should mirror each other: near 1.0 mirrored); `WARN` lines (views that disagree, look flipped or
turned, or a place one view shows and another leaves no room for). For each warning decide which view is right before
you model there, and write the decision as a comment.

Which view to believe:

- For a profile: the view whose outline is that profile. Side views set lengths and heights, the top view sets
  widths along the length, the front and back views set the cross-section.
- For where a feature is: the view that looks at it face on. A side window's position comes from the side view; the
  front view only confirms it exists.
- For how surfaces meet between the outlines (facets, a scoop under a brow, how a wing root blends): the concept
  picture. Without one it is a guess: say so in a comment and in your note.
- When two views disagree on a height or width by a few percent and both are consistent in themselves, take a value
  between them, say so in a comment, and do not chase the difference.
- For colour: the concept; without one, the views.
- A three-quarter view is for looking only: never measure from it, carve with it or take outlines from it. Its
  perspective and redrawn proportions put things in the wrong place.

## Each cycle

A cycle is one batch of changes that you have already checked yourself, not one edit. Cycles are few (15 by
default), so plan them before the first one: roughly 30 % for blockout, 20 % for parts, 35 % for detail and 15 % for
materials, out of the number in your brief (your brief gives the split). Between rounds, work locally with probes,
`forma eval` and `forma render` as many times as you need; run `round` when the batch is done and checked. Probes and
your own renders are for measuring and catching errors; the scores and the lit renders that judge the model come only
from `round`.

1. Change the script: a batch of fixes for the current stage (all the stations that are off, say, or three features).
2. Check it yourself, to catch errors without spending a cycle (a failed build counts as a cycle):
   `forma eval --scene --strict "<slug>.forma"`. It prints every part with its bounding box, and exits 3 when a part
   fails the strict check. Measure what you changed with probes (below) until it is right.
3. Run `round` with the stage and a note, as your brief shows. Wait for it.
4. Read its output: each view's score, the places that are off (view, missing or extra, and the box in metres where
   it is), and any pins the user added (a point in metres, a mesh name, a screenshot: open it).
5. Open the folder `round` names (`kept in "…"`, with the sheet, the hero and the script by their whole paths): its
   `compare/sheet.png` (red: the reference has material the model lacks; blue: the model has material the reference
   lacks) and the lit renders `lit/<view>.png` (front, back, left, right, top, bottom, framed as the references are,
   and hero) beside the references. Look at them, close up, every cycle.
6. Do what the last line says. `NEXT: continue`: next step. `NEXT: wait a few minutes, then run round again`: the
   workbench was busy or not ready; wait, then run the same round. `NEXT: stop`: something went wrong that waiting
   will not mend; say what in your last message and exit. `NEXT: checkpoint` or `NEXT: out of cycles`: write nothing
   more and exit; the user decides, and you are started again with their decision and the history.

## The stages, in order: blockout, parts, detail, materials

### blockout: the outline, station by station

Build the main mass from the outlines (`forma-ref outline` prints each as a list of points, ready to paste), each
extruded through the subject and turned into place, then intersected. This is what `forma-ref hull` writes:

```
_xy = extrude2d(TOP_PTS, -0.1, H + 0.1)                                       # top outline, (x, y)
_yz = extrude2d(LEFT_PTS, -W, W) | rot(90, 0, 0) | rot(0, 0, 90)              # side outline, (y, z)
_xz = extrude2d(FRONT_PTS, -L, L) | rot(90, 0, 0)                             # front outline, (x, z)
_mass = _xy | intersect(_yz) | intersect(_xz)
# W, L: a little more than half the width and half the length; H: the height
```

Then shape the sections between the outlines where the concept shows curves and facets: `loft` sections, `revolve`
for round things, separate blocks for limbs, pods and fins.

The check is stations, not the score. Every 2.5 % of the longest side:

- **height at each y**, from the left (or right) view's outline, against the model;
- **width at each z**, from the front view's outline, and **width at each y** from the top view's.

Reference values: read them off `forma-ref outline ... --json` (the polygon is in metres; at y = 1.20, the top of
the side outline is the largest z where the polygon crosses y = 1.20). Model values: a probe script in
`<slug>.work/`, a copy of your script with lines added, built with `forma eval --scene --no-strict` (probes only;
the model is always strict):

```
st_y120 = body__paint | intersect(box(100, 0.01, 100) | move(0, 1.20, 0))    # height at y = 1.20: read its bbox z
section(body__paint, 0.50)                                                   # width at z = 0.50: read xy
```

Heights in a picture are measured from the lowest thing in it (a skid, a foot, a fitting under the belly). If the
model's lowest point is a different part, shift before comparing. Where two views disagree, decide the value once
(see "Which view to believe"), write it down, and measure the stations against that chosen value, not against both.
Fix every station more than 0.3 % of the longest side out (3 cm on a 10 m subject), but never chase less than about
2 pixels of the reference picture: 2 divided by that view's `px/unit` in `measure` (0.02 m at 100 px per metre).
Blockout is done when every station is inside the larger of the two, not when the score is high.
Put the station table (y or z, reference, model, difference) in a comment in the script, and its worst line in your
note.

### parts: one per moving thing, and the insides

- One part per thing in the brief's "what moves or opens", named by the conventions, with its pivot as a named
  number. Characters and creatures: the body is one skinned part per material (`body__skin`, `body__cloth`); only
  rigid things that move apart from the skin (a visor, a weapon, a jaw that opens) are their own parts.
- Model the inside of everything that opens, to the standard of the outside: a cockpit floor, seats, consoles and the
  inner skin of the canopy; a door's inner panel and the frame it closes into; a mouth's inside.
- **Crew and interior scale come from the reference, not from the space.** Measure crew-sized things through the
  glass or in the openings (seat width and back height, a door's height, a step, a handrail) on the grid pictures,
  and size the model's from that. Known sizes to check against: a seat 0.45-0.5 m wide with a back 0.9 m tall, a
  door 0.8 m wide and 2.0 m tall, a step 0.18-0.2 m, a handrail at 1.0 m, a standing adult 1.75 m. If the reference
  makes the seats 0.17 m wide, either the seats or the stated size is wrong: say which in your note; never fill the
  space with seats that fit it.
- Check each interior part against its enclosure: its bbox inside the glass and the hull, and
  `clearance(seat__fabric, canopy__glass)` in a probe not `INTERSECTING`. Nothing passes through glass.
- Parts that touch at rest touch only where they join (a hinge line), never overlapping where they must move apart.
- Done when every listed moving thing is its own part with its pivot, every opening has its inside, and every
  interior part's size is read off the reference.

### detail: feature by feature, from close crops

Write the list first, as a comment block in the script: every opening, window, intake, vent, hatch, panel line,
plate, light, fitting, rivet row; on a character or creature, eyes and lids, nostrils, mouth, ears, fingers and
nails, claws, scales or plates, clothing seams, straps and buckles. Then, one feature at a time:

1. Crop it from every view that shows it, at 5-6 times, from the grid pictures (cropped to the subject, with the
   metre lines labelled along the edges, so a pixel box follows from the labels):
   ```
   python -c "from PIL import Image; im = Image.open(r'<slug>.work/grid/left_grid.png'); c = im.crop((410, 220, 520, 300)); c.resize((c.width * 6, c.height * 6), Image.LANCZOS).save(r'<slug>.work/nose_left_6x.png')"
   ```
   The grid lines are drawn over the feature, so crop the same area from the plain reference picture too and look
   at both. A grid picture has its own scale: `forma-ref grid` prints `px/unit` for each picture it writes, which is
   not `measure`'s (the grid picture is enlarged). In a crop enlarged 6 times, a metre is 6 times that many pixels.
2. Read its position and size in metres from the grid lines and from `forma-ref regions ... --outlines --json`
   (paint, dark and glass areas as polygons, per view).
3. Model it as geometry, then render the model at the same framing and compare the two side by side:
   ```
   forma render --scene --camera ortho --yaw 270 --pitch 0 --target 0.4,-3.1,1.2 --ortho-scale 1.5 --size 1024 --out "<slug>.work/nose_left.png" "<slug>.forma"
   ```
   Cameras: front `--yaw 0 --pitch 0`, back `180 0`, left `270 0`, right `90 0`, top `180 90`, bottom `0 -90`.
   Compare the feature's outline, what is inside it (a liner, a fan, a grille, a cross bar), and what it sits in
   (a vertical face, an undercut chin, a recess). A slot where the reference has a hooded scoop passes every score.

Recipes that hold under `--strict`. Keep two bodies made from the same pieces: `_skin`, the pieces each bevelled and
then fused, is what the player sees; `_hull`, the same pieces fused without bevels, is used only for the offset
cores and the seam layer (`offset` works on plain faces). Keep the bevel shallower than the seam depth (bevel 0.01
under a seam layer at 0.012), or the dark layer shows through the bevelled corners. The sizes and colours are
examples: measure yours.

```
_skin   = (_a | bevel(all, 0.01)) | add(_b | bevel(all, 0.01))     # the visible body: each piece bevelled, then fused
_hull   = _a | add(_b)                                             # the same pieces, unbevelled: for cores only
_core   = _hull | offset(-0.02)
_groove = box(40, GW, 40) | move(0, -1.30, 0) | cut(_core)         # a panel line at y = -1.30: a thin slab, skin deep
_patch  = extrude2d(PATCH_PTS, 0.3, 3.0)                           # a prism over an area (regions --outlines)
_plate  = extrude2d(PLATE_PTS, 0.3, 3.0)
body__paint  = _skin | cut(_groove) | cut(_patch | cut(_core))
body__seam   = _hull | offset(-0.012) | cut(_patch | offset(0.002)) | mat("seam", color=(0.38, 0.38, 0.40))  # dark floor of the grooves
body__stripe = _skin | intersect(_patch) | cut(_core) | mat("stripe", color=(0.70, 0.30, 0.10))             # flush paint
body__plate  = _plate | intersect(_hull | offset(0.006)) | cut(_hull | offset(-0.002))                     # raised 6 mm, on any slope
```

Keep grooves and plates off the bevelled edges themselves: there `_hull` and `_skin` differ.

- Openings read deep: give each intake, vent and window a dark liner part and the things inside it (lip, ring,
  fan, spinner, nozzle petals as separate parts on the axis; a grille; a cross bar).
- Edges: no visible edge is left sharp. Bevel each piece before you fuse it, as `_skin` above; a fused body bevels
  poorly. `bevel` clamps its width to about 0.35 times the shortest edge of the solid, so first move outline points
  until no edge is shorter than about three times the bevel.
- Rivets and bolts: short cylinders pushed through the skin, standing a few millimetres proud.
- Two parts cut by the same pockets share the pocket walls and flicker in a GPU viewer: cut the hidden one with the
  pockets grown, `cut(_pockets | offset(0.002))`.
- Done when every feature on the list is modelled and its crop and same-framing render agree; mark each in the list.

### materials: colours from the concept, lines no heavier than the reference

- Sample each colour from the concept (without one, from the views), from a flat, evenly lit patch, never a
  highlight or a shadow:
  ```
  python -c "from PIL import Image; im = Image.open(r'<refs>/concept.png').convert('RGB').crop((300, 410, 340, 440)); px = list(im.getdata()); print([round(sum(p[i] for p in px) / len(px) / 255, 3) for i in range(3)])"
  ```
  Write each as a named colour with where it came from. Keep the ratios between colours: a seam layer is a fraction
  of the hull colour (0.64 of it, say), not near black.
- **Line weight no heavier than the reference.** Measure the reference's panel lines: their width in metres, and
  how dark they are against the skin beside them. For the width, count pixels on the plain reference picture and
  divide by that view's `px/unit` in `measure`; on a grid picture use the `px/unit` that `forma-ref grid` printed for
  it, times the crop's enlargement. Match width times darkness, not width alone. Grooves 0.15 % of the longest side wide over a near-black floor were 4 times the
  reference's weight; 0.08 % wide over a floor at 0.64 of the hull colour matched.
- `metallic` and `roughness` per material from what the concept shows; glass with `alpha` or `transmission` and a
  dark tint so the interior shows; lights with `emissive`.
- Check in the lit renders: colours read as in the concept under even light, nothing is too dark, and no line is
  louder than the reference's.
- Done when every part has a named material sampled from a reference, every line's weight is measured against the
  reference's, and the lit renders from every side read like the concept (without one, like the views).

## Before you finish

Go through the model close up, feature by feature, against the references: crops beside same-framing renders, the
stations, crew and interior scale, line weight, the insides of what opens, the lit renders from every side. Then run
`finish` with a summary that says what was measured and matched (with numbers) and what is still a guess.

## What to write in a note

Every `round` note says: what you changed, with numbers; what is still off, with numbers and where; what is a guess;
what you will do next. One to four sentences.

- Good: `blockout: roof from the left outline at 41 stations, worst 0.018 m at y = -3.20 (canopy front, too low); widths at z = 0.5 within 0.01. Top view 0.06 wider at the tail than the front view: took the front view. Next: canopy curve from the concept.`
- Good: `detail: nose intake rebuilt from 6x crops: six-sided scoop 0.42 wide under a brow, dark liner, cross bar at z 0.61; still off: the brow is 0.03 too far forward in the left view. The facets above the intake are a guess (no view shows them).`
- Bad: `improved the shape`. Bad: `score 0.95, looks good`. They say nothing a person or the next run can check.

## Forma's kernel limits, and when a strict build fails

A strict failure is rolled back and says which part failed and why (`invariant violation on '<part>'`, with
`WT` watertight, `NM` non-manifold edges, `B` open boundary edges). Known limits, and what works:

- Several cutters unioned and cut at once can open the hull: cut one at a time.
- Very thin walls and thin shells fail booleans: keep walls well above the groove and bevel sizes.
- `offset` can refuse a bevelled solid ("a face turns inside out"): take cores and seam layers from the unbevelled
  `_hull`.
- Build one side, bevel or offset it, then mirror it (`| mirror(x)` keeps both halves, `| scale(-1,1,1)` flips):
  bevel or offset after mirroring has broken before.
- `bevel` on edges not joined to another selected edge is an error: use `fillet(edges, r, segs=1)`.
- Blends (`add(b, fillet=r)`): one joint at a time, and union and blend the large blocks first. A radius that does not
  fit is an error: lower it. "The seam branches": blend the block onto its own clean copy of the body, intersect that
  with a box around the joint, sink it 2 mm into the body, then union.
- A groove slab that grazes a nearly flat surface opens a wide scar: stop the line before it. Lines must not run
  over the feet of blended blocks.
- Macro recursion stops at depth 16: union long lists by halving. `group()` does not pass through a boolean.
  `vcolor()` and `box_uv()` go last.

The staging recipe, when a build fails after an edit, even one far from the failing part:

1. Copy the script to `<slug>.work/stage.forma`. Name each intermediate step of the failing part as its own part
   (`st0 = _hull`, `st1 = st0 | cut(_g1)`, `st2 = st1 | cut(_g2)`, ...) and build it with
   `forma eval --scene --strict`: the first `st` that fails is the step.
2. With a list of cutters, halve it until one cutter is left.
3. Try a neighbouring value first (move the cutter 1-5 mm, a smaller radius, a slightly different depth), and only then
   redesign the step.
4. If you are lost, start again from the last script that built: the `script "…"` path `round` printed for that
   cycle (in the folder it names).
5. Never turn strict off for the model. `--no-strict` is for probes only.
