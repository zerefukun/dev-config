/**
 * The stand-ins the suites put first on PATH, and the guard against the real
 * `sudo` a box that forbids it sets.
 */
import { join } from "node:path";

/**
 * Set on a box whose rule is that no tool runs under sudo, such as one whose
 * account's sudo is a live server's: a case that would reach the real sudo
 * fails before it does, naming this.
 */
const NO_SUDO = "DEV_CONFIG_NO_SUDO";

/**
 * What bash runs for `name` under `path`. Asked of bash rather than
 * `Bun.which`, which returns a file under a noexec mount that bash skips
 * (probed, bun 1.4.4).
 */
function commandOn(name: string, path: string): string | undefined {
  const answer = Bun.spawnSync(["bash", "-c", 'command -v "$0"', name], { env: { PATH: path } });
  return answer.exitCode === 0 ? answer.stdout.toString().trim() : undefined;
}

/**
 * Fails a case whose stand-in for `name` in `bin` is not what `path` runs, as
 * where `bin` is under a noexec mount: the real command would answer in its
 * place.
 */
export function standsIn(name: string, bin: string, path: string): void {
  const resolved = commandOn(name, path);
  if (resolved !== join(bin, name)) {
    throw new Error(
      `the stand-in ${name} is not what this PATH runs (${resolved ?? "nothing"} is): a directory under a noexec mount cannot hold it`,
    );
  }
}

/**
 * Fails a case that would run the real `sudo` on a box that forbids it: any
 * `sudo` under `path` but a stand-in written inside `fixture`.
 */
export function forbidSudo(path: string, fixture?: string): void {
  if (process.env[NO_SUDO] !== "1") return;
  const sudo = commandOn("sudo", path);
  if (sudo !== undefined && (fixture === undefined || !sudo.startsWith(`${fixture}/`))) {
    throw new Error(
      `this box forbids sudo (${NO_SUDO}=1), and this case would run ${sudo}: unset ${NO_SUDO} to run it on a machine whose sudo is a runner's`,
    );
  }
}
