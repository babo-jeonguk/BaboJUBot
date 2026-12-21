// Fake `docker` for the image commands of the test image fixture. argv: <state.json> <docker args...>.
// The state holds the engine, tags (name → image ID), images (ID → labels), what `pull` gives, and failures by command.
// Every call is appended to state.calls. It never talks to a daemon.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Labels = Record<string, string>;
type State = {
  engine: unknown;
  tags: Record<string, string>;
  images: Record<string, { labels: Labels }>;
  pull: Record<string, string>;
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
if (failure !== undefined) {
  save();
  process.exit(failure);
}
const option = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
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

switch (command) {
  case "info":
    console.log(JSON.stringify(state.engine));
    break;
  case "image ls": {
    const filter = option("--filter");
    const ids =
      filter === undefined
        ? [idOf(args.at(-1))].filter((id) => id !== undefined)
        : labelled(filter);
    for (const id of ids) console.log(id);
    break;
  }
  case "pull": {
    const name = args[1]!;
    const id = state.pull[name]!;
    state.tags[name] = id;
    state.images[id] ??= { labels: {} };
    break;
  }
  case "image inspect": {
    const id = idOf(args.at(-1));
    if (id === undefined) {
      save();
      process.exit(1);
    }
    const format = option("--format");
    console.log(
      format === "{{.Id}}" ? id : JSON.stringify([id, state.images[id]!.labels])
    );
    break;
  }
  case "build": {
    const context = args.at(-1)!;
    const dockerfile = readFileSync(path.join(context, "Dockerfile"), "utf8");
    const labels: Labels = {};
    args.forEach((arg, at) => {
      if (arg === "--label") {
        const [key = "", value = ""] = args[at + 1]!.split(/=(.*)/s);
        labels[key] = value;
      }
    });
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
  case "image rm":
    if (!state.keepOnRemove)
      for (const id of args.slice(2)) delete state.images[id];
    break;
  default:
    save();
    process.exit(125);
}
save();
