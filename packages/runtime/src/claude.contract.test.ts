import { realClock } from "@babojubot/process";
import { testFolders } from "@babojubot/process/testing";
import { runtimeFakes } from "./providers/fake-programs-support.ts";
import { saying, claudeCallLimits } from "./providers/test-support.ts";
import { describeRuntimeContract } from "./runtime-contract.ts";
import { createClaudeProvider } from "./providers/claude.ts";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";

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
async function claudeLogin(dataDir: string) {
  await mkdir(path.join(dataDir, "providers/claude"), { recursive: true });
  await writeFile(
    path.join(dataDir, "providers/claude/setup-token"),
    "synthetic-login",
    { mode: 0o600 }
  );
}

for (const recorded of [false, true])
  describeRuntimeContract(
    resources,
    recorded
      ? "Claude with recorded protocol output (reviewed real frames, scripted behaviour)"
      : "Claude synthetic process (not recorded model evidence)",
    {
      launches: "programs",
      prepare: claudeLogin,
      callLimits: claudeCallLimits,
      provider: (dataDir) =>
        createClaudeProvider({
          dataDir,
          command: [
            ...fake("claude-simulator.mjs"),
            ...(recorded
              ? [
                  "--recording",
                  path.resolve("test-fixtures/claude-recorded.json"),
                ]
              : []),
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
          messages.some((m) => m.includes(note)),
      },
      steers: {
        scene: saying("끼워 넣기 연습"),
        took: ({ messages }, body) => messages.some((m) => m.includes(body)),
      },
    }
  );
