import { describe, expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { graded, legsIn } from "../.github/actions/test-suite/coverage-floor.ts";
import { ACTION, floored, PATH, type Run, standIn, stepped } from "./test-suite-step.ts";
import { materialise, scratch, type Tree } from "./tree.ts";

/**
 * The test-suite step run as legs of one suite, and the coverage floor the
 * `test` job grades over them, against bun's own verdict on the tree run
 * whole.
 */

/** A suite of `count` files, one test each, named by its file. */
function files(count: number): Tree {
  return Object.fromEntries(
    Array.from({ length: count }, (_, at) => [
      `t${at + 1}.test.ts`,
      `import { expect, test } from "bun:test";\n\ntest("case ${at + 1}", () => {\n  expect(${at + 1}).toBe(${at + 1});\n});\n`,
    ]),
  );
}

const FAILS = `import { expect, test } from "bun:test";\n\ntest("fails", () => {\n  expect(1).toBe(2);\n});\n`;

/** The names of the cases a report records. */
function casesIn(report: string | undefined): string[] {
  return [...(report ?? "").matchAll(/<testcase name="([^"]*)"/gu)].map(([, name]) => name ?? "");
}

/**
 * One leg of `tree`, through the stand-in seal, in a checkout of its own as a
 * leg on a runner is; its root is its runner temp, which is its artifact.
 */
async function leg(tree: Tree, shard: string): Promise<Run> {
  return stepped(tree, "", PATH, "false", async (at) => ({
    ...(await standIn()(at)),
    SHARD: shard,
  }));
}

/** A directory holding each run as the artifact named after it, as the `test` job downloads them. */
async function downloaded(named: Record<string, Run>): Promise<string> {
  const artifacts = await scratch();
  await Promise.all(
    Object.entries(named).map(([name, run]) => symlink(run.root, join(artifacts, name))),
  );
  return artifacts;
}

/** Every leg of `tree` split `count` ways, and a directory holding each as its first attempt's artifact. */
async function legs(tree: Tree, count: number): Promise<{ runs: Run[]; artifacts: string }> {
  const runs = await Promise.all(
    Array.from({ length: count }, (_, at) => leg(tree, `${at + 1}/${count}`)),
  );
  const artifacts = await downloaded(
    Object.fromEntries(
      runs.map((run, at) => [`test-suite-evidence-shard-${at + 1}-attempt-1`, run]),
    ),
  );
  return { runs, artifacts };
}

/** `coverage-floor.main.ts leg` in a checkout holding `tree`, as the step runs it. */
async function readied(tree: Tree): Promise<{ status: number; output: string }> {
  const root = await materialise(tree);
  const proc = Bun.spawn(
    [process.execPath, join(dirname(ACTION), "coverage-floor.main.ts"), "leg"],
    {
      cwd: root,
      env: { ...process.env, INPUT_SHARD: "1/1", INPUT_LEG: join(root, "leg") },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status: await proc.exited, output: out + err };
}

/** bun's own verdict on the tree, run whole under `--coverage`: the oracle for the floor. */
async function unsharded(tree: Tree): Promise<{ status: number; report: string }> {
  const root = await materialise(tree);
  const report = join(root, "whole.xml");
  const proc = Bun.spawn(
    [process.execPath, "test", "--coverage", "--reporter=junit", `--reporter-outfile=${report}`],
    { cwd: root, stdout: "ignore", stderr: "ignore" },
  );
  return { status: await proc.exited, report: await Bun.file(report).text() };
}

const LEG_FLOOR = "coverageSkipTestFiles = true\n";

/** One function whose two branches two test files each reach half of. */
const BRANCHES = `export function pick(n: number): string {
  if (n > 0) {
    const word = "positive";
    return word;
  }
  const other = "other";
  return other;
}
`;

const TWO_FUNCTIONS =
  "export function f(): number {\n  return 1;\n}\nexport function g(): number {\n  return 2;\n}\n";

/** A function whose nested ones bun counts only once it has run. */
const NESTED = `export function outer(n: number): number {
  const inner = (x: number) => {
    const deep = () => x * 2;
    return deep();
  };
  return n > 0 ? inner(n) : 0;
}

export function unused(): number {
  return 0;
}
`;

/**
 * z's five nested functions all run when z does; w's nine are counted once w
 * runs and run only above 100. The whole run counts 16 and reaches 7.
 */
const NESTED_UNEVENLY = `export function z(n: number): number {
${Array.from({ length: 5 }, (_, at) => `  const f${at} = () => ${at === 0 ? "n" : `f${at - 1}()`} + 1;\n`).join("")}  return f4();
}

export function w(n: number): number {
${Array.from({ length: 9 }, (_, at) => `  const g${at} = () => ${at === 0 ? "n" : `g${at - 1}()`} + 1;\n`).join("")}  return n > 100 ? g8() : 0;
}
`;

function calling(name: string, call: string, expected: string, from = "./lib.ts"): string {
  return `import { expect, test } from "bun:test";
import { ${call.split("(")[0] ?? ""} } from "${from}";

test("${name}", () => {
  expect(${call}).toBe(${expected});
});
`;
}

describe("a suite run as legs", () => {
  // The wrong implementation appends no --shard, so every leg runs every file
  // and each case is counted three times.
  test("runs every test file in exactly one leg", async () => {
    const { runs } = await legs(files(5), 3);
    for (const run of runs) expect(run).toMatchObject({ status: 0 });
    expect(runs.flatMap((run) => casesIn(run.report)).toSorted()).toEqual(
      ["case 1", "case 2", "case 3", "case 4", "case 5"].toSorted(),
    );
  });

  // bun runs a shard with no file in it as green with no report.
  test("refuses a leg whose shard selects no test file", async () => {
    const { status, output } = await leg(files(2), "3/3");
    expect(output).toContain("::error::the suite passed and wrote no junit report");
    expect(output).toContain("a leg (3/3) also writes none when its shard selects no test file");
    expect(status).not.toBe(0);
  });

  // The two wrong implementations: a leg run under the repo's bunfig, which
  // fails it on the floor over its part alone, and one run under a config
  // holding nothing but the floor's absence, which loses the preload the
  // suite needs.
  test("leaves the floor off in a leg and keeps every other setting of the bunfig", async () => {
    const tree: Tree = {
      ...floored(false),
      "bunfig.toml": `[test]\npreload = ["./setup.ts"]\ncoverageThreshold = { lines = 0.9, functions = 0.9 }\n${LEG_FLOOR}`,
      "setup.ts": "process.env.PRELOADED = 'yes';\n",
      "preloaded.test.ts": `import { expect, test } from "bun:test";\n\ntest("preloaded", () => {\n  expect(process.env.PRELOADED).toBe("yes");\n});\n`,
    };
    const run = await leg(tree, "1/1");
    expect(run).toMatchObject({ status: 0 });
    expect(await Bun.file(join(run.root, "test-suite-shard", "passed")).text()).toBe("1/1\n");
    expect(await Bun.file(join(run.root, "test-suite-shard", "threshold.json")).json()).toEqual({
      lines: 0.9,
      functions: 0.9,
    });
  });

  // `--config` replaces the bunfig whole, so a leg naming the copy would drop
  // the script's own config, and one naming the script's would keep the floor.
  // Killed: a match on the word alone, which refuses `--configure`-like flags
  // and paths, and one on `--config=` alone, which lets `-c file` through.
  const scripts: [string, "refused" | "readied"][] = [
    ["bun test --config=ci.toml", "refused"],
    ["bun test --config ci.toml", "refused"],
    ["bun test -c ci.toml", "refused"],
    ["bun test -c=ci.toml", "refused"],
    ["bun test --config", "refused"],
    ["bun test tests/abc-c x", "readied"],
    ["bun test --configured-elsewhere", "readied"],
    ["bun test", "readied"],
  ];
  test.each(scripts)("a test script of %p is %s", async (script, verdict) => {
    const { status, output } = await readied({
      "package.json": JSON.stringify({ scripts: { test: script } }),
    });
    expect(output.includes("::error::the test script names a bun config of its own")).toBe(
      verdict === "refused",
    );
    expect(status === 0 ? "readied" : "refused").toBe(verdict);
  });

  // A leg that failed writes no `passed`, so the floor is never graded over
  // part of the suite, and the run names the leg to re-run.
  test("grades nothing while a leg has not passed", async () => {
    const { runs, artifacts } = await legs(
      {
        ...files(1),
        "t2.test.ts": FAILS,
      },
      2,
    );
    const failed = runs.findIndex((run) => run.status !== 0);
    expect(runs.filter((run) => run.status === 0)).toHaveLength(1);
    await expect(legsIn(artifacts, 2)).rejects.toThrow(`shard ${failed + 1}/2`);
  });

  // A re-run of the failed jobs uploads beside the attempts before it, and a
  // shard is read from its latest. Killed: the first attempt read, any attempt
  // that passed read, and attempts ordered as text, where 10 comes before 2.
  test("reads each shard from its latest attempt, which has to have passed", async () => {
    const [failed, first, second] = await Promise.all([
      leg({ "t.test.ts": FAILS }, "1/1"),
      leg(files(2), "1/2"),
      leg(files(2), "2/2"),
    ]);
    expect([failed.status, first.status, second.status]).toEqual([1, 0, 0]);
    const passedLast = await downloaded({
      "test-suite-evidence-shard-1-attempt-2": failed,
      "test-suite-evidence-shard-1-attempt-10": first,
      "test-suite-evidence-shard-2-attempt-1": second,
    });
    expect(await legsIn(passedLast, 2)).toHaveLength(2);
    const failedLast = await downloaded({
      "test-suite-evidence-shard-1-attempt-2": first,
      "test-suite-evidence-shard-1-attempt-10": failed,
      "test-suite-evidence-shard-2-attempt-1": second,
    });
    await expect(legsIn(failedLast, 2)).rejects.toThrow("shard 1/2 in its latest attempt");
  });
});

// The floor over the legs against bun's verdict on the same tree run whole:
// every test passes, so bun's exit status is its floor verdict.
describe("the floor graded over the legs", () => {
  const rows: [string, "passes" | "fails", Tree][] = [
    // Killed: each leg applying the floor to its own part.
    [
      "a file whose lines only the legs together reach",
      "passes",
      {
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.9, functions = 0.9 }\n${LEG_FLOOR}`,
        "lib.ts": BRANCHES,
        "a.test.ts": calling("positive", "pick(1)", '"positive"'),
        "b.test.ts": calling("other", "pick(-1)", '"other"'),
      },
    ],
    // Killed: no floor graded under shards.
    [
      "a file the legs together leave under the floor",
      "fails",
      {
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.9, functions = 0.9 }\n${LEG_FLOOR}`,
        "lib.ts": BRANCHES,
        "other.ts": "export function one(): number {\n  return 1;\n}\n",
        "a.test.ts": calling("positive", "pick(1)", '"positive"'),
        "b.test.ts": calling("one", "one()", "1", "./other.ts"),
      },
    ],
    // Killed: a merge that adds the totals up, which this tree's whole reaches.
    [
      "one small file under the floor beside a large one over it",
      "fails",
      {
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.75, functions = 0.75 }\n${LEG_FLOOR}`,
        "lib.ts": BRANCHES,
        "big.ts": `export function sum(): number {\n${Array.from({ length: 30 }, (_, at) => `  let v${at} = ${at};\n`).join("")}  return ${Array.from({ length: 30 }, (_, at) => `v${at}`).join(" + ")};\n}\n`,
        "a.test.ts": calling("positive", "pick(1)", '"positive"'),
        "b.test.ts": calling("sum", "sum()", "435", "./big.ts"),
      },
    ],
    // Killed: a floor that names one key read as no floor for the other, where
    // bun takes 0.9; and a file passed whose functions even the legs' sum
    // leaves under the floor.
    [
      "a floor naming lines alone, over a file a third of whose functions run",
      "fails",
      {
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.1 }\n${LEG_FLOOR}`,
        "lib.ts": `${TWO_FUNCTIONS}export function h(): number {\n  return 3;\n}\n`,
        "a.test.ts": calling("f", "f()", "1"),
        "b.test.ts": calling("f again", "f()", "1"),
      },
    ],
    // Killed: a line counted where any leg instruments it, which reads the
    // block of a function one leg never compiled as lines the other leg
    // dropped; and a throw where the legs count different functions, since
    // a nested function counts only once its parent has run.
    [
      "a file one leg loads and the other runs, whose nested functions only the second compiles",
      "passes",
      {
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.7, functions = 0.7 }\n${LEG_FLOOR}`,
        "lib.ts": NESTED,
        "a.test.ts": `import { expect, test } from "bun:test";\nimport "./lib.ts";\n\ntest("loads", () => {\n  expect(1).toBe(1);\n});\n`,
        "b.test.ts": calling("outer", "outer(1)", "2"),
      },
    ],
    // Killed: a leg's copy keeping the repo's reporter or directory, which bun
    // takes over the flags the leg appends, so the leg writes no lcov where
    // the job reads it and the floor passes over nothing.
    ...['coverageReporter = ["text"]\n', 'coverageDir = "elsewhere"\n'].map(
      (setting): [string, "fails", Tree] => [
        `a file under the floor, with ${setting.trim()} in the bunfig`,
        "fails",
        {
          "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.9, functions = 0.9 }\n${setting}${LEG_FLOOR}`,
          "lib.ts": BRANCHES,
          "a.test.ts": calling("positive", "pick(1)", '"positive"'),
          "b.test.ts": calling("positive again", "pick(2)", '"positive"'),
        },
      ],
    ),
  ];

  test.each(rows)("%s %s, as bun's verdict on the whole tree does", async (_row, verdict, tree) => {
    const [whole, { runs, artifacts }] = await Promise.all([unsharded(tree), legs(tree, 2)]);
    expect(whole.report).toMatch(/<testsuites [^>]* failures="0"/);
    expect(whole.status === 0 ? "passes" : "fails").toBe(verdict);
    for (const run of runs) {
      expect(run).toMatchObject({ status: 0 });
      expect(casesIn(run.report)).toHaveLength(1);
    }
    const { problems } = graded(await legsIn(artifacts, 2));
    expect(problems.length === 0 ? "passes" : "fails").toBe(verdict);
  });

  // Where the legs cannot give bun's verdict: bun counts the functions a run
  // reached and not which, and which a run counts at all, so only the bounds
  // of the whole run's share are known. A file whose bounds hold the floor
  // passes, named in the job summary with both, whichever way bun's whole run
  // goes. Killed: a file in that band failed, a verdict that would move with
  // every timings file that moves the partition; and bounds read off the
  // largest leg's count alone, which pass the second row unnamed though the
  // whole run fails it.
  const unsettled: [string, "passes" | "fails", Tree, string][] = [
    [
      "two functions each leg reaches one of",
      "passes",
      {
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.1, functions = 0.9 }\n${LEG_FLOOR}`,
        "lib.ts": TWO_FUNCTIONS,
        "a.test.ts": calling("f", "f()", "1"),
        "b.test.ts": calling("g", "g()", "2"),
      },
      "| `lib.ts` | 25.00% | 100.00% |",
    ],
    [
      "nested functions each leg counts differently",
      "fails",
      {
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.1, functions = 0.5 }\n${LEG_FLOOR}`,
        "lib.ts": NESTED_UNEVENLY,
        "a.test.ts": calling("z", "z(0)", "5"),
        "b.test.ts": calling("w", "w(0)", "0"),
      },
      "| `lib.ts` | 33.33% | 63.64% |",
    ],
  ];

  test.each(unsettled)(
    "%s passes named with its bounds, where bun's whole run %s",
    async (_row, whole, tree, named) => {
      const [unsplit, { artifacts }] = await Promise.all([unsharded(tree), legs(tree, 2)]);
      expect(unsplit.report).toMatch(/<testsuites [^>]* failures="0"/);
      expect(unsplit.status === 0 ? "passes" : "fails").toBe(whole);
      const { problems, note, table } = graded(await legsIn(artifacts, 2));
      expect(problems).toEqual([]);
      expect(note).toContain("1 passed with a share of functions the legs cannot settle");
      expect(table).toContain(named);
    },
  );
});
