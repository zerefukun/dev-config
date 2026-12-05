/**
 * What an agent loads for the repository's CLAUDE.md, and the limit on it. An
 * agent carries the file on every turn, with every file it imports, so the
 * bytes counted are the ones Claude Code loads: the file and each file inside
 * the repository it imports with `@path`, followed as Claude Code follows them
 * (https://code.claude.com/docs/en/memory, "Import additional files").
 */
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { Problem } from "../_lib/gate.ts";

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

/**
 * Each `@path` the file imports, as written. Code spans and code blocks are
 * skipped, as the documentation says, and so is an HTML comment, which Claude
 * Code strips before it reads the file.
 */
function importsIn(text: string): string[] {
  const runs = Bun.markdown
    .render(text, {
      text: (run) => `${RUN}${run}${RUN}`,
      code: () => RUN,
      codespan: () => RUN,
    })
    .replaceAll(/<!--[\s\S]*?-->/g, RUN)
    .split(RUN);
  return runs.flatMap((run) =>
    [...run.matchAll(IMPORT)].flatMap(([, written = ""]) => {
      const path = written.split("#")[0]?.replaceAll("\\ ", " ") ?? "";
      return isImportPath(path) ? [path] : [];
    }),
  );
}

/** Where an import points, or nothing for one that leaves the repository, which CI cannot read. */
function target(root: string, importer: string, path: string): string | undefined {
  if (path.startsWith("~/")) return undefined;
  const resolved = resolve(dirname(importer), path);
  const inside = relative(root, resolved);
  return inside.startsWith("..") || isAbsolute(inside) ? undefined : resolved;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return false;
    }
    throw error;
  }
}

interface Counted {
  readonly file: string;
  readonly bytes: number;
}

interface Walk {
  readonly root: string;
  readonly seen: Set<string>;
  readonly counted: Counted[];
  readonly problems: Problem[];
}

async function load(walk: Walk, path: string, hops: number): Promise<void> {
  const key = await realpath(path);
  if (walk.seen.has(key)) return;
  walk.seen.add(key);
  const bytes = await Bun.file(path).bytes();
  const file = relative(walk.root, path);
  walk.counted.push({ file, bytes: bytes.length });
  if (hops === MAX_HOPS) return;
  for (const written of importsIn(new TextDecoder().decode(bytes))) {
    const imported = target(walk.root, path, written);
    if (imported === undefined) continue;
    if (await isFile(imported)) {
      await load(walk, imported, hops + 1);
    } else {
      walk.problems.push({
        file,
        message: `${file} imports @${written}, and ${relative(walk.root, imported)} is not a file in the repository, so the agent loads nothing for it — fix the path, or put the mention in backticks if it is not meant as an import`,
      });
    }
  }
}

/** The root CLAUDE.md, which the caller has found present. */
export async function checkClaudeMdSize(root: string): Promise<Problem[]> {
  const walk: Walk = { root, seen: new Set(), counted: [], problems: [] };
  await load(walk, join(root, "CLAUDE.md"), 0);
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
