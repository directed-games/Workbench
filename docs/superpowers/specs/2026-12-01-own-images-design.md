# New model: your own image as the concept or a view

Date: 2026-12-01. Status: approved by Jacek ("go ahead"). Size: a small change.

## Why

A draft's concept and views can only be generated (Codex, on the user's ChatGPT login). Someone who already has
drawings of an object, a front and three sides, has to generate pictures they do not need before step ③ will take
the draft. Jacek: "if we have images then we don't need to regenerate new ones." It matters more now that step ③
can send a draft to an agent that needs nothing but pictures.

## Goals

- In step ① and on each view of step ②, **Use your own image** puts a picture from disk in that place.
- A draft made only of the user's own pictures reaches step ③ with nothing generated and no image service connected.
- Own and generated pictures mix: your front and sides, a generated back.

## Not in this change

- Taking a model's existing `<name>.refs/` as a new draft.
- Cropping, turning or cleaning a picture. Formats other than what a browser can draw (PNG, JPEG, WebP).
- Any change to step ③, or to what a model needs: front, left, back and right.

## What would make it a failure

- A picture is generated, or the image service is asked for anything, because of this button.
- An own picture loses its transparent background (the scorer reads it as the object's outline).
- A draft made today stops opening.

## Approaches

1. **An own picture is a round of one image in its step. Chosen.** Picking, approving, "earlier rounds", notes sent
   back and the files kept beside the draft all work on rounds already, so nothing else has to learn about it.
2. A separate "own" slot per step beside the rounds. Every rule about picks and approval would need a second case.
3. Only make a draft from a folder of pictures, outside the page. It skips the page's checks and its large view.

## Design

- **The page** turns the chosen file into a PNG in the browser (a canvas, alpha kept), at most 2048 px on its longest
  side, stepped down in size until it fits a plugin route's 2 MB. PNG because the draft keeps `concept.png` and
  `views/<view>.png`, and the model step and the scorer read those names.
- **`POST /draft/own { slug, step, data }`** takes a PNG data URL only, writes it as
  `.nfgames/images/<folder>/image-1.png` (the folder named as a generated round's is) and adds a round to that step:
  `{ own: true, state: 'done', images: [that file], prompt: '', count: 1 }`, for a view tagged with the approved
  concept like any view's round. The picture is picked at once: choosing a file is the choice.
- **The rules stay.** A view needs an approved concept first (your own, or a generated one). A new picture in a view
  after the views were approved takes the draft back to step ②, as a new generated round does. An own picture made
  under an earlier concept is listed with that concept's rounds and cannot be picked.
- **The buttons.** Step ①: **Use your own image** beside Generate. Step ②: one on each view's row. Neither needs the
  image service; both are off while that step is generating. With no draft yet, the name is asked for first, as for
  references. A round of your own is captioned "your own image" where a generated one says "round 3".
- The README's New model section says so in one paragraph.

## Added the same day: a whole set at once

Jacek's first try showed what the single button missed. He added eight pictures of one ship as references, pressed
**Use your own image**, and expected to land on the model step: "user should upload images > click use own image and
it takes you to the generation step".

- Step ①'s button is **Use your own images**. It opens a list: the draft's references and the pictures picked from
  disk, each with the place it takes (not used, concept, or a view). A place is read from a file's name where the
  name says one and only one (`plugins/model-maker/web/own-set.js`, `guessRole`); giving a place to one picture takes
  it from another. One picture alone, its name saying nothing, is the concept.
- **Use these** sends them through the routes one own picture uses, so every rule stays where it was: the concept and
  its approval (asking first when that clears views made from another concept), the views listed (the draft's own and
  these), each view, and the views' approval when every listed view has a picture. It ends on step ③, or on step ②
  with the views still without a picture named. The button says which before it is pressed.
- With no picture marked as the concept and none approved in the draft, the three-quarter view stands in, else the
  front, else the first view (`planOwn`). A draft's approved concept is never replaced unasked.
- A reference is fetched back by the page and made a PNG like a file from disk. There is no new route.
- Step ②'s button on each view's row stays as it was.
- Not done: a failure half way leaves what was sent so far (the page shows the step it reached and the error);
  references keep no file names, so their places are always said by hand.

## Left to the builder

- The sizes the PNG steps down through. Where the button sits within the row.

## Tests

- The draft: an own concept is picked; an own view before a concept is approved is refused; an own view is tagged
  with the concept and picked; one added after approval takes the draft back to views; a draft from five own
  pictures becomes ready.
- The route: the file is written and listed; a JPEG, a PNG label on other bytes, and a picture over the limit are
  refused and nothing is written; after approving, `concept.png` and `views/front.png` hold the pictures' bytes.
- The browser check: with no image service connected, a draft is taken to step ③ on own pictures alone.
- The set: `guessRole` on names that say a side, say none, and say two; `planOwn` for a whole set, the stand-in
  concept, the draft's picks counted or cleared, and its refusals (`test/model-maker-ownset.test.mjs`). The browser
  check takes one set that lacks a side to step ②, and one with a reference among it straight to step ③.
