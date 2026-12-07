// What a plugin needs that the editor can get by itself, with one click: a repository's branch from GitHub (its
// .tar.gz, no git), or one file of a release (a .zip, a single program, or a Mac disk image). The download is unpacked
// beside the folder it is for, checked, and then takes that folder's place. Only plain files and folders are written,
// and only under that folder. The one program ever started is macOS's own hdiutil, to open a disk image.
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, renameSync, readdirSync, cpSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MB = 1024 * 1024, size = (n) => (n >= MB ? `${Math.round(n / MB)} MB` : `${n} bytes`);
const refuse = (text) => { throw Object.assign(new Error(text), { code: 400 }); };
/** The fields of a pax header's data: "<length> <key>=<value>\n", one after another. */
function paxOf(data) {
  const out = {}; let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at), n = space < 0 ? NaN : Number(data.toString('latin1', at, space));
    if (!(n > 0) || at + n > data.length) break;
    const field = data.toString('utf8', space + 1, at + n - 1), eq = field.indexOf('=');
    if (eq > 0) out[field.slice(0, eq)] = field.slice(eq + 1);
    at += n;
  }
  return out;
}

/** A name inside an archive as its parts, refused when it is absolute or steps out of the folder it is unpacked into. */
function partsOf(name) {
  const parts = name.replace(/\/$/, '').split('/');
  if (name.startsWith('/') || parts.some((p) => !p || p === '.' || p === '..' || /[\\:\0]/.test(p))) refuse(`not unpacked: ${JSON.stringify(name)} leads out of the folder`);
  return parts;
}

/** Unpacks a tar archive (its bytes) into `dir`, without the archive's one top folder: { files, bytes, commit }.
 *  Every name is checked before anything is written: one that leads out of the folder refuses the whole archive.
 *  Links and anything else that is not a file or a folder are left out. `commit` is the one a GitHub archive names. */
export function untar(buffer, dir, { limit = 1000 * MB } = {}) {
  const files = []; let at = 0, long = null, commit = null, bytes = 0;
  while (at + 512 <= buffer.length) {
    const head = buffer.subarray(at, at + 512);
    if (head.every((b) => b === 0)) break;
    const text = (a, b) => { const s = head.subarray(a, b), end = s.indexOf(0); return s.toString('utf8', 0, end < 0 ? s.length : end); };
    const length = parseInt(text(124, 136).trim() || '0', 8);
    if (text(257, 262) !== 'ustar' || !Number.isFinite(length) || at + 512 + length > buffer.length) refuse('not an archive this editor can unpack');
    const type = head[156] ? String.fromCharCode(head[156]) : '0', data = buffer.subarray(at + 512, at + 512 + length);
    at += 512 + Math.ceil(length / 512) * 512;
    if (type === 'g') { commit = paxOf(data).comment || commit; continue; }
    if (type === 'x') { long = paxOf(data).path || null; continue; }
    if (type === 'L') { long = data.toString('utf8').replace(/\0+$/, ''); continue; }
    const name = long ?? (text(345, 500) ? `${text(345, 500)}/${text(0, 100)}` : text(0, 100)); long = null;
    if (type !== '0' && type !== '5') continue;
    const rest = partsOf(name).slice(1);
    if (type === '5' || !rest.length) continue;   // folders are made as their files need them; a file beside the top folder is not the repository's
    bytes += length;
    if (bytes > limit) refuse(`not unpacked: larger than ${size(limit)}`);
    files.push({ path: rest, data, run: (parseInt(text(100, 108).trim() || '0', 8) & 0o111) !== 0 });
  }
  if (!files.length) refuse('not an archive this editor can unpack');
  for (const f of files) { const to = join(dir, ...f.path); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, f.data, { mode: f.run ? 0o755 : 0o644 }); }
  return { files: files.length, bytes, commit };
}

/** Downloads github.com/<repo> at a branch into `dir` (replacing it): { dir, files, bytes, commit }. The folder also
 *  gets .download.json, which says where it came from and when. `check(folder)` sees what was unpacked before it
 *  takes the place of the old folder: what it throws is the answer. A failure leaves what was there. */
export async function fetchRepo({ repo, ref = 'main', dir, fetchImpl = fetch, limit = 200 * MB, now = Date.now(), check = null }) {
  const word = '[A-Za-z0-9][A-Za-z0-9_.-]*';
  if (typeof repo !== 'string' || !new RegExp(`^${word}/${word}$`).test(repo) || repo.includes('..')) refuse('repository: owner/repository on GitHub');
  if (typeof ref !== 'string' || !new RegExp(`^${word}(/${word})*$`).test(ref) || ref.includes('..')) refuse('branch: the name of a branch');
  let res; try { res = await fetchImpl(`https://codeload.github.com/${repo}/tar.gz/refs/heads/${ref}`); } catch (e) { throw new Error(`${repo} could not be downloaded: ${e.message}`); }
  if (!res.ok) throw new Error(`${repo} could not be downloaded (GitHub answered ${res.status})`);
  const packed = Buffer.from(await res.arrayBuffer());
  if (packed.length > limit) throw new Error(`${repo} was not downloaded: larger than ${size(limit)}`);
  let raw; try { raw = gunzipSync(packed, { maxOutputLength: limit * 5 }); } catch (e) { throw new Error(`${repo} could not be unpacked: ${e.message}`); }
  const tmp = `${dir}.tmp-${process.pid}-${now}`;
  try {
    const got = untar(raw, tmp, { limit: limit * 5 });
    if (check) await check(tmp);
    writeFileSync(join(tmp, '.download.json'), `${JSON.stringify({ repo, ref, commit: got.commit, at: new Date(now).toISOString() }, null, 2)}\n`);
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dirname(dir), { recursive: true }); renameSync(tmp, dir);
    return { dir, ...got };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** Unpacks a .zip (its bytes) into `dir`: { files, bytes }. Every name is checked, and every file inflated, before
 *  anything is written. Stored and deflated files only; links are left out; a file marked to run stays so. */
export function unzip(buffer, dir, { limit = 1000 * MB } = {}) {
  const bad = () => refuse('not an archive this editor can unpack');
  let end = -1; for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i--) if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) bad();
  const count = buffer.readUInt16LE(end + 10), files = []; let at = buffer.readUInt32LE(end + 16), bytes = 0;
  if (count === 0xffff || at === 0xffffffff) bad();   // a zip64 archive: none of what this is for is that large
  for (let n = 0; n < count; n++) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) bad();
    const method = buffer.readUInt16LE(at + 10), packed = buffer.readUInt32LE(at + 20), length = buffer.readUInt32LE(at + 24), nameLength = buffer.readUInt16LE(at + 28);
    const mode = buffer.readUInt32LE(at + 38) >>> 16, local = buffer.readUInt32LE(at + 42), name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    const path = partsOf(name);
    if (name.endsWith('/') || (mode & 0o170000) === 0o120000) continue;   // a folder is made as its files need it; a link is left out
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50 || (method !== 0 && method !== 8)) bad();
    const from = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (from + packed > buffer.length) bad();
    bytes += length;
    if (bytes > limit) refuse(`not unpacked: larger than ${size(limit)}`);
    let data = buffer.subarray(from, from + packed);
    if (method === 8) { try { data = inflateRawSync(data, { maxOutputLength: Math.max(1, length) }); } catch { bad(); } }
    if (data.length !== length) bad();
    files.push({ path, data, run: (mode & 0o111) !== 0 });
  }
  if (!files.length) bad();
  for (const f of files) { const to = join(dir, ...f.path); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, f.data, { mode: f.run ? 0o755 : 0o644 }); }
  return { files: files.length, bytes };
}

/** Downloads one file of a release, github.com/<repo>/releases/download/<tag>/<asset>, into `dir` (replacing it):
 *  { dir, files, bytes }. `sha256`, when given, is what the file must be: a program is only installed as the bytes this
 *  editor was written against. `unpack`: 'zip'; 'none' (the file itself, kept under its name and allowed to run, as an
 *  AppImage is); or 'dmg', a Mac disk image, whose apps are copied out (hdiutil attaches it read-only where nothing
 *  shows it, and it is always let go of). `check(folder)` and a failure are as for fetchRepo. */
export async function fetchRelease({ repo, tag, asset, dir, unpack = 'zip', sha256 = null, fetchImpl = fetch, limit = 200 * MB, now = Date.now(), check = null, platform = process.platform,
  run = (program, args) => new Promise((done, no) => { execFile(program, args, { timeout: 120000 }, (e, out, err) => (e ? no(Object.assign(e, { stderr: err })) : done(out))); }) }) {
  const word = '[A-Za-z0-9][A-Za-z0-9_.-]*', plain = (v) => typeof v === 'string' && new RegExp(`^${word}$`).test(v) && !v.includes('..');
  if (typeof repo !== 'string' || !new RegExp(`^${word}/${word}$`).test(repo) || repo.includes('..')) refuse('repository: owner/repository on GitHub');
  if (!plain(tag)) refuse('tag: the name of a release');
  if (!plain(asset)) refuse('file: the name of one of the release\'s files');
  if (!['zip', 'none', 'dmg'].includes(unpack)) refuse('unpack: zip, none or dmg');
  if (unpack === 'dmg' && platform !== 'darwin') refuse(`${asset} was not installed: a disk image (.dmg) opens on a Mac only`);
  let res; try { res = await fetchImpl(`https://github.com/${repo}/releases/download/${tag}/${asset}`); } catch (e) { throw new Error(`${asset} could not be downloaded: ${e.message}`); }
  if (!res.ok) throw new Error(`${asset} could not be downloaded (GitHub answered ${res.status})`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > limit) throw new Error(`${asset} was not installed: larger than ${size(limit)}`);
  const got = createHash('sha256').update(bytes).digest('hex');
  if (sha256 && got !== String(sha256).toLowerCase()) throw new Error(`${asset} was not installed: it is not the file this editor expects (its SHA-256 is ${got.slice(0, 12)}…, not ${String(sha256).slice(0, 12)}…)`);
  const tmp = `${dir}.tmp-${process.pid}-${now}`, image = `${tmp}.dmg`, mount = `${tmp}.mnt`;
  try {
    let files = 1;
    if (unpack === 'zip') files = unzip(bytes, tmp, { limit: limit * 5 }).files;
    else if (unpack === 'none') { mkdirSync(tmp, { recursive: true }); writeFileSync(join(tmp, asset), bytes, { mode: 0o755 }); }
    else {
      mkdirSync(mount, { recursive: true }); mkdirSync(tmp, { recursive: true }); writeFileSync(image, bytes);
      let attached = false;
      try {
        try { await run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-noverify', '-mountpoint', mount, image]); attached = true; }
        catch (e) { throw new Error(`${asset} could not be opened: ${String(e.stderr || e.message).trim().split('\n').pop()}`); }
        const apps = readdirSync(mount, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.endsWith('.app'));
        if (!apps.length) throw new Error(`${asset} was not installed: there is no app in it`);
        for (const app of apps) cpSync(join(mount, app.name), join(tmp, app.name), { recursive: true, verbatimSymlinks: true });
        files = apps.length;
      } finally { if (attached) { try { await run('/usr/bin/hdiutil', ['detach', mount, '-force']); } catch { /* it is let go of when the computer restarts */ } } }
    }
    writeFileSync(join(tmp, '.download.json'), `${JSON.stringify({ repo, tag, asset, sha256: got, at: new Date(now).toISOString() }, null, 2)}\n`);
    if (check) await check(tmp);
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dirname(dir), { recursive: true }); renameSync(tmp, dir);
    return { dir, files, bytes: bytes.length };
  } finally { for (const left of [tmp, image, mount]) rmSync(left, { recursive: true, force: true }); }
}
