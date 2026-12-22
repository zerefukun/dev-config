/**
 * Why the running Bun cannot run this repo's `check` chain, or nothing when it
 * can. The chain is graded on the Bun `packageManager` names, and an older
 * one's `bun check` is not that Bun's TypeScript: 1.4.4 refuses
 * `Error.isError`, which 1.5.0 accepts under the same tsconfig. Below 1.4.4
 * `bun check --no-script` is not the type checker at all: the flag is unknown
 * and the words run the repo's own `check` script, which runs `typecheck`
 * again, so the chain recurses without end instead of failing.
 */
export function bunBelowFloor(running: string, floor: string): string | undefined {
  if (Bun.semver.order(running, floor) >= 0) return undefined;
  return `Bun ${running} is running and this repo needs ${floor} or later (package.json's packageManager): an older Bun's bun check is not the TypeScript the chain is graded on, and before 1.4.4 bun check --no-script runs the check script again and the chain never ends`;
}
