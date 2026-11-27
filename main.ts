// The entry's driver: reads every case from the input directory, answers each
// one alone with run() from solve.js, and writes the answers in order. Kept
// deliberately close to the house driver's contract (same directories, same
// file names, same answer order) so the harness runs it unchanged; the speed
// lives in solve.js, not here.
//
// The container runs `node /bot/main.ts` on node22. Outside a container the
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR variables stand in for /input and
// /output. V8's incremental marking is off before solve.js is imported, the
// same flag the house baseline runs under, so the timed work is not interrupted
// by the marker.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

setFlagsFromString('--no-incremental-marking');

/** solve.js, imported by its URL, typed by its contract. */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as {
  run: (input: unknown) => unknown;
};

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const cases = JSON.parse(readFileSync(join(INPUT_DIR, 'cases.json'), 'utf8')) as {
  id: string;
  input: unknown;
}[];

const answers: unknown[] = [];
for (const c of cases) {
  const a = run(c.input);
  // The contract is one JSON string per case. Fail loudly here, with the
  // case's id, rather than writing a wrong answers file and finding out
  // from the scorer.
  if (typeof a !== 'string') throw new Error(`case ${c.id}: run() did not return a string`);
  answers.push(a);
}

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(join(OUTPUT_DIR, 'answers.json'), JSON.stringify(answers));
