import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { untar, fetchRepo } from '../src/download.mjs';

/** One tar entry: a 512-byte ustar header and the data, padded to 512. */
function entry(name, data = '', type = '0', link = '') {
  const body = Buffer.from(data), head = Buffer.alloc(512);
  head.write(name, 0, 100, 'utf8'); head.write('0000644\0', 100); head.write('0000000\0', 108); head.write('0000000\0', 116);
  head.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124); head.write('00000000000\0', 136); head.write('        ', 148);
  head.write(type, 156); head.write(link, 157, 100); head.write('ustar\0' + '00', 257);
  let sum = 0; for (const b of head) sum += b;
  head.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tar = (...entries) => Buffer.concat([...entries, Buffer.alloc(1024)]);
const pax = (fields) => Object.entries(fields).map(([k, v]) => { const rest = ` ${k}=${v}\n`; let n = rest.length + 1; while (String(n).length + rest.length !== n) n = String(n).length + rest.length; return `${n}${rest}`; }).join('');
const temp = () => mkdtempSync(join(tmpdir(), 'nf-download-'));

test('untar writes the files under the archive\'s top folder, and reads the commit from its header', () => {
  const dir = join(temp(), 'out');
  const got = untar(tar(entry('pax_global_header', pax({ comment: 'abc123def' }), 'g'), entry('repo-main/', '', '5'), entry('repo-main/SKILL.md', 'name: x\n'), entry('repo-main/forge/', '', '5'), entry('repo-main/forge/run.py', 'print(1)\n')), dir);
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), 'name: x\n');
  assert.equal(readFileSync(join(dir, 'forge', 'run.py'), 'utf8'), 'print(1)\n');
  assert.deepEqual({ files: got.files, commit: got.commit }, { files: 2, commit: 'abc123def' });
});

test('untar takes a long name from the header before the file, and a file whose folder was never listed', () => {
  const dir = join(temp(), 'out'), long = `repo-main/${'deep/'.repeat(30)}file.txt`;
  untar(tar(entry('PaxHeader', pax({ path: long }), 'x'), entry('repo-main/short', 'long one'), entry('repo-main/a/b/c.txt', 'c')), dir);
  assert.equal(readFileSync(join(dir, ...'deep/'.repeat(30).split('/').filter(Boolean), 'file.txt'), 'utf8'), 'long one');
  assert.equal(readFileSync(join(dir, 'a', 'b', 'c.txt'), 'utf8'), 'c');
});

test('untar leaves links out, and refuses a name that leads out of the folder before writing anything', () => {
  const root = temp(), dir = join(root, 'out');
  untar(tar(entry('repo-main/real.txt', 'r'), entry('repo-main/link', '', '2', '/etc/passwd'), entry('repo-main/hard', '', '1', 'repo-main/real.txt')), dir);
  assert.deepEqual(readdirSync(dir), ['real.txt']);
  for (const bad of ['repo-main/../../escaped.txt', 'repo-main/a/../../../escaped.txt', 'repo-main//etc/x', 'repo-main/a\\..\\b']) {
    const to = join(root, `bad-${Math.random().toString(36).slice(2)}`);
    assert.throws(() => untar(tar(entry('repo-main/ok.txt', 'ok'), entry(bad, 'x')), to), /leads out of the folder/, bad);
    assert.equal(existsSync(to), false, `${bad}: nothing is written`);
  }
  assert.equal(existsSync(join(root, 'escaped.txt')), false);
  assert.throws(() => untar(Buffer.from('this is not a tar archive at all'), join(root, 'junk')), /not an archive/);
  assert.throws(() => untar(tar(entry('repo-main/big.bin', 'x'.repeat(2000))), join(root, 'big'), { limit: 1000 }), /larger than/);
  assert.equal(existsSync(join(root, 'big')), false);
});

test('fetchRepo downloads a repository\'s branch from GitHub into a folder, replacing what was there', async () => {
  const dir = join(temp(), 'storage', 'thing'), asked = [];
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'old.txt'), 'old');
  const archive = gzipSync(tar(entry('pax_global_header', pax({ comment: 'feedbeef' }), 'g'), entry('thing-main/pipeline.json', '{}')));
  const fetchImpl = async (url) => { asked.push(url); return new Response(archive, { status: 200 }); };
  const got = await fetchRepo({ repo: 'someone/thing', dir, fetchImpl });
  assert.deepEqual(asked, ['https://codeload.github.com/someone/thing/tar.gz/refs/heads/main']);
  assert.deepEqual(readdirSync(dir).sort(), ['.download.json', 'pipeline.json']);
  assert.equal(got.commit, 'feedbeef'); assert.equal(got.dir, dir);
  const kept = JSON.parse(readFileSync(join(dir, '.download.json'), 'utf8'));
  assert.equal(kept.repo, 'someone/thing'); assert.equal(kept.commit, 'feedbeef');
  assert.deepEqual(readdirSync(join(dir, '..')), ['thing'], 'no temporary folder is left');
});

test('fetchRepo refuses a name that is not owner/repository, says when GitHub does not answer, and then leaves the old folder', async () => {
  const dir = join(temp(), 'thing');
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'old.txt'), 'old');
  await assert.rejects(fetchRepo({ repo: '../x', dir, fetchImpl: async () => new Response('') }), /owner\/repository/);
  await assert.rejects(fetchRepo({ repo: 'a/b', ref: '../../x', dir, fetchImpl: async () => new Response('') }), /branch/);
  await assert.rejects(fetchRepo({ repo: 'a/b', dir, fetchImpl: async () => new Response('no', { status: 404 }) }), /a\/b could not be downloaded \(GitHub answered 404\)/);
  await assert.rejects(fetchRepo({ repo: 'a/b', dir, fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } }), /a\/b could not be downloaded: getaddrinfo ENOTFOUND/);
  await assert.rejects(fetchRepo({ repo: 'a/b', dir, fetchImpl: async () => new Response(gzipSync(Buffer.from('junk junk junk'))) }), /not an archive/);
  await assert.rejects(fetchRepo({ repo: 'a/b', dir, fetchImpl: async () => new Response(Buffer.from('not gzip')) }), /could not be unpacked/);
  await assert.rejects(fetchRepo({ repo: 'a/b', dir, limit: 10, fetchImpl: async () => new Response(Buffer.alloc(100)) }), /larger than/);
  const archive = gzipSync(tar(entry('thing-main/a.txt', 'a')));
  await assert.rejects(fetchRepo({ repo: 'a/b', dir, fetchImpl: async () => new Response(archive), check: (folder) => { if (existsSync(join(folder, 'a.txt'))) throw new Error('not what was wanted'); } }), /not what was wanted/);
  assert.deepEqual(readdirSync(join(dir, '..')), ['thing']); assert.equal(readFileSync(join(dir, 'old.txt'), 'utf8'), 'old');
  rmSync(dir, { recursive: true });
});
