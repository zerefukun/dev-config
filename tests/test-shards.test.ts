import { describe, expect, test } from "bun:test";

import { type ConfigObject, isList, record } from "../.github/actions/_lib/gate.ts";
import { JOB_NAMES, ran, scriptOf, STATIC, SUITE_JOB, TEST_JOB, textAt } from "./check-workflow.ts";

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

const LEG_SUITE = record(only(SUITE_JOB, "/test-suite@")["with"]);

describe("the jobs a run with legs has", () => {
  // Invariant 7: a job that computed the matrix would be a runner billed a
  // started minute for one line of JSON.
  test("are the static job, the legs, the test job and the database job, and no other", () => {
    expect(JOB_NAMES).toEqual(["static", "suite", "test", "database"]);
  });

  // The wrong implementations: the static job running the suite beside the
  // legs, and legs that run at 1 as well.
  test("run the suite in the static job at 1 and in the legs above it", () => {
    expect(only(STATIC, "/test-suite@")["if"]).toBe("inputs.test-shards == 1");
    expect(SUITE_JOB["if"]).toBe("inputs.test-shards > 1");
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
  // Invariant 4: an artifact name may be claimed once per run, so a constant
  // fails the second leg to upload, and the test job's pattern has to match
  // every leg's name and nothing the static job uploads.
  test("is named for its shard, and the test job downloads exactly those", () => {
    const prefix = "inputs['test-suite-evidence'] || 'test-suite-evidence'";
    expect(LEG_SUITE["test-suite-evidence"]).toBe(
      `\${{ format('{0}-shard-{1}', ${prefix}, matrix.shard) }}`,
    );
    const download = record(only(TEST_JOB, "actions/download-artifact@")["with"]);
    expect(download["pattern"]).toBe(`\${{ format('{0}-shard-*', ${prefix}) }}`);
    expect(record(only(TEST_JOB, "/test-suite/floor@")["with"])).toEqual({
      legs: download["path"],
      shards: "${{ inputs.test-shards }}",
    });
  });
});

// A re-run leg uploads under the name its first attempt took, and only a leg
// may replace it. Killed: `overwrite: true` for every caller, which lets an
// unsharded matrix whose legs share a name lose one leg's report in silence
// where upload-artifact would have refused the second.
test("the test-suite action replaces an artifact only for a shard", async () => {
  const action = record(
    Bun.YAML.parse(
      await Bun.file(new URL("../.github/actions/test-suite/action.yml", import.meta.url)).text(),
    ),
  );
  const upload = stepsOf(record(action["runs"])).find((step) =>
    textAt(step, "uses").startsWith("actions/upload-artifact@"),
  );
  expect(record(upload?.["with"])["overwrite"]).toBe("${{ inputs.shard != '' }}");
});

describe("the test job", () => {
  // A job whose needs failed is skipped unless its condition asks otherwise,
  // and a branch rule reads a skipped check as passing.
  test("needs every leg, and runs whatever they ended in", () => {
    expect(TEST_JOB["needs"]).toBe("suite");
    expect(TEST_JOB["if"]).toBe("${{ !cancelled() && inputs.test-shards > 1 }}");
  });

  /** The step that reads the legs' result, found by what it reads. */
  const RESULT = (() => {
    const [step] = stepsOf(TEST_JOB);
    return step ?? {};
  })();

  test("reads the legs' result first, before anything it would grade", () => {
    expect(record(RESULT["env"])["LEGS"]).toBe("${{ needs.suite.result }}");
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
