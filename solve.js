// A faster drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch
// of input.old into input.new, byte for byte, but with the per-step cost of the
// Myers search collapsed. The output rule is make.fun's (see the kit's
// vendor/makefun-diff/index.js for the spec); the code below is written from
// scratch in its own structure.
//
// How it is faster:
//   - Lines are interned once (Map from line text to a small integer id), so every
//     comparison in the search and in the prefix/suffix trim is one integer
//     compare instead of a string compare.
//   - The Myers search stores only integers: one flat Int32Array holds the whole
//     trace (the furthest x for every diagonal of every d), so a (d, k) step is a
//     handful of integer ops and array reads instead of allocating a path object
//     and a component object per step.
//   - The edit script is rebuilt by backtracking through that trace, which gives
//     the exact same script the reference's forward search finds (same tie-break:
//     the deletion when both candidates reach the same point; a move past either
//     text's end is no candidate; no pruning of diagonals at the edges).
//   - Identical texts short-circuit to the header alone; an empty middle skips
//     the search entirely.

/** The patch's first word, and the context lines a hunk shows. */
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/** Run kinds, as the patch writes them. */
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** When the trace would need more than this many 32-bit slots, the search falls
 *  back to the path-object form (same script, linear memory) instead of
 *  allocating a trace that could exhaust the container. */
const TRACE_SLOT_CAP = 64 * 1024 * 1024;

/** Count a text's lines without building them: '\n' count, plus a last line
 *  when the text is non-empty and does not end in one. */
function countLines(text) {
  if (text === '') return 0;
  let c = 0;
  let at = -1;
  while ((at = text.indexOf('\n', at + 1)) !== -1) c++;
  return text.charCodeAt(text.length - 1) === 10 ? c : c + 1;
}

/**
 * Cut a text into its lines and intern them. Returns { lines, ids }: lines holds
 * each line's string (with its "\n", except a last line without one), ids the
 * matching integer per line, and table the id for each distinct line string.
 */
function tokenize(text) {
  const lines = [];
  const ids = [];
  const table = new Map();
  let nextId = 0;
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl + 1;
    const line = text.slice(start, end);
    let id = table.get(line);
    if (id === undefined) {
      id = nextId++;
      table.set(line, id);
    }
    lines.push(line);
    ids.push(id);
    start = end;
  }
  return { lines, ids: Int32Array.from(ids), table };
}

/** Intern the second text's lines against the first text's table, so equal lines
 *  in both texts share one id. */
function tokenizeInto(text, table, nextId) {
  const lines = [];
  const ids = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl + 1;
    const line = text.slice(start, end);
    let id = table.get(line);
    if (id === undefined) {
      id = nextId++;
      table.set(line, id);
    }
    lines.push(line);
    ids.push(id);
    start = end;
  }
  return { lines, ids: Int32Array.from(ids), nextId };
}

// ---------------------------------------------------------------- the search

/**
 * The edit-script runs of the middle slices a (old) into b (new): [{ kind,
 * count }] in order, kind one of KEEP/DELETE/INSERT. The trace form below is
 * used unless the trace would grow past TRACE_SLOT_CAP, in which case the
 * path-object form takes over; both return the reference's script.
 */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];
  return traceRuns(a, b, n, m);
}

/**
 * Myers's greedy search with a flat integer trace. V_d lives at trace[d*d],
 * indexed by k + d; a slot holds the furthest old-lines-consumed x on that
 * diagonal after d edits (or -1 when the diagonal has no candidate). The first
 * diagonal, in increasing k order, whose snake reaches both ends wins.
 *
 * The loop is kept tight on purpose: the two edge diagonals (k = -d, only an
 * insertion can reach them; k = d, only a deletion) are handled outside the
 * inner loop, and inside it the trace is walked with running pointers so no
 * index is recomputed per step.
 */
function traceRuns(a, b, n, m) {
  // The trace starts big: a case of this size reaches (D + 1)^2 slots,
  // about sixteen million, so the array is allocated once at that size
  // instead of doubling and copying its way up to it. Pages are only
  // faulted in where a row is actually written, so a small case pays for a
  // small case, and the array stays below the cap that triggers the fallback.
  const maxD = n + m;
  let cap = 16 * 1024 * 1024;
  let trace = new Int32Array(cap);
  const grow = (need) => {
    if (need <= cap) return true;
    if (need > TRACE_SLOT_CAP) return false;
    let next = cap;
    while (next < need) next *= 2;
    const grown = new Int32Array(next);
    grown.set(trace.subarray(0, cap));
    trace = grown;
    cap = next;
    return true;
  };

  // d = 0: the opening snake from the first lines.
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  if (!grow(1)) return pathRuns(a, b, n, m);
  trace[0] = x;
  if (x === n && y === m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let wonD = -1;
  let wonK = 0;
  // Only the diagonal n - m can reach both ends (y = x - k, so x = n and
  // y = m need k = n - m); the reach test is gated on it.
  const winK = n - m;
  for (let d = 1; d <= maxD; d++) {
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    if (!grow(base + 2 * d + 1)) return pathRuns(a, b, n, m);
    // The edge diagonals: k = -d has no deletion candidate (k - 1 is past
    // the previous row), k = d has no insertion candidate.
    let k = -d;
    {
      const up = trace[prev + 0];
      let xx = -1;
      if (up !== -1 && up - 1 - k < m) {
        xx = up;
        let yy = xx - k;
        if (xx < n && yy < m && a[xx] === b[yy]) {
          const maxS = n - xx < m - yy ? n - xx : m - yy;
          let s = 1;
          while (s < maxS && a[xx + s] === b[yy + s]) s++;
          xx += s;
          yy += s;
        }
        if (k === winK && xx === n) {
          wonD = d;
          wonK = k;
        }
      }
      trace[base] = xx;
    }
    if (wonD !== -1) break;
    // Interior diagonals: both candidates are in the previous row's range,
    // so the running pointers need no bounds checks, only the -1 test for a
    // diagonal the previous step left without a candidate. The step's x is
    // the larger of the two candidates (the deletion's down + 1, the
    // insertion's up) — the deletion when both reach one point, and the
    // backtrack recomputes that choice from the same trace, so the value
    // alone is enough here.
    let slot = base + 2;
    let pDown = prev;
    let pUp = prev + 2;
    for (k = -d + 2; k <= d - 2; k += 2) {
      const down = trace[pDown];
      const up = trace[pUp];
      pDown += 2;
      pUp += 2;
      const delX = down !== -1 && down < n ? down + 1 : -1;
      const insX = up !== -1 && up - 1 - k < m ? up : -1;
      let xx = delX > insX ? delX : insX;
      if (xx !== -1) {
        let yy = xx - k;
        if (xx < n && yy < m && a[xx] === b[yy]) {
          const maxS = n - xx < m - yy ? n - xx : m - yy;
          let s = 1;
          while (s < maxS && a[xx + s] === b[yy + s]) s++;
          xx += s;
          yy += s;
        }
        if (k === winK && xx === n) {
          wonD = d;
          wonK = k;
        }
      }
      trace[slot] = xx;
      slot += 2;
      if (wonD !== -1) break;
    }
    if (wonD !== -1) break;
    k = d;
    {
      const down = trace[prev + 2 * d - 2];
      let xx = -1;
      if (down !== -1 && down < n) {
        xx = down + 1;
        let yy = xx - k;
        if (xx < n && yy < m && a[xx] === b[yy]) {
          const maxS = n - xx < m - yy ? n - xx : m - yy;
          let s = 1;
          while (s < maxS && a[xx + s] === b[yy + s]) s++;
          xx += s;
          yy += s;
        }
        if (k === winK && xx === n) {
          wonD = d;
          wonK = k;
        }
      }
      trace[base + 2 * d] = xx;
    }
    if (wonD !== -1) break;
  }
  if (wonD === -1) throw new Error('diff-speed: the search ended without reaching both ends');

  // Backtrack from the end: at each d the choice is recomputed from the
  // (d-1) trace exactly as the forward pass made it, the snake before the edit
  // step is the run of equal lines ending at the pre-edit point, and the edit
  // step itself is the one line the choice consumed.
  const rev = [];
  let cx = n;
  let cy = m;
  let k = wonK;
  for (let d = wonD; d >= 1; d--) {
    const prev = (d - 1) * (d - 1);
    const down = k - 1 >= -(d - 1) && k - 1 <= d - 1 ? trace[prev + (k - 1) + (d - 1)] : -1;
    const up = k + 1 >= -(d - 1) && k + 1 <= d - 1 ? trace[prev + (k + 1) + (d - 1)] : -1;
    const canRemove = down !== -1 && down < n;
    const canAdd = up !== -1 && up - 1 - k < m;
    const byDeletion = canRemove && (!canAdd || down >= up - 1);
    // The snake's start: right after the edit step.
    const sx = byDeletion ? down + 1 : up;
    const snake = cx - sx;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    if (byDeletion) {
      rev.push({ kind: DELETE, count: 1 });
      cx = sx - 1;
      cy = sx - k;
      k = k - 1;
    } else {
      rev.push({ kind: INSERT, count: 1 });
      cx = sx;
      cy = sx - k - 1;
      k = k + 1;
    }
  }
  if (cx > 0) rev.push({ kind: KEEP, count: cx });
  rev.reverse();
  // Merge neighbouring runs of one kind (two edits of a kind with no kept line
  // between them are one run, as in the reference's component list).
  const runs = [];
  for (const r of rev) {
    const last = runs.at(-1);
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/**
 * The same search in the reference's path-object form: one path object per
 * diagonal, each carrying its run list as a linked chain. Same script, linear
 * memory; used only when the trace would grow too large.
 */
function pathRuns(a, b, n, m) {
  const maxEdit = n + m;
  const offset = maxEdit + 1;
  const best = new Array(2 * maxEdit + 3);
  const addToPath = (path, kind, inc) => {
    const last = path.last;
    if (last !== undefined && last.kind === kind) {
      return { x: path.x + inc, last: { count: last.count + 1, kind, prev: last.prev } };
    }
    return { x: path.x + inc, last: { count: 1, kind, prev: last } };
  };
  // The path extended along its diagonal over every line equal in both: x and
  // y are the last lines consumed (-1 for none), so the snake tests the next
  // lines, x + 1 and y + 1, exactly as the reference's extractCommon does.
  const snake = (path, k) => {
    let x = path.x;
    let y = x - k;
    let common = 0;
    while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) {
      x++;
      y++;
      common++;
    }
    if (common > 0) path.last = { count: common, kind: KEEP, prev: path.last };
    path.x = x;
    return y;
  };
  best[offset] = { x: -1, last: undefined };
  // The opening snake, from "no line consumed".
  {
    const path = best[offset];
    const y = snake(path, 0);
    if (path.x + 1 >= n && y + 1 >= m) return runsOf(path.last);
  }
  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const removePath = best[offset + k - 1];
      const addPath = best[offset + k + 1];
      if (removePath !== undefined) best[offset + k - 1] = undefined;
      // x here is the old position (-1 for none); the candidate further into
      // the old text wins, the deletion when both reach one point.
      const canRemove = removePath !== undefined && removePath.x + 1 < n;
      const canAdd = addPath !== undefined && addPath.x - k < m;
      if (!canRemove && !canAdd) {
        best[offset + k] = undefined;
        continue;
      }
      const byDeletion = canRemove ? removePath.x + 1 : -2;
      const byInsertion = canAdd ? addPath.x : -2;
      const path = byDeletion >= byInsertion ? addToPath(removePath, DELETE, 1) : addToPath(addPath, INSERT, 0);
      const y = snake(path, k);
      if (path.x + 1 >= n && y + 1 >= m) return runsOf(path.last);
      best[offset + k] = path;
    }
  }
  throw new Error('diff-speed: the search ended without reaching both ends');
}

/** The runs a linked run chain names, oldest first. */
function runsOf(last) {
  const runs = [];
  for (let c = last; c !== undefined; c = c.prev) runs.push({ kind: c.kind, count: c.count });
  return runs.reverse();
}

// ---------------------------------------------------------------- the patch

/** A line as the patch writes it: its op, the line, a newline, and "%" on a
 *  line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of oldText into newText, as a string. */
export function diffPatch(oldText, newText) {
  if (typeof oldText !== 'string' || typeof newText !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  if (oldText === newText) {
    const n = countLines(oldText);
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const first = tokenize(oldText);
  const second = tokenizeInto(newText, first.table, first.table.size);
  const a = first.lines;
  const b = second.lines;
  const ai = first.ids;
  const bi = second.ids;
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(ai.subarray(prefix, n - suffix), bi.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const firstC = h[0];
    const lastC = h.at(-1);
    const oldStart = Math.max(0, firstC.o - CONTEXT);
    const newStart = firstC.p - (firstC.o - oldStart);
    const after = Math.min(CONTEXT, n - (lastC.o + lastC.dels));
    const oldEnd = lastC.o + lastC.dels + after;
    const newEnd = lastC.p + lastC.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}

/** The entry point: the driver's run(input) for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  return diffPatch(input.old, input.new);
}
