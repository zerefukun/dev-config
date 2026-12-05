/**
 * The answering windows of one document: which layout shifts are the person's
 * because they start while what the person's input asked for is being
 * answered. `docs/exports/invariant-sweep.md` states the rule under "Movement
 * nobody asked for".
 *
 * Arithmetic over the times it is handed and nothing else: no clock of its own
 * and no DOM, so `tests/invariant-sweep-answering.test.ts` drives it under a
 * clock the test owns. The sweep's page script runs this very function, by its
 * source, so the function reads nothing from outside its own body.
 */

/** A request the windows are told about: a `fetch`, its body's read, or an `XMLHttpRequest`. */
export interface Request {
  readonly origin: number;
  readonly owners: Set<Window>;
  settled: number | undefined;
}

/** A marked action while it runs: the requests begun meanwhile, whose window is known only once it returns. */
export interface Acting {
  readonly requests: Request[];
}

interface Window {
  readonly from: number;
  readonly cap: number;
  end: number;
  pending: number;
}

/** One document's windows, every time in the document's own ms. */
export interface Answering {
  /** A person's input at `at`. */
  readonly input: (at: number) => void;
  /** A marked action starts. */
  readonly acting: () => Acting;
  /** It returns at `at`, its own input at `from`, which is `at` where it set off none. */
  readonly acted: (action: Acting, from: number, at: number) => void;
  /** A request begun at `at`; `of` is the fetch whose body it reads. */
  readonly requested: (at: number, of?: Request) => Request;
  /** Its answer arrived at `at`. An answer told twice is told once. */
  readonly answered: (request: Request, at: number) => void;
  /** Whether a shift that started at `at` is the person's, asked in order of `at`. */
  readonly person: (at: number) => boolean;
  /** How many windows the document still holds. */
  readonly kept: () => number;
}

/**
 * A window is open `recent` past its input, past each answer to a request begun
 * while it was open, and while such a request is pending, up to `cap` after its
 * input. A marked action's window opens at its own input and is open at least
 * to `recent` past its return.
 */
export function answering(recent: number, cap: number): Answering {
  let windows: Window[] = [];
  const running = new Set<Acting>();
  const open = (win: Window, at: number): boolean =>
    at >= win.from && at <= win.cap && (win.pending > 0 || at <= win.end);
  const opening = (from: number, end: number): Window => {
    const win = { from, end, cap: Math.max(from + cap, end), pending: 0 };
    windows.push(win);
    return win;
  };
  const begin = (origin: number, owners: Set<Window>): Request => {
    const request = { origin, owners, settled: undefined };
    for (const win of owners) win.pending += 1;
    for (const action of running) action.requests.push(request);
    return request;
  };
  return {
    input: (at) => void opening(at, at + recent),
    acting: () => {
      const action = { requests: [] };
      running.add(action);
      return action;
    },
    acted: (action, from, at) => {
      running.delete(action);
      const win = opening(from, at + recent);
      for (const request of action.requests) {
        if (request.origin < from) continue;
        if (request.settled === undefined) {
          request.owners.add(win);
          win.pending += 1;
        } else {
          win.end = Math.max(win.end, request.settled + recent);
        }
      }
    },
    requested: (at, of) =>
      of === undefined
        ? begin(at, new Set(windows.filter((win) => open(win, at))))
        : begin(of.origin, new Set([...of.owners].filter((win) => open(win, at)))),
    answered: (request, at) => {
      if (request.settled !== undefined) return;
      request.settled = at;
      for (const win of request.owners) {
        win.pending -= 1;
        win.end = Math.max(win.end, at + recent);
      }
    },
    person: (at) => {
      // A shift is asked about in the order the browser reports it, which is
      // the order it started in, so a window closed before this one started
      // can answer no shift still to come.
      windows = windows.filter((win) => at <= win.cap && (win.pending > 0 || at <= win.end));
      return windows.some((win) => open(win, at));
    },
    kept: () => windows.length,
  };
}
