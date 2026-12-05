import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { repoContract } from "../.github/actions/repo-contract/repo-contract.ts";
import { containing } from "./matchers.ts";
import { CLEAN, contract, DEFAULTS } from "./repo-contract-fixture.ts";
import { materialise, type Tree } from "./tree.ts";

describe("what an agent loads for CLAUDE.md", () => {
  /** A file of exactly `bytes` single-byte characters, after whatever it starts with. */
  function sized(bytes: number, head = ""): string {
    return head + "a".repeat(bytes - Buffer.byteLength(head));
  }

  test.each([
    ["24000 bytes pass", sized(24_000), []],
    ["24001 bytes are refused with the count", sized(24_001), [containing("loads 24001 bytes")]],
    ["bytes are counted, not characters", "é".repeat(12_001), [containing("loads 24002 bytes")]],
  ])("%s", async (_, text, expected) => {
    expect(await contract({ ...CLEAN, "CLAUDE.md": text })).toEqual(expected);
  });

  test("docs-spine exempts the size", async () => {
    expect(
      await contract({ ...CLEAN, "CLAUDE.md": sized(30_000) }, { exemptions: ["docs-spine"] }),
    ).toEqual([]);
  });

  test("a CLAUDE.md that only imports AGENTS.md is counted with it", async () => {
    const shim = { ...CLEAN, "CLAUDE.md": "@AGENTS.md\n" };
    expect(await contract({ ...shim, "AGENTS.md": sized(23_989) })).toEqual([]);
    expect(await contract({ ...shim, "AGENTS.md": sized(24_000) })).toEqual([
      containing(
        "loads 24011 bytes into an agent's context on every turn, counted as CLAUDE.md 11, AGENTS.md 24000",
      ),
    ]);
  });

  test("imports are followed from the importing file's directory, each file counted once", async () => {
    expect(
      await contract({
        ...CLEAN,
        "CLAUDE.md": "See @docs/a.md\n",
        "docs/a.md": sized(9_000, "@b.md\n"),
        "docs/b.md": sized(9_000, "@a.md and @../CLAUDE.md\n"),
      }),
    ).toEqual([]);
  });

  test("a mention in a code span or a code block is not followed", async () => {
    expect(
      await contract({
        ...CLEAN,
        "CLAUDE.md": "Not `@big.md` here.\n\n```\n@big.md\n```\n\n    @big.md\n",
        "big.md": sized(30_000),
      }),
    ).toEqual([]);
  });

  test("imports stop after four hops", async () => {
    const chain = (big: number): Tree => ({
      ...CLEAN,
      "CLAUDE.md": "@1.md\n",
      ...Object.fromEntries(
        [1, 2, 3, 4, 5].map((hop) => [
          `${hop}.md`,
          hop === big ? sized(30_000, `@${hop + 1}.md\n`) : `@${hop + 1}.md\n`,
        ]),
      ),
    });
    expect(await contract(chain(5))).toEqual([]);
    expect(await contract(chain(4))).toEqual([containing("4.md 30000")]);
  });

  test("an import of a file the repository lacks is refused by name", async () => {
    expect(await contract({ ...CLEAN, "CLAUDE.md": "Read @docs/gone.md first.\n" })).toEqual([
      containing(
        "CLAUDE.md imports @docs/gone.md, and docs/gone.md is not a file in the repository",
      ),
    ]);
  });

  test("an import leaving the repository is neither counted nor refused", async () => {
    const root = await materialise(
      { ...CLEAN, "CLAUDE.md": "@~/claude-shared/principles.md\n@../outside-the-repo.md\n" },
      [".env.example"],
    );
    const outside = join(root, "..", "outside-the-repo.md");
    await using _written = {
      [Symbol.asyncDispose]: async () => {
        await rm(outside, { force: true });
      },
    };
    await Bun.write(outside, sized(30_000));
    expect((await repoContract(root, DEFAULTS)).map(({ message }) => message)).toEqual([]);
  });
});
