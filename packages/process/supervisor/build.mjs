import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const folder = fileURLToPath(new URL(".", import.meta.url));
const targets = JSON.parse(
  readFileSync(new URL("targets.json", import.meta.url), "utf8")
);
const target = targets[`${process.platform} ${process.arch}`];
if (target === undefined) {
  console.error(
    `[supervisor] this system (${process.platform} ${process.arch}) has no supervisor build`
  );
  process.exit(1);
}

/** rustup이 rust-toolchain.toml을 찾도록 이 폴더에서 돌린다. */
function run(command, args) {
  console.log(`[supervisor] ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, {
    cwd: folder,
    stdio: "inherit",
    timeout: 30 * 60 * 1000,
    killSignal: "SIGKILL",
  });
  if (result.status === 0) return;
  console.error(
    `[supervisor] ${command} ended with ${result.error ? result.error.message : (result.signal ?? `code ${result.status}`)}`
  );
  process.exit(1);
}

if (process.platform === "linux") run("rustup", ["target", "add", target]);
run("cargo", ["build", "--release", "--locked", "--target", target]);
