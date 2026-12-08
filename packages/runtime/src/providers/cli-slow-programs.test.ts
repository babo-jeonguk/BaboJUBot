import { readFile } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs, type Acquiring } from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  cliAdapters,
  control,
  createCliHome,
  quirky,
} from "./cli-tolerance-support.ts";
import { createCodexProvider as unownedCodexProvider } from "./codex.ts";
import { ProtocolTimeout } from "./codex-connection.ts";
import { createOpenCodeProvider as unownedOpenCodeProvider } from "./opencode.ts";
import {
  required,
  request,
  runnerMs,
  antigravityCallLimits,
  claudeCallLimits,
  codexCallLimits,
  openCodeCallLimits,
} from "./test-support.ts";
import { providerOwnership, type CallLimits } from "./test-folders.ts";

// 느린 실제 자식 프로세스 시나리오. 지연은 줄이지 않는다. 시험마다의 소유자 하나가 홈과 실행을 맡고, 그 시험의 실행이 끝난 뒤 그 홈을
// 지운다. 시험은 차례로 돈다: 동시 시험에서는 정리를 거는 hook이 어느 시험의 것인지 소유자가 알 수 없다.
const folders = testFolders();
/** 이 파일의 프로바이더 연결·실행 시도를 같은 소유자에 맡기는 입구. */
const providers = providerOwnership(folders);
const adapters = cliAdapters(providers);
const createOpenCodeProvider = providers.owning(
  unownedOpenCodeProvider,
  openCodeCallLimits
);

/** 가짜 CLI가 시작을 일부러 늦추는 시간(`test-fixtures/quirky-cli.synthetic.mjs`의 `slow-start`). */
const slowStartMs = 13_000;
/** 가짜 Codex가 답을 일부러 늦추는 시간(같은 파일의 `slow-answer`). */
const slowAnswerMs = 3_500;
/** 가짜 OpenCode가 모델 목록을 일부러 늦추는 시간(`test-fixtures/opencode-simulator.mjs`의 `--slow-model`). */
const slowModelMs = 11_000;
/**
 * 답하지 않는 끼워 넣기를 기다리는 제품 시한. 시험이 연결에 넘기는 값이라 제품이 이 이름의 시간에 포기한다(`codex.ts`의
 * `timeouts.steer`·`timeouts.steerRecord`, 기본값과 같게 둔다).
 */
const steerAnswerMs = 10_000;
const steerRecordMs = 10_000;
/** 끼워 넣기가 답 없이 끝나기까지: 응답 시한 뒤 대화 기록을 한 번 읽는 시한, 그리고 여유. */
const steerSettleMs = steerAnswerMs + steerRecordMs + outerMarginMs;
/** 이 시험이 연결에 준 시한(`timeouts`)에 맞춘 CallLimits. */
const slowCodexCallLimits = {
  ...codexCallLimits,
  steer: steerSettleMs,
} satisfies CallLimits;

describe("slow programs", () => {
  it(
    "lets Claude take longer than a few seconds to start",
    async () => {
      const { adapter } = adapters.claude(
        await createCliHome(folders),
        "slow-start"
      );
      const result = await folders.within(
        adapter.execute(request(), control()),
        claudeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, slowStartMs, claudeCallLimits.execute])
  );

  it(
    "lets Antigravity take longer than a few seconds to start",
    async () => {
      const { adapter } = adapters.antigravity(
        await createCliHome(folders),
        "slow-start"
      );
      const result = await folders.within(
        adapter.execute(request(), control()),
        antigravityCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, slowStartMs, antigravityCallLimits.execute])
  );

  it(
    "lets Codex take longer than a few seconds to answer",
    async () => {
      const { adapter } = adapters["codex app-server"](
        await createCliHome(folders),
        "slow-answer"
      );
      const result = await folders.within(
        adapter.execute(request(), control()),
        codexCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, slowAnswerMs, codexCallLimits.execute])
  );

  it(
    "does not lose a Codex run when a steer goes unanswered",
    async () => {
      const { adapter } = providers.ownProvider(
        unownedCodexProvider({
          dataDir: await createCliHome(folders),
          command: quirky("codex", "ignores-steer"),
          timeouts: { steer: steerAnswerMs, steerRecord: steerRecordMs },
        }),
        slowCodexCallLimits
      );
      // 프로그램은 받은 끼워 넣기를 작업 폴더에 남긴다.
      const cwd = await folders.within(
        folders.make("babojubot-steer-"),
        folderMakeMs,
        "the steer folder was not made"
      );
      const input = { ...request(), workspace: { cwd, organization: cwd } };
      const messageId = crypto.randomUUID();
      // 프로그램은 adapter가 응답을 기다리다 그만둔 뒤에야 턴을 끝낸다. 끼워 넣기가 그 전에 결과로 돌아오면(보내지 않았거나
      // 답을 받았으면) 턴이 끝나지 않으므로, 실행을 멈춰 시험이 그 결과로 실패하게 한다.
      const stop = new AbortController();
      // 끼워 넣기는 제품 콜백 안에서 시작하는 일이라, 그 일 자체를 이 시험의 소유자가 얻는다: 시험이 그 끝을 받기 전에 실패해도
      // 정리가 그 끝을 확인하고, 받지 않은 거절은 원인과 함께 알린다.
      const steering: { steer?: Acquiring<unknown> } = {};
      const result = await folders.within(
        adapter.execute(input, {
          signal: stop.signal,
          emit: async () => {
            steering.steer ??= folders.acquire(
              async () => {
                // 바깥 획득의 거절로 바꾸려고, 안쪽 끼워 넣기의 기대한 거절을 소유자에게 먼저 받는다.
                const refusal = await folders.rejection(
                  required(
                    adapter,
                    "steer"
                  )({
                    runId: input.identity.runId,
                    messageId,
                    conversationId: crypto.randomUUID(),
                    body: "말",
                  }),
                  slowCodexCallLimits.steer,
                  "the unanswered steer was not refused"
                );
                throw refusal;
              },
              "ends by itself",
              "the unanswered steer",
              { startMs: slowCodexCallLimits.steer }
            );
          },
        }),
        slowCodexCallLimits.execute,
        "the run did not end"
      );
      if (!steering.steer) throw new Error("the run never reported activity");
      // 응답이 없으면 거절("rejected")이 아니라 전달 여부를 모르는 시한 초과다.
      expect(
        await folders.rejection(
          steering.steer,
          slowCodexCallLimits.steer,
          "the unanswered steer was not refused"
        )
      ).toBeInstanceOf(ProtocolTimeout);
      expect(result.stopReason).toBe("completed");
      const received = await readFile(
        path.join(cwd, "steers-received.jsonl"),
        "utf8"
      );
      expect(
        received
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown)
      ).toEqual([{ messageId }]);
    },
    // 끼워 넣기는 실행 안에서 답 없이 끝나고, 실행은 그 뒤에 끝난다.
    runnerMs([
      folderMakeMs,
      folderMakeMs,
      slowCodexCallLimits.execute,
      slowCodexCallLimits.steer,
    ])
  );

  it(
    "lets OpenCode answer slowly",
    async () => {
      const provider = createOpenCodeProvider({
        dataDir: await createCliHome(folders),
        command: [
          process.execPath,
          path.resolve("test-fixtures/opencode-simulator.mjs"),
          "--slow-model",
        ],
      });
      const result = await folders.within(
        provider.adapter.execute(request(), control()),
        openCodeCallLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    },
    runnerMs([folderMakeMs, slowModelMs, openCodeCallLimits.execute])
  );
});
