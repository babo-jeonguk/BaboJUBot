import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  CommandOutputOpen,
  readCommand,
  type BoundedRun,
  realClock,
} from "@babojubot/process";
import { commandEndMs, reportAfter } from "@babojubot/process/test-cleanup";
import { dockerCommandLimitMs, runnerVersion } from "./container.ts";

/**
 * Docker 시험 이미지 한 곳: 준비 스크립트(scripts/prepare-runtime-docker-fixture.ts)가 만들고 인계물을 쓰며, 시험은 인계물을
 * 실제 엔진과 지금 재료에 대조해 같은 이미지일 때만 쓴다. 이미지는 Node 공개 이미지에 시작 프로그램 둘만 얹은 것이다.
 */

export const runnerDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../docker/runner"
);
const runnerFiles = ["entry.sh", "relay.mjs"] as const;
export const defaultFixtureBase = "node:24-bookworm-slim";

/** 느린 CI 망에서 기반 이미지를 받는 시간과, 받아 둔 기반 위에 파일 둘을 얹는 빌드의 상한. */
export const fixturePullMs = 300_000;
export const fixtureBuildMs = 300_000;
/** 대조는 엔진 확인과 이미지 조회 두 명령이다. 명령마다 상한과 그 뒤 끄기의 끝을 더한다. */
export const fixtureCheckMs = reportAfter(
  2 * (dockerCommandLimitMs + commandEndMs)
);
/** 준비의 가장 긴 길: 짧은 명령 여섯(엔진, 기반 찾기, 기반 조회 두 번, 이미지 조회, 이미지 목록)과 받기·빌드, 명령마다 끄기의 끝. */
export const fixturePrepareMs = reportAfter(
  6 * dockerCommandLimitMs + fixturePullMs + fixtureBuildMs + 8 * commandEndMs
);
/** 회수는 목록, 지우기, 다시 목록 세 명령이다. */
export const fixtureRemoveMs = reportAfter(
  3 * (dockerCommandLimitMs + commandEndMs)
);
/** 멈춘 뒤에는 새 명령을 시작하지 않아, 돌던 명령 하나가 끝나는 길만 남는다. */
export const fixtureStopMs = reportAfter(commandEndMs);

const labels = {
  recipe: "babojubot.fixture.recipe",
  invocation: "babojubot.fixture.invocation",
  runner: "babojubot.runner",
} as const;

/** 실패한 docker 명령의 오류 출력에서 남길 끝부분 글자 수. 공개 기반 이미지와 저장소 파일로 빌드해 비밀이 없다. */
const commandStderrTailChars = 2_000;

/** 이미지 ID와 지문의 꼴. 스키마는 부를 때 만든다(모듈 칸에 두지 않는다). */
const imageIdSchema = () => z.string().regex(/^sha256:[0-9a-f]{64}$/);
const handoffSchema = () =>
  z
    .object({
      version: z.literal(1),
      invocation: z.string().min(1),
      engine: z.string().min(1),
      platform: z.string().min(1),
      base: z.string().min(1),
      baseImageId: imageIdSchema(),
      recipeDigest: imageIdSchema(),
      imageId: imageIdSchema(),
      runner: z.string().min(1),
    })
    .strict();
/** 준비가 실제 엔진에서 확인한 뒤 원자적으로 쓰는 인계물. */
export type PreparedDockerFixture = z.infer<ReturnType<typeof handoffSchema>>;

export type DockerFixtureOperation =
  | "engine"
  | "base lookup"
  | "base pull"
  | "base inspect"
  | "build"
  | "image inspect"
  | "image list"
  | "image remove";

export type DockerFixtureDetail =
  | {
      code: "COMMAND_FAILED";
      operation: DockerFixtureOperation;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      killed: boolean;
      stderrTail: string;
    }
  | { code: "OUTPUT_INVALID"; operation: DockerFixtureOperation }
  | { code: "BASE_MOVED"; base: string; before: string; after: string }
  | {
      code: "FIXTURE_MISMATCH";
      field: "engine" | "platform" | "recipeDigest" | "imageId" | "label";
      expected: string;
      actual: string;
    }
  | { code: "HANDOFF_UNREADABLE"; file: string }
  | { code: "IMAGES_LEFT"; invocation: string; ids: readonly string[] }
  | { code: "IMAGE_UNLISTED"; invocation: string; id: string }
  | { code: "STOPPED"; operation: DockerFixtureOperation };

function fixtureMessage(detail: DockerFixtureDetail) {
  switch (detail.code) {
    case "COMMAND_FAILED":
      return `docker ${detail.operation} failed (exit ${detail.exitCode}, signal ${detail.signal}${detail.killed ? ", killed" : ""})${detail.stderrTail === "" ? "" : `: ${detail.stderrTail}`}`;
    case "OUTPUT_INVALID":
      return `docker ${detail.operation} printed what the fixture cannot read`;
    case "BASE_MOVED":
      return `${detail.base} moved from ${detail.before} to ${detail.after} while the fixture was built`;
    case "FIXTURE_MISMATCH":
      return `the prepared fixture does not match: ${detail.field} is ${detail.actual}, expected ${detail.expected}`;
    case "HANDOFF_UNREADABLE":
      return `the prepared fixture handoff ${detail.file} cannot be read`;
    case "IMAGES_LEFT":
      return `images of the fixture ${detail.invocation} are left after their removal: ${detail.ids.join(" ")}`;
    case "IMAGE_UNLISTED":
      return `docker does not list the image ${detail.id} by its label of the fixture ${detail.invocation}, so its removal would not find it`;
    case "STOPPED":
      return `the fixture stopped before docker ${detail.operation}`;
  }
}

/**
 * 시험 이미지 준비·대조·회수의 실패. 원래 오류(파서·파일)는 `cause`에 남긴다.
 * 실패한 docker 명령의 오류 출력은 끝부분만 남긴다: 공개 기반 이미지와 저장소 파일로 빌드해 비밀이 없다.
 */
export class DockerFixtureFailure extends Error {
  override readonly name = "DockerFixtureFailure";
  readonly code: DockerFixtureDetail["code"];
  readonly detail: DockerFixtureDetail;
  constructor(detail: DockerFixtureDetail, options?: ErrorOptions) {
    super(fixtureMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 재료: Dockerfile 글과 시작 프로그램 파일. 지문은 이름·길이·내용을 차례로 이은 sha256이다. */
export async function fixtureRecipe(base: string) {
  const dockerfile = [
    `FROM ${base}`,
    "COPY entry.sh /usr/local/bin/babojubot-entry",
    "COPY relay.mjs /usr/local/lib/babojubot/relay.mjs",
    "RUN chmod 0755 /usr/local/bin/babojubot-entry",
    `LABEL ${labels.runner}="${runnerVersion}"`,
    'ENTRYPOINT ["/usr/local/bin/babojubot-entry"]',
    "",
  ].join("\n");
  const files = await Promise.all(
    runnerFiles.map(async (name) => ({
      name,
      content: await readFile(path.join(runnerDir, name)),
    }))
  );
  const hash = createHash("sha256");
  for (const { name, content } of [
    { name: "Dockerfile", content: Buffer.from(dockerfile) },
    ...files,
  ])
    hash.update(`${name}\0${content.length}\0`).update(content);
  return { dockerfile, files, digest: `sha256:${hash.digest("hex")}` };
}

type Docker = {
  /** docker 명령(`["docker"]` 또는 시험의 대역). */
  command: readonly string[];
  signal: AbortSignal;
};

async function docker(
  { command, signal }: Docker,
  operation: DockerFixtureOperation,
  args: readonly string[],
  limitMs: number = dockerCommandLimitMs
): Promise<{ answer: () => string }> {
  if (signal.aborted)
    throw new DockerFixtureFailure(
      { code: "STOPPED", operation },
      { cause: signal.reason }
    );
  const [file, ...prefix] = command;
  if (file === undefined)
    throw new DockerFixtureFailure({ code: "OUTPUT_INVALID", operation });
  const run = await readCommand(file, [...prefix, ...args], {
    limitMs,
    maxOutputBytes: 64 * 1024,
    signal,
    clock: realClock,
  }).catch((error: unknown) => {
    if (!(error instanceof CommandOutputOpen)) throw error;
    throw refusedRun(error.run, operation, error);
  });
  if (run.childError !== undefined) throw run.childError;
  if (run.code !== 0) throw refusedRun(run, operation);
  return {
    /** 표준 출력을 답으로 읽는다. 잘린 출력은 답이 아니다. */
    answer: () => {
      if (run.excess.stdout) throw refusedRun(run, operation);
      return run.stdout;
    },
  };
}

/** 0으로 끝났어도 표준 출력이 다 왔는지 모르거나 잘렸으면 읽을 수 없는 답이다. */
const refusedRun = (
  run: BoundedRun,
  operation: DockerFixtureOperation,
  cause?: CommandOutputOpen
) =>
  new DockerFixtureFailure(
    run.code === 0
      ? { code: "OUTPUT_INVALID", operation }
      : {
          code: "COMMAND_FAILED",
          operation,
          exitCode: run.code,
          signal: run.signal,
          killed: run.killed,
          stderrTail: run.stderr.slice(-commandStderrTailChars),
        },
    cause === undefined ? undefined : { cause }
  );

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/** 형식(`--format`)이 한 줄 JSON을 찍게 한 명령의 출력. 읽지 못하면 그 명령의 실패다. */
function printed<T>(
  text: string,
  schema: z.ZodType<T>,
  operation: DockerFixtureOperation
): T {
  const found = lines(text);
  const parsed = z
    .string()
    .transform((line, context) => {
      try {
        return JSON.parse(line) as unknown;
      } catch (error) {
        context.addIssue({ code: "custom", message: String(error) });
        return z.NEVER;
      }
    })
    .pipe(schema)
    .safeParse(found.length === 1 ? found[0] : undefined);
  if (!parsed.success)
    throw new DockerFixtureFailure(
      { code: "OUTPUT_INVALID", operation },
      { cause: parsed.error }
    );
  return parsed.data;
}

function oneImageId(text: string, operation: DockerFixtureOperation) {
  const found = lines(text);
  const parsed = imageIdSchema().safeParse(
    found.length === 1 ? found[0] : undefined
  );
  if (!parsed.success)
    throw new DockerFixtureFailure(
      { code: "OUTPUT_INVALID", operation },
      { cause: parsed.error }
    );
  return parsed.data;
}

async function engineOf(run: Docker) {
  const info = await docker(run, "engine", [
    "info",
    "--format",
    "[{{json .ID}},{{json .Name}},{{json .OSType}},{{json .Architecture}}]",
  ]);
  const [id, name, os, architecture] = printed(
    info.answer(),
    z.tuple([
      z.string(),
      z.string().min(1),
      z.string().min(1),
      z.string().min(1),
    ]),
    "engine"
  );
  return { engine: `${id}/${name}`, platform: `${os}/${architecture}` };
}

async function inspectImage(run: Docker, id: string) {
  const inspected = await docker(run, "image inspect", [
    "image",
    "inspect",
    "--format",
    "[{{json .Id}},{{json .Config.Labels}}]",
    id,
  ]);
  const [actualId, imageLabels] = printed(
    inspected.answer(),
    z.tuple([imageIdSchema(), z.record(z.string(), z.string()).nullable()]),
    "image inspect"
  );
  return { id: actualId, labels: imageLabels ?? {} };
}

function expectSame(
  field: Extract<DockerFixtureDetail, { code: "FIXTURE_MISMATCH" }>["field"],
  expected: string,
  actual: string | undefined
) {
  if (actual !== expected)
    throw new DockerFixtureFailure({
      code: "FIXTURE_MISMATCH",
      field,
      expected,
      actual: actual ?? "",
    });
}

async function baseImageId(run: Docker, base: string) {
  const inspected = await docker(run, "base inspect", [
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    base,
  ]);
  return oneImageId(inspected.answer(), "base inspect");
}

/** 그 준비 표식을 단 이미지. 이름이 없는 이미지라 `-a`가 있어야 나온다(Docker 29). */
async function imagesOf(run: Docker, invocation: string) {
  const listed = await docker(run, "image list", [
    "image",
    "ls",
    "-a",
    "-q",
    "--no-trunc",
    "--filter",
    `label=${labels.invocation}=${invocation}`,
  ]);
  const ids = lines(listed.answer()).map((line) =>
    oneImageId(line, "image list")
  );
  return [...new Set(ids)];
}

/**
 * 시험 이미지를 만들고 인계물을 `out`에 쓴다. 기반 이미지가 없을 때만 받고, 빌드 동안 기반이 바뀌면 쓰지 않는다. 빌드 재료는
 * 부른 쪽이 맡은 빈 폴더 `workDir`에 둔다. 인계물은 엔진에서 다시 확인한 값으로 쓴 뒤 이름을 바꿔 한 번에 드러낸다.
 */
export async function prepareDockerFixture({
  docker: command,
  signal,
  base,
  invocation,
  workDir,
  out,
}: {
  docker: readonly string[];
  signal: AbortSignal;
  base: string;
  invocation: string;
  workDir: string;
  out: string;
}): Promise<PreparedDockerFixture> {
  const run = { command, signal };
  const { engine, platform } = await engineOf(run);
  const present = await docker(run, "base lookup", [
    "image",
    "ls",
    "-q",
    "--no-trunc",
    base,
  ]);
  if (lines(present.answer()).length === 0)
    await docker(run, "base pull", ["pull", base], fixturePullMs);
  const before = await baseImageId(run, base);
  const recipe = await fixtureRecipe(base);
  await writeFile(path.join(workDir, "Dockerfile"), recipe.dockerfile);
  for (const { name, content } of recipe.files)
    await writeFile(path.join(workDir, name), content);
  const built = await docker(
    run,
    "build",
    [
      "build",
      "-q",
      "--label",
      `${labels.recipe}=${recipe.digest}`,
      "--label",
      `${labels.invocation}=${invocation}`,
      workDir,
    ],
    fixtureBuildMs
  );
  const id = oneImageId(built.answer(), "build");
  const after = await baseImageId(run, base);
  if (after !== before)
    throw new DockerFixtureFailure({ code: "BASE_MOVED", base, before, after });
  const image = await inspectImage(run, id);
  expectSame("imageId", id, image.id);
  expectSame("label", recipe.digest, image.labels[labels.recipe]);
  expectSame("label", invocation, image.labels[labels.invocation]);
  expectSame("label", runnerVersion, image.labels[labels.runner]);
  // 회수는 이 목록에 나오는 것만 지운다. 나오지 않으면 지운 것 없이 성공으로 보인다.
  if (!(await imagesOf(run, invocation)).includes(id))
    throw new DockerFixtureFailure({ code: "IMAGE_UNLISTED", invocation, id });
  const fixture: PreparedDockerFixture = {
    version: 1,
    invocation,
    engine,
    platform,
    base,
    baseImageId: before,
    recipeDigest: recipe.digest,
    imageId: id,
    runner: runnerVersion,
  };
  const pending = `${out}.${invocation}.pending`;
  await writeFile(pending, JSON.stringify(fixture, null, 2));
  await rename(pending, out);
  return fixture;
}

async function readHandoff(file: string) {
  try {
    return handoffSchema().parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    throw new DockerFixtureFailure(
      { code: "HANDOFF_UNREADABLE", file },
      { cause: error }
    );
  }
}

/** 인계물을 이 엔진과 지금 재료에 대조한다. 하나라도 다르면 실패해 시험은 그 이미지로 아무것도 띄우지 않는다. */
export async function verifyDockerFixture({
  docker: command,
  signal,
  file,
}: {
  docker: readonly string[];
  signal: AbortSignal;
  file: string;
}): Promise<PreparedDockerFixture> {
  const fixture = await readHandoff(file);
  const run = { command, signal };
  const { engine, platform } = await engineOf(run);
  expectSame("engine", fixture.engine, engine);
  expectSame("platform", fixture.platform, platform);
  const recipe = await fixtureRecipe(fixture.base);
  expectSame("recipeDigest", recipe.digest, fixture.recipeDigest);
  const image = await inspectImage(run, fixture.imageId);
  expectSame("imageId", fixture.imageId, image.id);
  expectSame("label", fixture.recipeDigest, image.labels[labels.recipe]);
  expectSame("label", fixture.invocation, image.labels[labels.invocation]);
  expectSame("label", runnerVersion, image.labels[labels.runner]);
  return fixture;
}

/**
 * 한 준비(`invocation`)가 만든 이미지(그 준비 표식을 단 것)만 지운다. 인계물을 쓰기 전에 멈춘 준비의 이미지도 지운다.
 * 기반 이미지와 다른 준비의 이미지는 두고, 지운 뒤에도 남은 것이 있으면 실패한다.
 */
export async function removeDockerFixture({
  docker: command,
  signal,
  invocation,
}: {
  docker: readonly string[];
  signal: AbortSignal;
  invocation: string;
}): Promise<readonly string[]> {
  const run = { command, signal };
  const made = await imagesOf(run, invocation);
  if (made.length > 0)
    await docker(run, "image remove", ["image", "rm", ...made]);
  const left = await imagesOf(run, invocation);
  if (left.length > 0)
    throw new DockerFixtureFailure({
      code: "IMAGES_LEFT",
      invocation,
      ids: left,
    });
  return made;
}
