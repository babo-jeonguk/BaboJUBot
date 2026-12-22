// Fake `docker` that never talks to a daemon. argv: <stateDir> <programs JSON> <docker args...>.
// Every call is one JSON line in <stateDir>/calls.jsonl: { args, env }, env being the container env of a `run`.
// `run ... <image> <program> <args...>` runs programs[<program>] on this machine with that env and --workdir.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  watch,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterOutput } from "../../../scripts/exit-after-output.ts";

const [stateDir, programsJson, ...args] = process.argv.slice(2);
if (stateDir === undefined || programsJson === undefined)
  throw new Error(
    "usage: fake-docker <stateDir> <programs JSON> <docker args...>"
  );
const programs = JSON.parse(programsJson);
const missing = (error) =>
  error !== null &&
  typeof error === "object" &&
  "code" in error &&
  error.code === "ENOENT";
/** 그 자리에 파일·폴더·링크가 있는지 본다. 없는 것만 false이고, 다른 실패는 던진다. */
const present = (file) => {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
};
const record = (entry) =>
  appendFileSync(
    path.join(stateDir, "calls.jsonl"),
    JSON.stringify(entry) + "\n"
  );
const flagsWithValue = new Set([
  "--name",
  "--user",
  "-u",
  "--network",
  "--mount",
  "--workdir",
  "-w",
  "--env",
  "-e",
  "--label",
  "-l",
  "--cap-drop",
  "--security-opt",
  "--pull",
  "--publish",
  "-p",
  "--add-host",
  "--memory",
  "--pids-limit",
  "--entrypoint",
]);

const verb = args[0] === "container" ? args[1] : args[0];
// It passes stdin and stdout through and forwards SIGINT and SIGTERM to the program.
if (verb === "run") {
  const rest = args.slice(args.indexOf("run") + 1);
  /** @type {Map<string, string[]>} */
  const options = new Map();
  // 변수 이름은 docker 인수(`-e NAME=value`)에서 온다. 대입한 `__proto__`는 속성이 되지 않으므로 Map에 모은다.
  /** @type {Map<string, string>} */
  const variables = new Map();
  let i = 0;
  for (
    let arg = rest[i];
    arg !== undefined && arg.startsWith("-");
    arg = rest[++i]
  ) {
    if (flagsWithValue.has(arg)) {
      const value = rest[++i];
      if (value === undefined)
        throw new Error(`fake docker: ${arg} has no value`);
      options.set(arg, [...(options.get(arg) ?? []), value]);
      if (arg === "-e" || arg === "--env") {
        const at = value.indexOf("=");
        // process.env도 물려받은 이름(constructor)에 함수를 돌려주므로 가진 변수인지 본다.
        const inherited =
          at < 0 && Object.hasOwn(process.env, value)
            ? process.env[value]
            : undefined;
        if (at >= 0) variables.set(value.slice(0, at), value.slice(at + 1));
        else if (inherited !== undefined) variables.set(value, inherited);
      }
    }
  }
  const [, program, ...programArgs] = rest.slice(i);
  const env = Object.fromEntries(variables);
  record({ args, env });
  const mounts = (options.get("--mount") ?? []).map((spec) =>
    Object.fromEntries(spec.split(",").map((part) => part.split("=")))
  );
  const relay = mounts.find(
    (mount) => mount.target === "/run/babojubot"
  )?.source;
  if (relay) writeFileSync(path.join(stateDir, "relay-dir"), relay);
  // With BABOJUBOT_INBOUND_PORT it stands in for the image's relay.mjs: once the program prints a `{"url":"http://127.0.0.1:N"}` frame,
  // it keeps connections open to the relay folder's inbound.sock and joins each to port N on its first byte.
  const inbound = Boolean(env.BABOJUBOT_INBOUND_PORT);
  /**
   * @param {string} folder the relay folder (the `/run/babojubot` mount source)
   * @param {number} port
   */
  const offer = (folder, port) => {
    const reverse = net.connect(path.join(folder, "inbound.sock"));
    let used = false;
    reverse.once("data", (first) => {
      used = true;
      reverse.pause();
      offer(folder, port);
      const local = net.connect(port, "127.0.0.1", () => {
        local.write(first);
        reverse.pipe(local).pipe(reverse);
        reverse.resume();
      });
      local.on("error", () => reverse.destroy());
      reverse.on("close", () => local.destroy());
    });
    reverse.on("error", () => reverse.destroy());
    reverse.on("close", () => {
      if (!used) setTimeout(() => offer(folder, port), 100).unref();
    });
  };
  // With <stateDir>/pass-output the program shares this program's output directly, and this program ends when the program ends,
  // even if a child it left keeps that output open.
  const passOutput = present(path.join(stateDir, "pass-output"));
  const mapped =
    program === undefined || !Object.hasOwn(programs, program)
      ? undefined
      : programs[program];
  if (!mapped) {
    process.stderr.write(`fake docker: unknown program ${program}\n`);
    process.exit(await afterOutput(127));
  }
  const child = spawn(mapped[0], [...mapped.slice(1), ...programArgs], {
    cwd: options.get("--workdir")?.[0] ?? options.get("-w")?.[0],
    // The program runs on this machine, so the container's mounts are not applied. A program that must see a file mounted
    // over another path (a per-attempt file) reads FAKE_DOCKER_MOUNTS.
    env: {
      PATH: process.env.PATH,
      ...env,
      FAKE_DOCKER_MOUNTS: JSON.stringify(
        mounts.map(({ source, target }) => ({ source, target }))
      ),
    },
    stdio: passOutput ? "inherit" : ["inherit", "pipe", "inherit"],
  });
  let buffer = "";
  child.stdout?.on("data", (chunk) => {
    process.stdout.write(chunk);
    buffer += chunk.toString();
    for (let n; (n = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, n);
      buffer = buffer.slice(n + 1);
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      if (
        frame === null ||
        typeof frame !== "object" ||
        !("url" in frame) ||
        typeof frame.url !== "string"
      )
        continue;
      if (inbound && relay)
        for (let k = 0; k < 4; k++)
          offer(relay, Number(new URL(frame.url).port));
    }
  });
  /** @type {NodeJS.Signals[]} */
  const forwarded = ["SIGINT", "SIGTERM"];
  for (const signal of forwarded) process.on(signal, () => child.kill(signal));
  child.on(passOutput ? "exit" : "close", async (code, signal) =>
    process.exit(await afterOutput(code ?? (signal ? 137 : 1)))
  );
} else {
  const stored = (file, fallback) => {
    try {
      return readFileSync(path.join(stateDir, file), "utf8").trim();
    } catch (error) {
      if (missing(error)) return fallback;
      throw error;
    }
  };
  // `rm` records whether the last run's relay socket (egress.sock) still existed. With <stateDir>/rm-fails it fails and the container stays,
  // so `inspect` finds it; otherwise `inspect` answers "No such container".
  const failing = present(path.join(stateDir, "rm-fails"));
  if (verb === "rm") {
    // With a <stateDir>/rm-hold folder, `rm` writes `asked` there and waits until the test writes `released`.
    const hold = path.join(stateDir, "rm-hold");
    if (present(hold)) {
      const released = path.join(hold, "released");
      writeFileSync(path.join(hold, "asked"), "");
      await new Promise((resolve) => {
        const watcher = watch(hold, () => {
          if (!present(released)) return;
          watcher.close();
          resolve(undefined);
        });
        if (present(released)) {
          watcher.close();
          resolve(undefined);
        }
      });
    }
    const relay = stored("relay-dir", undefined);
    const relayOpen =
      relay !== undefined && present(path.join(relay, "egress.sock"));
    record({ args, relayOpen });
    if (failing) {
      process.stderr.write("Error response from daemon: cannot remove\n");
      process.exit(await afterOutput(1));
    }
    process.exit(await afterOutput(0));
  }
  record({ args });
  if (verb === "inspect" && failing) {
    process.stdout.write("[{}]\n");
    process.exit(await afterOutput(0));
  }
  if (verb === "inspect") {
    process.stderr.write(`Error: No such container: ${args.at(-1)}\n`);
    process.exit(await afterOutput(1));
  }
  // With <stateDir>/info-fails, `info` fails with that file as its error output.
  const infoFailure =
    verb === "info" ? stored("info-fails", undefined) : undefined;
  if (verb === "info" && infoFailure !== undefined) {
    process.stderr.write(infoFailure + "\n");
    process.exit(await afterOutput(1));
  }
  // `info`, `context inspect` and `image inspect` print <stateDir>/info.json, context-host and runner-version, or a local Linux engine,
  // the local socket and "2".
  if (verb === "info")
    process.stdout.write(
      stored(
        "info.json",
        JSON.stringify({
          OSType: "linux",
          OperatingSystem: "Ubuntu 24.04",
          SecurityOptions: ["name=seccomp"],
        })
      ) + "\n"
    );
  if (args[0] === "context" && args[1] === "inspect")
    process.stdout.write(
      stored("context-host", "unix:///var/run/docker.sock") + "\n"
    );
  if (args[0] === "image" && args[1] === "inspect")
    process.stdout.write(stored("runner-version", "2") + "\n");
  process.exit(await afterOutput(0));
}
