import { describe, expect, test } from "bun:test";

import { join } from "node:path";

import { type ConfigObject, isList, record } from "../.github/actions/_lib/gate.ts";
import { JOB_NAMES, ran, scriptOf, STATIC, SUITE_JOB, TEST_JOB, textAt } from "./check-workflow.ts";
import { scratch } from "./tree.ts";

/**
 * check.yml's shape under `test-shards`: the legs, the `test` job after them,
 * and what each hands the test-suite action. Goldens over the YAML, because
 * nothing here evaluates a GitHub expression; the leg's own behaviour is
 * `tests/test-suite.test.ts`'s.
 */
function stepsOf(job: ConfigObject): ConfigObject[] {
  return (isList(job["steps"]) ? [...job["steps"]] : []).map((step) => record(step));
}

function using(job: ConfigObject, action: string): ConfigObject[] {
  return stepsOf(job).filter((step) => textAt(step, "uses").includes(action));
}

function only(job: ConfigObject, action: string): ConfigObject {
  const [step, ...rest] = using(job, action);
  if (step === undefined || rest.length > 0) {
    throw new Error(`${using(job, action).length} steps use ${action}, not one`);
  }
  return step;
}

const LEG_STEP = only(SUITE_JOB, "/test-suite@");
const LEG_SUITE = record(LEG_STEP["with"]);

/** The counts of legs and the bounds both jobs run on, read out of the `suite` job's condition. */
const LEGS_CONDITION =
  /^contains\(fromJSON\('(\[[\d,]*\])'\), inputs\.test-shards\) && contains\(fromJSON\('(\[[\d,]*\])'\), inputs\['static-timeout-minutes'\]\) && !inputs\.mutation-lane$/u;

const TEST_SUITE_ACTION = record(
  Bun.YAML.parse(
    await Bun.file(new URL("../.github/actions/test-suite/action.yml", import.meta.url)).text(),
  ),
);

describe("the jobs a run with legs has", () => {
  // Invariant 7: a job that computed the matrix would be a runner billed a
  // started minute for one line of JSON.
  test("are the static job, the legs, the test job and the database job, and no other", () => {
    expect(JOB_NAMES).toEqual(["static", "suite", "test", "database"]);
  });

  // The wrong implementations: the static job running the suite beside the
  // legs, and legs that run at 1 as well.
  // And neither the legs nor the test job on a count the static job refuses:
  // a fraction, one above 16, or legs beside the mutation lane. Killed: a
  // condition of `> 1`, which starts the legs on 2.5 and 17.
  // Nor on a bound the static job refuses: a leg bounded at 0 or -5 still
  // starts on GitHub. Killed: a condition that reads test-shards alone.
  test("run the suite in the static job at 1 and in the legs from 2 to 16", () => {
    expect(only(STATIC, "/test-suite@")["if"]).toBe("inputs.test-shards == 1");
    const condition = /^\$\{\{ (.*) \}\}$/u.exec(textAt(SUITE_JOB, "if"))?.[1] ?? "";
    const [, counts, bounds] = LEGS_CONDITION.exec(condition) ?? [];
    expect(JSON.parse(counts ?? "null")).toEqual(Array.from({ length: 15 }, (_, at) => at + 2));
    expect(JSON.parse(bounds ?? "null")).toEqual(Array.from({ length: 46 }, (_, at) => at + 15));
    expect(TEST_JOB["if"]).toBe(`\${{ !cancelled() && ${condition} }}`);
  });

  // Row n of the table is the legs of a run split n ways. The wrong
  // implementations are a table off by one, which drops the last leg's files
  // from every run, and a lookup by anything but the input.
  test("give a run of n legs the shards 1 to n, for every n the input takes", () => {
    const matrix = textAt(record(record(SUITE_JOB["strategy"])["matrix"]), "shard");
    const table = /^\$\{\{ fromJSON\('(.*)'\)\[inputs\.test-shards\] \}\}$/u.exec(matrix)?.[1];
    expect(table).toBeDefined();
    const rows: unknown = JSON.parse(table ?? "");
    expect(rows).toEqual(
      Array.from({ length: 17 }, (_row, n) => Array.from({ length: n }, (_cell, at) => at + 1)),
    );
  });

  // Invariant 3's first half: a leg that fails does not cancel the others, so
  // the run names every failing test.
  test("run every leg to its end", () => {
    expect(record(SUITE_JOB["strategy"])["fail-fast"]).toBe(false);
  });

  test("give each leg the static job's checkout, install, build and time limit", () => {
    for (const action of [
      "actions/checkout@",
      "/install@",
      "/build@",
      "setup-bun@",
      "setup-node@",
    ]) {
      expect(only(SUITE_JOB, action)).toEqual(only(STATIC, action));
    }
    expect(SUITE_JOB["timeout-minutes"]).toBe(STATIC["timeout-minutes"]);
  });

  test("hand each leg its shard of the input's count", () => {
    expect(LEG_SUITE["shard"]).toBe("${{ format('{0}/{1}', matrix.shard, inputs.test-shards) }}");
    expect(LEG_SUITE["nightly"]).toBe("${{ inputs.nightly }}");
    expect(LEG_SUITE["test-network"]).toBe("${{ inputs['test-network'] }}");
  });
});

describe("each leg's artifact", () => {
  /** The test-suite step that names the evidence. */
  const NAMING = stepsOf(record(TEST_SUITE_ACTION["runs"])).find(
    (step) => step["id"] === "evidence",
  );

  async function named(environment: Record<string, string>): Promise<Record<string, string>> {
    const outputs = join(await scratch(), "outputs");
    const { status } = await ran(scriptOf(NAMING), {}, { ...environment, GITHUB_OUTPUT: outputs });
    expect(status).toBe(0);
    return Object.fromEntries(
      (await Bun.file(outputs).text())
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  }

  // Invariant 4: an artifact name may be claimed once per run, by any
  // attempt, so a constant fails the second leg to upload and a name without
  // the attempt fails a re-run leg's upload. Killed: either name, and a test
  // job whose pattern is spelled from the input rather than the name the
  // legs took.
  test("is named for its shard and attempt, and the test job downloads exactly those", async () => {
    expect(await named({ EVIDENCE: "", SHARD: "3/4", RUN_ATTEMPT: "2" })).toEqual({
      evidence: "test-suite-evidence",
      artifact: "test-suite-evidence-shard-3-attempt-2",
    });
    expect(await named({ EVIDENCE: "unit", SHARD: "", RUN_ATTEMPT: "1" })).toEqual({
      evidence: "unit",
      artifact: "unit",
    });
    expect(LEG_SUITE["test-suite-evidence"]).toBe("${{ inputs['test-suite-evidence'] }}");
    expect(SUITE_JOB["outputs"]).toEqual({
      evidence: `\${{ steps.${textAt(LEG_STEP, "id")}.outputs.evidence }}`,
    });
    const download = record(only(TEST_JOB, "actions/download-artifact@")["with"]);
    expect(download["pattern"]).toBe("${{ format('{0}-shard-*', needs.suite.outputs.evidence) }}");
    expect(record(only(TEST_JOB, "/test-suite/floor@")["with"])).toEqual({
      legs: download["path"],
      shards: "${{ inputs.test-shards }}",
    });
  });

  // Killed: `overwrite`, which lets a matrix whose jobs share a name lose one
  // job's report in silence where upload-artifact would have refused it.
  test("is uploaded under that name, never over another", () => {
    const upload = record(
      stepsOf(record(TEST_SUITE_ACTION["runs"])).find((step) =>
        textAt(step, "uses").startsWith("actions/upload-artifact@"),
      )?.["with"],
    );
    expect(upload["name"]).toBe("${{ steps.evidence.outputs.artifact }}");
    expect(upload["overwrite"]).toBeUndefined();
  });
});

describe("the test job", () => {
  // A job whose needs failed is skipped unless its condition asks otherwise,
  // and a branch rule reads a skipped check as passing.
  test("needs every leg, and runs whatever they ended in", () => {
    expect(TEST_JOB["needs"]).toBe("suite");
    expect(textAt(TEST_JOB, "if")).toStartWith("${{ !cancelled() && ");
  });

  /** The step that reads the legs' result, found by what it reads. */
  const RESULT = (() => {
    const reading = stepsOf(TEST_JOB).filter(
      (step) => record(step["env"])["LEGS"] === "${{ needs.suite.result }}",
    );
    const [step, ...rest] = reading;
    if (step === undefined || rest.length > 0) {
      throw new Error(`${reading.length} steps read the legs' result, not one`);
    }
    return step;
  })();
  const [FIRST] = stepsOf(TEST_JOB);

  test("reads the legs' result first, before anything it would grade", () => {
    expect(FIRST).toBe(RESULT);
  });

  // Invariant 3: a failed, cancelled or skipped set of legs fails the job. The
  // wrong implementation passes on anything but `failure`.
  test.each(["failure", "cancelled", "skipped"])("fails when the legs ended %s", async (result) => {
    const { status, output } = await ran(scriptOf(RESULT), {}, { LEGS: result });
    expect(output).toContain(`::error::the suite's legs ended ${result}`);
    expect(status).not.toBe(0);
  });

  test("passes when every leg succeeded", async () => {
    expect(await ran(scriptOf(RESULT), {}, { LEGS: "success" })).toMatchObject({ status: 0 });
  });
});
