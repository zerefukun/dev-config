/**
 * The coverage floor of a suite run as shards: a leg runs its part with the
 * floor left off, and the `test` job grades the floor once over every leg's
 * coverage joined per file. docs/gates/test-suite.md has the argument.
 */
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { isObject, type Problem, record, type Verdict } from "../_lib/gate.ts";

/** The share of a file's lines and of its functions a run must reach, each from 0 to 1. */
interface Floor {
  readonly lines: number;
  readonly functions: number;
}

/**
 * What bun 1.4.3 reads `[test] coverageThreshold` as, probed: a number is the
 * floor for both; a table names either and takes 0.9 for the other, which is
 * bun's own default; an empty table, or no key, is no floor. `statements` is
 * accepted and graded by nothing, so it is not read here either.
 */
const UNNAMED = 0.9;

function floorIn(bunfig: unknown): Floor | undefined {
  const test = isObject(bunfig) ? bunfig["test"] : undefined;
  const threshold = isObject(test) ? test["coverageThreshold"] : undefined;
  if (typeof threshold === "number") return { lines: threshold, functions: threshold };
  if (!isObject(threshold) || Object.keys(threshold).length === 0) return undefined;
  const named = (key: string): number => {
    const value = threshold[key];
    if (value === undefined) return UNNAMED;
    if (typeof value !== "number") {
      throw new Error(
        `bunfig.toml's coverageThreshold.${key} is ${JSON.stringify(value)}, not a number`,
      );
    }
    return value;
  };
  return { lines: named("lines"), functions: named("functions") };
}

/** `i/n`, with `i` from 1 to `n`. */
function shardOf(text: string): { readonly index: number; readonly count: number } {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(text);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (match === null || index > count) {
    throw new Error(`shard reads "${text}" — it takes i/n, with i a whole number from 1 to n`);
  }
  return { index, count };
}

/**
 * Readies one leg in `leg`: `floor.json`, the floor the repo declares, and,
 * where the working directory has a `bunfig.toml`, `bunfig.toml`, that file
 * with the floor taken out and every other key kept, for the leg to run under
 * as `--config`. bun has no flag that switches a declared floor off, and under
 * `--coverage` it fails a leg on any file its part of the suite leaves under
 * the floor.
 */
export async function readyLeg(
  workingDirectory: string,
  shard: string,
  leg: string,
): Promise<void> {
  shardOf(shard);
  await mkdir(leg, { recursive: true });
  const file = Bun.file(join(workingDirectory, "bunfig.toml"));
  if (!(await file.exists())) {
    await Bun.write(join(leg, "floor.json"), JSON.stringify(null));
    return;
  }
  const bunfig = record(Bun.TOML.parse(await file.text()));
  const floor = floorIn(bunfig);
  const test = bunfig["test"];
  if (isObject(test)) delete test["coverageThreshold"];
  await Bun.write(join(leg, "bunfig.toml"), Bun.TOML.stringify(bunfig));
  await Bun.write(join(leg, "floor.json"), JSON.stringify(floor ?? null));
}

/** One file of one leg's lcov. */
interface Covered {
  /** Each instrumented line, and whether the run reached it. */
  readonly lines: ReadonlyMap<number, boolean>;
  readonly functionsFound: number;
  readonly functionsHit: number;
}

/**
 * The records bun's lcov writes: `SF`, `FNF`, `FNH`, a `DA` per instrumented
 * line, `LF`, `LH`. bun writes no `FN` or `FNDA`, so which functions a run
 * reached is not in the file, only how many. The totals are checked against
 * the lines, so a file of another writer's shape is refused rather than read.
 */
function lcovFiles(text: string): Map<string, Covered> {
  const files = new Map<string, Covered>();
  for (const block of text.split("end_of_record")) {
    const fields = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes(":"));
    if (fields.length === 0) continue;
    const lines = new Map<number, boolean>();
    const totals = new Map<string, string>();
    for (const field of fields) {
      const at = field.indexOf(":");
      const [key, value] = [field.slice(0, at), field.slice(at + 1)];
      if (key === "DA") {
        const [line, hits] = value.split(",").map(Number);
        if (line === undefined || hits === undefined || Number.isNaN(line) || Number.isNaN(hits)) {
          throw new Error(`lcov line "${field}" is not DA:<line>,<hits>`);
        }
        lines.set(line, (lines.get(line) ?? false) || hits > 0);
      } else {
        totals.set(key, value);
      }
    }
    const source = totals.get("SF");
    const count = (key: string): number => {
      const value = Number(totals.get(key));
      if (!Number.isInteger(value)) throw new Error(`lcov for ${source ?? "a file"} has no ${key}`);
      return value;
    };
    if (source === undefined) throw new Error("an lcov record names no SF");
    const reached = [...lines.values()].filter(Boolean).length;
    if (count("LF") !== lines.size || count("LH") !== reached || count("FNH") > count("FNF")) {
      throw new Error(`lcov for ${source} has totals its lines do not add up to`);
    }
    files.set(source, { lines, functionsFound: count("FNF"), functionsHit: count("FNH") });
  }
  return files;
}

/** One leg as its artifact holds it. */
export interface Leg {
  readonly shard: string;
  readonly floor: Floor | undefined;
  readonly files: ReadonlyMap<string, Covered>;
}

/** A share as the step prints it. */
function percent(part: number, whole: number): string {
  return `${((whole === 0 ? 1 : part / whole) * 100).toFixed(2)}%`;
}

/** Line numbers as runs, `3-5, 9`. */
function runs(numbers: readonly number[]): string {
  const spans: string[] = [];
  let start = numbers[0];
  let end = start;
  for (const number of [...numbers.slice(1), undefined]) {
    if (number !== undefined && end !== undefined && number === end + 1) {
      end = number;
      continue;
    }
    if (start !== undefined) spans.push(start === end ? `${start}` : `${start}-${end}`);
    start = number;
    end = number;
  }
  return spans.join(", ");
}

/**
 * The floor over every leg, per file, by bun's rule: a file fails where the
 * lines or the functions it reached, over those it has, are under the floor,
 * and a file with none of one is not under it.
 *
 * Which lines and functions bun instruments depends on what the run compiled
 * (probed, 1.4.3): a nested function counts only once its parent has run, and
 * a function left uncompiled is one block whose lines a compiled one splits,
 * so a file loaded and never called lists a line a fuller run drops. A line
 * is therefore one every leg that loaded the file instruments, reached where
 * any leg reached it, which is the whole run's reading of it.
 *
 * Functions cannot be joined, because bun reports how many a run reached and
 * not which. The legs' largest count is the file's, the most any one leg
 * reached is the least the suite reached, and the sum, at most the count, is
 * the most. A file fails only when even the most is under the floor. One
 * whose floor falls between the two is named in the note and passes: which
 * test files share a leg moves with every `--timings` file, so a verdict on
 * that band would change between runs of one tree.
 */
export function graded(legs: readonly Leg[]): Verdict {
  const [first] = legs;
  if (first === undefined) throw new Error("no leg's coverage to grade");
  const floor = first.floor;
  const disagree = legs.filter((leg) => JSON.stringify(leg.floor) !== JSON.stringify(floor));
  if (disagree.length > 0) {
    throw new Error(
      `the legs declare different floors (${legs.map((leg) => `${leg.shard}: ${JSON.stringify(leg.floor)}`).join(", ")}), and every leg checks out the one commit`,
    );
  }
  if (floor === undefined) {
    return { note: `no coverage floor declared, over ${legs.length} legs`, problems: [] };
  }

  const sources = [...new Set(legs.flatMap((leg) => [...leg.files.keys()]))].toSorted();
  const problems: Problem[] = [];
  const band: string[] = [];
  for (const file of sources) {
    const seen = legs.flatMap((leg) => {
      const covered = leg.files.get(file);
      return covered === undefined ? [] : [covered];
    });
    const lines = new Map<number, boolean>();
    for (const line of new Set(seen.flatMap((covered) => [...covered.lines.keys()]))) {
      if (seen.every((covered) => covered.lines.has(line))) {
        lines.set(
          line,
          seen.some((covered) => covered.lines.get(line) === true),
        );
      }
    }
    const reached = [...lines.values()].filter(Boolean).length;
    if (lines.size > 0 && reached / lines.size < floor.lines) {
      const missed = [...lines]
        .filter(([, hit]) => !hit)
        .map(([line]) => line)
        .toSorted((a, b) => a - b);
      problems.push({
        file,
        message: `${percent(reached, lines.size)} of its lines are covered across the legs, under the floor's ${percent(floor.lines, 1)}: a test reaching lines ${runs(missed)} lifts it`,
      });
    }

    const functions = Math.max(...seen.map((covered) => covered.functionsFound));
    if (functions === 0) continue;
    const least = Math.max(...seen.map((covered) => covered.functionsHit));
    const most = Math.min(
      functions,
      seen.reduce((sum, covered) => sum + covered.functionsHit, 0),
    );
    if (least / functions >= floor.functions) continue;
    if (most / functions >= floor.functions) {
      band.push(`${file} (${least} to ${most} of ${functions})`);
      continue;
    }
    problems.push({
      file,
      message: `at most ${most} of its ${functions} functions are covered across the legs, ${percent(most, functions)}, under the floor's ${percent(floor.functions, 1)}: a test calling those it leaves uncalled lifts it`,
    });
  }
  const unsettled =
    band.length === 0
      ? ""
      : `; passed without proof that their functions reach the floor, since bun counts the functions a leg reached and not which, and only the bounds are known: ${band.join(", ")}`;
  return {
    note: `coverage floor of ${percent(floor.lines, 1)} of lines and ${percent(floor.functions, 1)} of functions, over ${sources.length} files from ${legs.length} legs; functions are counted out of the most any leg compiled${unsettled}`,
    problems,
  };
}

/**
 * Every leg `count` asked for, out of `directory`, one artifact a directory,
 * each holding the `test-suite-shard` directory its leg uploaded:
 * `passed`, which a leg writes only once its suite passed and its report held,
 * naming its shard, then `floor.json` and `coverage/lcov.info`. A leg missing,
 * named twice or out of range is refused by name, since grading the floor over
 * part of the suite would pass files the missing legs left under it.
 */
export async function legsIn(directory: string, count: number): Promise<Leg[]> {
  const legs = new Map<string, Leg>();
  for (const artifact of (await readdir(directory)).toSorted()) {
    const at = join(directory, artifact, "test-suite-shard");
    const passed = Bun.file(join(at, "passed"));
    if (!(await passed.exists())) continue;
    const shard = (await passed.text()).trim();
    if (shardOf(shard).count !== count) {
      throw new Error(`${artifact} is shard ${shard}, and this run has ${count} legs`);
    }
    if (legs.has(shard)) throw new Error(`shard ${shard} left two artifacts`);
    const floor: unknown = await Bun.file(join(at, "floor.json")).json();
    // bun writes no lcov at all for a run that loaded no file it reports on,
    // such as a leg whose tests import nothing but the runner (probed, 1.4.3).
    const lcov = Bun.file(join(at, "coverage", "lcov.info"));
    legs.set(shard, {
      shard,
      floor: floor === null ? undefined : floorIn({ test: { coverageThreshold: floor } }),
      files: (await lcov.exists()) ? lcovFiles(await lcov.text()) : new Map(),
    });
  }
  const missing = Array.from({ length: count }, (_, at) => `${at + 1}/${count}`).filter(
    (shard) => !legs.has(shard),
  );
  if (missing.length > 0) {
    throw new Error(
      `no passing leg left coverage for shard ${missing.join(", ")}: a leg writes it only once its suite passed, so re-run the failed legs`,
    );
  }
  return [...legs.values()];
}
