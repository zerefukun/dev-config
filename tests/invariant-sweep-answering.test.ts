/**
 * The answering windows, driven in process under a clock the test owns: the
 * function the sweep's page script runs by its source, graded against a
 * reference that applies the rule to the whole history at once.
 *
 * Each case generates a sequence of what a document goes through: the clock
 * moving, inputs, marked actions starting and returning, requests begun, their
 * bodies read, their answers told, and shifts. A shift seen while an action
 * runs is held until every action has returned, and shifts are asked about in
 * the order they started, as the page script does both.
 *
 * The reference does not follow the module's steps. For each window it finds
 * the stretch the rule gives it by iterating to a fixed point over every
 * request so far: a request counts for a window when it began inside the
 * stretch found so far, and a body's read when its fetch counts too; each
 * counted answer moves the stretch's end to `RECENT` past it, and one still
 * pending holds it open, never past the cap.
 */
import { describe, expect, test } from "bun:test";

import { array, constantFrom, integer, nat, oneof, property, record } from "fast-check";

import { type Acting, answering, type Request } from "../invariant-sweep-answering.ts";
import { check } from "../property.ts";

/** The sweep's own `RECENT` and `CAP`, in ms: the arithmetic's edges sit at these. */
const RECENT = 500;
const CAP = 5_000;

/**
 * Runs per property. A chain needs its second request begun past the input's
 * own 500ms and inside the stretch the first answer gave, which fast-check's
 * default hundred runs met in none of three searches; a thousand cost under a
 * second.
 */
const RUNS = 1_000;

type Kind = "input" | "act" | "return" | "request" | "read" | "answer" | "stray" | "shift";

interface Step {
  /** How far the clock moves before the step, in ms. */
  readonly delta: number;
  readonly kind: Kind;
  /** Which running action, request or answered request the step takes, modulo how many there are. */
  readonly pick: number;
  /** Where in a returning action's run its own input fell, in thousandths of it. */
  readonly within: number;
  /** How long after a stray request is begun its answer arrives, in ms. */
  readonly after: number;
}

/** Every kind, each as often as it is listed: a shift is what is graded, and an answer is what moves a window. */
const KINDS: readonly Kind[] = [
  "input",
  "act",
  "return",
  "request",
  "request",
  "read",
  "answer",
  "answer",
  "stray",
  "shift",
  "shift",
  "shift",
];

const steps = array(
  record({
    delta: oneof(
      {
        arbitrary: constantFrom(0, 1, RECENT - 1, RECENT, RECENT + 1, CAP - RECENT, CAP, CAP + 1),
        weight: 2,
      },
      { arbitrary: integer({ min: 0, max: 2 * RECENT }), weight: 3 },
      { arbitrary: integer({ min: 0, max: 2 * CAP }), weight: 1 },
    ),
    kind: constantFrom(...KINDS),
    pick: nat(),
    within: integer({ min: 0, max: 1_000 }),
    after: integer({ min: 0, max: 2 * CAP }),
  }),
  { minLength: 1, maxLength: 60, size: "max" },
);

/** A window as the reference sees it: where it opens, its base end, and when in the sequence it began to exist. */
interface Opened {
  readonly from: number;
  readonly base: number;
  readonly seq: number;
  /** An input's window owns only what is begun after it; an action's adopts what its run began from its own input on. */
  readonly input: boolean;
}

/** A request as the reference sees it. */
interface Begun {
  readonly begin: number;
  readonly seq: number;
  /** The fetch a read reads, by its index. */
  readonly of: number | undefined;
  settled: number | undefined;
}

/** The stretch the rule gives one window, from the whole history so far. */
function stretch(win: Opened, requests: readonly Begun[]): { cap: number; end: number } {
  const cap = Math.max(win.from + CAP, win.base);
  let end = win.base;
  for (;;) {
    const counted: boolean[] = [];
    for (const [index, request] of requests.entries()) {
      const parent = request.of === undefined || counted[request.of] === true;
      counted[index] =
        parent &&
        (!win.input || request.seq > win.seq) &&
        request.begin >= win.from &&
        request.begin <= Math.min(cap, end);
    }
    const next = requests.reduce(
      (furthest, request, index) =>
        counted[index] !== true
          ? furthest
          : Math.max(furthest, (request.settled ?? Number.POSITIVE_INFINITY) + RECENT),
      win.base,
    );
    if (next === end) return { cap, end };
    end = next;
  }
}

function reference(windows: readonly Opened[], requests: readonly Begun[], at: number) {
  const stretches = windows.map((win) => ({ win, ...stretch(win, requests) }));
  const open = stretches.filter(({ cap, end }) => at <= Math.min(cap, end));
  return {
    person: open.some(({ win }) => at >= win.from),
    kept: open.length,
  };
}

interface Played {
  /** Every verdict, in the order the shifts were judged. */
  readonly verdicts: boolean[];
  /** The verdicts of shifts judged as they were seen, each with whether a window opened since the one before. */
  readonly immediate: { readonly verdict: boolean; readonly opened: boolean }[];
  /** Each verdict and kept count beside what the reference says. */
  readonly graded: { readonly got: [boolean, number]; readonly want: [boolean, number] }[];
}

/** Runs the steps against the module and the reference side by side. */
function play(sequence: readonly Step[], options: { strays: boolean; twice: boolean }): Played {
  const windows = answering(RECENT, CAP);
  const opened: Opened[] = [];
  const begun: Begun[] = [];
  const handles: Request[] = [];
  const running: { acting: Acting; started: number }[] = [];
  const held: number[] = [];
  const strays: { request: Request; due: number }[] = [];
  const played: Played = { verdicts: [], immediate: [], graded: [] };
  let now = 0;
  let seq = 0;
  let openedSince = false;

  const judge = (at: number): boolean => {
    const verdict = windows.person(at);
    const want = reference(opened, begun, at);
    played.verdicts.push(verdict);
    played.graded.push({ got: [verdict, windows.kept()], want: [want.person, want.kept] });
    return verdict;
  };
  const answer = (index: number): void => {
    const request = begun[index];
    if (request === undefined || request.settled !== undefined) return;
    request.settled = now;
    windows.answered(must(handles[index]), now);
    if (options.twice) windows.answered(must(handles[index]), now);
  };

  for (const step of sequence) {
    now += step.delta;
    seq += 1;
    for (const stray of strays.filter(({ due }) => due <= now)) {
      windows.answered(stray.request, now);
      strays.splice(strays.indexOf(stray), 1);
    }
    switch (step.kind) {
      case "input":
        windows.input(now);
        opened.push({ from: now, base: now + RECENT, seq, input: true });
        openedSince = true;
        break;
      case "act":
        running.push({ acting: windows.acting(), started: now });
        break;
      case "return": {
        if (running.length === 0) break;
        const [action] = running.splice(step.pick % running.length, 1);
        const { acting, started } = must(action);
        const from = started + Math.floor(((now - started) * step.within) / 1_000);
        windows.acted(acting, from, now);
        opened.push({ from, base: now + RECENT, seq, input: false });
        openedSince = true;
        if (running.length === 0) for (const at of held.splice(0)) judge(at);
        break;
      }
      case "request":
        handles.push(windows.requested(now));
        begun.push({ begin: now, seq, of: undefined, settled: undefined });
        break;
      case "read": {
        // A body is read once its fetch has its headers, so only an answered request is read.
        const answered = begun.flatMap((request, index) =>
          request.settled === undefined ? [] : [index],
        );
        if (answered.length === 0) break;
        const of = must(answered[step.pick % answered.length]);
        handles.push(windows.requested(now, must(handles[of])));
        begun.push({ begin: now, seq, of, settled: undefined });
        break;
      }
      case "answer": {
        const pending = begun.flatMap((request, index) =>
          request.settled === undefined ? [index] : [],
        );
        if (pending.length > 0) answer(must(pending[step.pick % pending.length]));
        break;
      }
      case "stray": {
        const closed = !reference(opened, begun, now).person && running.length === 0;
        if (options.strays && closed) {
          strays.push({ request: windows.requested(now), due: now + step.after });
        }
        break;
      }
      case "shift":
        if (running.length > 0) {
          held.push(now);
        } else {
          played.immediate.push({ verdict: judge(now), opened: openedSince });
          openedSince = false;
        }
        break;
    }
  }
  return played;
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("the interpreter picked from an empty list");
  return value;
}

describe("the answering windows", () => {
  // Kills a window held open by any pending request, a chain cut at the
  // input's own 500ms, a missing cap, a read counted without its fetch, and
  // a window pruned while it could still answer, or never pruned.
  test("judge every shift as the rule does, and keep only the windows still open", () => {
    check(
      property(steps, (sequence) => {
        const { graded } = play(sequence, { strays: false, twice: false });
        expect(graded.map(({ got }) => got)).toEqual(graded.map(({ want }) => want));
      }),
      { numRuns: RUNS },
    );
  });

  // Kills a request attached to every window not yet past its cap, closed or not.
  test("a request begun while no window is open extends nothing", () => {
    check(
      property(steps, (sequence) => {
        const bare = play(sequence, { strays: false, twice: false });
        const strayed = play(sequence, { strays: true, twice: false });
        expect(strayed.verdicts).toEqual(bare.verdicts);
      }),
      { numRuns: RUNS },
    );
  });

  // Kills an answer that extends every window it arrives in rather than the
  // ones that owned its request.
  test("a window never reopens once closed", () => {
    check(
      property(steps, (sequence) => {
        const { immediate } = play(sequence, { strays: true, twice: false });
        let closed = false;
        const reopened = immediate.filter(({ verdict, opened }) => {
          if (opened) closed = false;
          const again = closed && verdict;
          if (!verdict) closed = true;
          return again;
        });
        expect(reopened).toEqual([]);
      }),
      { numRuns: RUNS },
    );
  });

  // Kills a settle that is not idempotent, whose count of pending requests
  // goes below zero and closes a window a request still holds.
  test("an answer told twice is told once", () => {
    check(
      property(steps, (sequence) => {
        const once = play(sequence, { strays: false, twice: false });
        const twice = play(sequence, { strays: false, twice: true });
        expect(twice.verdicts).toEqual(once.verdicts);
      }),
      { numRuns: RUNS },
    );
  });
});
