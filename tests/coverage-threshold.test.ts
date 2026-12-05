import { expect, test } from "bun:test";
import { join } from "node:path";

import { floorOf } from "../.github/actions/_lib/coverage-threshold.ts";
import { record } from "../.github/actions/_lib/gate.ts";
import { materialise } from "./tree.ts";

/**
 * `floorOf` against bun's own exit status, over a file whose suite reaches
 * half its lines and half its functions: a floor passes that file exactly
 * where bun's run passes. Killed: a table naming one key read as no floor for
 * the other, `statements` read as a floor of its own, and an unknown key or
 * an empty table read as a floor.
 */
const HALF = {
  "lib.ts":
    "export function a(): number {\n  return 1;\n}\nexport function b(): number {\n  return 2;\n}\n",
  "lib.test.ts": `import { expect, test } from "bun:test";\nimport { a } from "./lib.ts";\n\ntest("a", () => {\n  expect(a()).toBe(1);\n});\n`,
};

test.each([
  ["0.4", "passes"],
  ["0.6", "fails"],
  ["{ lines = 0.4 }", "fails"],
  ["{ functions = 0.4 }", "fails"],
  ["{ statements = 0.5 }", "fails"],
  ["{ line = 0.99 }", "passes"],
  ["{}", "passes"],
  ["{ lines = 0.4, functions = 0.4 }", "passes"],
])(
  "a coverageThreshold of %s %s a file half covered, as bun's run does",
  async (threshold, verdict) => {
    const bunfig = `[test]\ncoverageSkipTestFiles = true\ncoverageThreshold = ${threshold}\n`;
    const root = await materialise({ ...HALF, "bunfig.toml": bunfig });
    const proc = Bun.spawn([process.execPath, "test", "--coverage"], {
      cwd: root,
      stdout: "ignore",
      stderr: "ignore",
    });
    expect((await proc.exited) === 0 ? "passes" : "fails").toBe(verdict);

    const floor = floorOf(
      record(record(Bun.TOML.parse(await Bun.file(join(root, "bunfig.toml")).text()))["test"])[
        "coverageThreshold"
      ],
    );
    const passes = floor === undefined || (0.5 >= floor.lines && 0.5 >= floor.functions);
    expect(passes ? "passes" : "fails").toBe(verdict);
  },
);
