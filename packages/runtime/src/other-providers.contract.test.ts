import { realClock } from "@babojubot/process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { vi } from "vitest";
import { runtimeFakes } from "./providers/fake-programs-support.ts";
import { describeRuntimeContract } from "./runtime-contract.ts";
import { createAntigravityProvider } from "./providers/antigravity.ts";
import { createKiroProvider } from "./providers/kiro.ts";
import { createGrokProvider } from "./providers/grok.ts";
import { createCursorProvider } from "./providers/cursor.ts";
import { createOpenCodeProvider } from "./providers/opencode.ts";
import {
  saying,
  antigravityCallLimits,
  cursorCallLimits,
  grokCallLimits,
  kiroCallLimits,
  openCodeCallLimits,
} from "./providers/test-support.ts";

// 실행 시도가 띄운 프로그램의 끝을 계약 시험이 신호로 본다(runtime-contract.ts 약속 2). 실행 시도의 프로그램(`startProcess`)과
// 공용 실행(`launchTree`·`runTree`)을 모두 본다.
vi.mock("./providers/start-process.ts", async (importOriginal) =>
  (await import("./providers/program-watch-support.ts")).watchPrograms(
    await importOriginal()
  )
);
vi.mock("@babojubot/process", async (importOriginal) =>
  (await import("./providers/program-watch-support.ts")).watchProcessPackage(
    await importOriginal()
  )
);
const resources = testFolders({ tier: "process" });
const fake = runtimeFakes(resources);
/**
 * 로그인은 `pnpm provider:login antigravity`가 남기는 자리(연결 폴더)에만 있다.
 * 실행 시도는 조직 폴더로 돌므로 이 로그인이 조직 실행에서 보여야 공통 검사(녹화 재생 포함)가 통과한다.
 */
async function antigravityLogin(dataDir: string) {
  const login = path.join(
    dataDir,
    "providers/antigravity/.gemini/antigravity-cli/antigravity-oauth-token"
  );
  await mkdir(path.dirname(login), { recursive: true });
  await writeFile(login, JSON.stringify({ synthetic: true }));
}
for (const kind of ["antigravity", "opencode"] as const)
  describeRuntimeContract(
    resources,
    `${kind} synthetic process (not recorded model evidence)`,
    {
      launches: "programs",
      ...(kind === "antigravity" && { prepare: antigravityLogin }),
      callLimits:
        kind === "antigravity" ? antigravityCallLimits : openCodeCallLimits,
      provider: (dataDir) =>
        (kind === "antigravity"
          ? createAntigravityProvider
          : createOpenCodeProvider)({
          dataDir,
          command: fake(`${kind}-simulator.mjs`),
          clock: realClock,
          now: () => new Date(),
        }).adapter,
      finishes: saying("진행 상황을 알려 주세요"),
      worksUntilCancelled: saying("실행 유지 연습"),
      unusableSession: { id: "expired" },
      resumes: {
        plant: (note) => saying(`메모해 주세요: ${note}`),
        recall: saying("세션 메모를 알려 주세요"),
        recalled: ({ messages }, note) =>
          messages.some((message) => message.includes(note)),
      },
      steers:
        kind === "opencode"
          ? {
              scene: saying("끼워 넣기 연습"),
              took: ({ messages }, body) =>
                messages.some((message) => message.includes(body)),
            }
          : undefined,
    }
  );

describeRuntimeContract(
  resources,
  "antigravity with recorded protocol output (reviewed real frames, scripted behaviour)",
  {
    launches: "programs",
    prepare: antigravityLogin,
    callLimits: antigravityCallLimits,
    provider: (dataDir) =>
      createAntigravityProvider({
        dataDir,
        command: [
          ...fake("antigravity-simulator.mjs"),
          "--recording",
          path.resolve("test-fixtures/antigravity-recorded.json"),
        ],
        clock: realClock,
        now: () => new Date(),
      }).adapter,
    finishes: saying("진행 상황을 알려 주세요"),
    worksUntilCancelled: saying("실행 유지 연습"),
    unusableSession: { id: "expired" },
    resumes: {
      plant: (note) => saying(`메모해 주세요: ${note}`),
      recall: saying("세션 메모를 알려 주세요"),
      recalled: ({ messages }, note) =>
        messages.some((message) => message.includes(note)),
    },
  }
);

describeRuntimeContract(
  resources,
  "opencode with recorded protocol output (reviewed real frames, scripted behaviour)",
  {
    launches: "programs",
    callLimits: openCodeCallLimits,
    provider: (dataDir) =>
      createOpenCodeProvider({
        dataDir,
        command: [
          ...fake("opencode-simulator.mjs"),
          "--recording",
          path.resolve("test-fixtures/opencode-recorded.json"),
        ],
        clock: realClock,
      }).adapter,
    finishes: saying("진행 상황을 알려 주세요"),
    worksUntilCancelled: saying("실행 유지 연습"),
    unusableSession: { id: "expired" },
    resumes: {
      plant: (note) => saying(`메모해 주세요: ${note}`),
      recall: saying("세션 메모를 알려 주세요"),
      recalled: ({ messages }, note) =>
        messages.some((message) => message.includes(note)),
    },
    steers: {
      scene: saying("끼워 넣기 연습"),
      took: ({ messages }, body) =>
        messages.some((message) => message.includes(body)),
    },
  }
);

describeRuntimeContract(
  resources,
  "kiro synthetic process (not recorded model evidence)",
  {
    launches: "programs",
    callLimits: kiroCallLimits,
    provider: (dataDir) =>
      createKiroProvider({
        dataDir,
        command: [
          ...fake("acp-simulator.ts"),
          "--acp-args",
          "acp",
          "--probe-args",
          "whoami,--format,json",
          "--probe-stdout",
          JSON.stringify({ account: { id: "synthetic-user" } }),
          "--store",
          dataDir,
        ],
        clock: realClock,
      }).adapter,
    finishes: saying("진행 상황을 알려 주세요"),
    worksUntilCancelled: saying("실행 유지 연습"),
    unusableSession: { id: "expired" },
    resumes: {
      plant: (note) => saying(`메모해 주세요: ${note}`),
      recall: saying("세션 메모를 알려 주세요"),
      recalled: ({ messages }, note) =>
        messages.some((message) => message.includes(note)),
    },
  }
);

describeRuntimeContract(
  resources,
  "grok synthetic process (not recorded model evidence)",
  {
    launches: "programs",
    callLimits: grokCallLimits,
    provider: (dataDir) =>
      createGrokProvider({
        dataDir,
        command: [
          ...fake("acp-simulator.ts"),
          "--acp-args",
          "agent,--no-leader,stdio",
          "--probe-args",
          "models",
          "--probe-stdout",
          "You are logged in with grok.com.\n  * simulated-model (default)",
          "--store",
          dataDir,
        ],
        clock: realClock,
      }).adapter,
    finishes: saying("진행 상황을 알려 주세요"),
    worksUntilCancelled: saying("실행 유지 연습"),
    unusableSession: { id: "expired" },
    resumes: {
      plant: (note) => saying(`메모해 주세요: ${note}`),
      recall: saying("세션 메모를 알려 주세요"),
      recalled: ({ messages }, note) =>
        messages.some((message) => message.includes(note)),
    },
  }
);

describeRuntimeContract(
  resources,
  "cursor synthetic process (not recorded model evidence)",
  {
    launches: "programs",
    callLimits: cursorCallLimits,
    provider: (dataDir) =>
      createCursorProvider({
        dataDir,
        command: [
          ...fake("acp-simulator.ts"),
          "--acp-args",
          "acp",
          "--probe-args",
          "status,--format,json",
          "--probe-stdout",
          JSON.stringify({ isAuthenticated: true }),
          "--store",
          dataDir,
        ],
        clock: realClock,
      }).adapter,
    finishes: saying("진행 상황을 알려 주세요"),
    worksUntilCancelled: saying("실행 유지 연습"),
    unusableSession: { id: "expired" },
    resumes: {
      plant: (note) => saying(`메모해 주세요: ${note}`),
      recall: saying("세션 메모를 알려 주세요"),
      recalled: ({ messages }, note) =>
        messages.some((message) => message.includes(note)),
    },
  }
);
