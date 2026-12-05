/**
 * What bun does with `[test] coverageThreshold`, the one reading of it the
 * repo contract and the test-suite floor both take (probed, bun 1.4.3 and
 * 1.4.4). A number is the floor for lines and functions alike. A table that
 * names any of `THRESHOLD_KEYS` floors lines and functions at what it names,
 * and at 0.9, bun's own default, where it names neither; `statements` is
 * accepted and graded by nothing, so `{ statements = 0.5 }` floors both at
 * 0.9. A table naming none of them, the empty one included, is no floor, and a
 * value under one of those keys that is not a number fails the run before
 * any test, where bun ignores any other key whatever it holds.
 */
import { isObject } from "./gate.ts";

/** The keys bun recognises in the table form. */
export const THRESHOLD_KEYS = ["lines", "functions", "statements"] as const;

/** The share of a file's lines and of its functions a run must reach. */
export interface Floor {
  readonly lines: number;
  readonly functions: number;
}

const UNNAMED = 0.9;

export function floorOf(threshold: unknown): Floor | undefined {
  if (typeof threshold === "number") return { lines: threshold, functions: threshold };
  if (threshold === undefined) return undefined;
  if (!isObject(threshold)) {
    throw new Error(`coverageThreshold is ${JSON.stringify(threshold)}, not a number or a table`);
  }
  for (const key of THRESHOLD_KEYS) {
    const value = threshold[key];
    if (value !== undefined && typeof value !== "number") {
      throw new Error(`coverageThreshold.${key} is ${JSON.stringify(value)}, not a number`);
    }
  }
  if (!THRESHOLD_KEYS.some((key) => key in threshold)) return undefined;
  const named = (key: string): number => {
    const value = threshold[key];
    return typeof value === "number" ? value : UNNAMED;
  };
  return { lines: named("lines"), functions: named("functions") };
}
