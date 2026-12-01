// A repository's branch from GitHub into a folder, for the things a plugin needs that the editor can get by itself
// (one click, no git, no program started): the branch's .tar.gz is downloaded, unpacked in memory and written beside
// the folder, which it then replaces. Only plain files and folders are written, and only under that folder.
import { gunzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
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
    const parts = name.replace(/\/$/, '').split('/'), rest = parts.slice(1);
    if (name.startsWith('/') || parts.some((p) => !p || p === '.' || p === '..' || /[\\:\0]/.test(p))) refuse(`not unpacked: ${JSON.stringify(name)} leads out of the folder`);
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
