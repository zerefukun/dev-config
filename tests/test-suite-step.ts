/**
 * The test-suite step as its suites run it: the shipped run step, a fixture
 * to run it in, and a stand-in for the seal.
 */
import { chmod, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { record } from "../.github/actions/_lib/gate.ts";
import { materialise, type Tree } from "./tree.ts";

export const ACTION = new URL("../.github/actions/test-suite/action.yml", import.meta.url).pathname;
export const SEAL = join(dirname(ACTION), "ci-seal.sh");

export const STEP = await (async (): Promise<string> => {
  const document = Bun.YAML.parse(await Bun.file(ACTION).text());
  const steps = record(record(document)["runs"])["steps"];
  const scripts = (Array.isArray(steps) ? steps : [])
    .map((step) => record(step)["run"])
    .filter((run): run is string => typeof run === "string");
  const [script, ...rest] = scripts;
  if (script === undefined || rest.length > 0) {
    throw new Error(`test-suite has ${scripts.length} run steps, not one`);
  }
  return script;
})();

export interface Run {
  readonly status: number;
  readonly output: string;
  /**
   * Who owns the report the run wrote. The seal is taken through root and the
   * suite has to come back out as the invoking user: otherwise every file the
   * run touches — coverage, snapshots, this report — lands root-owned in a
   * workspace the steps after it still have to write to, and the suite is
   * green either way.
   */
  readonly reportUid: number | undefined;
  /** The junit the run wrote, or nothing when it never got that far. */
  readonly report: string | undefined;
}

/** What the run left at that path, or nothing when it never got that far. */
async function ownerOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).uid;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export const PATH = process.env["PATH"] ?? "";

/** How the step's refusal to seal begins. */
export const CANNOT_SEAL = "::error::the suite is run sealed in a network namespace";

/**
 * The step against a suite of its own, with the runner's temp directory pointed
 * at the fixture — the junit report the step reads is per-run, and two cases
 * sharing one would grade each other's. The step calls `bun` by name, so which
 * one it gets is a fact about `path`.
 */
export async function stepped(
  tree: Tree,
  network: string,
  path: string,
  nightly: string,
  around: (root: string) => Promise<Record<string, string>>,
): Promise<Run> {
  const root = await materialise(tree);
  const proc = Bun.spawn(["bash", "-c", STEP], {
    cwd: root,
    env: {
      ...process.env,
      PATH: path,
      GITHUB_ACTION_PATH: dirname(ACTION),
      RUNNER_TEMP: root,
      TEST_NETWORK: network,
      NIGHTLY: nightly,
      SHARD: "",
      ...(await around(root)),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const status = await proc.exited;
  const report = Bun.file(join(root, "junit.xml"));
  return {
    status,
    output: out + err,
    reportUid: await ownerOf(join(root, "junit.xml")),
    report: (await report.exists()) ? await report.text() : undefined,
  };
}

/**
 * A repo's coverage floor and a module the suite barely touches. The floor is
 * per-file, so this one file decides the run; the bunfig is the fixture's own
 * because a tree with none is a tree bun collects over and floors at nothing.
 */
export function floored(covered: boolean, collection = ""): Tree {
  return {
    "bunfig.toml": `[test]\n${collection}coverageThreshold = { lines = 0.9, functions = 0.9 }\ncoverageSkipTestFiles = true\n`,
    "lib.ts": `export function reached(): number {
  return 1;
}

export function unreached(n: number): number {
  const doubled = n * 2;
  const shifted = doubled - 3;
  return shifted;
}
`,
    "lib.test.ts": `import { expect, test } from "bun:test";
import { reached, unreached } from "./lib.ts";

test("reached", () => {
  expect(reached()).toBe(1);
});
${
  covered
    ? `
test("unreached", () => {
  expect(unreached(2)).toBe(1);
});
`
    : ""
}`,
  };
}

/**
 * A `sudo` of the suite's own, first on PATH, standing in for sudo and the
 * ci-seal helper: the call the step makes to it is graded here, on any
 * machine, and the namespace it takes is graded by the sealed cases of
 * `tests/test-suite.test.ts`,
 * where sudo runs the helper. It logs each call, one argument
 * a line, refuses any call that is not the helper's documented shape, and runs
 * the command the way the helper promises to — with that PATH and TMPDIR and
 * nothing else — or fails every call when `refuse` is set.
 */
export function standIn(refuse = false): (root: string) => Promise<Record<string, string>> {
  return async (root) => {
    const bin = join(root, "stand-in");
    await mkdir(bin);
    const script = [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$@" '--end--' >> "${join(root, "seal.calls")}"`,
      refuse ? "exit 1" : "",
      `[ "$1 $2 $3" = "--non-interactive ${SEAL} --path" ] || exit 64`,
      '[ "$5 $7" = "--tmpdir --" ] || exit 64',
      "path=$4 tmp=$6; shift 7",
      'exec env -i PATH="$path" TMPDIR="$tmp" "$@"',
      "",
    ].join("\n");
    await Bun.write(join(bin, "sudo"), script);
    await chmod(join(bin, "sudo"), 0o755);
    const tmp = join(root, "own-tmp");
    await mkdir(tmp);
    return { PATH: `${bin}:${process.env["PATH"] ?? ""}`, TMPDIR: tmp };
  };
}
