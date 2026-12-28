import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const folder = fileURLToPath(new URL(".", import.meta.url));
const targets = JSON.parse(
  readFileSync(new URL("targets.json", import.meta.url), "utf8")
);

/** rustup이 rust-toolchain.toml을 찾도록 이 폴더에서 돌린다. */
function run(command, args) {
  console.log(`[supervisor] ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: folder,
    stdio: "inherit",
    timeout: 30 * 60 * 1000,
    killSignal: "SIGKILL",
  });
  if (result.status === 0) return true;
  /** @type {NodeJS.ErrnoException | undefined} */
  const failure = result.error;
  console.error(
    `[supervisor] ${command} ended with ${failure ? (failure.code ?? failure.name) : (result.signal ?? `code ${result.status}`)}`
  );
  return false;
}

/** @param {string | undefined} target */
function build(target) {
  if (target === undefined) {
    console.error(
      `[supervisor] this system (${process.platform} ${process.arch}) has no supervisor build`
    );
    return false;
  }
  return (
    (process.platform !== "linux" ||
      run("rustup", ["target", "add", target])) &&
    run("cargo", ["build", "--release", "--locked", "--target", target])
  );
}

if (!build(targets[`${process.platform} ${process.arch}`]))
  process.exitCode = 1;
