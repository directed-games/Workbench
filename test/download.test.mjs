import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdtempSync, existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { untar, fetchRepo, unzip, fetchRelease } from '../src/download.mjs';
import { zipOf } from './helpers.mjs';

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

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('unzip writes stored and deflated files, keeps what may run, and leaves links out', () => {
  const dir = join(temp(), 'out');
  const got = unzip(zipOf({ 'tool.exe': { data: 'MZ program', mode: 0o755 }, 'imageformats/': null, 'imageformats/q.dll': { data: 'x'.repeat(5000), deflate: true }, 'readme.txt': 'hello', 'link': { data: '/etc/passwd', mode: 0o120777 } }), dir);
  assert.equal(got.files, 3);
  assert.equal(readFileSync(join(dir, 'tool.exe'), 'utf8'), 'MZ program'); assert.equal(readFileSync(join(dir, 'imageformats', 'q.dll'), 'utf8'), 'x'.repeat(5000));
  assert.deepEqual(readdirSync(dir).sort(), ['imageformats', 'readme.txt', 'tool.exe']);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'tool.exe')).mode & 0o111, 0o111);
});

test('unzip refuses a name that leads out of the folder, an archive that is not one, and one larger than the limit, writing nothing', () => {
  const root = temp();
  for (const bad of ['../escaped.txt', 'a/../../escaped.txt', '/etc/x', 'a\\..\\b', 'C:/x']) {
    const to = join(root, `bad-${Math.random().toString(36).slice(2)}`);
    assert.throws(() => unzip(zipOf({ 'ok.txt': 'ok', [bad]: 'x' }), to), /leads out of the folder/, bad);
    assert.equal(existsSync(to), false, bad);
  }
  assert.equal(existsSync(join(root, 'escaped.txt')), false);
  assert.throws(() => unzip(Buffer.from('PK this is not a zip archive, only something that begins like one'), join(root, 'junk')), /not an archive/);
  assert.throws(() => unzip(zipOf({ 'big.bin': { data: 'x'.repeat(5000), deflate: true } }), join(root, 'big'), { limit: 1000 }), /larger than/);
  assert.equal(existsSync(join(root, 'big')), false);
});

test('fetchRelease downloads one file of a release, checks it against its SHA-256, unpacks it and replaces the folder', async () => {
  const dir = join(temp(), 'storage', 'tool'), asked = [], zip = zipOf({ 'tool.exe': { data: 'MZ', mode: 0o755 } });
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'old.txt'), 'old');
  const fetchImpl = async (url) => { asked.push(url); return new Response(zip); };
  const base = { repo: 'someone/tool', tag: '1.2.0', asset: 'tool-1.2.0-win.zip', unpack: 'zip', dir, fetchImpl };
  await assert.rejects(fetchRelease({ ...base, sha256: sha(Buffer.from('another file')) }), /tool-1\.2\.0-win\.zip was not installed: it is not the file this editor expects/);
  assert.deepEqual(readdirSync(dir), ['old.txt']);
  const got = await fetchRelease({ ...base, sha256: sha(zip) });
  assert.equal(asked[0], 'https://github.com/someone/tool/releases/download/1.2.0/tool-1.2.0-win.zip');
  assert.deepEqual(readdirSync(dir).sort(), ['.download.json', 'tool.exe']); assert.equal(got.dir, dir);
  assert.equal(JSON.parse(readFileSync(join(dir, '.download.json'), 'utf8')).tag, '1.2.0');
  // a single file (an AppImage) is kept under its own name, and may run
  const one = await fetchRelease({ ...base, asset: 'tool-1.2.0.AppImage', unpack: 'none', fetchImpl: async () => new Response(Buffer.from('ELF')) });
  assert.deepEqual(readdirSync(one.dir).sort(), ['.download.json', 'tool-1.2.0.AppImage']);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'tool-1.2.0.AppImage')).mode & 0o111, 0o111);
  for (const bad of [{ repo: '../x' }, { tag: '../1' }, { asset: '../a.zip' }, { asset: 'a/b.zip' }, { unpack: 'rar' }]) await assert.rejects(fetchRelease({ ...base, ...bad }), /repository|tag|file|unpack/);
  await assert.rejects(fetchRelease({ ...base, fetchImpl: async () => new Response('no', { status: 404 }) }), /tool-1\.2\.0-win\.zip could not be downloaded \(GitHub answered 404\)/);
  await assert.rejects(fetchRelease({ ...base, check: () => { throw new Error('the program is not in it'); } }), /the program is not in it/);
  assert.deepEqual(readdirSync(join(dir, '..')), ['tool'], 'no temporary folder is left');
});

test('fetchRelease opens a Mac disk image with hdiutil, copies the app out of it, and always lets go of the image', async () => {
  const dir = join(temp(), 'tool'), ran = [];
  // a stand-in for hdiutil: attaching "mounts" an app and a link to /Applications, as a disk image holds them
  const run = (program, args) => {
    ran.push([program, args[0]]);
    if (args[0] !== 'attach') return;
    const at = args[args.indexOf('-mountpoint') + 1]; assert.ok(existsSync(args[args.length - 1]), 'the image is on disk when it is attached');
    mkdirSync(join(at, 'tool.app', 'Contents', 'MacOS'), { recursive: true }); writeFileSync(join(at, 'tool.app', 'Contents', 'MacOS', 'tool'), 'Mach-O', { mode: 0o755 });
    if (process.platform !== 'win32') symlinkSync('/Applications', join(at, 'Applications'));
  };
  const base = { repo: 'someone/tool', tag: '1.2.0', asset: 'tool-1.2.0.dmg', unpack: 'dmg', dir, fetchImpl: async () => new Response(Buffer.from('a disk image')), platform: 'darwin', run };
  await fetchRelease(base);
  assert.deepEqual(ran, [['/usr/bin/hdiutil', 'attach'], ['/usr/bin/hdiutil', 'detach']]);
  assert.equal(readFileSync(join(dir, 'tool.app', 'Contents', 'MacOS', 'tool'), 'utf8'), 'Mach-O');
  assert.deepEqual(readdirSync(dir).sort(), ['.download.json', 'tool.app']);
  assert.deepEqual(readdirSync(join(dir, '..')), ['tool'], 'the image and its mount point are gone');
  ran.length = 0;
  await assert.rejects(fetchRelease({ ...base, check: () => { throw new Error('not the app'); } }), /not the app/);
  assert.deepEqual(ran.map((r) => r[1]), ['attach', 'detach']);
  await assert.rejects(fetchRelease({ ...base, run: (program, args) => { if (args[0] === 'attach') throw new Error('hdiutil: attach failed - image not recognized'); } }), /could not be opened: hdiutil: attach failed/);
  await assert.rejects(fetchRelease({ ...base, platform: 'win32' }), /a disk image \(\.dmg\) opens on a Mac only/);
  assert.equal(readFileSync(join(dir, 'tool.app', 'Contents', 'MacOS', 'tool'), 'utf8'), 'Mach-O'); assert.deepEqual(readdirSync(join(dir, '..')), ['tool']);
});
