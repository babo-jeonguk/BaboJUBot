import { failureOf } from "./failure-of-support.ts";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  awaitedLater,
  folderRemoval,
  lifelineClosed,
  removeFolderWithin,
} from "./test-cleanup.ts";
import { acquireLifelines } from "./lifeline-support.ts";
import { testFolders } from "./test-folders.ts";
import { StageTimeout } from "./stage-timeout-support.ts";
import { attemptAll } from "@babojubot/contracts";
import { testedRoundsOn } from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 띄운 프로그램이 끝나기를 기다리는 단계. */
    TEST_CLEANUP_PROGRAM_EXIT: Record<string, never>;
    /** 시한 안에 끝나지 않는 폴더 지우기를 기다리는 단계. */
    TEST_CLEANUP_REMOVE_FOLDER: Record<string, never>;
    /** 상한에서 보고한 폴더 지우기의 진짜 끝을 기다리는 단계. */
    TEST_CLEANUP_REMOVAL_ENDED: Record<string, never>;
    /** 메시지 채널을 단 프로그램이 뜨기까지. */
    TEST_CLEANUP_CHANNEL_SPAWN: Record<string, never>;
  }
}

/** 시험이 띄운 프로그램의 소유자. 띄우기 전에 등록하고, 시험이 끝나면 끄고 닫힐 때까지 기다린다. */
const owner = testFolders({ tier: "process" });

// 한 단계가 실패해도 나머지 단계를 시도하고, 실패를 모아 알린다.
describe("attemptAll", () => {
  it("tries every step in order and succeeds when they all do", async () => {
    const ran: string[] = [];
    await attemptAll([() => ran.push("stop"), async () => ran.push("remove")]);
    expect(ran).toEqual(["stop", "remove"]);
  });

  it("fails with the one failure as it is and still tries the later steps", async () => {
    const stop = new Error("did not stop");
    const ran: string[] = [];
    const outcome = attemptAll([
      () => {
        ran.push("stop");
        throw stop;
      },
      () => ran.push("remove"),
    ]);
    await expect(outcome).rejects.toBe(stop);
    expect(ran).toEqual(["stop", "remove"]);
  });

  it("fails with every failure together when several steps fail", async () => {
    const stop = new Error("did not stop");
    const remove = new Error("folder is locked");
    const outcome = await attemptAll([
      async () => {
        throw stop;
      },
      () => {
        throw remove;
      },
    ]).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(AggregateError);
    expect((outcome as AggregateError).errors).toEqual([stop, remove]);
  });
});

// Node는 메시지 채널을 부모가 끊은 자식에 `close`를 내지 않는다: 정리는 끝남과 출력의 닫힘으로 그 끝을 확인한다.
it("confirms the end of a program whose message channel the test closed", async () => {
  const rounds = testedRoundsOn(owner, realMonotonicClock, "quick");
  const child = rounds.owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        "process.on('disconnect', () => process.exit(0)); setInterval(() => {}, 1000)",
      ],
      { stdio: ["ignore", "pipe", "pipe", "ipc"] }
    )
  );
  await rounds.owner.wait(
    rounds.owner.observe(child, "spawn"),
    "TEST_CLEANUP_CHANNEL_SPAWN"
  );
  const exited = rounds.owner.observe(child, "exit");
  child.disconnect();
  expect(await rounds.owner.wait(exited, "TEST_CLEANUP_PROGRAM_EXIT")).toEqual([
    0,
    null,
  ]);
  await rounds.finish("passed");
  expect(rounds.ended().failures).toEqual([]);
});

// 본문의 `closed`는 소유자의 관찰이라 닫힌 소유자에서 쓸 수 없다. 정리는 정리 기한의 단계로 닫힘을 기다린다.
describe("lifelineClosed", () => {
  it("waits in a release for the program's lifeline to close under the release deadline", async () => {
    const rounds = testedRoundsOn(owner, realMonotonicClock, "process");
    const lifelines = await acquireLifelines(rounds.owner);
    rounds.owner.ownChild(() =>
      spawn(
        process.execPath,
        ["-e", lifelines.hold("program", "process.exit(0)")],
        { stdio: "ignore" }
      )
    );
    const seen: string[] = [];
    rounds.owner.own(async (deadline) => {
      await lifelineClosed(lifelines, "program", deadline);
      seen.push("closed");
    }, "the program's lifeline");
    await rounds.finish("passed");
    expect(seen).toEqual(["closed"]);
  });
});

/** 받은 인수를 남기는 `rm` 대역: 지우기가 그 폴더를 지우는 옵션으로 불렀는지 시험이 단언한다. */
function recordingRm(answer: () => Promise<void>) {
  const received: unknown[][] = [];
  return {
    received,
    rm: (...args: [string, { recursive: true; force: true }]) => {
      received.push(args);
      return answer();
    },
  };
}
const removedWith = (folder: string) => [
  [folder, { recursive: true, force: true }],
];

describe("folderRemoval", () => {
  // 상한은 보고만 끝낸다: 진짜 끝은 지우기 자체가 끝날 때 온다.
  it("reports at its limit while its end waits for the removal itself", async () => {
    const removing = Promise.withResolvers<void>();
    const { rm, received } = recordingRm(() => removing.promise);
    const removal = folderRemoval("/the/stuck/folder", {
      rm,
      removeTimeoutMs: 50,
    });
    const order: string[] = [];
    const ended = awaitedLater(
      removal.ended.then(() => {
        order.push("removal ended");
      })
    );
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.reported,
          "ends by itself",
          "the stuck folder's report"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "FOLDER_REMOVE",
        subject: { folder: "/the/stuck/folder" },
        ms: 50,
      })
    );
    order.push("reported");
    removing.resolve();
    await owner.step("TEST_CLEANUP_REMOVAL_ENDED", () => ended);
    expect(order).toEqual(["reported", "removal ended"]);
    expect(received).toEqual(removedWith("/the/stuck/folder"));
  });

  // 상한 뒤에 난 실패는 보고가 알리지 못했다: 진짜 끝을 기다린 쪽이 그 실패를 받는다.
  it("ends with the failure the removal met after its limit", async () => {
    const removing = Promise.withResolvers<void>();
    // 거절은 지우기가 기다린다(시험은 상한 뒤에 거절시킨다).
    const removed = awaitedLater(removing.promise);
    const { rm, received } = recordingRm(() => removed);
    const removal = folderRemoval("/the/stuck/folder", {
      rm,
      removeTimeoutMs: 50,
    });
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.reported,
          "ends by itself",
          "the stuck folder's report"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toBeInstanceOf(StageTimeout);
    const refused = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    removing.reject(refused);
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.ended,
          "ends by itself",
          "the stuck folder's end"
        ),
        "TEST_CLEANUP_REMOVAL_ENDED"
      )
    ).toBe(refused);
    expect(received).toEqual(removedWith("/the/stuck/folder"));
  });

  // 상한 전에 난 실패는 보고가 이미 알렸다: 진짜 끝은 같은 실패를 다시 내지 않는다.
  it("ends without repeating the failure its report carried", async () => {
    const refused = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    const { rm, received } = recordingRm(() => Promise.reject(refused));
    const removal = folderRemoval("/the/refused/folder", { rm });
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.reported,
          "ends by itself",
          "the refused folder's report"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toBe(refused);
    await owner.step("TEST_CLEANUP_REMOVAL_ENDED", () => removal.ended);
    expect(received).toEqual(removedWith("/the/refused/folder"));
  });
});

describe("removeFolderWithin", () => {
  // 폴더 지우기를 기다리는 데는 이름 있는 상한을 둔다: 지우기가 매달리면 정리가 이름 없이 hook 시한까지 멈춘다.
  it("fails naming the folder when removing it does not end within its bound", async () => {
    const { rm, received } = recordingRm(() => new Promise<never>(() => {}));
    expect(
      await owner.rejection(
        owner.acquire(
          () =>
            removeFolderWithin("/the/stuck/folder", {
              rm,
              removeTimeoutMs: 50,
            }),
          "ends by itself",
          "the stuck folder"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "FOLDER_REMOVE",
        subject: { folder: "/the/stuck/folder" },
        ms: 50,
      })
    );
    expect(received).toEqual(removedWith("/the/stuck/folder"));
  });
});
