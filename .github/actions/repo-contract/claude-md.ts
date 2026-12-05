/**
 * What an agent loads for the repository's CLAUDE.md, and the limit on it. An
 * agent carries the file on every turn, with every file it imports, so the
 * bytes counted are the ones Claude Code loads: the file and each file inside
 * the repository it imports with `@path`, followed as Claude Code follows them
 * (https://code.claude.com/docs/en/memory, "Import additional files").
 */
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { isAbsence, type Problem } from "../_lib/gate.ts";

const CLAUDE_MD_LIMIT = 24_000;

/** "Imported files can recursively import other files, with a maximum depth of four hops." */
const MAX_HOPS = 4;

/**
 * Claude Code's own pattern for an import inside a run of text (read out of
 * the 2.1.335 build, which the documentation does not spell out): an `@` at
 * the start or after whitespace, up to the next unescaped whitespace.
 */
const IMPORT = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g;

/** What Claude Code reads as a path rather than a mention, from the same build. */
function isImportPath(path: string): boolean {
  return (
    path.startsWith("./") ||
    path.startsWith("~/") ||
    (path.startsWith("/") && path !== "/") ||
    (!path.startsWith("@") && !/^[#%^&*()]+/.test(path) && /^[a-zA-Z0-9._-]/.test(path))
  );
}

/**
 * Marks where one run of text ends and the next begins. CommonMark replaces a
 * NUL in its input, so no text the parser hands back carries one.
 */
const RUN = "\u0000";

const COMMENT = /<!--[\s\S]*?-->/g;

/** An HTML block as Claude Code loads it: its comments out, and nothing where nothing else is left. */
function loadedHtml(raw: string): string {
  const close = raw.lastIndexOf("-->") + 3;
  const kept = raw.slice(0, close).replaceAll(COMMENT, "") + raw.slice(close);
  return kept.trim() === "" ? "" : kept;
}

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

interface Read {
  /** Each `@path` the file imports, as written. */
  readonly imports: readonly string[];
  /** What the agent loads of the file, in bytes. */
  readonly loaded: number;
}

/**
 * A file as Claude Code reads it (the 2.1.335 build). An HTML block that opens
 * with a comment loads with its comments stripped, and any other HTML block
 * loads whole; an inline comment loads too. No `@path` inside HTML is
 * followed: an import is read out of what a comment-led block keeps and out of
 * text, and code spans and code blocks are skipped.
 */
function read(text: string): Read {
  let stripped = 0;
  const runs = Bun.markdown
    .render(text, {
      text: (run) => `${RUN}${run}${RUN}`,
      code: () => RUN,
      codespan: () => RUN,
      html: (children) => {
        const raw = children.replaceAll(RUN, "");
        if (!raw.trimStart().startsWith("<!--") || !raw.includes("-->")) return RUN;
        const kept = loadedHtml(raw);
        stripped += bytesOf(raw) - bytesOf(kept);
        return `${RUN}${kept}${RUN}`;
      },
    })
    .replaceAll(COMMENT, RUN)
    .split(RUN);
  const imports = runs.flatMap((run) =>
    [...run.matchAll(IMPORT)].flatMap(([, written = ""]) => {
      const path = written.split("#")[0]?.replaceAll("\\ ", " ") ?? "";
      return isImportPath(path) ? [path] : [];
    }),
  );
  return { imports, loaded: bytesOf(text) - stripped };
}

/** Whether a path is the root or below it; a name such as `..notes.md` is below it. */
function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/** Where an import is written to point, or nothing for a home path, which is outside by its spelling. */
function target(importer: string, path: string): string | undefined {
  return path.startsWith("~/") ? undefined : resolve(dirname(importer), path);
}

async function realFile(path: string): Promise<string | undefined> {
  try {
    return (await stat(path)).isFile() ? await realpath(path) : undefined;
  } catch (error) {
    if (isAbsence(error)) return undefined;
    throw error;
  }
}

interface Counted {
  readonly file: string;
  readonly bytes: number;
}

interface Walk {
  /** The repository's real path, which is where a file really is judged against. */
  readonly root: string;
  readonly seen: Set<string>;
  readonly counted: Counted[];
  readonly problems: Problem[];
}

/** `path` is a real path inside the repository, read for the first time or not at all. */
async function load(walk: Walk, path: string, hops: number): Promise<void> {
  if (walk.seen.has(path)) return;
  walk.seen.add(path);
  const file = relative(walk.root, path);
  const { imports, loaded } = read(await Bun.file(path).text());
  walk.counted.push({ file, bytes: loaded });
  if (hops === MAX_HOPS) return;
  for (const written of imports) {
    const imported = target(path, written);
    if (imported === undefined || !isInside(walk.root, imported)) continue;
    const real = await realFile(imported);
    if (real === undefined) {
      walk.problems.push({
        file,
        message: `${file} imports @${written}, and ${relative(walk.root, imported)} is not a file in the repository, so the agent loads nothing for it — fix the path, or put the mention in backticks if it is not meant as an import`,
      });
    } else if (isInside(walk.root, real)) {
      await load(walk, real, hops + 1);
    }
  }
}

/**
 * The root CLAUDE.md, which the caller has found present: every import inside
 * the repository names a file, and what the agent loads is within the limit.
 */
export async function checkClaudeMdLoad(root: string): Promise<Problem[]> {
  const real = await realpath(root);
  const walk: Walk = { root: real, seen: new Set(), counted: [], problems: [] };
  await load(walk, await realpath(join(real, "CLAUDE.md")), 0);
  const total = walk.counted.reduce((sum, { bytes }) => sum + bytes, 0);
  if (total <= CLAUDE_MD_LIMIT) return walk.problems;
  const parts =
    walk.counted.length > 1
      ? `, counted as ${walk.counted.map(({ file, bytes }) => `${file} ${bytes}`).join(", ")}`
      : "";
  return [
    ...walk.problems,
    {
      file: "CLAUDE.md",
      message: `CLAUDE.md loads ${total} bytes into an agent's context on every turn${parts}, over the limit of ${CLAUDE_MD_LIMIT} — keep there what an agent needs on every turn to work in this repo, and move the rest to the docs, README sections and head comments it points at, which an agent reads when its work reaches them`,
    },
  ];
}
