// Fake `docker` for the image commands of the test image fixture. argv: <state.json> <docker args...>.
// The state holds the engine, tags (name → image ID), images (ID → labels), what `pull` gives, and failures by command.
// Every call is appended to state.calls. It never talks to a daemon.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isRecord } from "@babojubot/contracts";
import { FakeFault } from "@babojubot/process/fake-end";
import { answerFakeDocker, stateUnreadable } from "./fake-docker-requests.ts";

type Labels = Record<string, string>;
type State = {
  engine: unknown;
  tags: Record<string, string>;
  images: Record<string, { labels: Labels }>;
  pull: Record<string, string>;
  dockerfile: string;
  fail?: Record<string, number>;
  /** 정해 둔 실패가 표준 오류에 내는 글. */
  failureOutput?: string;
  calls: string[][];
  moveBaseOnBuild?: string;
  keepOnRemove?: boolean;
  /** 표식으로 찾는 목록이 만든 이미지를 내지 않는 엔진. */
  unlisted?: boolean;
};

const isRecordOf = <T>(
  value: unknown,
  each: (item: unknown) => item is T
): value is Record<string, T> =>
  isRecord(value) && Object.values(value).every(each);
const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number";
const isImage = (value: unknown): value is { labels: Labels } =>
  isRecord(value) && isRecordOf(value.labels, isText);
const isCall = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isText);

function isState(value: unknown): value is State {
  return (
    isRecord(value) &&
    "engine" in value &&
    isRecordOf(value.tags, isText) &&
    isRecordOf(value.images, isImage) &&
    isRecordOf(value.pull, isText) &&
    isText(value.dockerfile) &&
    (value.fail === undefined || isRecordOf(value.fail, isNumber)) &&
    (value.failureOutput === undefined || isText(value.failureOutput)) &&
    Array.isArray(value.calls) &&
    value.calls.every(isCall) &&
    (value.moveBaseOnBuild === undefined || isText(value.moveBaseOnBuild)) &&
    (value.keepOnRemove === undefined ||
      typeof value.keepOnRemove === "boolean") &&
    (value.unlisted === undefined || typeof value.unlisted === "boolean")
  );
}

function readState(file: string): State {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isState(value))
    throw new FakeFault({
      code: "SCENE_INVALID",
      scene: `${file} is not a state of the fake docker`,
    });
  return value;
}

const [stateFile, ...dockerArgs] = process.argv.slice(2);
if (stateFile === undefined)
  throw new FakeFault({
    code: "BAD_USAGE",
    usage: "fake-docker-images <state.json> <docker args...>",
  });
const state = readState(stateFile);
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));
state.calls.push(dockerArgs);
save();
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

await answerFakeDocker(
  dockerArgs,
  [
    {
      kind: "info",
      read(args) {
        if (
          args[0] !== "info" ||
          args.length !== 3 ||
          args[1] !== "--format" ||
          args[2] !==
            "[{{json .ID}},{{json .Name}},{{json .OSType}},{{json .Architecture}}]"
        )
          return undefined;
        return {};
      },
      reply() {
        console.log(JSON.stringify(state.engine));
        return 0;
      },
    },
    {
      kind: "image ls",
      read(args) {
        const ref = args[4];
        if (
          args[0] !== "image" ||
          args[1] !== "ls" ||
          args.length !== 5 ||
          args[2] !== "-q" ||
          args[3] !== "--no-trunc" ||
          ref === undefined ||
          (idOf(ref) === undefined && !Object.hasOwn(state.pull, ref))
        )
          return undefined;
        return { ref };
      },
      reply(request: { ref: string }) {
        const id = idOf(request.ref);
        if (id !== undefined) console.log(id);
        return 0;
      },
    },
    {
      kind: "image ls",
      read(args) {
        const filter = args.at(-1);
        // Docker 29 lists an untagged image only with `-a`, and every image this fake builds is untagged.
        const all = args[2] === "-a";
        const flags = args.slice(all ? 3 : 2, -1);
        if (
          args[0] !== "image" ||
          args[1] !== "ls" ||
          flags.join(" ") !== "-q --no-trunc --filter" ||
          filter === undefined ||
          !filter.startsWith(invocationFilter) ||
          filter.length <= invocationFilter.length
        )
          return undefined;
        return { filter, all };
      },
      reply(request: { filter: string; all: boolean }) {
        if (request.all && !state.unlisted)
          for (const id of labelled(request.filter)) console.log(id);
        return 0;
      },
    },
    {
      kind: "pull",
      read(args) {
        const name = args[1];
        if (args[0] !== "pull" || args.length !== 2 || name === undefined)
          return undefined;
        const id = Object.hasOwn(state.pull, name)
          ? state.pull[name]
          : undefined;
        return id === undefined ? undefined : { name, id };
      },
      reply({ name, id }: { name: string; id: string }) {
        state.tags[name] = id;
        state.images[id] ??= { labels: {} };
        save();
        return 0;
      },
    },
    {
      kind: "image inspect",
      read(args) {
        const format = args[3];
        const ref = args[4];
        if (
          args[0] !== "image" ||
          args[1] !== "inspect" ||
          args.length !== 5 ||
          args[2] !== "--format" ||
          format === undefined ||
          ref === undefined ||
          (format !== "{{.Id}}" &&
            format !== "[{{json .Id}},{{json .Config.Labels}}]")
        )
          return undefined;
        return { format, ref };
      },
      reply(request: { format: string; ref: string }) {
        const id = idOf(request.ref);
        if (request.format === "{{.Id}}") {
          if (id === undefined) return 1;
          console.log(id);
          return 0;
        }
        const image = id === undefined ? undefined : state.images[id];
        if (id === undefined || image === undefined) return 1;
        console.log(JSON.stringify([id, image.labels]));
        return 0;
      },
    },
    {
      kind: "build",
      read(args) {
        const context = args[6];
        const recipe = args[3];
        const invocation = args[5];
        if (
          args[0] !== "build" ||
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
          return undefined;
        let dockerfile: string;
        try {
          dockerfile = readFileSync(path.join(context, "Dockerfile"), "utf8");
        } catch (error) {
          // Dockerfile이 없는 컨텍스트만 잘못된 요청이고, 그 밖의 읽기 실패는 대역 엔진 고장이다.
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
            return undefined;
          throw stateUnreadable("Dockerfile", error);
        }
        if (
          typeof state.dockerfile !== "string" ||
          dockerfile !== state.dockerfile
        )
          return undefined;
        const [, base] = /^FROM (.+)$/m.exec(dockerfile) ?? [];
        if (base === undefined)
          throw new FakeFault({
            code: "SCENE_INVALID",
            scene: "the Dockerfile has no FROM line",
          });
        return { recipe, invocation, dockerfile, base };
      },
      reply(request: {
        recipe: string;
        invocation: string;
        dockerfile: string;
        base: string;
      }) {
        const labels: Labels = {};
        for (const flag of [request.recipe, request.invocation]) {
          const [key = "", value = ""] = flag.split(/=(.*)/s);
          labels[key] = value;
        }
        for (const [, key, value] of request.dockerfile.matchAll(
          /^LABEL ([^=]+)="([^"]*)"$/gm
        ))
          if (key !== undefined && value !== undefined) labels[key] = value;
        const id = `sha256:${createHash("sha256")
          .update(request.dockerfile + JSON.stringify(labels))
          .digest("hex")}`;
        state.images[id] = { labels };
        if (state.moveBaseOnBuild !== undefined) {
          state.tags[request.base] = state.moveBaseOnBuild;
          state.images[state.moveBaseOnBuild] ??= { labels: {} };
        }
        console.log(id);
        save();
        return 0;
      },
    },
    {
      kind: "image rm",
      read(args) {
        const ids = args.slice(2);
        if (
          args[0] !== "image" ||
          args[1] !== "rm" ||
          ids.length === 0 ||
          !ids.every((id) => Object.hasOwn(state.images, id))
        )
          return undefined;
        return { ids };
      },
      reply(request: { ids: string[] }) {
        if (!state.keepOnRemove)
          for (const id of request.ids) delete state.images[id];
        save();
        return 0;
      },
    },
  ],
  (kind) => {
    const code = state.fail?.[kind];
    if (code !== undefined && state.failureOutput !== undefined)
      process.stderr.write(state.failureOutput);
    return code;
  }
);
