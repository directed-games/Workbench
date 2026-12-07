// The Build tab's script diff (plugins/forma-workflow/web/diff.js): a line diff whose kept and changed lines rebuild both scripts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lineDiff } from '../plugins/forma-workflow/web/diff.js';

const sides = (d) => [d.filter(([op]) => op !== '+').map(([, l]) => l), d.filter(([op]) => op !== '-').map(([, l]) => l)];

describe('the script diff', () => {
  it('marks added and removed lines and keeps the rest', () => {
    const a = ['box a', 'move a 0 0 1', 'export a'], b = ['box a', 'scale a 2', 'move a 0 0 2', 'export a'];
    const d = lineDiff(a, b);
    assert.deepEqual(d.filter(([op]) => op !== ' ').sort(), [['+', 'move a 0 0 2'], ['+', 'scale a 2'], ['-', 'move a 0 0 1']]);
    assert.deepEqual([d[0], d.at(-1)], [[' ', 'box a'], [' ', 'export a']]);
    assert.deepEqual(sides(d), [a, b]);
  });
  it('a first script is all added; the same script has no change', () => {
    assert.deepEqual(lineDiff([], ['a', 'b']), [['+', 'a'], ['+', 'b']]);
    assert.ok(lineDiff(['a', 'b'], ['a', 'b']).every(([op]) => op === ' '));
    assert.deepEqual(lineDiff(['a'], []), [['-', 'a']]);
  });
  it('random edits always rebuild both sides, with no more changes than needed by a plain LCS', () => {
    let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let t = 0; t < 200; t++) {
      const a = Array.from({ length: rnd(30) }, () => `l${rnd(6)}`), b = Array.from({ length: rnd(30) }, () => `l${rnd(6)}`);
      const d = lineDiff(a, b); assert.deepEqual(sides(d), [a, b]);
      // the fewest changes is a.length + b.length - 2 * LCS
      const L = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) L[i][j] = a[i - 1] === b[j - 1] ? L[i - 1][j - 1] + 1 : Math.max(L[i - 1][j], L[i][j - 1]);
      assert.equal(d.filter(([op]) => op !== ' ').length, a.length + b.length - 2 * L[a.length][b.length]);
    }
  });
  it('scripts that differ everywhere are shown as one taken out and one put in, quickly', () => {
    const a = Array.from({ length: 4000 }, (_, i) => `a${i}`), b = Array.from({ length: 4000 }, (_, i) => `b${i}`);
    const t = Date.now(), d = lineDiff(a, b);
    assert.deepEqual(sides(d), [a, b]); assert.ok(Date.now() - t < 3000);
  });
});
