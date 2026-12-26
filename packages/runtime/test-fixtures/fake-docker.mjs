// Fake `docker` that never talks to a daemon. argv: <stateDir> <programs JSON> <docker args...>.
// Every call is one JSON line in <stateDir>/calls.jsonl: { args, env }, env being the container env of a `run`.
// `run ... <image> <program> <args...>` runs programs[<program>] on this machine with that env and --workdir.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { hasErrorCode, isDisconnect } from "@babojubot/contracts/failure";
import { FakeFault } from "@babojubot/process/fake-end";
import { enterFixturePoint, isPointAddress } from "./fixture-point.ts";
import {
  answerFakeDocker,
  FakeDockerStateUnreadable,
} from "./fake-docker-requests.ts";

const [stateDir, programsJson, ...args] = process.argv.slice(2);
if (stateDir === undefined || programsJson === undefined)
  throw new FakeFault({
    code: "BAD_USAGE",
    usage: "fake-docker <stateDir> <programs JSON> <docker args...>",
  });
const programs = JSON.parse(programsJson);
// The socket file may not be there yet, and either end may leave: both are answers. Anything else is a fault of this program.
const socketAbsent = hasErrorCode("ENOENT", "ECONNREFUSED");
const peerGone = (error) => socketAbsent(error) || isDisconnect(error);
const missing = (error) =>
  error !== null &&
  typeof error === "object" &&
  "code" in error &&
  error.code === "ENOENT";
/** 그 자리에 파일·폴더·링크가 있는지 본다. 없는 것만 false이고, 다른 실패는 상태 읽기 실패로 알린다. */
const present = async (file, entry) => {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw new FakeDockerStateUnreadable(entry, error);
  }
};
const stored = async (file, fallback) => {
  try {
    return readFileSync(path.join(stateDir, file), "utf8").trim();
  } catch (error) {
    if (missing(error)) return fallback;
    throw new FakeDockerStateUnreadable(file, error);
  }
};
// fixture-points.json is the point address the test writes before its first docker call, not a signal.
const pointsAt = async () => {
  const text = await stored("fixture-points.json", undefined);
  if (text === undefined) return undefined;
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new FakeDockerStateUnreadable("fixture-points.json", error);
  }
  if (!isPointAddress(value))
    throw new FakeDockerStateUnreadable(
      "fixture-points.json",
      new FakeFault({
        code: "SCENE_INVALID",
        scene: "the fixture point address is malformed",
      })
    );
  return value;
};
const record = (entry) =>
  appendFileSync(
    path.join(stateDir, "calls.jsonl"),
    JSON.stringify(entry) + "\n"
  );
// 제품의 dockerRunArgs와 leftoverContainer가 실제로 보내는 run 인수만 받는다.
const runValueFlags = new Set([
  "--pull",
  "--name",
  "--label",
  "--user",
  "--cap-drop",
  "--security-opt",
  "--network",
  "--mount",
  "--workdir",
  "-e",
  "--entrypoint",
]);
const runBooleanFlags = new Set(["-i", "--rm", "--init", "-d"]);

/** @type {import("./fake-docker-requests.ts").FakeDockerCase<{ kind: "run"; options: Map<string, string[]>; variables: Map<string, string>; program: string; programArgs: string[] }>} */
const runCase = {
  kind: "run",
  read: (args) => {
    const [first] = args;
    if (first !== "run") return undefined;
    const rest = args.slice(1);
    /** @type {Map<string, string[]>} */
    const options = new Map();
    // 변수 이름은 docker 인수(`-e NAME=value`)에서 온다. 대입한 `__proto__`는 속성이 되지 않으므로 Map에 모은다.
    /** @type {Map<string, string>} */
    const variables = new Map();
    let i = 0;
    for (
      let arg = rest[i];
      arg !== undefined && arg.startsWith("-");
      arg = rest[i]
    ) {
      if (runBooleanFlags.has(arg)) {
        i += 1;
        continue;
      }
      if (!runValueFlags.has(arg)) return undefined;
      const value = rest[i + 1];
      if (value === undefined) return undefined;
      options.set(arg, [...(options.get(arg) ?? []), value]);
      if (arg === "-e") {
        const at = value.indexOf("=");
        // process.env도 물려받은 이름(constructor)에 함수를 돌려주므로 가진 변수인지 본다.
        const inherited =
          at < 0 && Object.hasOwn(process.env, value)
            ? process.env[value]
            : undefined;
        if (at >= 0) variables.set(value.slice(0, at), value.slice(at + 1));
        else if (inherited !== undefined) variables.set(value, inherited);
      }
      i += 2;
    }
    const image = rest[i];
    const program = rest[i + 1];
    if (
      image === undefined ||
      image === "" ||
      program === undefined ||
      program === ""
    )
      return undefined;
    return {
      kind: "run",
      options,
      variables,
      program,
      programArgs: rest.slice(i + 2),
    };
  },
  reply: async (request) => {
    const { options, variables, program, programArgs } = request;
    const env = Object.fromEntries(variables);
    record({ args, env });
    const points = await pointsAt();
    if (points !== undefined)
      await enterFixturePoint(points, "docker:run").released;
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
        local.on("error", (error) => {
          if (!peerGone(error)) throw error;
          reverse.destroy();
        });
        reverse.on("close", () => local.destroy());
      });
      reverse.on("error", (error) => {
        if (!peerGone(error)) throw error;
      });
      reverse.on("close", () => {
        if (!used) setTimeout(() => offer(folder, port), 100).unref();
      });
    };
    // With <stateDir>/pass-output the program shares this program's output directly, and this program ends when the program ends,
    // even if a child it left keeps that output open.
    const passOutput = await present(
      path.join(stateDir, "pass-output"),
      "pass-output"
    );
    const mapped = Object.hasOwn(programs, program)
      ? programs[program]
      : undefined;
    if (!mapped) {
      process.stderr.write(`fake docker: unknown program ${program}\n`);
      return 127;
    }
    const child = spawn(mapped[0], [...mapped.slice(1), ...programArgs], {
      cwd: options.get("--workdir")?.[0],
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
    for (const signal of forwarded)
      process.on(signal, () => child.kill(signal));
    return await new Promise((resolve) => {
      child.on(passOutput ? "exit" : "close", (code, signal) =>
        resolve(code ?? (signal ? 137 : 1))
      );
    });
  },
};

/** @type {import("./fake-docker-requests.ts").FakeDockerCase<{ kind: "rm"; name: string }>} */
const rmCase = {
  kind: "rm",
  read: (args) => {
    const [first, second] = args;
    if (first === "rm" && args.length === 3 && second === "-f") {
      const name = args[2];
      if (name !== undefined && name !== "") return { kind: "rm", name };
    }
    return undefined;
  },
  reply: async () => {
    // `rm` records whether the last run's relay socket (egress.sock) still existed. With <stateDir>/rm-fails it fails and the container stays,
    // so `inspect` finds it; otherwise `inspect` answers "No such container".
    const failing = await present(path.join(stateDir, "rm-fails"), "rm-fails");
    const points = await pointsAt();
    if (points !== undefined)
      await enterFixturePoint(points, "docker:rm", "rm").released;
    const relay = await stored("relay-dir", undefined);
    const relayOpen =
      relay !== undefined &&
      (await present(path.join(relay, "egress.sock"), "egress.sock"));
    record({ args, relayOpen });
    if (failing) {
      process.stderr.write("Error response from daemon: cannot remove\n");
      return 1;
    }
    return 0;
  },
};

/** @type {import("./fake-docker-requests.ts").FakeDockerCase<{ kind: "container inspect"; name: string }>} */
const containerInspectCase = {
  kind: "container inspect",
  read: (args) => {
    const [first, second] = args;
    if (first === "container" && second === "inspect" && args.length === 3) {
      const name = args[2];
      if (name !== undefined && name !== "")
        return { kind: "container inspect", name };
    }
    return undefined;
  },
  reply: async (request) => {
    const failing = await present(path.join(stateDir, "rm-fails"), "rm-fails");
    record({ args });
    if (failing) {
      process.stdout.write("[{}]\n");
      return 0;
    }
    process.stderr.write(`Error: No such container: ${request.name}\n`);
    return 1;
  },
};

/** @type {import("./fake-docker-requests.ts").FakeDockerCase<{ kind: "context inspect" }>} */
const contextInspectCase = {
  kind: "context inspect",
  read: (args) => {
    const [first, second] = args;
    if (
      first === "context" &&
      second === "inspect" &&
      args.length === 4 &&
      args[2] === "--format" &&
      args[3] === "{{.Endpoints.docker.Host}}"
    )
      return { kind: "context inspect" };
    return undefined;
  },
  reply: async () => {
    record({ args });
    process.stdout.write(
      (await stored("context-host", "unix:///var/run/docker.sock")) + "\n"
    );
    return 0;
  },
};

/** @type {import("./fake-docker-requests.ts").FakeDockerCase<{ kind: "info" }>} */
const infoCase = {
  kind: "info",
  read: (args) => {
    const [first, second] = args;
    if (
      first === "info" &&
      args.length === 3 &&
      second === "--format" &&
      args[2] === "{{json .}}"
    )
      return { kind: "info" };
    return undefined;
  },
  reply: async () => {
    record({ args });
    // With <stateDir>/info-fails, `info` fails with that file as its error output.
    const infoFailure = await stored("info-fails", undefined);
    if (infoFailure !== undefined) {
      process.stderr.write(infoFailure + "\n");
      return 1;
    }
    process.stdout.write(
      (await stored(
        "info.json",
        JSON.stringify({
          OSType: "linux",
          OperatingSystem: "Ubuntu 24.04",
          SecurityOptions: ["name=seccomp"],
        })
      )) + "\n"
    );
    return 0;
  },
};

/** @type {import("./fake-docker-requests.ts").FakeDockerCase<{ kind: "image inspect" }>} */
const imageInspectCase = {
  kind: "image inspect",
  read: (args) => {
    const [first, second] = args;
    if (
      first === "image" &&
      second === "inspect" &&
      args.length === 5 &&
      args[2] === "--format" &&
      args[3] === '{{ index .Config.Labels "babojubot.runner" }}' &&
      args[4] !== ""
    )
      return { kind: "image inspect" };
    return undefined;
  },
  reply: async () => {
    record({ args });
    process.stdout.write((await stored("runner-version", "2")) + "\n");
    return 0;
  },
};

/** @type {import("./fake-docker-requests.ts").FakeDockerCase<{ kind: "ps" }>} */
const psCase = {
  kind: "ps",
  read: (args) => {
    const [first, second] = args;
    if (
      first === "ps" &&
      args.length === 4 &&
      second === "-aq" &&
      args[2] === "--filter" &&
      args[3]?.startsWith("label=babojubot.owner=") &&
      args[3].length > "label=babojubot.owner=".length
    )
      return { kind: "ps" };
    return undefined;
  },
  reply: () => {
    record({ args });
    return 0;
  },
};

await answerFakeDocker(args, [
  runCase,
  rmCase,
  containerInspectCase,
  contextInspectCase,
  infoCase,
  imageInspectCase,
  psCase,
]);
