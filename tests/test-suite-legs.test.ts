import { describe, expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { graded, legsIn } from "../.github/actions/test-suite/coverage-floor.ts";
import { floored, PATH, type Run, standIn, stepped } from "./test-suite-step.ts";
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

/** The names of the cases a report records. */
function casesIn(report: string | undefined): string[] {
  return [...(report ?? "").matchAll(/<testcase name="([^"]*)"/gu)].map(([, name]) => name ?? "");
}

/** A leg's run, and its runner temp, which is its artifact. */
type LegRun = Run & { readonly root: string };

/** One leg of `tree`, through the stand-in seal, in a checkout of its own as a leg on a runner is. */
async function leg(tree: Tree, shard: string): Promise<LegRun> {
  let root = "";
  const run = await stepped(tree, "", PATH, "false", async (at) => {
    root = at;
    return { ...(await standIn()(at)), SHARD: shard };
  });
  return { ...run, root };
}

/** Every leg of `tree` split `count` ways, and a directory holding each as its artifact. */
async function legs(tree: Tree, count: number): Promise<{ runs: LegRun[]; artifacts: string }> {
  const runs = await Promise.all(
    Array.from({ length: count }, (_, at) => leg(tree, `${at + 1}/${count}`)),
  );
  const artifacts = await scratch();
  await Promise.all(
    runs.map((run, at) =>
      symlink(run.root, join(artifacts, `test-suite-evidence-shard-${at + 1}`)),
    ),
  );
  return { runs, artifacts };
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
    expect(output).toContain("::error::shard 3/3 passed and wrote no junit report");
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
    expect(await Bun.file(join(run.root, "test-suite-shard", "floor.json")).json()).toEqual({
      lines: 0.9,
      functions: 0.9,
    });
  });

  test("refuses a test script that names a config of its own", async () => {
    const { status, output } = await leg(
      {
        ...files(1),
        "package.json": JSON.stringify({ scripts: { test: "bun test --config=ci.toml" } }),
      },
      "1/1",
    );
    expect(output).toContain("::error::the test script names a bun config of its own");
    expect(status).not.toBe(0);
  });

  // A leg that failed writes no `passed`, so the floor is never graded over
  // part of the suite, and the run names the leg to re-run.
  test("grades nothing while a leg has not passed", async () => {
    const { runs, artifacts } = await legs(
      {
        ...files(1),
        "t2.test.ts": `import { expect, test } from "bun:test";\n\ntest("fails", () => {\n  expect(1).toBe(2);\n});\n`,
      },
      2,
    );
    const failed = runs.findIndex((run) => run.status !== 0);
    expect(runs.filter((run) => run.status === 0)).toHaveLength(1);
    await expect(legsIn(artifacts, 2)).rejects.toThrow(`shard ${failed + 1}/2`);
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
        "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.8, functions = 0.7 }\n${LEG_FLOOR}`,
        "lib.ts": NESTED,
        "a.test.ts": `import { expect, test } from "bun:test";\nimport "./lib.ts";\n\ntest("loads", () => {\n  expect(1).toBe(1);\n});\n`,
        "b.test.ts": calling("outer", "outer(1)", "2"),
      },
    ],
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
  // reached and not which, so the file passes and the note names its bounds.
  // Killed: a file in that band failed, a verdict that would move with every
  // timings file that moves the partition.
  test("a file whose functions the legs reach in parts passes, named with its bounds", async () => {
    const tree: Tree = {
      "bunfig.toml": `[test]\ncoverageThreshold = { lines = 0.1, functions = 0.9 }\n${LEG_FLOOR}`,
      "lib.ts": TWO_FUNCTIONS,
      "a.test.ts": calling("f", "f()", "1"),
      "b.test.ts": calling("g", "g()", "2"),
    };
    const [whole, { artifacts }] = await Promise.all([unsharded(tree), legs(tree, 2)]);
    expect(whole.status).toBe(0);
    const { problems, note } = graded(await legsIn(artifacts, 2));
    expect(problems).toEqual([]);
    expect(note).toContain("only the bounds are known: lib.ts (1 to 2 of 2)");
  });
});
