import { realClock } from "@babojubot/process";
import { present } from "@babojubot/contracts/testing";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Acquiring } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import { pointsArgument } from "../../test-fixtures/fixture-point.ts";
import {
  cliAdapters,
  control,
  createCliHome,
  quirky,
} from "./cli-tolerance-support.ts";
import { createCodexProvider as unownedCodexProvider } from "./codex.ts";
import { ProtocolTimeout } from "./json-rpc-connection.ts";
import { sharedFixturePoints } from "./fixture-points-support.ts";
import { createOpenCodeProvider as unownedOpenCodeProvider } from "./opencode.ts";
import {
  request,
  codexCallLimits,
  openCodeCallLimits,
} from "./test-support.ts";
import { answeredAfter, slowPoint } from "./slow-program-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 느린 프로그램 시험의 끼워 넣기 폴더가 만들어지기까지. */
    CLI_SLOW_FOLDER: Record<string, never>;
    /** 느린 프로그램 시험의 받은 끼워 넣기 기록 읽기. */
    CLI_SLOW_READ: Record<string, never>;
    /** 맡긴 응답 없는 끼워 넣기가 거절되기까지. */
    CLI_SLOW_STEER: Record<string, never>;
  }
}

// 프로그램은 실제 자식이고, 느린 시간은 제품의 타이머만 옮겨 만든다.
// 시험은 차례로 돈다: 동시 시험에서는 정리를 거는 hook이 어느 시험의 것인지 소유자가 알 수 없다.
const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const adapters = cliAdapters(providers, fake);
const createOpenCodeProvider = providers.owning(
  unownedOpenCodeProvider,
  openCodeCallLimits
);

const fixturePoints = sharedFixturePoints(folders);

describe("slow programs", () => {
  it("lets Claude take longer than a few seconds to start", async () => {
    const home = await createCliHome(folders);
    const points = fixturePoints.scene();
    const clock = manualClock();
    const { adapter } = adapters.claude(home, "slow-start", {
      points: points.address,
      clock,
    });
    const result = await answeredAfter(
      folders,
      points,
      clock,
      adapter.execute(request(), control()),
      13_000
    );
    expect(result.stopReason).toBe("completed");
  });

  it("lets Claude stay after its result for as long as it takes", async () => {
    const home = await createCliHome(folders);
    const points = fixturePoints.scene();
    const clock = manualClock();
    const { adapter } = adapters.claude(home, "slow-exit", {
      points: points.address,
      clock,
    });
    const running = adapter.execute(request(), control());
    // 프로그램은 제품이 결과를 받고 입력을 닫은 뒤에야 이 지점에 선다.
    await points.reached(slowPoint, "SLOW_PROGRAM_REACHED", {
      endsWith: running,
    });
    // 프로그램을 끌 시한이 하나도 걸려 있지 않다.
    expect(clock.scheduled()).toEqual([]);
    points.release(slowPoint);
    const result = await folders.within(running, "PROVIDER_EXECUTE");
    expect(result.stopReason).toBe("completed");
  });

  it("lets Antigravity take longer than a few seconds to start", async () => {
    const home = await createCliHome(folders);
    const points = fixturePoints.scene();
    const clock = manualClock();
    const { adapter } = adapters.antigravity(home, "slow-start", {
      points: points.address,
      clock,
    });
    const result = await answeredAfter(
      folders,
      points,
      clock,
      adapter.execute(request(), control()),
      13_000
    );
    expect(result.stopReason).toBe("completed");
  });

  it("lets Codex take longer than a few seconds to answer", async () => {
    const home = await createCliHome(folders);
    const points = fixturePoints.scene();
    const clock = manualClock();
    const { adapter } = adapters.codex(home, "slow-answer", {
      points: points.address,
      clock,
    });
    const result = await answeredAfter(
      folders,
      points,
      clock,
      adapter.execute(request(), control()),
      3_500
    );
    expect(result.stopReason).toBe("completed");
  });

  it("does not lose a Codex run when a steer goes unanswered", async () => {
    const { adapter } = providers.ownProvider(
      unownedCodexProvider({
        dataDir: await createCliHome(folders),
        command: quirky(fake, "codex", "ignores-steer"),
        clock: realClock,
        now: () => new Date(),
      }),
      codexCallLimits
    );
    // 프로그램은 받은 끼워 넣기를 작업 폴더에 남긴다.
    const cwd = await folders.within(
      folders.make("babojubot-steer-"),
      "CLI_SLOW_FOLDER"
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
          steering.steer ??= adapter.steer({
            runId: input.identity.runId,
            messageId,
            conversationId: crypto.randomUUID(),
            body: "말",
          });
        },
      }),
      "PROVIDER_EXECUTE"
    );
    // 응답이 없으면 거절("rejected")이 아니라 전달 여부를 모르는 시한 초과다.
    expect(
      await folders.rejection(
        present(
          steering.steer,
          "the steer sent when the run reported activity"
        ),
        "CLI_SLOW_STEER"
      )
    ).toBeInstanceOf(ProtocolTimeout);
    expect(result.stopReason).toBe("completed");
    const received = await folders.step("CLI_SLOW_READ", () =>
      readFile(path.join(cwd, "steers-received.jsonl"), "utf8")
    );
    expect(
      received
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as unknown)
    ).toEqual([{ messageId }]);
  });

  it("lets OpenCode answer slowly", async () => {
    const points = fixturePoints.scene();
    const clock = manualClock();
    const provider = createOpenCodeProvider({
      clock,
      dataDir: await createCliHome(folders),
      command: [
        ...fake("opencode-simulator.mjs"),
        "--slow-model",
        pointsArgument(points.address),
      ],
    });
    const result = await answeredAfter(
      folders,
      points,
      clock,
      provider.adapter.execute(request(), control()),
      11_000
    );
    expect(result.stopReason).toBe("completed");
  });
});
