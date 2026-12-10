import { LateStageFailure } from "./within-support.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure.ts";
import { TimeoutFailure } from "./within.ts";
import { failureOf } from "./failure-of-support.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  drivenTestFolders,
  drivenTestFoldersOn,
  ownedStep,
  testFolders,
} from "./test-folders.ts";
import { manualClock, within } from "./test-support.ts";
import {
  awaitedLater,
  childCommandMs,
  folderMakeMs,
  ownedTreeRun,
  ownedTreeRunMs,
  ownedTreeRunOwner,
} from "./test-cleanup.ts";
import { outerMarginMs } from "./tree-limits-support.ts";
import {
  drivenHookMs,
  drivenTeardownMs,
  drivenTestMs,
} from "./driven-end-run/limits.ts";

/** 시험이 남긴 폴더를 맡는 파일 소유자. */
const outer = testFolders();

/**
 * 시험 안의 일이 문·신호에 닿거나, 정리가 늦은 실패를 보고하거나, 열린 문이 기다림을 풀기까지의 상한(보고하는 시한). 셀 수 없음: 같은
 * 프로세스 안 Promise와 타이머 몇 개라 제품 상한이 없다. 덮는 것: 공유 시험 컴퓨터 부하에서 이벤트 루프 몇 바퀴.
 */
const arrivalMs = 5_000;

/** vitest 명령 파일과 따로 실행하는 시험(driven-end-run/)의 설정. */
const vitestCli = path.join(
  path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs"
);
const drivenEndConfig = fileURLToPath(
  new URL("./driven-end-run/vitest.config.ts", import.meta.url)
);
/**
 * 따로 실행하는 vitest(트리)의 상한: 안에서 차례로 거치는 이름 상한(driven-end-run/limits.ts)의 합에, 이름 상한이
 * 없는 프로그램 둘(vitest 명령 자기 몫과 그것이 띄우는 작업 프로세스)마다 `childCommandMs`를 더한다.
 */
const drivenEndLimitMs =
  drivenTestMs + drivenHookMs + drivenTeardownMs + 2 * childCommandMs;
/**
 * 따로 실행하는 vitest와 그것이 쓰는 폴더의 소유자. 실행은 폴더보다 뒤에 얻어 정리가 실행을 먼저 끄고 그 끝을 확인한 뒤에 폴더를
 * 지운다. 시한은 그 실행의 상한으로 정한다(`ownedTreeRunOwner`).
 */
const runs = testFolders(afterEach, ownedTreeRunOwner(drivenEndLimitMs));

// 정리가 폴더 지우기를 부른 순서를 남긴다. 지우기는 그대로 한다.
const removals = vi.hoisted(() => [] as string[]);
vi.mock("./remove-folder.ts", async (original) => {
  const actual = await original<typeof import("./remove-folder.ts")>();
  return {
    ...actual,
    removeFolder: (...args: Parameters<typeof actual.removeFolder>) => {
      removals.push(args[0]);
      return actual.removeFolder(...args);
    },
  };
});

/**
 * 이 경로(`at`, 그 시험만의 무작위 접두)로 시작하는 폴더 만들기를 시험이 풀 때까지 붙잡는다. 붙잡은 만들기의 경로를 `held`에 남긴다.
 * 대역은 불린 순간 잡는다.
 */
const making = vi.hoisted(() => ({
  hold: undefined as
    | { at: string; gate: Promise<void>; held: string[]; reached: () => void }
    | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const mkdtemp = async (...args: Parameters<typeof actual.mkdtemp>) => {
    const hold = making.hold;
    if (hold && String(args[0]) === hold.at) {
      hold.held.push(hold.at);
      hold.reached();
      await hold.gate;
    }
    return actual.mkdtemp(...args);
  };
  return { ...actual, mkdtemp, default: { ...actual, mkdtemp } };
});

// 정리는 폴더를 쓰던 것이 모두 끝난 뒤에 폴더를 지운다. 정리를 시험이 직접 부른다(`drivenTestFolders`).

// 본문이 정리를 부르지 않고 끝나면 같은 정리가 시험 끝에 돌고 러너가 받는다(다른 소유자의 놓기로 맡기면 그 놓기의 기한 아래에 놓인다).
// 시험 끝의 정리는 그 시험이 끝난 뒤에야 보이므로, 그런 시험 하나(driven-end-run/)를 따로 실행해 결과와 흔적을 본다(CODING_STANDARDS.md#격리).
it(
  "runs the cleanup of an owner the test drives when a test ends without calling it",
  async () => {
    const folder = await runs.within(
      runs.make("driven-end-"),
      folderMakeMs,
      "the driven-end folder was not made"
    );
    const report = path.join(folder, "report.json");
    const trace = path.join(folder, "released");
    // 따로 실행하는 vitest는 작업 프로세스를 띄우므로 트리로 끝까지 돌린다(`ownedTreeRun`). 실행은 상한(`drivenEndLimitMs`)과 그 뒤
    // 끄기의 상한 합 안에서 끝난다.
    const run = await ownedTreeRun(
      runs,
      {
        command: [
          process.execPath,
          vitestCli,
          "run",
          "--config",
          drivenEndConfig,
        ],
        args: [],
        cwd: path.dirname(drivenEndConfig),
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          DRIVEN_END_REPORT: report,
          DRIVEN_END_TRACE: trace,
        },
        limitMs: drivenEndLimitMs,
      },
      "the separate vitest run"
    );
    const output = `${run.stdout}${run.stderr}`;
    expect(run.code, output).toBe(0);
    const result = JSON.parse(await readFile(report, "utf8")) as {
      testResults: { assertionResults: { title: string; status: string }[] }[];
    };
    expect(
      result.testResults.flatMap(({ assertionResults }) =>
        assertionResults.map(({ title, status }) => ({ title, status }))
      ),
      output
    ).toEqual([
      { title: "leaves its cleanup uncalled in the body", status: "passed" },
    ]);
    expect(await readFile(trace, "utf8"), output).toBe("held");
  },
  folderMakeMs + ownedTreeRunMs(drivenEndLimitMs) + outerMarginMs
);

// 본문이 정리를 부른 뒤 실패하면 시험 끝의 정리가 다시 불리고, 진행 중인 정리의 끝을 기다린다: 바로 끝나면 앞 정리의 실패가 다른 시험에 붙는다.
// 놓기는 늦게 얻은 것부터 돌고 끝나지 않는 놓기는 놓기 기한(50 ms)에서 끊긴다. 다시 부른 정리가 끝났을 때 먼저 얻은 것의 놓기가
// 이미 돌았으면 앞 정리가 마지막 놓기를 마칠 때까지 기다린 것이다.
it("makes a later call of its cleanup wait for the cleanup already running", async () => {
  const test = drivenTestFolders({ stopTimeoutMs: 50 });
  const releasedLast = vi.fn();
  await test.acquire(
    async () => "released last",
    async () => {
      releasedLast();
    },
    "the value released last"
  );
  await test.acquire(
    async () => "held",
    () => new Promise<never>(() => {}),
    "the held value"
  );
  const first = awaitedLater(test.cleanup());
  await test.cleanup();
  expect(releasedLast).toHaveBeenCalledOnce();
  await expect(first).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "release",
        what: "the held value",
        ms: 50,
        waiting: [],
      },
    })
  );
});

it("waits for what uses the folder to finish before removing it", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const order: string[] = [];
  // 이 시험의 지우기만 본다: 앞 시험들의 정리가 남긴 기록은 그대로 둔다.
  const before = removals.length;
  // 맡긴 것은 시험이 풀어 줄 때까지 끝나지 않는다.
  let stopping!: () => void;
  const stopStarted = new Promise<void>((resolve) => (stopping = resolve));
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  test.own(async () => {
    stopping();
    await finished;
    order.push(existsSync(root) ? "stopped with folder" : "folder gone");
  });
  const cleaning = awaitedLater(test.cleanup());
  await within(stopStarted, arrivalMs, "the stop did not begin");
  // 멈춤이 끝나지 않은 동안에는 지우기를 부르지 않는다.
  expect(removals.slice(before)).toEqual([]);
  finish();
  await cleaning;
  expect(order).toEqual(["stopped with folder"]);
  expect(removals.slice(before)).toEqual([root]);
  expect(existsSync(root)).toBe(false);
});

it("keeps the folder and reports the failure when something using it does not stop", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const failure = new Error("did not stop");
  test.own(async () => {
    throw failure;
  });
  await expect(test.cleanup()).rejects.toBe(failure);
  // 시험 소유자가 남긴 폴더는 그 정리 결과를 받은 뒤에 파일 소유자가 넘겨받는다(러너의 정리 차례에 기대지 않는다).
  outer.adopt(root);
  expect(existsSync(root)).toBe(true);
});

it("stops a program still running in the folder and waits until it has ended and closed its output", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  await writeFile(path.join(root, "a.txt"), "");
  const child = test.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
  await within(once(child, "spawn"), 10_000, "the program did not start");
  await test.cleanup();
  expect(child.signalCode ?? child.exitCode).not.toBeNull();
  expect(child.stdout!.destroyed && child.stderr!.destroyed).toBe(true);
  expect(existsSync(root)).toBe(false);
});

it("counts a program that already ended as stopped", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const child = test.ownChild(() =>
    spawn(process.execPath, ["-e", ""], { cwd: root, stdio: "pipe" })
  );
  await within(once(child, "close"), 10_000, "the program did not close");
  await test.cleanup();
  expect(existsSync(root)).toBe(false);
});

// 정리의 첫 동기 단계는 자기를 닫고 맡은 호출 무장을 끝내는 것이다(시험 자원의 공용 소유 계약). 무장의 끝 표시는 정리가 무엇을
// 기다리기 전에 선다.
it("ends the call armings it owns as the first synchronous step of its cleanup", async () => {
  const test = drivenTestFolders();
  const order: string[] = [];
  test.own(async () => {
    order.push("stopped");
  });
  test.atClose(() => {
    order.push("arming ended");
  });
  const cleaning = test.cleanup();
  expect(order).toEqual(["arming ended"]);
  await cleaning;
  expect(order).toEqual(["arming ended", "stopped"]);
});

const closed = failureOf(TestResourceFailure, { code: "CLOSED" });

// 정리가 시작된 뒤 맡기는 것은 그 정리가 보지 못한다. 받지 않고 던진다.
it("refuses what is handed to it once its cleanup began", async () => {
  const test = drivenTestFolders();
  const cleaning = test.cleanup();
  expect(() => test.own(async () => {})).toThrow(closed);
  expect(() => test.atClose(() => {})).toThrow(closed);
  expect(() => test.adopt(path.join(tmpdir(), "not-made"))).toThrow(closed);
  expect(() => test.make("test-folders-")).toThrow(closed);
  await cleaning;
});

// 획득 입구 하나(`acquire(start, release)`): 등록이 먼저이고, 닫혔으면 시작하지 않는다. 정리는 진행 중인 획득의 끝을 상한 안에서
// 확인하고, 얻은 것만 놓는다(쓰는 것을 모두 놓은 뒤에만 폴더를 지운다). 끝을 확인하지 못하면 아무것도 지우지 않고 실패한다.
it("does not start an acquisition or a program once its cleanup began", async () => {
  const test = drivenTestFolders();
  const cleaning = test.cleanup();
  const started: string[] = [];
  expect(() =>
    test.acquire(
      async () => {
        started.push("acquisition");
      },
      async () => {}
    )
  ).toThrow(closed);
  expect(() =>
    test.ownChild(() => {
      started.push("program");
      return spawn(process.execPath, ["-e", ""]);
    })
  ).toThrow(closed);
  expect(started).toEqual([]);
  await cleaning;
});

it("registers an acquisition before starting it, so a cleanup that begins meanwhile waits for it and releases it", async () => {
  const test = drivenTestFolders();
  const gate = Promise.withResolvers<string>();
  const released: string[] = [];
  let cleaning: Promise<void> | undefined;
  const acquiring = test.acquire(
    () => {
      cleaning = test.cleanup();
      return gate.promise;
    },
    async (acquired) => {
      released.push(acquired);
    }
  );
  gate.resolve("socket");
  expect(await acquiring).toBe("socket");
  await cleaning;
  expect(released).toEqual(["socket"]);
});

it("releases only what was acquired, after its acquisition ended", async () => {
  const test = drivenTestFolders();
  const gate = Promise.withResolvers<string>();
  const released: string[] = [];
  const release = async (acquired: string) => {
    released.push(acquired);
  };
  const acquiring = awaitedLater(test.acquire(() => gate.promise, release));
  const refused = new Error("could not acquire");
  const failing = test.acquire(() => Promise.reject(refused), release);
  // 거절을 기대하는 획득은 소유자의 `rejection`으로 받는다(받은 거절은 정리가 다시 알리지 않는다).
  expect(
    await test.rejection(failing, arrivalMs, "the acquisition was not refused")
  ).toBe(refused);
  const cleaning = awaitedLater(test.cleanup());
  expect(released).toEqual([]);
  gate.resolve("server");
  await acquiring;
  await cleaning;
  expect(released).toEqual(["server"]);
});

// 제품이 동기로 받는 것(트리·프로그램)은 획득 입구가 그 값을 그대로 돌려준다(Promise로 감싸면 경계 대역이 제품에 돌려줄 값을 잃는다).
// 시작이 던지면 등록한 획득은 얻지 못한 것으로 끝나고 그 실패를 그대로 던진다.
it("hands back what a synchronous start returned, releases it, and throws what a synchronous start threw", async () => {
  const test = drivenTestFolders();
  const released: { name: string }[] = [];
  const tree = { name: "tree" };
  const got = test.acquire(
    () => tree,
    async (acquired) => {
      released.push(acquired);
    }
  );
  expect(got).toBe(tree);
  const failure = new Error("could not launch");
  expect(() =>
    test.acquire(
      () => {
        throw failure;
      },
      async () => {}
    )
  ).toThrow(expect.toSatisfy((thrown) => thrown === failure));
  await test.cleanup();
  expect(released).toEqual([tree]);
});

// 놓을 것 없이 끝나기만 하면 되는 것(제품 호출)은 `"ends by itself"`로 맡긴다: 정리는 그 끝을 확인한 뒤에만 폴더를 지운다.
it("waits for an acquisition that ends by itself before removing the folders", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const call = Promise.withResolvers<string>();
  const order: string[] = [];
  const calling = awaitedLater(
    test.acquire(() => call.promise, "ends by itself")
  );
  const cleaning = awaitedLater(
    test.cleanup().then(() => {
      order.push(existsSync(root) ? "cleaned with folder" : "cleaned");
    })
  );
  await Promise.resolve();
  expect(existsSync(root)).toBe(true);
  call.resolve("answered");
  expect(await calling).toBe("answered");
  await cleaning;
  expect(order).toEqual(["cleaned"]);
});

// 획득이 시작한 일은 그 획득의 회차에 묶인다. 앞 시험의 획득이 남긴 늦은 일이 다음 시험이 새로 연 회차에 등록되면, 끝난 시험의 것이
// 다음 시험에서 뜨고 그 시험의 정리 결과를 흐린다. 그래서 닫힌 회차의 늦은 획득은 새 회차가 열렸어도 시작하지 않고 던진다.
it("refuses a late acquisition from a closed round's work even after a new round opened", async () => {
  let reopen!: () => void;
  const test = drivenTestFolders({
    reopen: (open) => {
      reopen = open;
    },
  });
  const cleanup = test.cleanup;
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const late = awaitedLater(
    test.acquire(
      () => ({
        late: gate.promise.then(() =>
          test.acquire(() => {
            started.push("late");
            return "late";
          }, "ends by itself")
        ),
      }),
      "ends by itself"
    ).late
  );
  await cleanup();
  reopen();
  gate.resolve();
  await expect(late).rejects.toEqual(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(started).toEqual([]);
});

// 닫는 순간 부르는 끝(`atClose`) 하나가 던져도 정리는 멈추지 않는다. 나머지 끝을 부르고 얻은 것을 놓은 뒤, 그 실패로 실패하고
// 폴더는 남긴다.
it("keeps cleaning when an end called at close throws, then fails with it and keeps the folders", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const ended: string[] = [];
  const released: string[] = [];
  const failure = new Error("an end failed");
  test.atClose(() => {
    throw failure;
  });
  test.atClose(() => {
    ended.push("second end");
  });
  test.acquire(
    () => "server",
    async (acquired) => {
      released.push(acquired);
    }
  );
  await expect(test.cleanup()).rejects.toBe(failure);
  outer.adopt(root);
  expect(ended).toEqual(["second end"]);
  expect(released).toEqual(["server"]);
  expect(existsSync(root)).toBe(true);
});

// 얻은 값이 폴더가 아니어도(임시 cluster의 설정처럼 폴더 여럿을 담은 값) 그 폴더들은 `removeFolders`로 맡긴다: 정리는 쓰는 것을 모두
// 놓은 것을 확인한 뒤에만 지운다. 함수 놓기로 지우면 확인하지 못한 것이 있어도 지워진다.
it("removes the folders an acquisition names only after everything it owns ended", async () => {
  const test = drivenTestFolders();
  const order: string[] = [];
  const cluster = await test.acquire(
    async () => {
      const dataDir = await mkdtemp(
        path.join(tmpdir(), "test-folders-cluster-")
      );
      await mkdir(`${dataDir}.owner`);
      return { dataDir };
    },
    { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] }
  );
  test.own(async () => {
    order.push(
      existsSync(cluster.dataDir) ? "stopped with folders" : "folders gone"
    );
  });
  await test.cleanup();
  expect(order).toEqual(["stopped with folders"]);
  expect(existsSync(cluster.dataDir)).toBe(false);
  expect(existsSync(`${cluster.dataDir}.owner`)).toBe(false);
});

it("keeps every folder, releases nothing it did not see acquired, and fails when an acquisition does not end in time", async () => {
  const test = drivenTestFolders({ stopTimeoutMs: 1, removeTimeoutMs: 10_000 });
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const gate = Promise.withResolvers<string>();
  const released: string[] = [];
  const acquiring = awaitedLater(
    test.acquire(
      () => gate.promise,
      async (acquired) => {
        released.push(acquired);
      }
    )
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "acquisition",
        what: "a test resource",
        ms: 1,
      },
    })
  );
  outer.adopt(root);
  gate.resolve("late");
  expect(await acquiring).toBe("late");
  expect(existsSync(root)).toBe(true);
  expect(released).toEqual([]);
});

it("releases what uses the folders before removing them, and keeps the folders when a release fails", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const order: string[] = [];
  await test.acquire(
    async () => "first",
    async () => {
      order.push("first released");
    }
  );
  const failure = new Error("did not stop");
  await test.acquire(
    async () => "second",
    async () => {
      order.push("second release failed");
      throw failure;
    }
  );
  await expect(test.cleanup()).rejects.toBe(failure);
  outer.adopt(root);
  expect(order).toEqual(["second release failed", "first released"]);
  expect(existsSync(root)).toBe(true);
});

// 놓기 하나는 소유자가 주는 기한 하나 안에서 끝난다. 놓기 안의 차례 대기는 그 기한을 나눠 쓰므로 그 합이 바깥 상한을 넘지 못하고,
// 시한이 지나면 그때 기다리던 단계를 밝혀 실패한다.
it("gives each release one deadline that its stages share, and names the stage still waiting when it passes", async () => {
  const test = drivenTestFolders({ stopTimeoutMs: 50 });
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const stages: string[] = [];
  test.own(async (deadline) => {
    await deadline.within(Promise.resolve(), "the first stage");
    stages.push("first ended");
    await deadline.within(new Promise<never>(() => {}), "the second stage");
  }, "the staged step");
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "release",
        what: "the staged step",
        ms: 50,
        waiting: [{ stage: "the second stage" }],
      },
    })
  );
  outer.adopt(root);
  expect(stages).toEqual(["first ended"]);
  expect(existsSync(root)).toBe(true);
});

// "remove folder"는 폴더 경로를 얻는 획득만 받는다. 다른 값을 문자열로 바꿔 지우지 않는다.
it("takes a folder removal only for an acquisition that yields a folder path", async () => {
  const test = drivenTestFolders();
  // @ts-expect-error -- 경로가 아닌 값의 획득은 폴더 지우기로 놓을 수 없다.
  await test.acquire(async () => 123, "remove folder");
  // 형을 우회해도 경로로 바꿔 지우지 않고, 지우지 못한 것으로 정리가 실패한다.
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "NOT_FOLDER_PATH",
        what: "a test resource",
        valueType: "number",
      },
    })
  );
});

// 만들기의 끝을 정리가 시한 안에 확인하지 못하면 그 정리는 이미 실패를 알렸다. 그 뒤에 끝난 폴더는 어느 정리도 가져가지 않고 남긴다
// (그 폴더를 쓰는 시험 몸이 아직 돌 수 있다).
it("leaves a folder whose making ended only after its cleanup gave up on it", async () => {
  const test = drivenTestFolders({ stopTimeoutMs: 1, removeTimeoutMs: 10_000 });
  const at = path.join(tmpdir(), `test-folders-late-${randomUUID()}-`);
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const hold = {
    at,
    gate: gate.promise,
    held: [] as string[],
    reached: reached.resolve,
  };
  making.hold = hold;
  // 붙잡은 만들기는 정리 단계가 푼다. 정리가 남긴 늦은 폴더는 받은 뒤에 파일 소유자가 넘겨받는다(러너의 정리 차례에 기대지 않는다).
  outer.own(async () => {
    making.hold = undefined;
    gate.resolve();
  }, "the held folder making");
  const made = awaitedLater(test.make(path.basename(at), tmpdir()));
  await within(reached.promise, arrivalMs, "the folder making was not held");
  expect(hold.held).toEqual([at]);
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "acquisition",
        what: "a test folder being made",
        ms: folderMakeMs,
      },
    })
  );
  gate.resolve();
  const late = await made;
  outer.adopt(late);
  const before = removals.length;
  await test.cleanup();
  expect(removals.slice(before)).toEqual([]);
  expect(existsSync(late)).toBe(true);
});

// 소유자의 상한 있는 기다림은 획득 하나를 그 자체로만 기다린다: 다른 Promise를 대신 기다리면 한 획득을 기다린다며 다른 획득의 끝을 기다린다.
// 여러 획득은 획득마다 기다려 표준 조합으로 묶고, 다른 신호와의 race는 `gate`·`signal`의 `arrived(…, unless)`다.
// 기다림은 그 획득의 거절을 받았다고 치지 않으므로, race가 받지 않은 획득이 뒤에 거절해도 정리가 원인과 함께 알린다.
it("waits on one acquisition at a time, and reports the later failure of the one a race did not take", async () => {
  const test = drivenTestFolders();
  const gate = Promise.withResolvers<void>();
  const failure = new Error("the second call failed");
  const calls = [
    test.acquire(async () => "first", "ends by itself", "the first call"),
    test.acquire(
      async () => {
        await gate.promise;
        throw failure;
      },
      "ends by itself",
      "the second call"
    ),
  ];
  const waits = calls.map((call) =>
    test.within(call, 50, "the call did not end")
  );
  expect(await Promise.race(waits)).toBe("first");
  // race가 받지 않은 둘째 기다림도 제 상한으로 끝난다. 그 상한은 획득의 거절을 받은 것이 아니라서 뒤의 거절은 정리가 알린다.
  await expect(waits[1]).rejects.toEqual(
    failureOf(TimeoutFailure, { what: "the call did not end", ms: 50 })
  );
  // @ts-expect-error -- 소유자의 상한 있는 기다림은 다른 Promise를 대신 기다리지 않는다(넷째 인수가 없다).
  await test.within(calls[0]!, 50, "the first call did not end", calls[0]);
  gate.resolve();
  // 정리는 단계마다 제 상한이 있어 바깥 시한으로 감싸지 않는다(모은 실패를 그 시한이 버리지 않게).
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the second call" },
      cause: failure,
    })
  );
});

// 기다림이 끝났다고 부른 쪽이 그 결과를 받은 것은 아니다(race가 받지 않은 기다림, 단언 실패로 버린 기다림). 그래서 정리는 거절로 끝난 획득을
// 기다림과 상관없이 원인과 함께 알린다: race 뒤 본문이 남은 획득을 다시 기다리지 않고 나가도 그 거절이 정리에 닿는다.
it("reports the failure of an acquisition the body left after a race, though its wait ended with that failure", async () => {
  const test = drivenTestFolders();
  const gate = Promise.withResolvers<void>();
  const failure = new Error("the second call failed");
  const calls = [
    test.acquire(async () => "first", "ends by itself", "the first call"),
    test.acquire(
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
      calls.map((call) => test.within(call, arrivalMs, "the call did not end"))
    )
  ).toBe("first");
  // 둘째 획득은 제 기다림의 상한보다 먼저 거절한다. 본문은 그 기다림을 다시 보지 않고 나간다.
  gate.resolve();
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the second call" },
      cause: failure,
    })
  );
});

// 거절을 기대하는 시험은 그 거절을 소유자의 `rejection`으로 받는다: 받은 거절은 정리가 다시 알리지 않는다. 이행하면 기대가 틀린
// 것이라 거절하고, 상한이 먼저 끝나면 그 뒤의 거절은 아무도 받지 않았으므로 정리가 알린다.
it("takes an expected failure of an acquisition, so its cleanup does not report it again", async () => {
  const test = drivenTestFolders();
  const failure = new Error("the call was refused");
  const refused = test.acquire(
    async () => {
      throw failure;
    },
    "ends by itself",
    "the refused call"
  );
  expect(
    await test.rejection(refused, arrivalMs, "the call was not refused")
  ).toBe(failure);
  const accepted = test.acquire(async () => 1, "ends by itself", "the call");
  await expect(
    test.rejection(accepted, arrivalMs, "the call was not refused")
  ).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "ACQUIRED_NOT_REFUSED",
        what: "the call was not refused",
      },
      cause: 1,
    })
  );
  const refusedAgain = test.acquire(
    async () => {
      throw failure;
    },
    "ends by itself",
    "the refused call again"
  );
  expect(
    // @ts-expect-error -- 기대한 거절은 획득 하나만 받는다(다른 Promise를 대신 기다리는 넷째 인수가 없다).
    await test.rejection(refusedAgain, arrivalMs, "the call", refused)
  ).toBe(failure);
  await expect(
    // @ts-expect-error -- 기대한 거절은 그 소유자의 획득에서만 받는다.
    test.rejection(Promise.resolve(1), arrivalMs, "the stray promise")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "the stray promise" },
    })
  );
  await test.cleanup();
});

it("reports an expected failure that came only after the wait for it timed out", async () => {
  const test = drivenTestFolders();
  const gate = Promise.withResolvers<void>();
  const failure = new Error("the slow call was refused");
  const slow = test.acquire(
    async () => {
      await gate.promise;
      throw failure;
    },
    "ends by itself",
    "the slow call"
  );
  await expect(
    test.rejection(slow, 50, "the slow call was not refused")
  ).rejects.toEqual(
    failureOf(TimeoutFailure, { what: "the slow call was not refused", ms: 50 })
  );
  gate.resolve();
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the slow call" },
      cause: failure,
    })
  );
});

// 러너가 시한으로 본문을 버리면 본문의 기다림은 남은 채 정리가 돈다. 정리가 닫으며 끝낸 획득의 거절은 버려진 기다림이 받아도 시험이
// 받은 것이 아니다: 표시는 소유자가 열린 동안 받은 거절에만 선다.
it("reports a failure the cleanup caused even when a wait the body left behind takes it", async () => {
  const test = drivenTestFolders();
  const failure = new Error("the call was cut off by the cleanup");
  let cutOff!: (failure: Error) => void;
  const call = test.acquire(
    () =>
      new Promise<never>((_, reject) => {
        cutOff = reject;
      }),
    "ends by itself",
    "the call"
  );
  test.atClose(() => cutOff(failure));
  // 본문은 기대한 거절을 기다리다 버려진다(러너 시한).
  const left = awaitedLater(
    test.rejection(call, arrivalMs, "the call was not refused")
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the call" },
      cause: failure,
    })
  );
  expect(await left).toBe(failure);
});

// 이 소유자가 얻지 않은 Promise는 기다리지 않고 거절한다(표시할 획득이 없으면 상한 뒤의 실패를 알릴 곳이 없다).
it("refuses to wait on a promise that is not one of its acquisitions", async () => {
  const test = drivenTestFolders();
  await expect(
    // @ts-expect-error -- 소유자의 상한 있는 기다림은 그 소유자의 획득만 받는다.
    test.within(Promise.resolve(1), 50, "the stray promise did not end")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "NOT_ACQUISITION",
        what: "the stray promise did not end",
      },
    })
  );
});

// 본문이 획득을 기다리는 시한은 정리가 그 끝을 확인하는 시한(`startMs`, 생략하면 소유자의 `stopTimeoutMs`)을 넘지 않는다. 넘으면 본문이
// 먼저 실패한 길에서 정리가 정상 길의 끝을 기다리지 못하고 실패로 알린다. 그 어긋남을 기다리기 전에 거절한다. gate·signal의 도착
// 기다림은 끝을 기다리는 것이 아니라(정리가 첫 단계에서 gate를 연다) 대조하지 않는다.
it("refuses a bounded wait longer than its owner confirms the acquisition's end, and takes one as long or shorter", async () => {
  const test = drivenTestFolders({ stopTimeoutMs: 100 });
  const call = test.acquire(async () => 1, "ends by itself", "the call");
  await expect(test.within(call, 101, "the call did not end")).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "WAITS_LONGER",
        what: "the call did not end",
        acquisition: "the call",
        ms: 101,
        startMs: 100,
      },
    })
  );
  expect(await test.within(call, 100, "the call did not end")).toBe(1);
  expect(await test.within(call, 50, "the call did not end")).toBe(1);
  const failure = new Error("the call was refused");
  const refused = test.acquire(
    async () => {
      throw failure;
    },
    "ends by itself",
    "the refused call",
    { startMs: 200 }
  );
  await expect(
    test.rejection(refused, 201, "the call was not refused")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "WAITS_LONGER",
        what: "the call was not refused",
        acquisition: "the refused call",
        ms: 201,
        startMs: 200,
      },
    })
  );
  expect(await test.rejection(refused, 200, "the call was not refused")).toBe(
    failure
  );
  const gate = test.gate();
  const held = test.acquire(
    () => gate.wait(new AbortController().signal),
    "ends by itself",
    "the held work"
  );
  await gate.arrived(arrivalMs, "the held work did not reach the gate", held);
  gate.open();
  await test.cleanup();
});

// 획득은 그 소유자의 상한 있는 기다림으로만 기다린다. 소유자의 `within`은 획득의 거절을 정리에서 알리는 입구라, 일반 `within`으로
// 감싼 획득을 lint가 기다림으로 세면 그 입구를 거치지 않은 자리가 생긴다. 그래서 형 검사가 막는다.
it("leaves an acquisition to its owner's bounded wait, not the plain one", async () => {
  const test = drivenTestFolders();
  const call = test.acquire(async () => 1, "ends by itself", "the call");
  // @ts-expect-error -- 일반 within은 획득을 받지 않는다. 소유자의 within으로 기다린다.
  expect(await within(call, 50, "the call did not end")).toBe(1);
  await test.cleanup();
});

// 소유자 정리는 단계마다 제 상한(획득 확인 시한, 놓기마다의 기한, 폴더 지우기 시한)이 있어 끝이 그 합으로 정해진다. 러너의 hook 시한이
// 그 위를 감싸면 시한이 먼저 끝나 사슬이 모은 실패가 사라진다. 그래서 소유자 정리는 러너 시한 밖에서 돈다.
it("registers its cleanup with no runner limit, since each stage of it has its own", () => {
  const timeouts: (number | undefined)[] = [];
  testFolders((_cleanup: () => Promise<void>, timeout?: number) => {
    timeouts.push(timeout);
  });
  expect(timeouts).toEqual([0]);
});

// 놓기가 기한을 넘기면 정리는 그 기한 오류로 실패하고, 계속 도는 놓기의 뒤 실패는 원인과 함께 늦은 실패 자리로 드러낸다(버리지 않는다).
it("reports a release that fails after its deadline passed as a late failure", async () => {
  const late = Promise.withResolvers<Error>();
  const reported = awaitedLater(late.promise);
  const test = drivenTestFolders({
    stopTimeoutMs: 50,
    lateFailure: late.resolve,
  });
  const stopping = Promise.withResolvers<never>();
  const stopped = awaitedLater(stopping.promise);
  await test.acquire(
    async () => "a slow resource",
    () => stopped,
    "the slow resource"
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "release",
        what: "the slow resource",
        ms: 50,
        waiting: [],
      },
    })
  );
  const failure = new Error("stopping failed late");
  stopping.reject(failure);
  await expect(
    within(reported, arrivalMs, "the late failure was not reported")
  ).resolves.toEqual(failureOf(LateStageFailure, { cause: failure }));
}, 10_000);

// 시험 중간에 놓아야 하는 자원(포트 비우기, 닫힘 뒤의 동작 보기)은 그 획득의 놓기를 지금 한 번 돌린다. 정리는 놓기를 다시 돌리지 않고 같은
// 실행의 결과를 받는다.
it("ends an acquisition once when the test asks, and its cleanup receives that same end", async () => {
  const test = drivenTestFolders();
  const releases: string[] = [];
  const server = test.acquire(
    async () => "a server",
    async (value) => {
      releases.push(value);
    },
    "the server"
  );
  const child = test.acquire(
    () => ({ name: "a program" }),
    async (value) => {
      releases.push(value.name);
    },
    "the program"
  );
  await server;
  await test.end(server);
  await test.end(child);
  await test.end(server);
  expect(releases).toEqual(["a server", "a program"]);
  await test.cleanup();
  expect(releases).toEqual(["a server", "a program"]);
});

// 시험은 비동기로 얻은 값을 받자마자 그 값으로 끝을 청할 수 있다: 소유자가 값을 획득의 끝보다 늦게 등록하면 받은 직후의 끝은 그 값을 모른다며 거절한다.
it("ends a value the test asks to end right after receiving it", async () => {
  const test = drivenTestFolders();
  const releases: string[] = [];
  const handle = await test.acquire(
    async () => ({ name: "a database" }),
    async (value) => {
      releases.push(value.name);
    },
    "the database"
  );
  await test.end(handle);
  expect(releases).toEqual(["a database"]);
  await test.cleanup();
  expect(releases).toEqual(["a database"]);
});

it("hands its cleanup the failure of an end the test asked for", async () => {
  const test = drivenTestFolders();
  const failure = new Error("the close failed");
  const server = test.acquire(
    async () => "a server",
    async () => {
      throw failure;
    },
    "the server"
  );
  await server;
  await expect(test.end(server)).rejects.toBe(failure);
  await expect(test.cleanup()).rejects.toBe(failure);
});

it("refuses to end what is not one of its acquisitions", async () => {
  const test = drivenTestFolders();
  await expect(test.end({})).rejects.toEqual(
    failureOf(TestResourceMisuse, { code: "END_NOT_ACQUISITION" })
  );
});

// 획득마다 정하는 시한. 소유자 하나가 시작·놓기에 걸리는 시간이 다른 자원(시험 DB, 내장 Postgres, 폴더)을 함께 얻는다. 소유자
// 단위 시한 하나로는 짧은 자원에 맞추면 긴 자원의 끝을 확인하기 전에 정리가 포기하고, 긴 자원에 맞추면 짧은 자원의 멈춤을 늦게 알린다.

it("confirms each acquisition in progress within its own start limit and names the one that did not end", async () => {
  const test = drivenTestFolders({ stopTimeoutMs: 10_000 });
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  // 본문은 그 획득을 제 상한으로 기다리다 포기한다. 정리도 소유자 시한(10초, 시험 시한 5초보다 긺)이 아니라 그 획득의 시한에서 포기한다.
  const stuck = test.acquire(
    () => new Promise<never>(() => {}),
    "ends by itself",
    "the stuck start",
    { startMs: 50 }
  );
  await expect(
    test.within(stuck, 10, "the stuck start did not start")
  ).rejects.toEqual(
    failureOf(TimeoutFailure, { what: "the stuck start did not start", ms: 10 })
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "acquisition",
        what: "the stuck start",
        ms: 50,
      },
    })
  );
  outer.adopt(root);
  expect(existsSync(root)).toBe(true);
}, 5_000);

it("gives a release its own deadline instead of the owner's", async () => {
  const test = drivenTestFolders({ stopTimeoutMs: 10_000 });
  await test.acquire(
    async () => "a slow resource",
    (_, deadline) =>
      deadline.within(new Promise<never>(() => {}), "the slow stop"),
    "the slow resource",
    { releaseMs: 50 }
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "release",
        what: "the slow resource",
        ms: 50,
        waiting: [{ stage: "the slow stop" }],
      },
    })
  );
}, 5_000);

/** 시계 seam 시험의 소유자 시한(`stopTimeoutMs`). seam은 확인마다 이 값을 실제 시간 안전망으로 두므로 그 시험들의 러너 시한은 이것에서 계산한다. */
const seamStopTimeoutMs = 10_000;
/** 시계 seam 시험이 정리 뒤 늦은 실패의 보고를 기다리는 상한. */
const seamLateReportMs = 2_000;
/**
 * 시계 seam 시험의 러너 시한(보고 없이 끊는 시한): 가장 긴 사슬의 보고하는 시한 합에 여유를 더한다. 그 사슬은 정리의 확인(실제 시간 안전망
 * `seamStopTimeoutMs`), 확인된 획득 하나의 놓기 기한(소유자 `stopTimeoutMs`), 늦은 실패 보고를 기다리는 상한(`seamLateReportMs`)이다.
 * 폴더를 얻지 않아 지우기 기한은 없다.
 */
const seamTestMs = 2 * seamStopTimeoutMs + seamLateReportMs + outerMarginMs;

// 패키지 안 seam: 정리의 확인 시한(`startMs`)은 받은 시계로 잰다. 놓기·지우기 기한은 실제 시간이다.
it(
  "measures the cleanup's confirmation limits on the clock it was given",
  async () => {
    const clock = manualClock();
    const test = drivenTestFoldersOn(clock, {
      stopTimeoutMs: seamStopTimeoutMs,
    });
    const stuck = Promise.withResolvers<string>();
    const acquiring = awaitedLater(
      test.acquire(
        () => stuck.promise,
        async () => undefined,
        "the stuck start",
        {
          startMs: 1,
        }
      )
    );
    const cleaning = awaitedLater(test.cleanup());
    try {
      expect(clock.scheduled()).toEqual([1]);
      clock.advance(1);
      await expect(cleaning).rejects.toEqual(
        failureOf(TestResourceFailure, {
          detail: {
            code: "TIMEOUT",
            stage: "acquisition",
            what: "the stuck start",
            ms: 1,
          },
        })
      );
    } finally {
      // 붙잡은 시작을 풀어, 위 단언이 실패해도 시작이 끝나게 한다.
      stuck.resolve("late");
    }
    expect(await acquiring).toBe("late");
  },
  seamTestMs
);

/** 아래 시험의 소유자 시한이자 seam의 실제 시간 안전망. */
const backstopMs = 50;
// 시계를 옮기지 않아도 정리는 끝난다: 확인마다 실제 시간 상한(소유자의 `stopTimeoutMs`)이 있다. 없으면 시계를 옮기기 전에 실패한
// 본문 뒤의 정리가 옮겨지지 않는 시계를 기다리며 끝나지 않고 그 실패도 알리지 못한다.
// 시험 상한은 안전망 위에 여유를 두고, 러너 시한은 그 위에 다시 여유를 둔다.
it(
  "ends the cleanup on the real clock when the test never moves the clock it gave",
  async () => {
    const clock = manualClock();
    const test = drivenTestFoldersOn(clock, { stopTimeoutMs: backstopMs });
    const stuck = Promise.withResolvers<string>();
    const acquiring = awaitedLater(
      test.acquire(
        () => stuck.promise,
        async () => undefined,
        "the stuck start",
        {
          startMs: 1,
        }
      )
    );
    const cleaning = test.cleanup();
    try {
      await expect(
        within(
          cleaning,
          backstopMs + outerMarginMs,
          "the cleanup did not end on the real clock"
        )
      ).rejects.toEqual(
        failureOf(TestResourceFailure, {
          detail: {
            code: "TIMEOUT",
            stage: "acquisition on the real clock",
            what: "the stuck start",
            ms: backstopMs,
          },
        })
      );
    } finally {
      // 붙잡은 시작을 풀어, 위 단언이 실패해도 시험 끝의 정리가 끝나게 한다.
      stuck.resolve("late");
    }
    expect(await acquiring).toBe("late");
  },
  backstopMs + 2 * outerMarginMs
);

// 확인 결과는 획득마다 그 확인이 끝나는 자리에서 한 번 정한다. 순서는 시험 문장으로만 세우고(같은 길이 타이머의 차례는 Node가 보장하지 않는다) `manualClock`으로 잰다.
// `clock.advance(1)`이 빠른 획득의 확인 시한을 동기로 거절한 뒤 빠른 획득이 끝나, 먼저 job 큐에 든 시한 쪽이 경쟁을 이긴다(ECMAScript 명세).
// 늦은 끝을 기록하는 job은 본문이 느린 획득을 끝내기 전에 생겨 느린 확인보다 먼저 돌고, 느린 확인 시한(10초)은 시계를 옮기지 않아 울리지 않는다.

it(
  "does not release an acquisition that ended only after its confirmation gave up, while the cleanup waited for another",
  async () => {
    const clock = manualClock();
    const test = drivenTestFoldersOn(clock, {
      stopTimeoutMs: seamStopTimeoutMs,
    });
    const quick = Promise.withResolvers<string>();
    const slow = Promise.withResolvers<string>();
    const released: string[] = [];
    const late = awaitedLater(
      test.acquire(
        () => quick.promise,
        async (value) => {
          released.push(value);
        },
        "the quick start",
        { startMs: 1 }
      )
    );
    const slowStart = awaitedLater(
      test.acquire(
        () => slow.promise,
        async () => undefined,
        "the slow start"
      )
    );
    const cleaning = awaitedLater(test.cleanup());
    try {
      // 정리가 두 획득의 확인 시한을 받은 시계에 걸었다.
      expect(clock.scheduled()).toEqual([1, seamStopTimeoutMs]);
      clock.advance(1);
      quick.resolve("the quick resource");
      expect(await late).toBe("the quick resource");
      slow.resolve("the slow resource");
      await expect(cleaning).rejects.toEqual(
        failureOf(TestResourceFailure, {
          detail: {
            code: "TIMEOUT",
            stage: "acquisition",
            what: "the quick start",
            ms: 1,
          },
        })
      );
      expect(await slowStart).toBe("the slow resource");
      expect(released).toEqual([]);
    } finally {
      // 앞 단언이 실패해도 두 시작이 끝나게 한다(이미 정해진 Promise는 그대로다).
      quick.resolve("the quick resource");
      slow.resolve("the slow resource");
    }
  },
  seamTestMs
);

it(
  "does not judge a start that failed only after its confirmation gave up, and reports that failure late",
  async () => {
    const late = Promise.withResolvers<Error>();
    const reported = awaitedLater(late.promise);
    const clock = manualClock();
    const test = drivenTestFoldersOn(clock, {
      stopTimeoutMs: seamStopTimeoutMs,
      lateFailure: late.resolve,
    });
    const quick = Promise.withResolvers<string>();
    const quickStart = awaitedLater(quick.promise);
    const slow = Promise.withResolvers<string>();
    const failure = new Error("the quick start failed late");
    const judged: unknown[] = [];
    const started = awaitedLater(
      test.acquire(
        () => quickStart,
        async () => undefined,
        "the quick start",
        {
          startMs: 1,
          failedStart: async (rejected) => {
            judged.push(rejected);
          },
        }
      )
    );
    const slowStart = awaitedLater(
      test.acquire(
        () => slow.promise,
        async () => undefined,
        "the slow start"
      )
    );
    const cleaning = awaitedLater(test.cleanup());
    try {
      // 정리가 두 획득의 확인 시한을 받은 시계에 걸었다.
      expect(clock.scheduled()).toEqual([1, seamStopTimeoutMs]);
      clock.advance(1);
      quick.reject(failure);
      await expect(started).rejects.toBe(failure);
      slow.resolve("the slow resource");
      await expect(cleaning).rejects.toEqual(
        failureOf(TestResourceFailure, {
          detail: {
            code: "TIMEOUT",
            stage: "acquisition",
            what: "the quick start",
            ms: 1,
          },
        })
      );
      await expect(quickStart).rejects.toBe(failure);
      expect(await slowStart).toBe("the slow resource");
      expect(
        await within(
          reported,
          seamLateReportMs,
          "the late start failure was not reported"
        )
      ).toEqual(
        failureOf(TestResourceFailure, {
          detail: { code: "FAILED_AFTER_CLEANUP", what: "the quick start" },
          cause: failure,
        })
      );
      expect(judged).toEqual([]);
    } finally {
      // 앞 단언이 실패해도 두 시작이 끝나게 한다(이미 정해진 Promise는 그대로다).
      quick.reject(failure);
      slow.resolve("the slow resource");
    }
  },
  seamTestMs
);

// 확인 뒤 놓기(`whenEnded`). 다른 자원이 쓰는 것(시험 DB)을 지우는 일은 그것을 쓰는 것이 모두 멈춘 것을 확인한 뒤에만 한다.
// 함수 놓기는 앞 놓기가 실패해도 돌아 쓰는 서버를 끄지 못해도 DB를 지우므로, 지우기는 폴더 지우기와 같은 조건에서 돈다.

it("runs a release after the end only once every release confirmed its end, latest first, before removing the folders", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const order: string[] = [];
  await test.acquire(async () => "the first database", {
    whenEnded: async (name) => {
      order.push(
        `${name} dropped, folder ${existsSync(root) ? "kept" : "gone"}`
      );
    },
  });
  await test.acquire(async () => "the second database", {
    whenEnded: async (name) => {
      order.push(`${name} dropped`);
    },
  });
  await test.acquire(
    async () => "the server",
    async (name) => {
      order.push(`${name} stopped`);
    }
  );
  await test.cleanup();
  expect(order).toEqual([
    "the server stopped",
    "the second database dropped",
    "the first database dropped, folder kept",
  ]);
  expect(existsSync(root)).toBe(false);
});

it("keeps what a release after the end would remove, and the folders, when a release did not confirm its end", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const dropped: string[] = [];
  await test.acquire(async () => "the database", {
    whenEnded: async (name) => {
      dropped.push(name);
    },
  });
  const failure = new Error("the server did not stop");
  await test.acquire(
    async () => "the server",
    async () => {
      throw failure;
    }
  );
  await expect(test.cleanup()).rejects.toBe(failure);
  outer.adopt(root);
  expect(dropped).toEqual([]);
  expect(existsSync(root)).toBe(true);
});

it("tries every release after the end and the folder removals even when one fails, and reports each failure", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const dropped: string[] = [];
  const failure = new Error("the database was not dropped");
  await test.acquire(async () => "the first database", {
    whenEnded: async (name) => {
      dropped.push(name);
    },
  });
  await test.acquire(async () => "the second database", {
    whenEnded: async () => {
      throw failure;
    },
  });
  await expect(test.cleanup()).rejects.toBe(failure);
  expect(dropped).toEqual(["the first database"]);
  expect(existsSync(root)).toBe(false);
});

it("gives a release after the end its own deadline and names its stage when it passes", async () => {
  const test = drivenTestFolders();
  await test.acquire(
    async () => "the database",
    {
      whenEnded: (_, deadline) =>
        deadline.within(new Promise<never>(() => {}), "the drop"),
    },
    "the database",
    { releaseMs: 50 }
  );
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "release after the end",
        what: "the database",
        ms: 50,
        waiting: [{ stage: "the drop" }],
      },
    })
  );
}, 5_000);

it("runs no release after the end for a start that failed, since nothing was acquired", async () => {
  const test = drivenTestFolders();
  const failure = new Error("the database was not created");
  const dropped: unknown[] = [];
  expect(
    await test.rejection(
      test.acquire(() => Promise.reject(failure), {
        whenEnded: async (name) => {
          dropped.push(name);
        },
      }),
      arrivalMs,
      "the database was not refused"
    )
  ).toBe(failure);
  await test.cleanup();
  expect(dropped).toEqual([]);
});

it("refuses to end early a release that waits for everything to end", async () => {
  const test = drivenTestFolders();
  const database = test.acquire(() => ({ name: "the database" }), {
    whenEnded: async () => undefined,
  });
  await expect(test.end(database)).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NO_RELEASE", what: "a test resource" },
    })
  );
  await test.cleanup();
});

// 시작이 거절됐을 때의 판정(`failedStart`). 시작이 실패한 뒤 자기 정리(켠 것 끄기)의 실패를 로그로만 남기고 원래 오류로
// 거절하는 제품(내장 Postgres)은, 거절만으로는 켠 것이 끝났는지 모른다. 그 거절을 "얻지 못함"으로 읽으면 아직 쓰는 폴더를 지운다.
// 판정은 오류를 가려 넘기는 것이 아니라 그 끝을 다른 길로 확인하는 단계다: 확인하면 정리가 이어지고, 확인하지 못하면 남긴다.

it("confirms the end of a failed start another way, then cleans up as usual", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const failure = new Error("the cluster did not start");
  const judged: unknown[] = [];
  await expect(
    test.acquire(
      () => Promise.reject(failure),
      "ends by itself",
      "the cluster",
      {
        failedStart: async (rejected) => {
          judged.push(rejected);
        },
      }
    )
  ).rejects.toBe(failure);
  await test.cleanup();
  expect(judged).toEqual([failure]);
  expect(existsSync(root)).toBe(false);
});

// 시험이 기대한 거절을 `rejection`으로 받아도 판정은 건너뛰지 않는다: 받은 거절은 끝을 확인한 것이 아니다. 판정이 끝을 확인하지
// 못하면 정리가 실패하고 폴더를 남긴다.
it("still judges the end of a failed start the test took as expected, and keeps the folders when it is not confirmed", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const failure = new Error("the cluster did not start");
  const unconfirmed = new Error("Postgres may still run in the folder");
  expect(
    await test.rejection(
      test.acquire(
        () => Promise.reject(failure),
        "ends by itself",
        "the cluster",
        {
          failedStart: async () => {
            throw unconfirmed;
          },
        }
      ),
      arrivalMs,
      "the cluster started"
    )
  ).toBe(failure);
  const cleaning = test.cleanup();
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "END_UNCONFIRMED", what: "the cluster", after: "start" },
      cause: failureOf(AggregateError, { errors: [failure, unconfirmed] }),
    })
  );
  outer.adopt(root);
  expect(existsSync(root)).toBe(true);
});

it("keeps the folders and reports both failures when the end of a failed start is not confirmed", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const failure = new Error("the cluster did not start");
  const unconfirmed = new Error("Postgres may still run in the folder");
  const dropped: string[] = [];
  await test.acquire(async () => "the database", {
    whenEnded: async (name) => {
      dropped.push(name);
    },
  });
  await expect(
    test.acquire(
      () => Promise.reject(failure),
      "ends by itself",
      "the cluster",
      {
        failedStart: async () => {
          throw unconfirmed;
        },
      }
    )
  ).rejects.toBe(failure);
  const cleaning = test.cleanup();
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "END_UNCONFIRMED", what: "the cluster", after: "start" },
      cause: failureOf(AggregateError, { errors: [failure, unconfirmed] }),
    })
  );
  outer.adopt(root);
  expect(dropped).toEqual([]);
  expect(existsSync(root)).toBe(true);
});

// 판정은 그 폴더를 먼저 쓰던 것(앞서 얻은 서버·프로그램)이 놓인 뒤에 돈다. 시작이 거절된 자리에서 돌면 앞서 얻어 아직 도는 것을
// 거절된 시작이 남긴 것과 가르지 못해, 끝난 것도 확인하지 못한 것으로 본다.
it("judges a failed start after releasing everything, including what was acquired before it", async () => {
  const test = drivenTestFolders();
  const order: string[] = [];
  await test.acquire(
    async () => "the running cluster",
    async () => {
      order.push("stop the running cluster");
    },
    "the running cluster"
  );
  const failure = new Error("the folder is in use");
  await expect(
    test.acquire(
      () => Promise.reject(failure),
      "ends by itself",
      "the second start",
      {
        failedStart: async () => {
          order.push("judge the second start");
        },
      }
    )
  ).rejects.toBe(failure);
  await test.acquire(
    async () => "a later connection",
    async () => {
      order.push("close the later connection");
    },
    "the later connection"
  );
  await test.cleanup();
  expect(order).toEqual([
    "close the later connection",
    "stop the running cluster",
    "judge the second start",
  ]);
});

it("gives the judgement of a failed start a deadline and names its stage when it passes", async () => {
  const test = drivenTestFolders();
  const failure = new Error("the cluster did not start");
  await expect(
    test.acquire(
      () => Promise.reject(failure),
      "ends by itself",
      "the cluster",
      {
        releaseMs: 50,
        failedStart: (_, deadline) =>
          deadline.within(new Promise<never>(() => {}), "Postgres to end"),
      }
    )
  ).rejects.toBe(failure);
  const cleaning = test.cleanup();
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "END_UNCONFIRMED", what: "the cluster", after: "start" },
      cause: failureOf(AggregateError, {
        errors: [
          failure,
          failureOf(TestResourceFailure, {
            detail: {
              code: "TIMEOUT",
              stage: "judgement",
              what: "the cluster",
              ms: 50,
              waiting: [{ stage: "Postgres to end" }],
            },
          }),
        ],
      }),
    })
  );
}, 5_000);

it("reports a judged start that fails after the cleanup stopped waiting for it", async () => {
  const late = new EventEmitter();
  const reported = awaitedLater(once(late, "reported"));
  const test = drivenTestFolders({
    lateFailure: (failure) => late.emit("reported", failure),
  });
  const failing = new EventEmitter();
  const failure = new Error("the cluster did not start");
  const starting = awaitedLater(
    test.acquire(
      async () => {
        await once(failing, "fail");
        throw failure;
      },
      "ends by itself",
      "the cluster",
      { startMs: 50, failedStart: async () => undefined }
    )
  );
  try {
    await expect(test.cleanup()).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "TIMEOUT",
          stage: "acquisition",
          what: "the cluster",
          ms: 50,
        },
      })
    );
  } finally {
    // 붙잡은 시작을 풀어, 위 단언이 실패해도 시작이 끝나게 한다.
    failing.emit("fail");
  }
  await expect(starting).rejects.toBe(failure);
  const [reportedFailure] = await within(
    reported,
    arrivalMs,
    "the late start failure was not reported"
  );
  expect(reportedFailure).toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "FAILED_AFTER_CLEANUP", what: "the cluster" },
      cause: failure,
    })
  );
}, 10_000);

// 기한이 지난 뒤에 거절한 놓기는 판정할 자리가 없다(판정의 기한도 지났다). 그 거절은 원인과 함께 늦은 실패로 드러낸다: 판정이 그 거절을
// 받아 끝난 것으로 바꾸면 기한 뒤의 실패가 사라진다.
it("reports a release that fails after its deadline, even when it has a judgement", async () => {
  const late = new EventEmitter();
  const reported = awaitedLater(once(late, "reported"));
  const test = drivenTestFolders({
    lateFailure: (failure) => late.emit("reported", failure),
  });
  const failing = new EventEmitter();
  const failure = new Error("the stop failed late");
  const judged: unknown[] = [];
  await test.acquire(
    async () => "the cluster",
    async () => {
      await once(failing, "fail");
      throw failure;
    },
    "the cluster",
    {
      releaseMs: 50,
      failedRelease: async (rejected) => {
        judged.push(rejected);
      },
    }
  );
  try {
    await expect(test.cleanup()).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "TIMEOUT",
          stage: "release",
          what: "the cluster",
          ms: 50,
          waiting: [],
        },
      })
    );
  } finally {
    // 붙잡은 놓기를 풀어, 위 단언이 실패해도 놓기가 끝나게 한다.
    failing.emit("fail");
  }
  const [reportedFailure] = await within(
    reported,
    arrivalMs,
    "the late release failure was not reported"
  );
  expect(reportedFailure).toEqual(
    failureOf(LateStageFailure, { cause: failure })
  );
  expect(judged).toEqual([]);
}, 10_000);

// 놓기가 거절됐을 때의 판정(`failedRelease`). 끄기가 일부러 주입한 실패로 끝나는 시험은 그 끝을 다른 길(닫힌 연결 등)로
// 확인한다. 확인하면 그 놓기는 끝난 것이라 뒤 지우기를 막지 않고, 본문이 청한 끝은 그 실패를 그대로 받는다.

it("takes a failed release as ended when its end is confirmed another way, while the test still receives the failure", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const failure = new Error("injected: the owner connection did not close");
  const judged: unknown[] = [];
  const dropped: string[] = [];
  await test.acquire(async () => "the database", {
    whenEnded: async (name) => {
      dropped.push(name);
    },
  });
  const cluster = test.acquire(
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
  await expect(test.end(cluster)).rejects.toBe(failure);
  await test.cleanup();
  expect(judged).toEqual([[failure, "the cluster"]]);
  expect(dropped).toEqual(["the database"]);
  expect(existsSync(root)).toBe(false);
});

it("keeps the folders and reports both failures when the end of a failed release is not confirmed", async () => {
  const test = drivenTestFolders();
  const root = await test.within(
    test.make("test-folders-"),
    folderMakeMs,
    "the test folder was not made"
  );
  const failure = new Error("injected: the owner connection did not close");
  const unconfirmed = new Error("the owner connection still answers");
  await test.acquire(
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
  );
  const cleaning = test.cleanup();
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
  expect(existsSync(root)).toBe(true);
});

// 시험이 연 gate·신호는 소유자가 만든다. gate는 제품 콜백이 기다리는 문이라 만드는 순간 정리 첫 동기 단계에 열기를 맡기고
// (본문이 실패해 열지 못해도 정리가 서버·일을 놓기 전에 연다), 도착은 상한 있는 기다림만 내준다(날 `reached` 없음). 기다리는 일이 먼저
// 끝나면(실패든 성공이든) 도착은 그 끝으로 실패한다. 신호는 시험이 기다리는 쪽이라 열 것이 없고 도착만 같다.
it("opens a gate it made as the first step of its cleanup, before what waits on the gate is released", async () => {
  const test = drivenTestFolders();
  const gate = test.gate();
  const order: string[] = [];
  const held = test.acquire(
    async () => {
      await gate.wait(new AbortController().signal);
      order.push("passed the gate");
    },
    "ends by itself",
    "the held work"
  );
  await gate.arrived(arrivalMs, "the held work did not reach the gate", held);
  // 본문은 gate를 열지 않는다(본문이 실패한 길과 같다). 정리가 열어 일이 끝나고, 정리는 그 끝을 확인한다.
  await test.cleanup();
  expect(order).toEqual(["passed the gate"]);
});

it("refuses to make a gate or a signal once its cleanup began", async () => {
  const test = drivenTestFolders();
  const cleaning = test.cleanup();
  expect(() => test.gate()).toThrow(closed);
  expect(() => test.signal()).toThrow(closed);
  await cleaning;
});

it("fails an arrival that does not come within its bound, naming what it waited for", async () => {
  const test = drivenTestFolders();
  const gate = test.gate();
  const signal = test.signal();
  await expect(
    gate.arrived(50, "the work did not reach the gate")
  ).rejects.toEqual(
    failureOf(TimeoutFailure, {
      what: "the work did not reach the gate",
      ms: 50,
    })
  );
  await expect(signal.arrived(50, "the callback did not run")).rejects.toEqual(
    failureOf(TimeoutFailure, { what: "the callback did not run", ms: 50 })
  );
  await test.cleanup();
});

it("fails an arrival with the failure of the work it waits on when that work fails first", async () => {
  const test = drivenTestFolders();
  const gate = test.gate();
  const failure = new Error("the work failed before the gate");
  await expect(
    gate.arrived(
      arrivalMs,
      "the work did not reach the gate",
      test.acquire(
        async () => {
          throw failure;
        },
        "ends by itself",
        "the failing work"
      )
    )
  ).rejects.toBe(failure);
  // 본문이 도착 기다림으로 그 실패를 받았어도 정리가 원인과 함께 다시 알린다: 끝난 기다림의 결과를 본문이 받았는지 소유자는 알 수 없다.
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the failing work" },
      cause: failure,
    })
  );
});

it("fails an arrival when the work it waits on ends without arriving", async () => {
  const test = drivenTestFolders();
  const signal = test.signal();
  // 이 파일의 거절 단언: 거절은 오류 인스턴스라(stack·형) 값 전체를 견줄 수 없어 종류·code와 담긴 원인만 본다.
  await expect(
    signal.arrived(
      arrivalMs,
      "the callback did not run",
      test.acquire(async () => "done", "ends by itself", "the work")
    )
  ).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "ENDED_BEFORE_ARRIVAL",
        what: "the callback did not run",
      },
      cause: "done",
    })
  );
  await test.cleanup();
});

it("reports the failure of the work an arrival gave up waiting on", async () => {
  const test = drivenTestFolders();
  const gate = test.gate();
  const late = Promise.withResolvers<void>();
  const failure = new Error("the work failed after the wait");
  await expect(
    gate.arrived(
      50,
      "the work did not reach the gate",
      test.acquire(
        async () => {
          await late.promise;
          throw failure;
        },
        "ends by itself",
        "the slow work"
      )
    )
  ).rejects.toEqual(
    failureOf(TimeoutFailure, {
      what: "the work did not reach the gate",
      ms: 50,
    })
  );
  late.resolve();
  await expect(test.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the slow work" },
      cause: failure,
    })
  );
});

it("ends a wait at its gate with the reason of the signal that aborted it", async () => {
  const test = drivenTestFolders();
  const gate = test.gate();
  const cancel = new AbortController();
  const reason = new Error("the run was cancelled");
  const waiting = gate.wait(cancel.signal);
  cancel.abort(reason);
  await expect(waiting).rejects.toBe(reason);
  await test.cleanup();
});

it("lets an arrival through once the gate was reached or the signal fired, and lets the test open the gate", async () => {
  const test = drivenTestFolders();
  const gate = test.gate();
  const signal = test.signal();
  const passing = awaitedLater(gate.wait(new AbortController().signal));
  await gate.arrived(arrivalMs, "the wait did not reach the gate");
  signal.fire();
  await signal.arrived(arrivalMs, "the signal did not fire");
  gate.open();
  await within(passing, arrivalMs, "the opened gate did not let the wait go");
  // 도착은 상한 있는 기다림만 있다. 날 Promise는 내주지 않고, 셋째 인수(`unless`)는 소유자의 획득만 받는다.
  // @ts-expect-error -- gate에는 날 도착 Promise가 없다.
  expect(gate.reached).toBeUndefined();
  await expect(
    // @ts-expect-error -- 셋째 인수(`unless`)는 소유자의 획득(`Acquiring`)만 받는다.
    signal.arrived(50, "the stray work", Promise.resolve())
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "the stray work" },
    })
  );
  await test.cleanup();
});

// 소유한 일의 시한은 그 소유자가 등록한 기다림으로 잰다. 소유자의 `within`을 다른 함수로 바꾼 사본은 형이 받아도 기다리기 전에 거절한다.
it("refuses an owned step on an owner whose bounded wait is not the one it registered", async () => {
  const driven = drivenTestFolders();
  const copy = { ...driven, within: driven.within.bind(driven) };
  await expect(
    ownedStep(copy, "the copied step", async () => "done", arrivalMs)
  ).rejects.toEqual(failureOf(TestResourceMisuse, { code: "NOT_OWNER" }));
  await driven.cleanup();
});

// 소유한 일(`ownedStep`)이 상한 안에 끝나면 그 값을 돌려주고, 정리는 끝난 그 일에 기다릴 것이 없다.
it("answers with what an owned step's work gave when it ends within its limit", async () => {
  const driven = drivenTestFolders();
  expect(
    await ownedStep(driven, "the quick step", async () => "done", arrivalMs)
  ).toBe("done");
  await driven.cleanup();
});

// 시험이 시작한 실제 일 하나(`ownedStep`)는 소유자가 상한 걸린 감싼 Promise가 아니라 실제 일을 얻는다. 그래서 상한이 먼저 끝난 뒤 그 일이
// 실패하면 소유자의 정리가 원인과 함께 알린다. 감싼 것을 얻으면 그 실패가 아무에게도 닿지 않는다.
it("owns the real work of a step, so its failure after the limit reaches the cleanup", async () => {
  const driven = drivenTestFolders();
  const held = driven.gate();
  const failure = new Error("the held step failed late");
  await expect(
    ownedStep(
      driven,
      "the held step",
      async () => {
        await held.wait(new AbortController().signal);
        throw failure;
      },
      50
    )
  ).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "step",
        what: "the held step",
        ms: 50,
      },
    })
  );
  held.open();
  await expect(driven.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the held step" },
      cause: failure,
    })
  );
});

// 기대한 거절은 소유자의 획득에서만 받는다. 소유한 일(`ownedStep`)이 돌려준 것은 그 작업을 상한 안에서 기다린 결과라, 받으면 그
// 기다림 자신의 거절(작업의 상한)이 갈 곳이 없다. 그래서 형이 막고 실행 중에도 거절하며, 작업의 거절은 정리가 알린다.
it("takes an expected failure only from an acquisition, not from an owned step's own wait", async () => {
  const driven = drivenTestFolders();
  const failure = new Error("the step was refused");
  const step = ownedStep(
    driven,
    "the refused step",
    () => Promise.reject(failure),
    arrivalMs
  );
  await expect(
    // @ts-expect-error -- 소유한 일이 돌려준 기다림은 획득이 아니다.
    driven.rejection(step, arrivalMs, "the step was not refused")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "the step was not refused" },
    })
  );
  await expect(step).rejects.toBe(failure);
  await expect(driven.cleanup()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the refused step" },
      cause: failure,
    })
  );
});

// 소유한 일 여럿을 함께 기다리다 앞 작업의 거절로 본문이 나가도, 남은 작업이 제 상한 안에 거절한 원인은 정리가 알린다: 그 작업의
// 기다림은 끝났지만 본문은 그 결과를 받지 않았다.
it("reports the failure of an owned step the body left when another step failed first", async () => {
  const driven = drivenTestFolders();
  const held = driven.gate();
  const first = new Error("the first refusal");
  const second = new Error("the second refusal");
  await expect(
    Promise.all([
      ownedStep(
        driven,
        "the first step",
        () => Promise.reject(first),
        arrivalMs
      ),
      ownedStep(
        driven,
        "the second step",
        async () => {
          await held.wait(new AbortController().signal);
          throw second;
        },
        arrivalMs
      ),
    ])
  ).rejects.toBe(first);
  held.open();
  const cleaned = await driven.cleanup().then(
    () => undefined,
    (failure: unknown) => failure
  );
  expect(cleaned).toBeInstanceOf(AggregateError);
  expect(cleaned).toMatchObject({
    errors: [
      failureOf(TestResourceFailure, {
        detail: { code: "UNRECEIVED_FAILURE", what: "the first step" },
        cause: first,
      }),
      failureOf(TestResourceFailure, {
        detail: { code: "UNRECEIVED_FAILURE", what: "the second step" },
        cause: second,
      }),
    ],
  });
});
