import { realClock, type Clock } from "@babojubot/process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ProviderConnection,
  RunRequest,
  RunResult,
} from "@babojubot/contracts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { actedEndImport, ownedFakes } from "./fake-programs-support.ts";
import { runAcpSession, type AcpSessionOptions } from "./acp-session.ts";
import { fieldsOf } from "@babojubot/contracts";
import { closedOrigin, request } from "./test-support.ts";
import type { OwnedProvider } from "./test-folders.ts";
import { acpRunEndMs } from "./end-limits-support.ts";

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
      url: `${closedOrigin}/api/tools/mcp`,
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
  clock: realClock,
});

type AcpSessionRun = { result: RunResult; activity: unknown[] };

/** 실행은 `ACP_RUN` 단계가 맡고, 정리는 그 단계의 멈춤 신호로 실행을 끝낸 것을 `acpRunEndMs` 안에서 확인한다. */
export async function runOwnedAcpSession(
  owner: Pick<TieredOwner, "step" | "within">,
  options: AcpSessionOptions,
  runRequest: RunRequest,
  controller?: AbortController
): Promise<AcpSessionRun> {
  const activity: unknown[] = [];
  const emit = async (item: unknown) => {
    activity.push(item);
  };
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
        "  throw new Error('unexpected argv');",
        "}",
      ]
    : [];
  const source = [
    actedEndImport,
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
    .map((line) => fieldsOf(JSON.parse(line)));
}

type TieredAcpFileOwner = Pick<TieredOwner, "step" | "within">;

/** 실패·취소 경로에서도 peer가 실제로 받은 메서드와 응답을 직접 단언하게 한다. 파일 쓰기는 `ACP_FILE_IO` 단계가 맡는다. */
export async function writeRecordingAcpPeer(
  owner: TieredAcpFileOwner,
  root: string,
  options: RecordingAcpPeerOptions
): Promise<{ script: string; logFile: string }> {
  const { script, logFile, source } = recordingAcpPeerFiles(root, options);
  await owner.step("ACP_FILE_IO", () => writeFile(script, source));
  return { script, logFile };
}

/** 파일 읽기는 `ACP_FILE_IO` 단계가 맡는다. */
export async function readRecordedFrames(
  owner: TieredAcpFileOwner,
  logFile: string
): Promise<Record<string, unknown>[]> {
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
  clock: Clock;
}) => OwnedProvider<ProviderConnection>;

type ProviderAcpReplayOptions = {
  prefix: string;
  argv: Record<string, unknown>;
  steps: Record<string, unknown>[];
  patch?: Partial<RunRequest>;
};

/** 폴더는 `ACP_FOLDER`, 파일 쓰기·실제 경로 확인은 `ACP_FILE_IO` 단계가 맡는다. */
export async function runAcpSessionReplay(
  owner: Pick<TieredOwner, "acquire" | "make" | "restore" | "step" | "within">,
  options: AcpReplayOptions
): Promise<AcpReplayResult> {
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
    testAcpSessionOptions(root, [...ownedFakes(owner)("replay.mjs"), fixture]),
    runRequest
  );
  return { result, activity, root, realRoot, runRequest };
}

/** 폴더는 `ACP_FOLDER`, 파일 쓰기는 `ACP_FILE_IO`, 맡긴 제공자 실행은 `PROVIDER_EXECUTE` 단계가 맡는다. */
export async function runProviderAcpReplay(
  owner: Pick<TieredOwner, "acquire" | "make" | "restore" | "step" | "within">,
  createProvider: ProviderCreator,
  options: ProviderAcpReplayOptions
): Promise<AcpSessionRun> {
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
      command: [...ownedFakes(owner)("replay.mjs"), fixture],
      clock: realClock,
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
