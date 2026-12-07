import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, guessRole, planOwn } from '../plugins/model-maker/web/own-set.js';

test('guessRole reads the side from a file name, and says nothing when the name does not', () => {
  assert.equal(guessRole('front.png'), 'front');
  assert.equal(guessRole('Cruiser_Back.JPG'), 'back');
  assert.equal(guessRole('ship rear view.webp'), 'back');
  assert.equal(guessRole('ship-left-01.png'), 'left');
  assert.equal(guessRole('right side.png'), 'right');
  assert.equal(guessRole('top.png'), 'top');
  assert.equal(guessRole('underside.png'), 'bottom');
  assert.equal(guessRole('ship-three-quarter.png'), 'three-quarter');
  assert.equal(guessRole('ship_threequarter.png'), 'three-quarter');
  assert.equal(guessRole('perspective.png'), 'three-quarter');
  assert.equal(guessRole('concept-art.png'), 'concept');
  assert.equal(guessRole('ref-3.jpg'), null);
  assert.equal(guessRole('frontier.png'), null);          // a word that only begins like a side
  assert.equal(guessRole('front-left.png'), null);        // two sides: the user says which
  assert.equal(guessRole(undefined), null);
  assert.ok(ROLES.includes('concept') && ROLES.includes('three-quarter'));
});

test('planOwn: a whole set goes to the model step', () => {
  const plan = planOwn(['front', 'back', 'left', 'right', 'three-quarter', 'top', 'bottom', null], { hasConcept: false, list: ['front', 'back', 'left', 'right'], picked: [] });
  assert.equal(plan.concept, 4);                                   // no concept marked: the three-quarter view stands in
  assert.deepEqual(plan.views, [['front', 0], ['back', 1], ['left', 2], ['right', 3], ['three-quarter', 4], ['top', 5], ['bottom', 6]]);
  assert.deepEqual(plan.list, ['front', 'back', 'left', 'right', 'three-quarter', 'top', 'bottom']);
  assert.deepEqual(plan.missing, []);
});

test('planOwn: the concept is the marked picture, else three-quarter, else front, else the first view; never replaced unasked', () => {
  const opts = { hasConcept: false, list: ['front', 'back', 'left', 'right'], picked: [] };
  assert.equal(planOwn(['front', 'concept'], opts).concept, 1);
  assert.equal(planOwn(['left', 'front'], opts).concept, 1);
  assert.equal(planOwn(['left', 'top'], opts).concept, 0);
  assert.equal(planOwn(['front', 'back'], { ...opts, hasConcept: true }).concept, null);   // the draft has one: it stays
  assert.equal(planOwn(['front', 'concept'], { ...opts, hasConcept: true }).concept, 1);
});

test('planOwn: one picture marked concept is the old single button', () => {
  const plan = planOwn(['concept'], { hasConcept: false, list: ['front', 'back', 'left', 'right'], picked: [] });
  assert.equal(plan.concept, 0);
  assert.deepEqual(plan.views, []);
  assert.deepEqual(plan.missing, ['front', 'back', 'left', 'right']);
});

test('planOwn: what is still missing counts the draft\'s picks, unless a new concept clears them', () => {
  const opts = { hasConcept: true, list: ['front', 'back', 'left', 'right', 'top'], picked: ['left', 'top'] };
  const kept = planOwn(['front', 'back'], opts);
  assert.deepEqual(kept.list, ['front', 'back', 'left', 'right', 'top']);
  assert.deepEqual(kept.missing, ['right']);
  assert.deepEqual(planOwn(['front', 'back', 'concept'], opts).missing, ['left', 'right', 'top']);
});

test('planOwn refuses two pictures for one place, nothing marked, and a place it does not know', () => {
  const opts = { hasConcept: false, list: ['front', 'back', 'left', 'right'], picked: [] };
  assert.throws(() => planOwn(['front', 'front'], opts), /two pictures are marked front/);
  assert.throws(() => planOwn([null, null], opts), /say what at least one picture shows/);
  assert.throws(() => planOwn([], opts), /say what at least one picture shows/);
  assert.throws(() => planOwn(['sideways'], opts), /sideways is not a place/);
});
