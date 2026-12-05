import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { forbidSudo, standsIn } from "./stand-in.ts";

/**
 * The two guards that keep a suite's stand-in the command a case runs
 * (dev-config#17): a case whose PATH would run the real command in the
 * stand-in's place has to fail before it does.
 */

/**
 * A scratch tree holding one directory per name, each with the executables
 * listed for it, and `searched`, a PATH of the named directories. The guards
 * ask bash, so the PATH ends in a directory holding bash and nothing else: the
 * machine's own would bring its sudo.
 */
async function directories(layout: Record<string, readonly string[]>) {
  const root = await mkdtemp(join(tmpdir(), "stand-in-"));
  await mkdir(join(root, "shell"));
  await symlink(Bun.which("bash") ?? "/bin/bash", join(root, "shell", "bash"));
  for (const [directory, commands] of Object.entries(layout)) {
    await mkdir(join(root, directory), { recursive: true });
    for (const command of commands) {
      const file = join(root, directory, command);
      await writeFile(file, "#!/bin/sh\n");
      await chmod(file, 0o755);
    }
  }
  return {
    root,
    at: (directory: string) => join(root, directory),
    searched: (...names: string[]) => [...names, "shell"].map((name) => join(root, name)).join(":"),
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

/** `DEV_CONFIG_NO_SUDO` as a case sets it, put back as it was when the case ends. */
function noSudo(value: string | undefined) {
  const before = process.env["DEV_CONFIG_NO_SUDO"];
  const set = (to: string | undefined) => {
    if (to === undefined) delete process.env["DEV_CONFIG_NO_SUDO"];
    else process.env["DEV_CONFIG_NO_SUDO"] = to;
  };
  set(value);
  return { [Symbol.dispose]: () => set(before) };
}

// Killed: a check that the stand-in's file exists, which passes while another
// directory earlier on the PATH answers for the name.
test("a stand-in passes only where it is what the PATH runs", async () => {
  await using tree = await directories({ bin: ["tool"], earlier: ["tool"], empty: [] });
  expect(() => standsIn("tool", tree.at("bin"), tree.searched("bin"))).not.toThrow();
  expect(() => standsIn("tool", tree.at("bin"), tree.searched("earlier", "bin"))).toThrow(
    `the stand-in tool is not what this PATH runs (${join(tree.at("earlier"), "tool")} is)`,
  );
  expect(() => standsIn("tool", tree.at("bin"), tree.searched("empty"))).toThrow(
    "the stand-in tool is not what this PATH runs (nothing is)",
  );
});

// Killed: a guard that refuses every sudo, the case's own stand-in included,
// and one that lets a sudo outside the case's fixture through.
test("a box that forbids sudo refuses any sudo but a stand-in inside the case's fixture", async () => {
  await using tree = await directories({ "fixture/bin": ["sudo"], system: ["sudo"], empty: [] });
  using _ = noSudo("1");
  expect(() => forbidSudo(tree.searched("system"))).toThrow(
    `this box forbids sudo (DEV_CONFIG_NO_SUDO=1), and this case would run ${join(tree.at("system"), "sudo")}`,
  );
  expect(() => forbidSudo(tree.searched("system"), tree.at("fixture"))).toThrow(
    "this box forbids sudo",
  );
  expect(() => forbidSudo(tree.searched("fixture/bin"), tree.at("fixture"))).not.toThrow();
  expect(() => forbidSudo(tree.searched("empty"))).not.toThrow();
});

// Killed: a guard that is on wherever the variable is unset, which would fail
// every sealed-lane case on a runner, whose sudo the lane is written for.
test("a box that does not forbid sudo is left alone", async () => {
  await using tree = await directories({ system: ["sudo"] });
  using _ = noSudo(undefined);
  expect(() => forbidSudo(tree.searched("system"))).not.toThrow();
});
