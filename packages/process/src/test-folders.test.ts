import { StageTimeout } from "./stage-timeout-support.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { EventEmitter, once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { assert, expect, it } from "vitest";
import { removeFolder } from "./remove-folder.ts";
import { testFolders } from "./test-folders.ts";
import { entryState, manualClock } from "./test-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { testedRoundsOn, tieredRoundsOn } from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험 대상 소유자가 시험 폴더를 만들기까지. */
    TEST_FOLDERS_FOLDER_MADE: Record<string, never>;
    /** 시험 폴더에 파일을 쓰기까지. */
    TEST_FOLDERS_FILE_WRITTEN: Record<string, never>;
    /** 띄운 프로그램이 시작되기까지. */
    TEST_FOLDERS_PROGRAM_SPAWN: Record<string, never>;
    /** 띄운 프로그램이 닫히기까지. */
    TEST_FOLDERS_PROGRAM_CLOSE: Record<string, never>;
    /** 맡긴 정리 단계가 멈추기 시작하기까지. */
    TEST_FOLDERS_STOP_ARRIVED: Record<string, never>;
    /** 획득이 끝나기까지. */
    TEST_FOLDERS_ACQUIRED: Record<string, never>;
    /** 시험 대상 회차를 닫은 뒤 그 회차의 획득이 끝나기까지. */
    TEST_FOLDERS_LATE_END: Record<string, never>;
    /** 획득의 기대한 거절을 받기까지. */
    TEST_FOLDERS_REFUSED: Record<string, never>;
    /** 정리 뒤 늦은 실패가 보고되기까지. */
    TEST_FOLDERS_LATE_REPORT: Record<string, never>;
    /** 일이 gate에 닿기까지. */
    TEST_FOLDERS_GATE_REACHED: Record<string, never>;
    /** 정리가 맡긴 호출의 끝 확인 상한을 걸기까지. */
    TEST_FOLDERS_CALL_LIMIT_SET: Record<string, never>;
  }
}

/** 시험이 남긴 폴더를 맡는 파일 소유자. */
const outer = testFolders({ tier: "process" });

const closed = failureOf(TestResourceFailure, { code: "CLOSED" });

/** 시험 하나의 시험 대상 소유자. 회차를 열고, 시험이 정한 곳에서 닫는다. */
const opened = (options?: Parameters<typeof tieredRoundsOn>[2]) =>
  testedRoundsOn(outer, realMonotonicClock, "process", options);

it("waits for what uses the folder to finish before removing it", async () => {
  const removals: string[] = [];
  const rounds = opened({
    removeFolder: async (folder: string) => {
      removals.push(folder);
      await removeFolder(folder);
    },
  });
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const order: string[] = [];
  // 맡긴 것은 시험이 풀어 줄 때까지 끝나지 않는다.
  const stopping = outer.signal();
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  owner.own(async () => {
    stopping.fire();
    await finished;
    order.push(
      entryState(root) === "present" ? "stopped with folder" : "folder gone"
    );
  });
  const cleaning = awaitedLater(rounds.finish("passed"));
  await outer.wait(stopping.arrived, "TEST_FOLDERS_STOP_ARRIVED");
  // 멈춤이 끝나지 않은 동안에는 지우기를 부르지 않는다.
  expect(removals).toEqual([]);
  finish();
  await cleaning;
  expect(order).toEqual(["stopped with folder"]);
  expect(removals).toEqual([root]);
  expect(entryState(root)).toBe("absent");
});

it("keeps the folder and reports the failure when something using it does not stop", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const failure = new Error("did not stop");
  owner.own(async () => {
    throw failure;
  });
  await expect(rounds.finish("passed")).rejects.toBe(failure);
  // 시험 소유자가 남긴 폴더는 그 정리 결과를 받은 뒤에 파일 소유자가 넘겨받는다(러너의 정리 차례에 기대지 않는다).
  outer.adopt(root);
  expect(entryState(root)).toBe("present");
});

it("stops a program still running in the folder and waits until it has ended and closed its output", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  await owner.step("TEST_FOLDERS_FILE_WRITTEN", () =>
    writeFile(path.join(root, "a.txt"), "")
  );
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  const spawned = owner.observe(child, "spawn");
  await owner.wait(spawned, "TEST_FOLDERS_PROGRAM_SPAWN");
  await rounds.finish("passed");
  expect(child.signalCode ?? child.exitCode).not.toBeNull();
  expect(child.stdout!.destroyed && child.stderr!.destroyed).toBe(true);
  expect(entryState(root)).toBe("absent");
});

it("counts a program that already ended as stopped", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", ""], { cwd: root, stdio: "pipe" })
  );
  const closedEvent = owner.observe(child, "close");
  await owner.wait(closedEvent, "TEST_FOLDERS_PROGRAM_CLOSE");
  await rounds.finish("passed");
  expect(entryState(root)).toBe("absent");
});

// 정리의 첫 동기 단계는 자기를 닫고 맡은 호출 무장을 끝내는 것이다(시험 자원의 공용 소유 계약). 무장의 끝 표시는 정리가 무엇을
// 기다리기 전에 선다.
it("ends the call armings it owns as the first synchronous step of its cleanup", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const order: string[] = [];
  owner.own(async () => {
    order.push("stopped");
  });
  owner.atClose(() => {
    order.push("arming ended");
  });
  const cleaning = rounds.finish("passed");
  expect(order).toEqual(["arming ended"]);
  await cleaning;
  expect(order).toEqual(["arming ended", "stopped"]);
});

// 정리가 시작된 뒤 맡기는 것은 그 정리가 보지 못한다. 받지 않고 던진다.
it("refuses what is handed to it once its cleanup began", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const cleaning = rounds.finish("passed");
  expect(() => owner.own(async () => {})).toThrow(closed);
  expect(() => owner.atClose(() => {})).toThrow(closed);
  expect(() => owner.adopt(path.join(tmpdir(), "not-made"))).toThrow(closed);
  expect(() => owner.make("test-folders-")).toThrow(closed);
  await cleaning;
});

// 획득 입구 하나(`acquire(start, release)`): 등록이 먼저이고, 닫혔으면 시작하지 않는다. 정리는 진행 중인 획득의 끝을 상한 안에서
// 확인하고, 얻은 것만 놓는다(쓰는 것을 모두 놓은 뒤에만 폴더를 지운다). 끝을 확인하지 못하면 아무것도 지우지 않고 실패한다.
it("does not start an acquisition or a program once its cleanup began", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const cleaning = rounds.finish("passed");
  const started: string[] = [];
  expect(() =>
    owner.acquire(
      async () => {
        started.push("acquisition");
      },
      async () => {}
    )
  ).toThrow(closed);
  expect(() =>
    owner.ownChild(() => {
      started.push("program");
      return spawn(process.execPath, ["-e", ""]);
    })
  ).toThrow(closed);
  expect(started).toEqual([]);
  await cleaning;
});

it("registers an acquisition before starting it, so a cleanup that begins meanwhile waits for it and releases it", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = Promise.withResolvers<string>();
  const released: string[] = [];
  let cleaning: Promise<void> | undefined;
  const acquiring = owner.acquire(
    () => {
      cleaning = rounds.finish("passed");
      return gate.promise;
    },
    async (acquired) => {
      released.push(acquired);
    }
  );
  gate.resolve("socket");
  expect(
    await outer.wait(
      outer.observe(acquiring, "the late end of the acquisition"),
      "TEST_FOLDERS_LATE_END"
    )
  ).toBe("socket");
  await cleaning;
  expect(released).toEqual(["socket"]);
});

it("releases only what was acquired, after its acquisition ended", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = Promise.withResolvers<string>();
  const released: string[] = [];
  const release = async (acquired: string) => {
    released.push(acquired);
  };
  const acquiring = owner.acquire(() => gate.promise, release);
  const refused = new Error("could not acquire");
  const failing = owner.acquire(() => Promise.reject<string>(refused), release);
  // 거절을 기대하는 획득은 소유자의 `rejection`으로 받는다(받은 거절은 정리가 다시 알리지 않는다).
  expect(await owner.rejection(failing, "TEST_FOLDERS_REFUSED")).toBe(refused);
  const cleaning = awaitedLater(rounds.finish("passed"));
  expect(released).toEqual([]);
  gate.resolve("server");
  await outer.wait(
    outer.observe(acquiring, "the late end of the acquisition"),
    "TEST_FOLDERS_LATE_END"
  );
  await cleaning;
  expect(released).toEqual(["server"]);
});

// 제품이 동기로 받는 것(트리·프로그램)은 획득 입구가 그 값을 그대로 돌려준다(Promise로 감싸면 경계 대역이 제품에 돌려줄 값을 잃는다).
// 시작이 던지면 등록한 획득은 얻지 못한 것으로 끝나고 그 실패를 그대로 던진다.
it("hands back what a synchronous start returned, releases it, and throws what a synchronous start threw", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const released: { name: string }[] = [];
  const tree = { name: "tree" };
  const got = owner.acquire(
    () => tree,
    async (acquired) => {
      released.push(acquired);
    }
  );
  expect(got).toBe(tree);
  const failure = new Error("could not launch");
  expect(() =>
    owner.acquire(
      () => {
        throw failure;
      },
      async () => {}
    )
  ).toThrow(sameAs(failure));
  await rounds.finish("passed");
  expect(released).toEqual([tree]);
});

// 놓을 것 없이 끝나기만 하면 되는 것(제품 호출)은 `"ends by itself"`로 맡긴다: 정리는 그 끝을 확인한 뒤에만 폴더를 지운다.
it("waits for an acquisition that ends by itself before removing the folders", async () => {
  // 정리가 호출의 끝을 기다리기 시작한 것(그 확인 상한 타이머)을 본 뒤에야 호출을 끝낸다. 기다리지 않는 정리는 그 전에 폴더를
  // 지우고, 그때 호출은 아직 끝나지 않았다. 기록은 호출이 실제로 끝난 때 적는다.
  const clock = manualClock();
  const call = Promise.withResolvers<string>();
  let answered = false;
  const settled = awaitedLater(
    call.promise.then(() => {
      answered = true;
    })
  );
  const removing = Promise.withResolvers<void>();
  const removedAfterAnswer: boolean[] = [];
  const rounds = testedRoundsOn(outer, clock, "process", {
    removeFolder: async (folder: string) => {
      removedAfterAnswer.push(answered);
      removing.resolve();
      await removeFolder(folder);
    },
  });
  const owner = rounds.owner;
  await owner.within(owner.make("test-folders-"), "TEST_FOLDERS_FOLDER_MADE");
  const calling = owner.acquire(() => call.promise, "ends by itself");
  const cleaning = awaitedLater(rounds.finish("passed"));
  await outer.wait(
    outer.observe(
      Promise.race([clock.whenScheduled(stageTierMs.step), removing.promise]),
      "the cleanup scheduling its step limit or removing the folder"
    ),
    "TEST_FOLDERS_CALL_LIMIT_SET"
  );
  call.resolve("answered");
  expect(
    await outer.wait(
      outer.observe(calling, "the late end of the acquisition"),
      "TEST_FOLDERS_LATE_END"
    )
  ).toBe("answered");
  await cleaning;
  await settled;
  expect(removedAfterAnswer).toEqual([true]);
});

// 획득이 시작한 일은 그 획득의 회차에 묶인다. 앞 시험의 획득이 남긴 늦은 일이 다음 시험이 새로 연 회차에 등록되면, 끝난 시험의 것이
// 다음 시험에서 뜨고 그 시험의 정리 결과를 흐린다. 그래서 닫힌 회차의 늦은 획득은 새 회차가 열렸어도 시작하지 않고 던진다.
it("refuses a late acquisition from a closed round's work even after a new round opened", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const late = awaitedLater(
    owner.acquire(
      () => ({
        late: gate.promise.then(() =>
          owner.acquire(() => {
            started.push("late");
            return "late";
          }, "ends by itself")
        ),
      }),
      "ends by itself"
    ).late
  );
  await rounds.finish("passed");
  rounds.open();
  gate.resolve();
  await expect(late).rejects.toEqual(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(started).toEqual([]);
  await rounds.finish("passed");
});

// 닫는 순간 부르는 끝(`atClose`) 하나가 던져도 정리는 멈추지 않는다. 나머지 끝을 부르고 얻은 것을 놓은 뒤, 그 실패로 실패하고
// 폴더는 남긴다.
it("keeps cleaning when an end called at close throws, then fails with it and keeps the folders", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const ended: string[] = [];
  const released: string[] = [];
  const failure = new Error("an end failed");
  owner.atClose(() => {
    throw failure;
  });
  owner.atClose(() => {
    ended.push("second end");
  });
  owner.acquire(
    () => "server",
    async (acquired) => {
      released.push(acquired);
    }
  );
  await expect(rounds.finish("passed")).rejects.toBe(failure);
  outer.adopt(root);
  expect(ended).toEqual(["second end"]);
  expect(released).toEqual(["server"]);
  expect(entryState(root)).toBe("present");
});

// 얻은 값이 폴더가 아니어도(임시 cluster의 설정처럼 폴더 여럿을 담은 값) 그 폴더들은 `removeFolders`로 맡긴다: 정리는 쓰는 것을 모두
// 놓은 것을 확인한 뒤에만 지운다. 함수 놓기로 지우면 확인하지 못한 것이 있어도 지워진다.
it("removes the folders an acquisition names only after everything it owns ended", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const order: string[] = [];
  const cluster = await owner.within(
    owner.acquire(
      async () => {
        const dataDir = await mkdtemp(
          path.join(tmpdir(), "test-folders-cluster-")
        );
        await mkdir(`${dataDir}.owner`);
        return { dataDir };
      },
      { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] }
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  owner.own(async () => {
    order.push(
      entryState(cluster.dataDir) === "present"
        ? "stopped with folders"
        : "folders gone"
    );
  });
  await rounds.finish("passed");
  expect(order).toEqual(["stopped with folders"]);
  expect(entryState(cluster.dataDir)).toBe("absent");
  expect(entryState(`${cluster.dataDir}.owner`)).toBe("absent");
});

it("releases what uses the folders before removing them, and keeps the folders when a release fails", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const order: string[] = [];
  await owner.within(
    owner.acquire(
      async () => "first",
      async () => {
        order.push("first released");
      }
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  const failure = new Error("did not stop");
  await owner.within(
    owner.acquire(
      async () => "second",
      async () => {
        order.push("second release failed");
        throw failure;
      }
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  await expect(rounds.finish("passed")).rejects.toBe(failure);
  outer.adopt(root);
  expect(order).toEqual(["second release failed", "first released"]);
  expect(entryState(root)).toBe("present");
});

// "remove folder"는 폴더 경로를 얻는 획득만 받는다. 다른 값을 문자열로 바꿔 지우지 않는다.
it("takes a folder removal only for an acquisition that yields a folder path", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  await owner.within(
    // @ts-expect-error -- 경로가 아닌 값의 획득은 폴더 지우기로 놓을 수 없다.
    owner.acquire(async () => 123, "remove folder"),
    "TEST_FOLDERS_ACQUIRED"
  );
  // 형을 우회해도 경로로 바꿔 지우지 않고, 지우지 못한 것으로 정리가 실패한다.
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "NOT_FOLDER_PATH",
        what: "a test resource",
        valueType: "number",
      },
    })
  );
});

// 소유자의 상한 있는 기다림은 획득 하나를 그 자체로만 기다린다: 다른 Promise를 대신 기다리면 한 획득을 기다린다며 다른 획득의 끝을 기다린다.
// 여러 획득은 획득마다 기다려 표준 조합으로 묶고, 다른 신호와의 race는 `gate`·`signal`의 `arrived(…, unless)`다.
// 기다림은 그 획득의 거절을 받았다고 치지 않으므로, race가 받지 않은 획득이 뒤에 거절해도 정리가 원인과 함께 알린다.
it("waits on one acquisition at a time, and reports the later failure of the one a race did not take", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = Promise.withResolvers<void>();
  const failure = new Error("the second call failed");
  const calls = [
    owner.acquire(async () => "first", "ends by itself", "the first call", {
      cap: 50,
    }),
    owner.acquire(
      async () => {
        await gate.promise;
        throw failure;
      },
      "ends by itself",
      "the second call",
      { cap: 50 }
    ),
  ];
  const waits = calls.map((call) =>
    owner.within(call, "TEST_FOLDERS_ACQUIRED")
  );
  expect(await Promise.race(waits)).toBe("first");
  // race가 받지 않은 둘째 기다림도 제 상한으로 끝난다. 그 상한은 획득의 거절을 받은 것이 아니라서 뒤의 거절은 정리가 알린다.
  await expect(waits[1]).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TEST_FOLDERS_ACQUIRED",
      ms: 50,
    })
  );
  // @ts-expect-error -- 소유자의 상한 있는 기다림은 다른 Promise를 대신 기다리지 않는다(셋째 인수가 없다).
  await owner.within(calls[0]!, "TEST_FOLDERS_ACQUIRED", calls[0]);
  gate.resolve();
  // 정리는 단계마다 제 상한이 있어 바깥 시한으로 감싸지 않는다(모은 실패를 그 시한이 버리지 않게).
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the second call" },
      cause: failure,
    })
  );
});

// 기다림이 끝났다고 부른 쪽이 그 결과를 받은 것은 아니다(race가 받지 않은 기다림, 단언 실패로 버린 기다림). 그래서 정리는 거절로 끝난 획득을
// 기다림과 상관없이 원인과 함께 알린다: race 뒤 본문이 남은 획득을 다시 기다리지 않고 나가도 그 거절이 정리에 닿는다.
it("reports the failure of an acquisition the body left after a race, though its wait ended with that failure", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = Promise.withResolvers<void>();
  const failure = new Error("the second call failed");
  const calls = [
    owner.acquire(async () => "first", "ends by itself", "the first call"),
    owner.acquire(
      async () => {
        await gate.promise;
        throw failure;
      },
      "ends by itself",
      "the second call"
    ),
  ];
  expect(
    await Promise.race(
      calls.map((call) => owner.within(call, "TEST_FOLDERS_ACQUIRED"))
    )
  ).toBe("first");
  // 둘째 획득은 제 기다림의 상한보다 먼저 거절한다. 본문은 그 기다림을 다시 보지 않고 나간다.
  gate.resolve();
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the second call" },
      cause: failure,
    })
  );
});

// 거절을 기대하는 시험은 그 거절을 소유자의 `rejection`으로 받는다: 받은 거절은 정리가 다시 알리지 않는다. 이행하면 기대가 틀린
// 것이라 거절하고, 상한이 먼저 끝나면 그 뒤의 거절은 아무도 받지 않았으므로 정리가 알린다.
it("takes an expected failure of an acquisition, so its cleanup does not report it again", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const failure = new Error("the call was refused");
  const refused = owner.acquire(
    async () => {
      throw failure;
    },
    "ends by itself",
    "the refused call"
  );
  expect(await owner.rejection(refused, "TEST_FOLDERS_REFUSED")).toBe(failure);
  const accepted = owner.acquire(async () => 1, "ends by itself", "the call");
  await expect(
    owner.rejection(accepted, "TEST_FOLDERS_REFUSED")
  ).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "ACQUIRED_NOT_REFUSED",
        what: "the call",
      },
      cause: 1,
    })
  );
  const refusedAgain = owner.acquire(
    async () => {
      throw failure;
    },
    "ends by itself",
    "the refused call again"
  );
  expect(
    // @ts-expect-error -- 기대한 거절은 획득 하나만 받는다(다른 Promise를 대신 기다리는 셋째 인수가 없다).
    await owner.rejection(refusedAgain, "TEST_FOLDERS_REFUSED", refused)
  ).toBe(failure);
  await expect(
    // @ts-expect-error -- 기대한 거절은 그 소유자의 획득에서만 받는다.
    owner.rejection(Promise.resolve(1), "TEST_FOLDERS_REFUSED")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "TEST_FOLDERS_REFUSED" },
    })
  );
  await rounds.finish("passed");
});

it("reports an expected failure that came only after the wait for it timed out", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = Promise.withResolvers<void>();
  const failure = new Error("the slow call was refused");
  const slow = owner.acquire(
    async () => {
      await gate.promise;
      throw failure;
    },
    "ends by itself",
    "the slow call",
    { cap: 50 }
  );
  await expect(owner.rejection(slow, "TEST_FOLDERS_REFUSED")).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TEST_FOLDERS_REFUSED",
      ms: 50,
    })
  );
  gate.resolve();
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the slow call" },
      cause: failure,
    })
  );
});

// 러너가 시한으로 본문을 버리면 본문의 기다림은 남은 채 정리가 돈다. 정리가 닫으며 끝낸 획득의 거절은 버려진 기다림이 받아도 시험이
// 받은 것이 아니다: 표시는 소유자가 열린 동안 받은 거절에만 선다.
it("reports a failure the cleanup caused even when a wait the body left behind takes it", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const failure = new Error("the call was cut off by the cleanup");
  let cutOff!: (failure: Error) => void;
  const call = owner.acquire(
    () =>
      new Promise<never>((_, reject) => {
        cutOff = reject;
      }),
    "ends by itself",
    "the call"
  );
  owner.atClose(() => cutOff(failure));
  // 본문은 기대한 거절을 기다리다 버려진다(러너 시한).
  const left = awaitedLater(owner.rejection(call, "TEST_FOLDERS_REFUSED"));
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the call" },
      cause: failure,
    })
  );
  expect(await left).toBe(failure);
});

// 시험 중간에 놓아야 하는 자원(포트 비우기, 닫힘 뒤의 동작 보기)은 그 획득의 놓기를 지금 한 번 돌린다. 정리는 놓기를 다시 돌리지 않고 같은
// 실행의 결과를 받는다.
it("ends an acquisition once when the test asks, and its cleanup receives that same end", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const releases: string[] = [];
  const server = owner.acquire(
    async () => "a server",
    async (value) => {
      releases.push(value);
    },
    "the server"
  );
  const child = owner.acquire(
    () => ({ name: "a program" }),
    async (value) => {
      releases.push(value.name);
    },
    "the program"
  );
  await owner.within(server, "TEST_FOLDERS_ACQUIRED");
  await owner.end(server);
  await owner.end(child);
  await owner.end(server);
  expect(releases).toEqual(["a server", "a program"]);
  await rounds.finish("passed");
  expect(releases).toEqual(["a server", "a program"]);
});

// 시험은 비동기로 얻은 값을 받자마자 그 값으로 끝을 청할 수 있다: 소유자가 값을 획득의 끝보다 늦게 등록하면 받은 직후의 끝은 그 값을 모른다며 거절한다.
it("ends a value the test asks to end right after receiving it", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const releases: string[] = [];
  const handle = await owner.within(
    owner.acquire(
      async () => ({ name: "a database" }),
      async (value) => {
        releases.push(value.name);
      },
      "the database"
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  await owner.end(handle);
  expect(releases).toEqual(["a database"]);
  await rounds.finish("passed");
  expect(releases).toEqual(["a database"]);
});

it("hands its cleanup the failure of an end the test asked for", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const failure = new Error("the close failed");
  const server = owner.acquire(
    async () => "a server",
    async () => {
      throw failure;
    },
    "the server"
  );
  await owner.within(server, "TEST_FOLDERS_ACQUIRED");
  await expect(owner.end(server)).rejects.toBe(failure);
  await expect(rounds.finish("passed")).rejects.toBe(failure);
});

it("refuses to end what is not one of its acquisitions", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  await expect(owner.end({})).rejects.toEqual(
    failureOf(TestResourceMisuse, { code: "END_NOT_ACQUISITION" })
  );
  await rounds.finish("passed");
});

// 확인 뒤 놓기(`whenEnded`). 다른 자원이 쓰는 것(시험 DB)을 지우는 일은 그것을 쓰는 것이 모두 멈춘 것을 확인한 뒤에만 한다.
// 함수 놓기는 앞 놓기가 실패해도 돌아 쓰는 서버를 끄지 못해도 DB를 지우므로, 지우기는 폴더 지우기와 같은 조건에서 돈다.

it("runs a release after the end only once every release confirmed its end, latest first, before removing the folders", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const order: string[] = [];
  await owner.within(
    owner.acquire(async () => "the first database", {
      whenEnded: async (name) => {
        order.push(
          `${name} dropped, folder ${entryState(root) === "present" ? "kept" : "gone"}`
        );
      },
    }),
    "TEST_FOLDERS_ACQUIRED"
  );
  await owner.within(
    owner.acquire(async () => "the second database", {
      whenEnded: async (name) => {
        order.push(`${name} dropped`);
      },
    }),
    "TEST_FOLDERS_ACQUIRED"
  );
  await owner.within(
    owner.acquire(
      async () => "the server",
      async (name) => {
        order.push(`${name} stopped`);
      }
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  await rounds.finish("passed");
  expect(order).toEqual([
    "the server stopped",
    "the second database dropped",
    "the first database dropped, folder kept",
  ]);
  expect(entryState(root)).toBe("absent");
});

it("keeps what a release after the end would remove, and the folders, when a release did not confirm its end", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const dropped: string[] = [];
  await owner.within(
    owner.acquire(async () => "the database", {
      whenEnded: async (name) => {
        dropped.push(name);
      },
    }),
    "TEST_FOLDERS_ACQUIRED"
  );
  const failure = new Error("the server did not stop");
  await owner.within(
    owner.acquire(
      async () => "the server",
      async () => {
        throw failure;
      }
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  await expect(rounds.finish("passed")).rejects.toBe(failure);
  outer.adopt(root);
  expect(dropped).toEqual([]);
  expect(entryState(root)).toBe("present");
});

it("tries every release after the end and the folder removals even when one fails, and reports each failure", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const dropped: string[] = [];
  const failure = new Error("the database was not dropped");
  await owner.within(
    owner.acquire(async () => "the first database", {
      whenEnded: async (name) => {
        dropped.push(name);
      },
    }),
    "TEST_FOLDERS_ACQUIRED"
  );
  await owner.within(
    owner.acquire(async () => "the second database", {
      whenEnded: async () => {
        throw failure;
      },
    }),
    "TEST_FOLDERS_ACQUIRED"
  );
  await expect(rounds.finish("passed")).rejects.toBe(failure);
  expect(dropped).toEqual(["the first database"]);
  expect(entryState(root)).toBe("absent");
});

it("runs no release after the end for a start that failed, since nothing was acquired", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const failure = new Error("the database was not created");
  const dropped: unknown[] = [];
  expect(
    await owner.rejection(
      owner.acquire(() => Promise.reject(failure), {
        whenEnded: async (name) => {
          dropped.push(name);
        },
      }),
      "TEST_FOLDERS_REFUSED"
    )
  ).toBe(failure);
  await rounds.finish("passed");
  expect(dropped).toEqual([]);
});

it("refuses to end early a release that waits for everything to end", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const database = owner.acquire(() => ({ name: "the database" }), {
    whenEnded: async () => undefined,
  });
  await expect(owner.end(database)).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NO_RELEASE", what: "a test resource" },
    })
  );
  await rounds.finish("passed");
});

// 시작이 거절됐을 때의 판정(`failedStart`). 시작이 실패한 뒤 자기 정리(켠 것 끄기)의 실패를 로그로만 남기고 원래 오류로
// 거절하는 제품(내장 Postgres)은, 거절만으로는 켠 것이 끝났는지 모른다. 그 거절을 "얻지 못함"으로 읽으면 아직 쓰는 폴더를 지운다.
// 판정은 오류를 가려 넘기는 것이 아니라 그 끝을 다른 길로 확인하는 단계다: 확인하면 정리가 이어지고, 확인하지 못하면 남긴다.

it("confirms the end of a failed start another way, then cleans up as usual", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const failure = new Error("the cluster did not start");
  const judged: unknown[] = [];
  await expect(
    outer.wait(
      outer.observe(
        owner.acquire(
          () => Promise.reject(failure),
          "ends by itself",
          "the cluster",
          {
            failedStart: async (rejected) => {
              judged.push(rejected);
            },
          }
        ),
        "the end of the refused start"
      ),
      "TEST_FOLDERS_LATE_END"
    )
  ).rejects.toBe(failure);
  await rounds.finish("passed");
  expect(judged).toEqual([failure]);
  expect(entryState(root)).toBe("absent");
});

// 시험이 기대한 거절을 `rejection`으로 받아도 판정은 건너뛰지 않는다: 받은 거절은 끝을 확인한 것이 아니다. 판정이 끝을 확인하지
// 못하면 정리가 실패하고 폴더를 남긴다.
it("still judges the end of a failed start the test took as expected, and keeps the folders when it is not confirmed", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const failure = new Error("the cluster did not start");
  const unconfirmed = new Error("Postgres may still run in the folder");
  expect(
    await owner.rejection(
      owner.acquire(
        () => Promise.reject(failure),
        "ends by itself",
        "the cluster",
        {
          failedStart: async () => {
            throw unconfirmed;
          },
        }
      ),
      "TEST_FOLDERS_REFUSED"
    )
  ).toBe(failure);
  const cleaning = rounds.finish("passed");
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "END_UNCONFIRMED", what: "the cluster", after: "start" },
      cause: failureOf(AggregateError, { errors: [failure, unconfirmed] }),
    })
  );
  outer.adopt(root);
  expect(entryState(root)).toBe("present");
});

it("keeps the folders and reports both failures when the end of a failed start is not confirmed", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const failure = new Error("the cluster did not start");
  const unconfirmed = new Error("Postgres may still run in the folder");
  const dropped: string[] = [];
  await owner.within(
    owner.acquire(async () => "the database", {
      whenEnded: async (name) => {
        dropped.push(name);
      },
    }),
    "TEST_FOLDERS_ACQUIRED"
  );
  await expect(
    outer.wait(
      outer.observe(
        owner.acquire(
          () => Promise.reject(failure),
          "ends by itself",
          "the cluster",
          {
            failedStart: async () => {
              throw unconfirmed;
            },
          }
        ),
        "the end of the refused start"
      ),
      "TEST_FOLDERS_LATE_END"
    )
  ).rejects.toBe(failure);
  const cleaning = rounds.finish("passed");
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "END_UNCONFIRMED", what: "the cluster", after: "start" },
      cause: failureOf(AggregateError, { errors: [failure, unconfirmed] }),
    })
  );
  outer.adopt(root);
  expect(dropped).toEqual([]);
  expect(entryState(root)).toBe("present");
});

// 판정은 그 폴더를 먼저 쓰던 것(앞서 얻은 서버·프로그램)이 놓인 뒤에 돈다. 시작이 거절된 자리에서 돌면 앞서 얻어 아직 도는 것을
// 거절된 시작이 남긴 것과 가르지 못해, 끝난 것도 확인하지 못한 것으로 본다.
it("judges a failed start after releasing everything, including what was acquired before it", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const order: string[] = [];
  await owner.within(
    owner.acquire(
      async () => "the running cluster",
      async () => {
        order.push("stop the running cluster");
      },
      "the running cluster"
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  const failure = new Error("the folder is in use");
  await expect(
    outer.wait(
      outer.observe(
        owner.acquire(
          () => Promise.reject(failure),
          "ends by itself",
          "the second start",
          {
            failedStart: async () => {
              order.push("judge the second start");
            },
          }
        ),
        "the end of the refused start"
      ),
      "TEST_FOLDERS_LATE_END"
    )
  ).rejects.toBe(failure);
  await owner.within(
    owner.acquire(
      async () => "a later connection",
      async () => {
        order.push("close the later connection");
      },
      "the later connection"
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  await rounds.finish("passed");
  expect(order).toEqual([
    "close the later connection",
    "stop the running cluster",
    "judge the second start",
  ]);
});

it("reports a judged start that fails after the cleanup stopped waiting for it", async () => {
  const late = new EventEmitter();
  const rounds = opened({
    lateFailure: (failure: Error) => late.emit("reported", failure),
  });
  const owner = rounds.owner;
  const reported = outer.observe(late, "reported");
  const failing = new EventEmitter();
  const failure = new Error("the cluster did not start");
  const starting = owner.acquire(
    async () => {
      await once(failing, "fail");
      throw failure;
    },
    "ends by itself",
    "the cluster",
    { cap: 50, failedStart: async () => undefined }
  );
  try {
    const timedOut = await rounds.finish("passed").then(
      () => undefined,
      (error: unknown) => error
    );
    expect(timedOut).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "ACQUISITION_END",
        ms: 50,
      })
    );
    assert(timedOut instanceof StageTimeout);
    // 시한이 그 시작의 끝 확인에서 났는지는 진행 중 등록부의 이름으로 가린다.
    expect(
      timedOut.inProgress.map(({ kind, what }) => ({
        kind,
        what,
      }))
    ).toEqual([{ kind: "acquisition", what: "the cluster" }]);
  } finally {
    // 붙잡은 시작을 풀어, 위 단언이 실패해도 시작이 끝나게 한다.
    failing.emit("fail");
  }
  await expect(
    outer.wait(
      outer.observe(starting, "the end of the refused start"),
      "TEST_FOLDERS_LATE_END"
    )
  ).rejects.toBe(failure);
  const [reportedFailure] = await outer.wait(
    reported,
    "TEST_FOLDERS_LATE_REPORT"
  );
  expect(reportedFailure).toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "FAILED_AFTER_CLEANUP", what: "the cluster" },
      cause: failure,
    })
  );
});

// 놓기가 거절됐을 때의 판정(`failedRelease`). 끄기가 일부러 주입한 실패로 끝나는 시험은 그 끝을 다른 길(닫힌 연결 등)로
// 확인한다. 확인하면 그 놓기는 끝난 것이라 뒤 지우기를 막지 않고, 본문이 청한 끝은 그 실패를 그대로 받는다.

it("takes a failed release as ended when its end is confirmed another way, while the test still receives the failure", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const failure = new Error("injected: the owner connection did not close");
  const judged: unknown[] = [];
  const dropped: string[] = [];
  await owner.within(
    owner.acquire(async () => "the database", {
      whenEnded: async (name) => {
        dropped.push(name);
      },
    }),
    "TEST_FOLDERS_ACQUIRED"
  );
  const cluster = owner.acquire(
    () => ({ name: "the cluster" }),
    async () => {
      throw failure;
    },
    "the cluster",
    {
      failedRelease: async (rejected, acquired) => {
        judged.push([rejected, acquired.name]);
      },
    }
  );
  await expect(owner.end(cluster)).rejects.toBe(failure);
  await rounds.finish("passed");
  expect(judged).toEqual([[failure, "the cluster"]]);
  expect(dropped).toEqual(["the database"]);
  expect(entryState(root)).toBe("absent");
});

it("keeps the folders and reports both failures when the end of a failed release is not confirmed", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const root = await owner.within(
    owner.make("test-folders-"),
    "TEST_FOLDERS_FOLDER_MADE"
  );
  const failure = new Error("injected: the owner connection did not close");
  const unconfirmed = new Error("the owner connection still answers");
  await owner.within(
    owner.acquire(
      async () => "the cluster",
      async () => {
        throw failure;
      },
      "the cluster",
      {
        failedRelease: async () => {
          throw unconfirmed;
        },
      }
    ),
    "TEST_FOLDERS_ACQUIRED"
  );
  const cleaning = rounds.finish("passed");
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "the cluster",
        after: "release",
      },
      cause: failureOf(AggregateError, { errors: [failure, unconfirmed] }),
    })
  );
  outer.adopt(root);
  expect(entryState(root)).toBe("present");
});

// 시험이 연 gate·신호는 소유자가 만든다. gate는 제품 콜백이 기다리는 문이라 만드는 순간 정리 첫 동기 단계에 열기를 맡기고
// (본문이 실패해 열지 못해도 정리가 서버·일을 놓기 전에 연다), 도착은 상한 있는 기다림만 내준다(날 `reached` 없음). 기다리는 일이 먼저
// 끝나면(실패든 성공이든) 도착은 그 끝으로 실패한다. 신호는 시험이 기다리는 쪽이라 열 것이 없고 도착만 같다.
it("opens a gate it made as the first step of its cleanup, before what waits on the gate is released", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = owner.gate();
  const order: string[] = [];
  const held = owner.acquire(
    async () => {
      await gate.wait(new AbortController().signal);
      order.push("passed the gate");
    },
    "ends by itself",
    "the held work"
  );
  await owner.wait(gate.arrived, "TEST_FOLDERS_GATE_REACHED", {
    unless: held,
  });
  // 본문은 gate를 열지 않는다(본문이 실패한 길과 같다). 정리가 열어 일이 끝나고, 정리는 그 끝을 확인한다.
  await rounds.finish("passed");
  await outer.wait(
    outer.observe(held, "the late end of the acquisition"),
    "TEST_FOLDERS_LATE_END"
  );
  expect(order).toEqual(["passed the gate"]);
});

it("refuses to make a gate or a signal once its cleanup began", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const cleaning = rounds.finish("passed");
  expect(() => owner.gate()).toThrow(closed);
  expect(() => owner.signal()).toThrow(closed);
  await cleaning;
});

it("ends a wait at its gate with the reason of the signal that aborted it", async () => {
  const rounds = opened();
  const owner = rounds.owner;
  const gate = owner.gate();
  const cancel = new AbortController();
  const reason = new Error("the run was cancelled");
  const waiting = gate.wait(cancel.signal);
  cancel.abort(reason);
  await expect(waiting).rejects.toBe(reason);
  await rounds.finish("passed");
});
