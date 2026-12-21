# The test suite

The repo's suite, run so that a green suite means something: the run happened,
no test skipped, no test asserted nothing, nothing in it opened a network
connection past its own loopback, and the coverage floor the repo declares was
actually applied to it. A daemon the suite reaches over a unix socket is outside
the seal: [What the seal costs](#what-the-seal-costs).

## Which command is the suite

The `test` script the repo's `package.json` declares, run through `bun run`;
bare `bun test` where no script is declared. A repo whose tests need a bootstrap
around them puts it there — containers to start, a stray env file to refuse,
fixtures to build — and `nfp-elysia`'s bare `bun test` is _designed_ to die,
on dead-port sentinels its wrapper replaces. A gate running `bun test` regardless
was grading a command that repo has never asked anyone to run, and there is
nothing a repo could have written to say so.

The flags this step adds — `--coverage`, the two `--reporter` flags and, where
[the limit a test is given](#the-limit-a-test-is-given) applies, `--timeout` —
are **appended** to the script rather than substituted for it: `bun run` passes
its trailing arguments to the script, so they reach the `bun test` the script
ends in. That is what a wrapper owes in exchange for being the suite: it has to
end in a `bun test` its own trailing arguments reach, forwarding `"$@"` where it
builds an argv of its own. A script that keeps them to itself writes no report,
and the step says exactly that rather than letting the two checks below report
a missing file as the fault they were looking for.

There is no input for this, deliberately. The command is a fact the repo already
declares in the one place every other tool reads it, and an input would be a
second place for it to be written — drifting from the script the moment somebody
changes one of them. The fallback cannot be `bun run test` unconditionally
either: with no script of that name bun runs the `test` on `PATH`, which is
`/usr/bin/test`, and the run dies on the first flag with a message about a
binary operator.

## The unit lane

"Unit lane" here is not a naming convention a repo opts into — it is the job
this step runs in. `check.yml`'s `static` job starts no database or cache, so
the suite it runs has nothing but the runner: no database, no cache, no
third-party host. Everything that needs one of those is the `database` job,
which runs [the database gate](db-gate.md) rather than `bun test`. So the lane
is decided by the workflow and this step only has to hold it to what it already
is.

A test that dials a live host in that lane costs three things. It is slow in
proportion to somebody else's latency; it is graded by somebody else's uptime,
so it fails on the day the gate is loudest and passes on re-run; and it makes
the suite untrue about what it covers, since the assertion that survived was
about a response nobody in this repo wrote.

So the run is **sealed**: the suite is executed inside a network namespace with
no route out of it, and the connection fails at the line that made it. Not a
proxy variable a test can unset, not a firewall rule that outlives the step that
set it — a namespace, which goes away with the process that had it.

Loopback is inside the seal and is brought up. A test that starts a server and
calls it on `127.0.0.1` is talking to itself, and refusing that would be
refusing the in-process integration test rather than the live call. The runner's
own ports are on the other loopback either way: a server the runner started on
`127.0.0.1` is not reachable from inside the namespace, which is the same
statement as "this lane has no database".

The seal is taken by the `ci-seal` helper, `ci-seal.sh` beside the action,
which the run step calls in place. The step's one call to it is:

```sh
sudo --non-interactive "$GITHUB_ACTION_PATH/ci-seal.sh" --path "$PATH" --tmpdir "${TMPDIR:-/tmp}" -- CMD ARGS…
```

Three facts about it, all load-bearing if the step is ever edited:

- **Only the helper is root.** Creating a network namespace needs privilege:
  the unprivileged form (`unshare --map-root-user`) is refused where AppArmor's
  `kernel.apparmor_restrict_unprivileged_userns` reads `1`. On GitHub's hosted
  runners the job's account has passwordless sudo and the job owns the
  machine, so the helper is not a privilege boundary: it isolates the suite
  from the network, and is the one place that takes the namespace and gives up
  root again. A machine where it cannot take one fails
  the step by name rather than running unsealed.
- **The suite runs as the invoking user, in its primary group alone.** The
  helper hands the command back to the user that called it, so nothing the
  suite writes — coverage, snapshots, the junit report — lands root-owned in a
  workspace the steps after it still have to write to. It drops the user's
  supplementary groups, because a group can open a socket the namespace does
  not scope: the hosted image's runner account is in `docker`, and the Docker
  daemon reaches the network.
- **`PATH` and `TMPDIR` are handed across, and nothing else is promised.**
  `sudo` resets the environment, so the step restates both: `PATH` because the
  Bun setup-bun installed is not on `secure_path`, `TMPDIR` because a machine
  that points it somewhere deliberate (an exec-able directory beside a
  `noexec` `/tmp`, a larger disk) means every process to see it, the suite's
  included. Unset, the step hands `/tmp`, which is what a process reads an
  unset `TMPDIR` as.

This repo's own suite runs the step over fixture suites the same way, calling
the helper in the checkout, so a developer running `tests/test-suite.test.ts`
needs sudo that answers without a prompt: passwordless, or `sudo -v` run first
in the same terminal.

## What the seal costs

A suite that expects a datastore started outside it is the case to know about,
because it fails inside the seal and the failure looks like the gate rather
than like the lane. A server a job step started on `127.0.0.1` — the `services`
action's Postgres, a dev server left running — listens on the host's loopback,
and the namespace has its own, so nothing in the suite can connect to it and
the run fails on connection refused.

The fix is not the escape. A datastore a unit lane needs is in-process (PGlite,
an embedded store), started by the suite itself inside the seal, or reached
over a unix socket, all of which work inside the seal untouched; a datastore a
_suite_ needs is the `database` job's subject, and that job does not run
through this step. The escape is for a suite that reaches somebody else's host,
which is a different thing and a rarer one.

## Naming a suite that has to reach a network

The `test-network` input is the reason, not a switch:

```yaml
with:
  test-network: the payment contract tests run against the provider's sandbox
```

Non-empty unseals the whole suite and prints the reason as a notice on the run.
It is read in review exactly like the reason on a lint directive, and it is
about the suite — "it is slow otherwise" is a statement about the seal and not
an answer. Empty, which is every repo until one has an answer, is sealed.

The value is trimmed before it is read, the way every allowlist entry in this
repo is: a reason made of spaces is not one, and a workflow that wrote `"   "`
gets the seal rather than a waiver nobody can read. It also has to fit on one
line — a workflow command ends at the first newline, so everything after it
would land in the log as whatever those lines happen to spell, which is worse
than no reason because it reads like the whole one. A multi-line value is
refused outright.

There is no per-file form of this. A suite split into a sealed run and an open
one is two runs whose coverage has to be joined before the floor can grade it,
as the legs below join theirs, and a file's functions joined that way are only
bounded, so the floor would settle fewer files than the whole run does. A suite
that needs the network anywhere is unsealed whole, and its reason says where.

## The limit a test is given

On every run but the nightly, the step appends `--timeout 60000` when the
suite's command is `bun test` itself and names no limit: the repo declares no
`test` script, or its script begins with `bun test` and does not contain
`--timeout`. Each test and each hook then has a minute, where bun's own default
is five seconds.

Five seconds is too short for a correct test on a busy runner. A test's wall
time is its CPU time over the share of a core it gets: a case needing about 0.1
seconds of CPU took 3.9 seconds at a 3% quota, and timed out at five seconds in
a full run at a load of 40 on 16 cores (measured in this repo's own suite,
2026-11-19). A minute is the ceiling `wmstcs`'s wrapper and `nfp-elysia`'s
script each chose for their own suites under that load. A test needing up to 1.8
seconds of CPU still passes at a 3% share, and a hung test costs one minute of
the job's bound, fifteen unless the caller passes `static-timeout-minutes`.

There is no input for the number. A repo that wants another limit states it in
one of three places:

- `--timeout` in its `test` script. The step then appends none, because bun
  keeps the last `--timeout` it is given and the step's would win.
- `setDefaultTimeout` in a test file, which bun ranks above the flag for that
  file.
- a limit on a single test, which bun ranks above both.

A `timeout` key in `bunfig.toml` is not a fourth place: bun 1.4.0 and 1.4.4
ignore it.

Any other `test` script is a suite command its repo designed, and the step
appends no limit to it: a wrapper such as `bun scripts/run-tests.ts`, and a
script that reaches `bun test` behind an environment assignment or another
command, such as `BOOTSTRAP=1 bun test`. That suite runs on the limit its own
command states, or on bun's five seconds where it states none.

One state is accepted rather than bounded. bun charges the whole limit to every
test whose `beforeEach` hangs, so a hook hung before every test of a large file
costs a minute per test, and about a dozen such tests run the job out of its
bound, fifteen minutes by default. A hung `beforeAll` costs the minute once.
When the job runs out, it ends cancelled with no junit report, and the step's
log names each test that had timed out by then: a `(fail)` line with the
test's name and about 60000ms, followed by `^ a beforeEach/afterEach hook timed out for this test.`
The limit of the job that runs the suite, the static job or a leg, is
`check.yml`'s: fifteen minutes, or the caller's `static-timeout-minutes`, and
this step puts no bound of its own around the suite.

## The budget a nightly gets

`nightly: true` hands the run two variables and one flag, and every property
test in the repo reads them through
[the property budget](../exports/property.md): `PROPERTY_RUNS_FACTOR=50`,
`PROPERTY_TIME_LIMIT_MS=120000`, and `--timeout 600000` on `bun test`. The flag
goes on every shape of suite, a wrapper and a script that states its own limit
included, and last on the line, so it is the limit bun keeps.

The factor is what makes the nightly a different search from the one a developer
waits for; the time limit is what makes the factor safe, since fifty times one
slow property is a job that never ends. The per-test bound has to clear the
per-property one with room for a test holding several of them — below it, every
long property is a timeout rather than a longer search — and the job's own
`timeout-minutes`, which `check.yml` raises under the same input, is what bounds
the suite.

They go to the suite through `env` rather than exported, so the assignment
survives the seal, which promises the command the `PATH` and `TMPDIR` it is
handed and nothing else of the step's environment.

## The coverage floor

The step passes `--coverage`, and that flag is what makes a repo's
`coverageThreshold` a gate: bun reads the threshold only while it is collecting,
and a repo that declares one and never collects has the field without the floor
— a file at 25% passes a floor of 0.99 (probed, bun 1.4.0 and 1.3.11).

The flag lives here rather than as `[test] coverage` in the repo's own bunfig,
which is the other way to turn collection on, because bun has no per-run way
back off one. As a repo-local default it applies the per-file floor to every
run anybody makes, and a scoped `bun test <file>` then exits 1 with nothing
failing — over the files that run loaded but was never pointed at, which is most
of them. The narrow check somebody runs while working is red whatever the code
says, which is how a floor teaches people to ignore it. A floor is a gate on the
run CI makes; it is not a tax on every run made on the way there.

So the [repo contract](repo-contract.md) refuses `[test] coverage` in a repo's
own bunfig — the key, not one spelling of it. `true` is the harm above. `false`
is the worse one, and it is not symmetrical with leaving the key out: bun takes
the bunfig over the command line, so `coverage = false` **wins over the
`--coverage` this step passes** and no coverage is collected at all (probed, bun
1.4.0 and 1.3.11 — a file at 25% under a floor of 0.9, no table printed, exit
0). That repo declares a floor, satisfies the contract's threshold rule, and is
graded by nothing; nothing in this step can tell it apart from a repo that
passed, because the argv is the same and the run is honestly green. The repo
declares the floor; this step is what applies it; the key is how a repo would
take that decision back, in either direction.

## The suite as legs

A suite that cannot finish inside the static job's time limit runs as legs.
`check.yml`'s `test-shards` input, a whole number from 1 to 16, is how many. At
1, the default, the suite runs in the static job, which is its unit lane. Above
1, the static job runs everything else, and the unit lane is the `suite` job,
which runs that many legs at once, each on a
runner of its own. A leg makes the static job's checkout, install and build,
then runs this step with `shard` set to its `i/n`, under the static job's time
limit, `static-timeout-minutes` included. A failing leg does not cancel the
others, so one run names every failing test.

The step appends `--shard=i/n`, bun's own flag, to the suite command the way it
appends the coverage and reporter flags, so the `test` script decides the rest:
`--parallel`, `--timings` and anything else it passes to `bun test`. bun splits
the test files among the legs, so each file runs in exactly one. Each leg is
held to everything a whole run is held to: the seal, a junit report, no skipped
test and no assertion-free one. A leg whose shard selects no test file passes
with no report under bun, so the step refuses it with every run that wrote no
report: `test-shards` has to be at most the number of test files. A `test`
script that names a bun config of its own (`--config`, `-c`) is refused before
the leg runs, for the reason below. `test-shards` and `static-timeout-minutes`
are checked by the static job, and neither the legs nor the `test` job start on
a value it refuses.

The `test` job runs after the legs, whatever they ended in, and is the suite's
one check name for a branch rule, since a leg's name carries its number. It
fails unless every leg succeeded, and then grades the coverage floor.

### The floor over the legs

bun applies `coverageThreshold` to each file of the run it makes, so a leg run
under the repo's bunfig fails on any file its part of the suite leaves under the
floor, which is most files a test elsewhere covers. bun has no flag that leaves
a declared floor off. A leg therefore runs under `--config` pointing at a copy
of the working directory's `bunfig.toml` without the keys the leg owns, and
every other key kept, and its verdict is still its exit status. The leg owns
`coverageThreshold`, and `coverage`, `coverageReporter` and `coverageDir`,
which bun takes from the bunfig over the flags the leg appends, so a copy
keeping them would write no lcov where the `test` job reads it. Leaving the
floor off any other way changes the run: an empty config drops the repo's
`preload`, `pathIgnorePatterns` and coverage ignores.

Each leg writes its coverage as lcov. Every leg uploads it, with
`coverageThreshold` as the repo wrote it, in the artifact
`<test-suite-evidence>-shard-<i>-attempt-<n>`, and only a leg that passed
carries the mark naming its shard. The `test` job downloads every one, refuses a
run in which a shard's latest attempt carries no mark, and applies the floor per
file, by bun's rule, which `_lib/coverage-threshold.ts` reads for this job and
the [repo contract](repo-contract.md) alike: a file fails where the share of its
lines, or of its functions, the suite reached is under the floor; a file with no
lines or no functions is not under it; a number is the floor for both; a table
naming any of `lines`, `functions` and `statements` floors lines and functions
at what it names and at 0.9 for the one it leaves out, and `statements` floors
nothing; a table naming none of them is no floor (probed, bun 1.4.3 and 1.4.4).
Each failing file is named with its share and the lines the legs left
unreached.

What bun instruments in a file depends on what the run compiled (probed, bun
1.4.3 and 1.4.4). A nested function is counted only once the function around it has run,
and a function never compiled is one block whose lines a compiled one splits, so
a leg that loads a file and calls nothing lists a line a fuller run drops.

**Lines are graded exactly.** A line counts where every leg that loaded the file
instruments it, and it is reached where any leg reached it, which is how the run
of the whole suite reads it.

**Functions are bounded, not exact.** bun's lcov carries how many functions a
run counted and reached, and not which, and the count itself moves with what
the run compiled: a leg that never ran a function never counts the ones nested
in it. So the whole suite counted at least the most any leg counted and at most
their sum, and reached at least the most any leg reached and at most their sum.
The highest share those allow is the sum reached over the most counted, and the
lowest is the most reached over the sum counted. A file fails only when even
the highest share is under the floor, which no reading of the legs could clear,
and passes unnamed only when the lowest share clears it. A file between the two
passes, and the `test` job's summary names it with both shares. Failing it
instead would make the verdict depend on which test files share a leg, and
bun's partition moves whenever a `--timings` file moves, so one tree would pass
on one run and fail on the next.

So under legs, a file whose function coverage is under the floor while its
lines clear it can pass, where the same suite run whole fails it, and the band
is wide: a file two legs each load and count alike sits in it whenever the
floor is above half. A test file that runs in one leg and reaches the floor
for that file's functions takes it out of the band.

### Re-running failed legs

GitHub's "re-run failed jobs" runs the failed legs again and the `test` job,
which depends on them; a leg that passed keeps its result. That helps only a leg
the runner failed: a failing test fails again, and its fix is a new commit and
a new run. Artifacts belong to the run, and an attempt cannot upload under a
name an earlier one took, so a leg's name carries its attempt. The `test` job
finds every attempt's legs and reads each shard from its latest, which has to
carry the mark. A leg reads nothing of another leg's.

## The run the report proves happened

`bun test` writes a junit report, and three facts are read back off it:

- that it is **there at all**. A green run that wrote none is a suite the
  reporter flags never reached, so the floor above was applied to nothing and
  the two checks below have nothing to read. It is named as its own failure
  because it is the one a wrapper script produces, and every grep after it would
  otherwise report the missing file as the fault it was looking for.
- `skipped="0"` on the root element. A suite that skips when its infrastructure
  is absent leaves CI green over nothing at all, which is the failure mode this
  whole page is about, arriving through a different door.
- no `assertions="0"` on any test case. A test that returned early, or one whose
  property predicate returned a boolean instead of asserting, is
  indistinguishable from a test that never ran.

The report is uploaded whatever happened to the run, because a failing suite is
exactly when the per-test detail is worth having. A run as a leg uploads its
`test-suite-shard` directory beside it: the config it ran under, the flags it
appended, its coverage, the floor it left off and, once it passed, its mark.

## Cancellation

The runner cancels a job, and ends a step that runs out of its time, by
signalling the process it started — SIGINT, then SIGTERM 7.5 seconds later,
then SIGKILL 2.5 seconds after that — and by signalling nothing else in the
tree. A suite left in the foreground therefore
outlives the shell that started it: still running, inside a namespace nothing
else can see into, on a machine the runner is about to reclaim. So the
suite runs as a job this step owns and the signal is forwarded to it. Sealed,
`sudo` relays it to the command the helper runs, which is the suite's first
process; unsealed, it goes to that process directly. Either way it reaches that
process alone: the helper takes a network namespace and no process namespace,
so a process the suite started, such as `bun test` under a `test` script's
`bun run` or a grandchild a case spawned, can outlive the step, sealed or not
(zerefukun/dev-config#18).
