import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ProviderConnection,
  RunRequest,
  RunResult,
} from "@babojubot/contracts";
import {
  folderMakeMs,
  isTieredCall,
  ownedStep,
  type ResourceOwner,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  acpRunEndMs,
  runAcpSession,
  type AcpSessionOptions,
} from "./acp-session.ts";
import { record } from "./record.ts";
import { request } from "./test-support.ts";
import type { CallLimits, OwnedProvider } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 맡긴 ACP 세션 실행이 멈춤 신호 뒤 끝나기까지. */
    ACP_RUN: Record<string, never>;
    /** ACP 시험 폴더가 만들어지기까지. */
    ACP_FOLDER: Record<string, never>;
    /** ACP 시험의 파일 쓰기·읽기·실제 경로 확인. */
    ACP_FILE_IO: Record<string, never>;
    /** 맡긴 제공자 실행 하나가 끝나기까지. */
    PROVIDER_EXECUTE: Record<string, never>;
  }
}

export const acpRpc = (id: number, body: Record<string, unknown>) => ({
  frame: { jsonrpc: "2.0", id, ...body },
});

export const acpOrganizationMcp = {
  mcpServers: [
    {
      type: "http",
      name: "organization",
      url: "http://127.0.0.1:1/api/tools/mcp",
      headers: [{ name: "Authorization", value: "Bearer private-run-token" }],
    },
  ],
};

export const acpOpening = [
  { input: { method: "initialize" } },
  acpRpc(1, { result: { protocolVersion: 1 } }),
  { input: { method: "session/new", params: acpOrganizationMcp } },
  acpRpc(2, { result: { sessionId: "saved" } }),
];

export const acpWorkspace = (
  root: string,
  cwd = root
): NonNullable<RunRequest["workspace"]> => ({
  cwd,
  organization: root,
  personal: root,
  peers: [],
});

export const testAcpSessionOptions = (
  root: string,
  command: readonly [string, ...string[]]
): AcpSessionOptions => ({
  logName: "TestAcp",
  dataDir: root,
  connectionId: "test-acp",
  command,
  args: ["acp"],
  env: { ...process.env },
});

type AcpSessionRun = { result: RunResult; activity: unknown[] };

/** 정리는 첫 동기 단계에서 멈춤 신호를 보내고, 실행이 돌아온 것을 `acpRunEndMs` 안에서 확인한 뒤에만 임시 폴더를 지운다. 본문도 같은 상한으로 기다린다. */
export function runOwnedAcpSession(
  folders: ResourceOwner,
  options: AcpSessionOptions,
  runRequest: RunRequest,
  controller?: AbortController
): Promise<AcpSessionRun>;
/** 티어 소유자: 실행은 `ACP_RUN` 단계가 맡고, 정리는 그 단계의 멈춤 신호로 실행을 끝낸 것을 `acpRunEndMs` 안에서 확인한다. */
export function runOwnedAcpSession(
  owner: Pick<TieredOwner, "step" | "within">,
  options: AcpSessionOptions,
  runRequest: RunRequest,
  controller?: AbortController
): Promise<AcpSessionRun>;
export async function runOwnedAcpSession(
  ...args:
    | readonly [
        folders: ResourceOwner,
        options: AcpSessionOptions,
        runRequest: RunRequest,
        controller?: AbortController,
      ]
    | readonly [
        owner: Pick<TieredOwner, "step" | "within">,
        options: AcpSessionOptions,
        runRequest: RunRequest,
        controller?: AbortController,
      ]
): Promise<AcpSessionRun> {
  const activity: unknown[] = [];
  const emit = async (item: unknown) => {
    activity.push(item);
  };
  if (isTieredCall(args)) {
    const [owner, options, runRequest, controller] = args;
    const result = await owner.step(
      "ACP_RUN",
      (signal) =>
        runAcpSession(options, runRequest, {
          signal: controller
            ? AbortSignal.any([controller.signal, signal])
            : signal,
          emit,
        }),
      { cancel: { endMs: acpRunEndMs } }
    );
    return { result, activity };
  }
  const [folders, options, runRequest, controller] = args;
  const stop = new AbortController();
  folders.atClose(() => stop.abort());
  const signal = controller
    ? AbortSignal.any([controller.signal, stop.signal])
    : stop.signal;
  const result = await ownedStep(
    folders,
    "an ACP session run",
    () => runAcpSession(options, runRequest, { signal, emit }),
    acpRunEndMs
  );
  return { result, activity };
}

type RecordingAcpPeerOptions = {
  expectedArgs?: readonly string[];
  body: string;
  /** `stdin`이 닫혀 입력 루프가 끝난 뒤 실행할 코드(정리 중 신호·게이트 동기화용). */
  afterClose?: string;
};

function recordingAcpPeerFiles(root: string, options: RecordingAcpPeerOptions) {
  const script = path.join(root, "recording-acp-peer.mjs");
  const logFile = path.join(root, "received-frames.jsonl");
  const argCheck = options.expectedArgs
    ? [
        `if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(options.expectedArgs))}) {`,
        "  process.exitCode = 24;",
        "  throw new Error('unexpected argv');",
        "}",
      ]
    : [];
  const source = [
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    ...argCheck,
    `const logFile = ${JSON.stringify(logFile)};`,
    "const out = (v) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\\n');",
    "let promptId;",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  if (!line.trim()) continue;",
    "  appendFileSync(logFile, line + '\\n');",
    "  const msg = JSON.parse(line);",
    options.body,
    "}",
    ...(options.afterClose ? [options.afterClose] : []),
    "",
  ].join("\n");
  return { script, logFile, source };
}

function recordedFrames(text: string): Record<string, unknown>[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => record(JSON.parse(line)));
}

type TieredAcpFileOwner = Pick<TieredOwner, "step" | "within">;

const isUntieredPeerCall = (
  args:
    | readonly [root: string, options: RecordingAcpPeerOptions]
    | readonly [
        owner: TieredAcpFileOwner,
        root: string,
        options: RecordingAcpPeerOptions,
      ]
): args is readonly [root: string, options: RecordingAcpPeerOptions] =>
  typeof args[0] === "string";

const isUntieredFramesCall = (
  args:
    | readonly [logFile: string]
    | readonly [owner: TieredAcpFileOwner, logFile: string]
): args is readonly [logFile: string] => typeof args[0] === "string";

/** 실패·취소 경로에서도 peer가 실제로 받은 메서드와 응답을 직접 단언하게 한다. */
export function writeRecordingAcpPeer(
  root: string,
  options: RecordingAcpPeerOptions
): Promise<{ script: string; logFile: string }>;
/** 티어 소유자: 파일 쓰기는 `ACP_FILE_IO` 단계가 맡는다. */
export function writeRecordingAcpPeer(
  owner: TieredAcpFileOwner,
  root: string,
  options: RecordingAcpPeerOptions
): Promise<{ script: string; logFile: string }>;
export async function writeRecordingAcpPeer(
  ...args:
    | readonly [root: string, options: RecordingAcpPeerOptions]
    | readonly [
        owner: TieredAcpFileOwner,
        root: string,
        options: RecordingAcpPeerOptions,
      ]
): Promise<{ script: string; logFile: string }> {
  if (isUntieredPeerCall(args)) {
    const [root, options] = args;
    const { script, logFile, source } = recordingAcpPeerFiles(root, options);
    await writeFile(script, source);
    return { script, logFile };
  }
  if (!isTieredCall(args)) throw new Error("not a tiered test owner");
  const [owner, root, options] = args;
  const { script, logFile, source } = recordingAcpPeerFiles(root, options);
  await owner.step("ACP_FILE_IO", () => writeFile(script, source));
  return { script, logFile };
}

export function readRecordedFrames(
  logFile: string
): Promise<Record<string, unknown>[]>;
/** 티어 소유자: 파일 읽기는 `ACP_FILE_IO` 단계가 맡는다. */
export function readRecordedFrames(
  owner: TieredAcpFileOwner,
  logFile: string
): Promise<Record<string, unknown>[]>;
export async function readRecordedFrames(
  ...args:
    | readonly [logFile: string]
    | readonly [owner: TieredAcpFileOwner, logFile: string]
): Promise<Record<string, unknown>[]> {
  if (isUntieredFramesCall(args)) {
    const [logFile] = args;
    return recordedFrames(await readFile(logFile, "utf8"));
  }
  if (!isTieredCall(args)) throw new Error("not a tiered test owner");
  const [owner, logFile] = args;
  return recordedFrames(
    await owner.step("ACP_FILE_IO", () => readFile(logFile, "utf8"))
  );
}

type AcpReplayOptions = {
  prefix: string;
  steps:
    | Record<string, unknown>[]
    | ((context: {
        root: string;
        realRoot: string;
        runRequest: RunRequest;
      }) => Record<string, unknown>[]);
  patch?: Partial<RunRequest>;
};

type AcpReplayResult = {
  result: RunResult;
  activity: unknown[];
  root: string;
  realRoot: string;
  runRequest: RunRequest;
};

type ProviderCreator = (options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
}) => OwnedProvider<ProviderConnection>;

type ProviderAcpReplayOptions = {
  prefix: string;
  argv: Record<string, unknown>;
  steps: Record<string, unknown>[];
  patch?: Partial<RunRequest>;
};

export function runAcpSessionReplay(
  folders: ResourceOwner,
  options: AcpReplayOptions
): Promise<AcpReplayResult>;
/** 티어 소유자: 폴더는 `ACP_FOLDER`, 파일 쓰기·실제 경로 확인은 `ACP_FILE_IO` 단계가 맡는다. */
export function runAcpSessionReplay(
  owner: Pick<TieredOwner, "make" | "step" | "within">,
  options: AcpReplayOptions
): Promise<AcpReplayResult>;
export async function runAcpSessionReplay(
  ...args:
    | readonly [folders: ResourceOwner, options: AcpReplayOptions]
    | readonly [
        owner: Pick<TieredOwner, "make" | "step" | "within">,
        options: AcpReplayOptions,
      ]
): Promise<AcpReplayResult> {
  if (isTieredCall(args)) {
    const [owner, options] = args;
    const root = await owner.within(owner.make(options.prefix), "ACP_FOLDER");
    const realRoot = await owner.step("ACP_FILE_IO", () => realpath(root));
    const runRequest: RunRequest = {
      ...request(),
      workspace: acpWorkspace(root),
      ...options.patch,
    };
    const steps =
      typeof options.steps === "function"
        ? options.steps({ root, realRoot, runRequest })
        : options.steps;
    const fixture = path.join(root, "fixture.json");
    await owner.step("ACP_FILE_IO", () =>
      writeFile(fixture, JSON.stringify({ argv: { acp: true }, steps }))
    );
    const { result, activity } = await runOwnedAcpSession(
      owner,
      testAcpSessionOptions(root, [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        fixture,
      ]),
      runRequest
    );
    return { result, activity, root, realRoot, runRequest };
  }
  const [folders, options] = args;
  const root = await folders.within(
    folders.make(options.prefix),
    folderMakeMs,
    "the ACP replay folder was not made"
  );
  const realRoot = await realpath(root);
  const runRequest: RunRequest = {
    ...request(),
    workspace: acpWorkspace(root),
    ...options.patch,
  };
  const steps =
    typeof options.steps === "function"
      ? options.steps({ root, realRoot, runRequest })
      : options.steps;
  const fixture = path.join(root, "fixture.json");
  await writeFile(fixture, JSON.stringify({ argv: { acp: true }, steps }));
  const { result, activity } = await runOwnedAcpSession(
    folders,
    testAcpSessionOptions(root, [
      process.execPath,
      path.resolve("test-fixtures/replay.mjs"),
      fixture,
    ]),
    runRequest
  );
  return { result, activity, root, realRoot, runRequest };
}

export function runProviderAcpReplay(
  folders: ResourceOwner,
  createProvider: ProviderCreator,
  limits: CallLimits,
  options: ProviderAcpReplayOptions
): Promise<AcpSessionRun>;
/** 티어 소유자: 폴더는 `ACP_FOLDER`, 파일 쓰기는 `ACP_FILE_IO`, 맡긴 제공자 실행은 `PROVIDER_EXECUTE` 단계가 맡는다. */
export function runProviderAcpReplay(
  owner: Pick<TieredOwner, "make" | "step" | "within">,
  createProvider: ProviderCreator,
  options: ProviderAcpReplayOptions
): Promise<AcpSessionRun>;
export async function runProviderAcpReplay(
  ...args:
    | readonly [
        folders: ResourceOwner,
        createProvider: ProviderCreator,
        limits: CallLimits,
        options: ProviderAcpReplayOptions,
      ]
    | readonly [
        owner: Pick<TieredOwner, "make" | "step" | "within">,
        createProvider: ProviderCreator,
        options: ProviderAcpReplayOptions,
      ]
): Promise<AcpSessionRun> {
  if (isTieredCall(args)) {
    const [owner, createProvider, options] = args;
    const root = await owner.within(owner.make(options.prefix), "ACP_FOLDER");
    const fixture = path.join(root, "fixture.json");
    await owner.step("ACP_FILE_IO", () =>
      writeFile(
        fixture,
        JSON.stringify({ argv: options.argv, steps: options.steps })
      )
    );
    const activity: unknown[] = [];
    const result = await owner.within(
      createProvider({
        dataDir: root,
        command: [
          process.execPath,
          path.resolve("test-fixtures/replay.mjs"),
          fixture,
        ],
      }).adapter.execute(
        {
          ...request(),
          ...options.patch,
          workspace: acpWorkspace(root),
        },
        {
          signal: new AbortController().signal,
          emit: async (item) => {
            activity.push(item);
          },
        }
      ),
      "PROVIDER_EXECUTE"
    );
    return { result, activity };
  }
  const [folders, createProvider, limits, options] = args;
  const root = await folders.within(
    folders.make(options.prefix),
    folderMakeMs,
    "the ACP replay folder was not made"
  );
  const fixture = path.join(root, "fixture.json");
  await writeFile(
    fixture,
    JSON.stringify({ argv: options.argv, steps: options.steps })
  );
  const activity: unknown[] = [];
  const result = await folders.within(
    createProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        fixture,
      ],
    }).adapter.execute(
      {
        ...request(),
        ...options.patch,
        workspace: acpWorkspace(root),
      },
      {
        signal: new AbortController().signal,
        emit: async (item) => {
          activity.push(item);
        },
      }
    ),
    limits.execute,
    "the run did not end"
  );
  return { result, activity };
}
