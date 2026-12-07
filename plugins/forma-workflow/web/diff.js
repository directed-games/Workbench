// The script's change from one cycle to the next, as the Build tab shows it: a line diff computed in the page.
export const MAX_DIFF_LINES = 5000;   // a script longer than this is not compared
const MAX_EDITS = 1500;               // beyond this many changed lines two scripts are shown as one taken out and one put in

/**
 * The line diff of `a` to `b` (arrays of lines) by Myers' algorithm, after the common start and end are set aside:
 * [[op, line]] with op ' ' (both), '-' (only in a) or '+' (only in b). Scripts that differ in more than MAX_EDITS lines are
 * shown as all of a taken out and all of b put in.
 */
export function lineDiff(a, b) {
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0; while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const A = a.slice(s, a.length - e), B = b.slice(s, b.length - e), mid = myers(A, B) ?? [...A.map((l) => ['-', l]), ...B.map((l) => ['+', l])];
  return [...a.slice(0, s).map((l) => [' ', l]), ...mid, ...a.slice(a.length - e).map((l) => [' ', l])];
}
function myers(a, b) {
  const n = a.length, m = b.length, max = n + m, off = max + 1, V = new Int32Array(2 * max + 3), trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    if (d > MAX_EDITS) return null;
    trace.push({ lo: off - d - 1, v: V.slice(off - d - 1, off + d + 2) });   // the values step d builds on
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1, y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      V[off + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  const out = []; let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const { lo, v } = trace[d], at = (k) => v[off + k - lo], k = x - y;
    const pk = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1, px = at(pk), py = px - pk;
    while (x > px && y > py) { out.push([' ', a[x - 1]]); x--; y--; }
    if (d > 0) out.push(x === px ? ['+', b[y - 1]] : ['-', a[x - 1]]);
    x = px; y = py;
  }
  return out.reverse();
}

