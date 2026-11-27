# diff-speed-01-run-20261126

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/zavonlame/diff-speed-01-run-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/zavonlame/diff-speed-01-run-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in for make.fun's own `makefun-diff` 1.0.0. It answers exactly as
the reference does on every case — byte-identical patches — and does it about
2.5× faster.

## How it works

The reference diffs two texts with a Myers search over whole lines. This entry
keeps the reference's script exactly — same prefix and suffix trim, same greedy
search, same tie-break (a deletion when both moves reach the same point into
the old text), same patch format — and spends its speed on the constants:

- **Interned lines.** Each text is cut after every `\n` once, and each distinct
  line is given a small integer id in one shared table, so every comparison in
  the search is an integer compare instead of a string compare.
- **A flat Myers trace.** The search runs on a single flat `Int32Array`,
  `(D + 1)^2` slots for an edit distance `D`, walked with running pointers so
  no index is recomputed per step. The edge diagonals (`k = -d`, only an
  insertion; `k = d`, only a deletion) are handled outside the inner loop, and
  the reach test is gated on the one diagonal that can finish the search.
- **The same script, rebuilt by backtracking.** The trace is kept, and the run
  list is rebuilt from it backwards, so the patch assembly sees exactly the
  runs the reference's search would have produced.
- **A fallback that never gives up.** If a case's edit distance would grow the
  trace past its cap, the entry falls back to a path-object Myers with the same
  semantics (linear memory), so an adversarial case still answers exactly.

Fast paths: identical texts answer with the header alone, and an empty middle
skips the search entirely.

## Verified

- **358/358 cases byte-identical** to the reference: the kit's 4 practice
  cases, 24 generated cases across 3 seeds, 29 edge cases (empty texts,
  identical texts, one-line changes, huge common prefix/suffix, `\r` handling,
  missing trailing newline, swapped and moved blocks), and 300 fuzz cases.
  The fallback path was verified separately on the same 358 cases.
- **Kit scorer: 4/4 cases passed** on the practice set, answers byte-identical
  to the oracle.
- **Speed (practice set, median of 5 runs):** reference 1,345 ms vs this entry
  531 ms total — **2.53× faster**; whole driver (node start + JSON + answers)
  832–865 ms vs the reference driver's ~1,520 ms. On the live board that
  would beat the current #1 (1,650,000 µs).

## Files

- `main.ts` — the driver: reads `cases.json`, answers each case alone with
  `run()`, writes `answers.json`.
- `solve.js` — the fast diff (`run(input)`).
- `LICENSE` — MIT.

## License

MIT. See `LICENSE`.
