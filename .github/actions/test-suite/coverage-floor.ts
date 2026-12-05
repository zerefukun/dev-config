/**
 * The coverage floor of a suite run as shards: a leg runs its part with the
 * floor left off, and the `test` job grades the floor once over every leg's
 * coverage joined per file. docs/gates/test-suite.md has the argument.
 */
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { floorOf } from "../_lib/coverage-threshold.ts";
import { isObject, type Problem, record, type Verdict } from "../_lib/gate.ts";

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
 * The bunfig keys a leg owns: the floor, which the `test` job applies once
 * over every leg, and where and whether coverage is written, which the job
 * reads back from the one place the leg names. Left in the copy, bun takes
 * each over the flag the leg appends.
 */
const LEG_OWNS = ["coverageThreshold", "coverage", "coverageReporter", "coverageDir"];

/** A `test` script naming a bun config of its own, which `--config` would replace. */
const OWN_CONFIG = /(?:^|\s)(?:--config|-c)(?:[=\s]|$)/u;

/**
 * Readies one leg in `leg`, from the working directory it runs in, and
 * answers with the flags the step appends to the suite command, one a line in
 * `leg/flags`: bun's `--shard`, the coverage the `test` job reads, and, where
 * there is a `bunfig.toml`, `--config` naming a copy of it without the keys
 * the leg owns. `threshold.json` beside them is `coverageThreshold` as the
 * repo wrote it, for the `test` job to read: bun has no flag that switches a
 * declared floor off, and under `--coverage` it fails a leg on any file its
 * part of the suite leaves under the floor.
 */
export async function readyLeg(shard: string, leg: string): Promise<void> {
  shardOf(shard);
  const manifest = Bun.file("package.json");
  const script = (await manifest.exists())
    ? record(record(await manifest.json())["scripts"])["test"]
    : undefined;
  if (typeof script === "string" && OWN_CONFIG.test(script)) {
    throw new Error(
      `the test script names a bun config of its own ("${script}"), and a shard runs under a copy of bunfig.toml without the coverage floor — move what that config sets into bunfig.toml to split the suite (docs/gates/test-suite.md)`,
    );
  }
  await mkdir(leg, { recursive: true });
  const flags = [
    `--shard=${shard}`,
    "--coverage-reporter=text",
    "--coverage-reporter=lcov",
    `--coverage-dir=${join(leg, "coverage")}`,
  ];
  const file = Bun.file("bunfig.toml");
  const bunfig = (await file.exists()) ? record(Bun.TOML.parse(await file.text())) : undefined;
  const test = bunfig?.["test"];
  await Bun.write(
    join(leg, "threshold.json"),
    JSON.stringify(isObject(test) ? (test["coverageThreshold"] ?? null) : null),
  );
  if (bunfig !== undefined) {
    if (isObject(test)) for (const key of LEG_OWNS) delete test[key];
    await Bun.write(join(leg, "bunfig.toml"), Bun.TOML.stringify(bunfig));
    flags.push(`--config=${join(leg, "bunfig.toml")}`);
  }
  await Bun.write(join(leg, "flags"), `${flags.join("\n")}\n`);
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
  /** `coverageThreshold` as the repo wrote it, `null` where it wrote none. */
  readonly threshold: unknown;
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

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** A file in the band, as the job summary lists it. */
interface Unsettled {
  readonly file: string;
  readonly lowest: number;
  readonly highest: number;
}

/**
 * The floor over every leg, per file, by bun's rule: a file fails where the
 * lines or the functions it reached, over those it has, are under the floor,
 * and a file with none of one is not under it.
 *
 * Which lines and functions bun instruments depends on what the run compiled
 * (probed, 1.4.3 and 1.4.4): a nested function counts only once the function
 * around it has run, and a function left uncompiled is one block whose lines
 * a compiled one splits, so a file loaded and never called lists a line a
 * fuller run drops. A line is therefore one every leg that loaded the file
 * instruments, reached where any leg reached it, which is the whole run's
 * reading of it.
 *
 * Functions cannot be joined, because bun reports how many a run counted and
 * reached and not which. The whole run counts at least the most any leg
 * counted and at most their sum, and reaches at least the most any leg reached
 * and at most their sum. A file fails only when the highest share those allow
 * is under the floor, and passes unnamed only when the lowest share clears it;
 * between the two it passes and the job summary names it with both shares,
 * since which test files share a leg moves with every `--timings` file, and a
 * verdict on that band would change between runs of one tree.
 */
export function graded(legs: readonly Leg[]): Verdict {
  const [first] = legs;
  if (first === undefined) throw new Error("no leg's coverage to grade");
  const floor = floorOf(first.threshold ?? undefined);
  if (floor === undefined) {
    return { note: `no coverage floor declared, over ${legs.length} legs`, problems: [] };
  }

  const sources = [...new Set(legs.flatMap((leg) => [...leg.files.keys()]))].toSorted();
  const problems: Problem[] = [];
  const band: Unsettled[] = [];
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

    const counted = seen.map((covered) => covered.functionsFound);
    const hit = seen.map((covered) => covered.functionsHit);
    if (Math.max(...counted) === 0) continue;
    const highest = Math.min(1, sum(hit) / Math.max(...counted));
    const lowest = Math.max(...hit) / sum(counted);
    if (lowest >= floor.functions) continue;
    if (highest >= floor.functions) {
      band.push({ file, lowest, highest });
      continue;
    }
    problems.push({
      file,
      message: `at most ${percent(highest, 1)} of its functions are covered across the legs, under the floor's ${percent(floor.functions, 1)}: a test calling those it leaves uncalled lifts it`,
    });
  }
  return {
    note: `coverage floor of ${percent(floor.lines, 1)} of lines and ${percent(floor.functions, 1)} of functions, over ${sources.length} files from ${legs.length} legs${band.length === 0 ? "" : `; ${band.length} passed with a share of functions the legs cannot settle, named in the job summary`}`,
    ...(band.length === 0
      ? {}
      : {
          table: [
            "### Functions the legs cannot settle",
            "",
            "bun counts the functions a leg reached and not which, so for these files only the bounds of the whole suite's share are known, and the floor falls between them. A test file that runs in one leg and reaches the floor for the file settles it.",
            "",
            "| File | Lowest share | Highest share |",
            "| ---- | ------------ | ------------- |",
            ...band.map(
              ({ file, lowest, highest }) =>
                `| \`${file}\` | ${percent(lowest, 1)} | ${percent(highest, 1)} |`,
            ),
            "",
          ].join("\n"),
        }),
    problems,
  };
}

/** A leg's artifact name ends in its shard and the run attempt that uploaded it. */
const ARTIFACT = /-shard-([1-9]\d*)-attempt-([1-9]\d*)$/u;

/**
 * Every leg `count` asked for, out of `directory`, one artifact a directory,
 * each holding the `test-suite-shard` directory its leg uploaded. A re-run
 * leg uploads beside its earlier attempts, so a shard is read from its latest
 * attempt, which has to carry `passed`, the mark a leg writes only once its
 * suite passed and its report held. A shard missing, or whose latest attempt
 * did not pass, is refused by name: grading the floor over part of the suite
 * would pass files the missing legs left under it.
 */
export async function legsIn(directory: string, count: number): Promise<Leg[]> {
  const latest = new Map<number, { readonly attempt: number; readonly artifact: string }>();
  for (const artifact of await readdir(directory)) {
    const named = ARTIFACT.exec(artifact);
    if (named === null) throw new Error(`${artifact} is not named as a leg's artifact`);
    const [shard, attempt] = [Number(named[1]), Number(named[2])];
    if (attempt > (latest.get(shard)?.attempt ?? 0)) latest.set(shard, { attempt, artifact });
  }
  const legs: Leg[] = [];
  const missing: string[] = [];
  for (let shard = 1; shard <= count; shard += 1) {
    const found = latest.get(shard);
    const at = join(directory, found?.artifact ?? "", "test-suite-shard");
    const passed = Bun.file(join(at, "passed"));
    if (found === undefined || !(await passed.exists())) {
      missing.push(`${shard}/${count}`);
      continue;
    }
    const mark = (await passed.text()).trim();
    if (mark !== `${shard}/${count}`) {
      throw new Error(`${found.artifact} is marked ${mark}, not shard ${shard}/${count}`);
    }
    // bun writes no lcov at all for a run that loaded no file it reports on,
    // such as a leg whose tests import nothing but the runner (probed, 1.4.3).
    const lcov = Bun.file(join(at, "coverage", "lcov.info"));
    legs.push({
      threshold: await Bun.file(join(at, "threshold.json")).json(),
      files: (await lcov.exists()) ? lcovFiles(await lcov.text()) : new Map(),
    });
  }
  if (missing.length > 0) {
    throw new Error(
      `no passing leg left coverage for shard ${missing.join(", ")} in its latest attempt: a leg marks its coverage only once its suite passed`,
    );
  }
  return legs;
}
