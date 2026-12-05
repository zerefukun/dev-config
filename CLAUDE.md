# dev-config

The tooling policy for every Bun repo here, in one place: the shared configs
repos inherit, and the CI gates they call. `CONTEXT.md` is the vocabulary and
`README.md` is the reference for how each piece is consumed.

## Canon

The house rules live outside this repo and win over anything here:
`~/claude-shared/STACK.md` (one pick per slot), `architecture.md`, `testing.md`,
`principles.md`. This repo is where several of those rules become executable, so
a change to a rule usually lands here too.

## Layout

Every module opens with a head comment saying what it is and why it is its own
file; read that before changing one, and write one for a new one.

- `*.base.json`, `knip.base.ts`, `lighthouserc.json`: the bases repos inherit.
  Anything keyed to a repo's own paths does not belong in one.
  `design-system.base.json` is the second oxlint base, which a Tailwind repo
  extends beside the first (README, "Design system").
- `anti-slop/`: the oxlint JS plugin `oxlint.base.json` names in `jsPlugins`
  (README, "The anti-slop plugin", has the rule tables and why it is JavaScript
  with JSDoc types). `shared/` holds the questions more than one rule asks:
  `syntax.js` what was written, `bindings.js` what a name stands for and
  whether it can change, `runner.js` which of a test runner's API an
  expression names, `types.js` what a type finally means (`resolveType` is the
  one walk there), and `local-types.js` what a type name bound below the top
  level resolves to.
- `default.json`: the Renovate preset.
- `.github/workflows/check.yml`: the gate every repo calls.
  `nightly-issue.yml` beside it files and closes the issue a red nightly
  leaves; its head comment says why it is a second workflow.
- `.github/actions/*/`: the executable steps, the gates plus `install`, `build`
  and `services`, which grade nothing. Each is an `action.yml` and what it runs:
  a `<name>.main.ts` over modules the suite drives, or shell, inline in
  `action.yml` or as a script beside it. A new shell action takes the script
  shape, since a file is what the suite runs and the shell-scripts gate reads.
  `test-suite/floor/` is an action one level deeper, the sharded suite's
  coverage floor, running its parent's `coverage-floor.main.ts`.
  An action holds more than one module when it holds more than one subject.
  What more than one action reads lives in `_lib/`, and a module moves there
  when a second action reads it, not on the argument that one might.
  `_lib/pinned-tool.sh` is the verified fetch every pinned binary goes
  through. Gate code is not importable by the repos it gates (README, above
  its first heading, says why): what they import is a package export, and
  what they run is a command.
- The root `*.ts`: what a consuming repo reaches. Most are exports it imports,
  two `.d.ts` files are types its `tsconfig.json` names, and `dev-server.ts`,
  `request-timing-report.ts` and `capacity-ramp.ts` are bins; the rest are
  modules those reach, which no specifier exports. `knip.ts` and
  `tsdown.config.ts` are this repo's own configs. Every export is spelled
  without an extension, and `tsdown.config.ts` decides which are built into
  the committed `dist/` and which ship as source (`bun run build` rewrites
  `dist/`, and `tests/dist.test.ts` holds it equal to a fresh build). Each
  export's page is `docs/exports/`; the dev server's is README's "One dev
  server per worktree", the ramp's `docs/commands/capacity-ramp.md`.
- `tests/`: a fixture suite per gate, driving it against a violating tree and a
  clean one; a gate without one is a claim. A gate's suites are split the way
  its modules are (`repo-contract-*.test.ts`, `mutation-lane-*.test.ts`,
  `request-timing-*.test.ts`), and a shared fixture sits beside them as
  `*-fixture.ts`. Every lint rule's suite runs through `lint-fixture.ts`.
  `tree.ts` builds the git repository each case runs in.
- `docs/gates/*.md`: a page per gate but `lint-workflows` and `secret-scan`;
  `docs/exports/*.md`: one per export, the request-timing ones sharing
  `request-timing.md`; `docs/commands/*.md`: a command whose reference is not
  already README's or an export's. README holds the maps.

## Gotcha: a spawn in a suite gets the environment as it stands

`bunfig.toml` preloads `tests/git-free-environment.ts`, which takes every
`GIT_` variable out of the environment before the first test file, since a
`git rebase --exec 'bun run test'` once built the fixtures inside the repository
being rebased. It also replaces `Bun.spawn` and `Bun.spawnSync` for the whole
test process, so a `Bun.spawn(cmd, { cwd })` in any suite here is given the
environment as it stands rather than bun's launch default, `NODE_ENV` included.
The file's head comment has the rest.

## Commands

```sh
bun run check   # format:check + lint + typecheck + knip
bun run test    # the gate suites, under the suite's per-test bound
bun run build   # rewrites the committed dist/ from the exports tsdown.config.ts builds
```

- CI's `bun run test --coverage` applies the coverage floor `bunfig.toml`
  declares (`docs/gates/test-suite.md`). `bunfig.toml` names the files outside
  it and the suite that carries each one's duty instead.
- The `test` script is `bun test --timeout 120000`, and only that flag reaches
  every file: a bare `bun test` runs on bun's 5s default, and so does a
  `bun test` a case spawns unless it names a limit (`SPAWNED_CASE_MS` in
  `tests/tree.ts`). A hook or case that needs longer names its own bound
  beside the reason; `ci.yml`'s job limit is sized against them.
- `bun run test` needs a Postgres 16, a MySQL 8.0, a Redis 7, a chromium and
  passwordless sudo (the ci-seal's network namespace, and the `/proc` mounts of
  the file-lock and dev-server suites). `TEST_DATABASE_URL`, `TEST_MYSQL_URL`
  and `TEST_REDIS_URL` have no default and are refused when unset, because the
  suites **drop** databases and **flush** the Redis they are given. README's
  "Gating this repo" starts all three with the `services` action and says
  why each is needed. Two runs may share a Postgres or a MySQL, never a Redis.
- `tests/capacity-ramp.test.ts` also needs k6, fetched and cached as
  `docs/commands/capacity-ramp.md` says.
- This repo runs its own gates on itself in CI, from the working tree, with
  five structural facts named in `ci.yml` (README, "Gating this repo").

## Releasing

Every change to a composite action needs **two** tagged commits, because a
commit cannot reference its own SHA:

1. the commit that ships the actions — bump `version`, tag it;
2. the commit that repoints `check.yml` at (1) — bump `version` again, tag
   that.

Consumers pin the actions at (1) and either workflow call — `check.yml`,
`nightly-issue.yml` — at (2). A tag must sit on
exactly the commit its pins name. A change here reaches a repo when its pin
moves and not before, which is the point: a new gate cannot turn the fleet red
overnight, and the diff that adopts it is one line someone reviewed.

After tagging, bump `project-template`'s pins: `setup/ci.single.yml` and
`setup/ci.monorepo.yml` (one per shape, and both carry the workflow call),
`.github/workflows/template.yml`, and `DEV_CONFIG` in `setup.ts`.

## Adding a gate

Write the check as `.github/actions/<name>/<name>.ts`, exporting a function that
answers with the problems the step reports, and takes whatever it reads — a
root path, injected fetchers — as arguments. `Problem[]` is the whole answer for
a gate that only refuses; one that also publishes answers with `_lib`'s
`Verdict` — the note for the log, the table for the run summary, whatever the
run wrote, and the problems — and its entry point hands that whole to
`publish()`, which is the one place the order of those writes is decided. The
entry point is a separate `<name>.main.ts` that `action.yml` runs: it hands its
whole body to `entry()`, so that a throw reaches the log as an annotation rather
than a stack trace, reads the inputs through `inputs()`, which throws on a
missing one, and calls `report()` or `publish()`. Splitting them is what lets the
coverage floor mean something, since nothing can drive an entry point from a
test.

Add the fixture suite and the `docs/gates/` page in the same change, then wire
it into `check.yml`. A diagnostic names what to do, not what went wrong.
