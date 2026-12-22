// Fake `docker` for the image commands of the test image fixture. argv: <state.json> <docker args...>.
// The state holds the engine, tags (name → image ID), images (ID → labels), what `pull` gives, and failures by command.
// Every call is appended to state.calls. It never talks to a daemon.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterOutput } from "../../../scripts/exit-after-output.ts";

type Labels = Record<string, string>;
type State = {
  engine: unknown;
  tags: Record<string, string>;
  images: Record<string, { labels: Labels }>;
  pull: Record<string, string>;
  dockerfile: string;
  fail?: Record<string, number>;
  calls: string[][];
  moveBaseOnBuild?: string;
  keepOnRemove?: boolean;
};

const [stateFile, ...args] = process.argv.slice(2);
if (stateFile === undefined)
  throw new Error("usage: fake-docker-images <state.json> <docker args...>");
const state = JSON.parse(readFileSync(stateFile, "utf8")) as State;
state.calls.push(args);
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));
const command = args[0] === "image" ? `image ${args[1]}` : args[0];
const failure = state.fail?.[command];
const unsupported = async (): Promise<never> => {
  save();
  process.stderr.write(
    JSON.stringify({ code: "FAKE_DOCKER_UNSUPPORTED", args }) + "\n"
  );
  process.exit(await afterOutput(64));
};
const missing = (): never => {
  save();
  process.exit(1);
};
const endWithFailure = (code: number): never => {
  save();
  process.exit(code);
};
const labelled = (filter: string) => {
  const [key = "", value] = filter.slice("label=".length).split(/=(.*)/s);
  return Object.entries(state.images)
    .filter(([, image]) => image.labels[key] === value)
    .map(([id]) => id);
};
const idOf = (ref: string | undefined) =>
  ref === undefined
    ? undefined
    : (state.tags[ref] ?? (state.images[ref] ? ref : undefined));
const recipeLabel = "babojubot.fixture.recipe=";
const invocationLabel = "babojubot.fixture.invocation=";
const invocationFilter = `label=${invocationLabel}`;

switch (command) {
  case "info": {
    if (
      args.length !== 3 ||
      args[1] !== "--format" ||
      args[2] !==
        "[{{json .ID}},{{json .Name}},{{json .OSType}},{{json .Architecture}}]"
    )
      await unsupported();
    if (failure !== undefined) endWithFailure(failure);
    console.log(JSON.stringify(state.engine));
    break;
  }
  case "image ls": {
    const ref = args[4];
    if (
      args.length === 5 &&
      args[2] === "-q" &&
      args[3] === "--no-trunc" &&
      ref !== undefined &&
      (idOf(ref) !== undefined || Object.hasOwn(state.pull, ref))
    ) {
      if (failure !== undefined) endWithFailure(failure);
      const id = idOf(ref);
      if (id !== undefined) console.log(id);
      break;
    }
    const filter = args[5];
    if (
      args.length === 6 &&
      args[2] === "-q" &&
      args[3] === "--no-trunc" &&
      args[4] === "--filter" &&
      filter !== undefined &&
      filter.startsWith(invocationFilter) &&
      filter.length > invocationFilter.length
    ) {
      if (failure !== undefined) endWithFailure(failure);
      for (const id of labelled(filter)) console.log(id);
      break;
    }
    await unsupported();
    break;
  }
  case "pull": {
    const name = args[1];
    if (
      args.length !== 2 ||
      name === undefined ||
      !Object.hasOwn(state.pull, name) ||
      typeof state.pull[name] !== "string"
    )
      await unsupported();
    if (failure !== undefined) endWithFailure(failure);
    const id = state.pull[name]!;
    state.tags[name] = id;
    state.images[id] ??= { labels: {} };
    break;
  }
  case "image inspect": {
    const format = args[3];
    const ref = args[4];
    if (
      args.length !== 5 ||
      args[2] !== "--format" ||
      format === undefined ||
      ref === undefined
    )
      await unsupported();
    if (format === "{{.Id}}") {
      const id = idOf(ref);
      if (id === undefined) missing();
      if (failure !== undefined) endWithFailure(failure);
      console.log(id);
      break;
    }
    if (format === "[{{json .Id}},{{json .Config.Labels}}]") {
      const id = idOf(ref);
      const image = id === undefined ? undefined : state.images[id];
      if (id === undefined || image === undefined) missing();
      if (failure !== undefined) endWithFailure(failure);
      console.log(JSON.stringify([id, image.labels]));
      break;
    }
    await unsupported();
    break;
  }
  case "build": {
    const context = args[6];
    const recipe = args[3];
    const invocation = args[5];
    if (
      args.length !== 7 ||
      args[1] !== "-q" ||
      args[2] !== "--label" ||
      args[4] !== "--label" ||
      context === undefined ||
      recipe === undefined ||
      invocation === undefined ||
      !recipe.startsWith(recipeLabel) ||
      recipe.length === recipeLabel.length ||
      !invocation.startsWith(invocationLabel) ||
      invocation.length === invocationLabel.length
    )
      await unsupported();
    let dockerfile: string;
    try {
      dockerfile = readFileSync(path.join(context, "Dockerfile"), "utf8");
    } catch (error) {
      // Dockerfile이 없는 컨텍스트만 잘못된 요청이고, 그 밖의 읽기 실패는 대역 엔진 고장이다.
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        await unsupported();
      throw error;
    }
    if (typeof state.dockerfile !== "string" || dockerfile !== state.dockerfile)
      await unsupported();
    if (failure !== undefined) endWithFailure(failure);
    const labels: Labels = {};
    for (const flag of [recipe, invocation]) {
      const [key = "", value = ""] = flag.split(/=(.*)/s);
      labels[key] = value;
    }
    for (const [, key, value] of dockerfile.matchAll(
      /^LABEL ([^=]+)="([^"]*)"$/gm
    ))
      labels[key!] = value!;
    const id = `sha256:${createHash("sha256")
      .update(dockerfile + JSON.stringify(labels))
      .digest("hex")}`;
    state.images[id] = { labels };
    const base = /^FROM (.+)$/m.exec(dockerfile)![1]!;
    if (state.moveBaseOnBuild !== undefined) {
      state.tags[base] = state.moveBaseOnBuild;
      state.images[state.moveBaseOnBuild] ??= { labels: {} };
    }
    console.log(id);
    break;
  }
  case "image rm": {
    const ids = args.slice(2);
    if (ids.length === 0 || !ids.every((id) => Object.hasOwn(state.images, id)))
      await unsupported();
    if (failure !== undefined) endWithFailure(failure);
    if (!state.keepOnRemove) for (const id of ids) delete state.images[id];
    break;
  }
  default:
    await unsupported();
}
save();
