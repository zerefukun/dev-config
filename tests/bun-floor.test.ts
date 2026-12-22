import { describe, expect, test } from "bun:test";

import manifest from "../package.json";
import { bunBelowFloor } from "./bun-floor.ts";

// Regression: on Bun 1.4.0 `bun run check` recursed check -> typecheck -> check
// forever. The wrong implementations these kill are a guard that compares the
// versions as strings, refuses the floor itself, or lets an older Bun through.
describe("the Bun floor at the head of check", () => {
  test("refuses a Bun below the floor, naming both versions", () => {
    expect(bunBelowFloor("1.4.4", "1.5.0")).toContain("Bun 1.4.4 is running");
    expect(bunBelowFloor("1.4.4", "1.5.0")).toContain("needs 1.5.0 or later");
    expect(bunBelowFloor("1.4.0", "1.5.0")).toBeDefined();
  });

  // A refusal explained by the recursion alone is false for a Bun that has the
  // flag and is still below the floor, which 1.4.4 is once the floor is 1.5.0.
  test("gives a reason that holds for a Bun with --no-script, and bounds the recursion to the Buns without it", () => {
    expect(bunBelowFloor("1.4.4", "1.5.0")).toContain(
      "an older Bun's bun check is not the TypeScript the chain is graded on",
    );
    expect(bunBelowFloor("1.4.4", "1.5.0")).toContain(
      "before 1.4.4 bun check --no-script runs the check script again",
    );
  });

  test("lets the floor itself through", () => {
    expect(bunBelowFloor("1.5.0", "1.5.0")).toBeUndefined();
  });

  test("lets a later Bun through, compared as versions rather than text", () => {
    expect(bunBelowFloor("1.10.0", "1.5.0")).toBeUndefined();
    expect(bunBelowFloor("2.0.0", "1.5.0")).toBeUndefined();
  });
});

const majorMinor = (version: string): string => version.split(".").slice(0, 2).join(".");

// The likeliest wrong implementation of moving the Bun or the TypeScript is one
// pin left behind: `@types/bun` typing a Bun this repo no longer runs, or
// `oxlint-tsgolint` linting with a TypeScript that `bun check` and tsdown's
// declaration pass are not.
describe("the pins that name one Bun and one TypeScript", () => {
  test("@types/bun names the Bun packageManager names", () => {
    expect(`bun@${manifest.devDependencies["@types/bun"]}`).toBe(manifest.packageManager);
  });

  test("typescript and oxlint-tsgolint share a major and minor version", () => {
    expect(majorMinor(manifest.devDependencies["oxlint-tsgolint"])).toBe(
      majorMinor(manifest.devDependencies.typescript),
    );
  });
});
