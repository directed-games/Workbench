// The user's own pictures as a whole set: which place each one takes (the concept, or a view), read from its file name
// where the name says, and what using them does to a draft. Nothing here touches the page or the server: steps.js asks
// the plan, then sends each picture through the routes a single own picture already uses.
const VIEWS = ['front', 'back', 'left', 'right', 'three-quarter', 'top', 'bottom'];
/** The places a picture can take. */
export const ROLES = ['concept', ...VIEWS];

const WORDS = { concept: ['concept', 'hero', 'main'], front: ['front'], back: ['back', 'rear'], left: ['left'], right: ['right'], top: ['top', 'above'], bottom: ['bottom', 'below', 'under', 'underside'],
  'three-quarter': ['threequarter', 'threequarters', '3q', 'perspective', 'iso', 'isometric'] };
/** The place a file's name says it shows, or null when it names none or more than one ("front-left"). Whole words only. */
export function guessRole(name) {
  const base = String(name ?? '').toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/three[^a-z0-9]*quarters?/g, 'threequarter');
  const words = new Set(base.split(/[^a-z0-9]+/)), found = ROLES.filter((r) => WORDS[r].some((w) => words.has(w)));
  return found.length === 1 ? found[0] : null;
}

/** What using these pictures does. `roles[i]` is picture i's place, or null for one that is left out. The draft has
 *  an approved concept or not (`hasConcept`), lists `list` and has picks for `picked`.
 *  -> { concept: index | null, views: [[view, index]], list, missing }
 *  concept: the picture marked so; with none marked and no concept in the draft, the three-quarter view, else the
 *  front, else the first view stands in (a view needs a concept before it). null leaves the draft's concept alone.
 *  list: the views the draft lists afterwards (its own and these). missing: listed views with no picture after this;
 *  a newly marked concept replaces the draft's, which clears its picks. */
export function planOwn(roles, { hasConcept = false, list = [], picked = [] } = {}) {
  const at = {};
  roles.forEach((r, i) => {
    if (r === null || r === undefined || r === '') return;
    if (!ROLES.includes(r)) throw new Error(`${r} is not a place a picture can take`);
    if (Object.hasOwn(at, r)) throw new Error(`two pictures are marked ${r}: one each`);
    at[r] = i;
  });
  if (!Object.keys(at).length) throw new Error('say what at least one picture shows');
  const views = VIEWS.filter((v) => Object.hasOwn(at, v)).map((v) => [v, at[v]]);
  const concept = Object.hasOwn(at, 'concept') ? at.concept : hasConcept ? null : at['three-quarter'] ?? at.front ?? views[0][1];
  const kept = Object.hasOwn(at, 'concept') && hasConcept ? [] : picked, after = VIEWS.filter((v) => list.includes(v) || Object.hasOwn(at, v));
  return { concept, views, list: after, missing: after.filter((v) => !Object.hasOwn(at, v) && !kept.includes(v)) };
}
