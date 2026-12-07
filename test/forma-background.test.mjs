// The plain-background check of a build's references (plugins/forma-workflow/background.mjs): forma-ref scores a model's
// outline against each view's, so a shaded backdrop or a floor in the pictures makes the scores meaningless.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { png } from './match-fixtures.mjs';
import { BACKGROUND, backgroundWarning, decodePng } from '../plugins/forma-workflow/background.mjs';

const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];
const box = (x, y, w, h) => x > w * 0.3 && x < w * 0.7 && y > h * 0.3 && y < h * 0.7;
/** A plain, even background (a light grey) with a dark subject in the middle. */
const plain = (w = 96, h = 64) => png(w, h, (x, y) => (box(x, y, w, h) ? [40, 50, 60] : [238, 238, 238]));
/** A studio backdrop: light at the top, shading down, then a floor the subject stands on. */
const studio = (w = 96, h = 64) => png(w, h, (x, y) => (box(x, y, w, h) ? [40, 50, 60] : y > h * 0.72 ? [120, 110, 100] : [250 - Math.round(y * 1.2), 250 - Math.round(y * 1.2), 252 - Math.round(y * 1.2)]));

describe('plain backgrounds', () => {
  let top;
  before(() => { top = mkdtempSync(join(tmpdir(), 'nfgames-bg-')); });
  after(() => rmSync(top, { recursive: true, force: true }));
  const set = (name, make, only = VIEWS) => { const d = join(top, name); mkdirSync(d); for (const v of only) writeFileSync(join(d, `${v}.png`), make()); return d; };

  it('decodes an 8-bit PNG, every filter, to its pixels', () => {
    // a 3 x 2 RGB picture with filters Sub and Up, written by hand
    const head = Buffer.alloc(13); head.writeUInt32BE(3, 0); head.writeUInt32BE(2, 4); head[8] = 8; head[9] = 2;
    const raw = Buffer.from([1, 10, 20, 30, 5, 5, 5, 5, 5, 5, 2, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
    const crcless = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]); };
    const file = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crcless('IHDR', head), crcless('IDAT', deflateSync(raw)), crcless('IEND', Buffer.alloc(0))]);
    return decodePng(file).then((p) => {
      assert.equal(p.width, 3); assert.equal(p.height, 2); assert.equal(p.channels, 3);
      assert.deepEqual([...p.data], [10, 20, 30, 15, 25, 35, 20, 30, 40, 11, 21, 31, 15, 25, 35, 20, 30, 40]);
    });
  });

  it('plain, even views: no warning', async () => {
    assert.equal(await backgroundWarning(set('plain', plain)), null);
  });

  it('a shaded backdrop with a floor in any view: the warning, in plain words', async () => {
    assert.equal(BACKGROUND, 'The backgrounds are not plain (shading or a floor): the scores will not be reliable. Use views on a plain, even background.');
    assert.equal(await backgroundWarning(set('studio', studio)), BACKGROUND);
    const one = set('one', plain); writeFileSync(join(one, 'left.png'), studio());
    assert.equal(await backgroundWarning(one), BACKGROUND, 'one view is enough');
  });

  it('what cannot be read gives no warning: no views, a picture that is not a PNG, a link', async () => {
    assert.equal(await backgroundWarning(join(top, 'nowhere')), null);
    const bad = set('bad', () => Buffer.from('not a png'));
    assert.equal(await backgroundWarning(bad), null);
    const only = set('concept-only', studio, []); writeFileSync(join(only, 'concept.png'), studio());
    assert.equal(await backgroundWarning(only), null, 'the concept is not a view that is scored');
  });
});
