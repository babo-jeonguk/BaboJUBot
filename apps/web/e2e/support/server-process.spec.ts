import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import {
  killUnlessGone,
  pollFor,
  ProcessCheckFailure,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  entryState,
  failureNodes,
  stageTierMs,
  StageTimeout,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { expect, SystemError } from "./failure-of.ts";
import { test } from "./owner.ts";
import {
  alive,
  ServerProcessFailure,
  startServerProcess,
  stopWaitMs,
} from "./server-process.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 서버의 상태 파일을 담을 폴더를 만들기까지. */
    FAKE_SERVER_FOLDER: Record<string, never>;
    /** 시작 줄을 낸 가짜 서버가 채널을 닫기까지. */
    FAKE_SERVER_DISCONNECTED: Record<string, never>;
    /** 스스로 끝난 가짜 서버의 멈춤이 답하기까지. */
    FAKE_SERVER_STOPPED: Record<string, never>;
    /** 가짜 서버가 남긴 프로세스가 끝나기까지. */
    FAKE_SERVER_LEFTOVERS_END: Record<string, never>;
  }
}

const entry = fileURLToPath(
  new URL("./misbehaving-server.mjs", import.meta.url)
);
type FakeState = {
  postgresPid: number;
  outputHolderPid?: number;
  temp: string;
};
const label = "고장 난 시험 서버";
/** 가짜 서버의 출력(`ServerProcessFailure`의 `output`): 아무것도 내지 않았을 때와 시작 줄만 냈을 때. */
const noOutput = 'stdout="" stderr=""';
const readyOutput = `stdout=${JSON.stringify("BaboJUBot server on http://127.0.0.1:9 (misbehaving)\n")} stderr=""`;

/** 건너뜀 이유는 scripts/check-e2e-report.mjs의 허용 목록과 같다. */
const noFolderPermissionsOnWindows =
  "Windows에서는 폴더 권한으로 삭제를 막을 수 없다";
const noAnswerOrderOnWindows =
  "Windows에서는 읽히지 않은 요청의 답과 채널의 닫힘이 오는 차례가 정해지지 않는다";

const failureFrom = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error
  );

/**
 * 가짜 서버의 상태 폴더와 도움이 남긴 것은 시험의 소유자(`owner`)가 맡는다: 가짜 서버가 띄운 것을 끝내고 그 끝을 확인한 뒤 폴더를 지운다.
 * 도움은 시험 대상 회차(`rounds`)의 소유자로 부르고, 본문이 그 정리를 `rounds.finish`로 기다려 정리의 실패를 받는다.
 */
async function misbehaving(
  owner: TieredOwner,
  mode:
    | "exit-before-ready"
    | "exit-before-ready-output-held"
    | "exit-before-ready-output-held-by-another"
    | "hang"
    | "exit-unread"
    | "disconnect"
    | "fail-on-stop"
    | "leave-postgres-on-stop"
    | "leave-locked-postgres-on-stop"
    | "unanswerable-postgres"
    | "exit-before-ready-undeletable"
    | "exit-before-ready-without-temp"
    | "exit-before-ready-unreadable-lock"
) {
  const dir = await owner.within(
    owner.make("babojubot-misbehave-"),
    "FAKE_SERVER_FOLDER"
  );
  const file = path.join(dir, "state.json");
  const state = () => JSON.parse(readFileSync(file, "utf8")) as FakeState;
  owner.own(async (deadline) => {
    if (entryState(file) === "absent") return;
    const { postgresPid, outputHolderPid, temp } = state();
    const pids = [
      postgresPid,
      ...(outputHolderPid === undefined ? [] : [outputHolderPid]),
    ];
    const ended = new AbortController();
    const endOf = async (pid: number) => {
      const unkilled = await attemptEach([() => killUnlessGone(pid)]);
      const unended = await attemptEach([
        () =>
          deadline.within(
            pollFor(() => (alive(pid) ? undefined : true), {
              timers: realClock,
              intervalMs: 50,
              signal: ended.signal,
            }),
            "FAKE_SERVER_LEFTOVERS_END"
          ),
      ]);
      return [...unkilled, ...unended];
    };
    // 하나의 실패가 나머지를 끝내고 확인하는 일을 막지 않는다.
    const failures = (await Promise.all(pids.map(endOf))).flat();
    ended.abort();
    const undeletable = path.join(temp, "undeletable");
    failures.push(
      ...(await attemptEach([
        () => {
          if (entryState(undeletable) === "present")
            chmodSync(undeletable, 0o700);
        },
      ]))
    );
    if (failures.length > 0)
      throw combinedFailure(
        failures,
        "the misbehaving server's leftovers could not be ended"
      );
  }, "the misbehaving server's leftovers");
  const rounds = testedRoundsOn(owner, realClock, "process");
  const start = (stopFailureExpected = false) =>
    startServerProcess(rounds.owner, {
      entry,
      env: { MISBEHAVE: mode, MISBEHAVE_STATE: file },
      label,
      stopFailureExpected,
    });
  return {
    state,
    start,
    /** `exit-unread` 서버를 스스로 끝나게 한다. */
    letExit: () => writeFileSync(`${file}.exit`, ""),
    /** 시작의 실패와 그 회차의 정리가 낸 실패(없으면 `undefined`), 정리 뒤 서버 폴더. 남은 폴더는 시험의 소유자가 넘겨받는다. */
    failedStart: async () => {
      const failure = await failureFrom(start());
      return { failure, ...(await cleanedUp()) };
    },
    cleanedUp,
  };

  async function cleanedUp() {
    const cleanup = await failureFrom(rounds.finish("passed"));
    const folder = path.dirname(state().temp);
    const kept = entryState(folder);
    if (kept === "present") owner.adopt(folder);
    return { cleanup, folder, kept };
  }
}

const endedBeforeStart = {
  detail: {
    code: "ENDED_BEFORE_START",
    label,
    exit: { code: 1, signal: null },
    output: noOutput,
  },
} as const;
const folderKept = (
  folder: string,
  reason: Extract<
    ServerProcessFailure["detail"],
    { code: "FOLDER_KEPT" }
  >["reason"]
) => ({ detail: { code: "FOLDER_KEPT", label, folder, reason } }) as const;

for (const mode of [
  "exit-before-ready",
  "exit-before-ready-output-held",
] as const)
  test(`a server that ends before it is ready reports its exit code and leaves behind no Postgres it started (${mode})`, async ({
    owner,
  }) => {
    const fake = await misbehaving(owner, mode);
    const { failure, cleanup, kept } = await fake.failedStart();
    expect(failure).toBeFailureOf(ServerProcessFailure, endedBeforeStart);
    expect(cleanup).toBeUndefined();
    expect(alive(fake.state().postgresPid)).toBe(false);
    expect(kept).toBe("absent");
  });

test("a descendant that is not the server's Postgres and holds its output fails the release of the server and keeps the folder", async ({
  owner,
}) => {
  const fake = await misbehaving(
    owner,
    "exit-before-ready-output-held-by-another"
  );
  const { failure, cleanup, kept } = await fake.failedStart();
  expect(failure).toBeFailureOf(ServerProcessFailure, endedBeforeStart);
  // 서버 프로세스의 놓기는 단계 이름 없이 출력의 끝을 기다린다: 멈춤이나 Postgres의 놓기였으면 `waiting`에 그 단계가 남는다.
  expect(cleanup).toBeFailureOf(StageTimeout, {
    budget: "stage",
    stage: "RELEASE",
    ms: stageTierMs.step,
    waiting: [],
  });
  expect(alive(fake.state().postgresPid)).toBe(false);
  expect(kept).toBe("present");
});

test("a server that stopped answering is killed with its Postgres within the deadline, even when the stop request cannot be written", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "hang");
  const server = await fake.start(true);
  expect(alive(server.postgresPid)).toBe(true);
  // 서버가 읽지 않는 채널을 채워, 멈춤 메시지를 보내는 일 자체가 끝나지 않게 한다.
  server.child.send({ type: "filler", data: "x".repeat(16 * 1024 * 1024) });
  await expect(server.stop()).rejects.toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "STOP_TIMEOUT",
      label,
      ms: stopWaitMs,
      output: readyOutput,
    },
  });
  expect(alive(server.pid)).toBe(false);
  expect(alive(server.postgresPid)).toBe(false);
  const { cleanup, kept } = await fake.cleanedUp();
  expect(cleanup).toBeUndefined();
  expect(kept).toBe("absent");
});

test("a server that closed its channel is reported and killed with its Postgres", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "disconnect");
  const server = await fake.start(true);
  if (server.child.connected)
    await owner.wait(
      owner.observe(server.child, "disconnect"),
      "FAKE_SERVER_DISCONNECTED"
    );
  const failure = await failureFrom(server.stop());
  expect(failure).toBeFailureOf(ServerProcessFailure, {
    detail: { code: "STOP_UNSENT", label, output: readyOutput },
  });
  // 보내기의 실패는 Node가 만든 오류라 그 code로 본다.
  expect(failure).toContainFailureOf(SystemError, {
    code: "ERR_IPC_CHANNEL_CLOSED",
  });
  expect(alive(server.pid)).toBe(false);
  expect(alive(server.postgresPid)).toBe(false);
  const { cleanup, kept } = await fake.cleanedUp();
  expect(cleanup).toBeUndefined();
  expect(kept).toBe("absent");
});

const endedBeforeStop = {
  detail: {
    code: "ENDED_BEFORE_STOP",
    label,
    exit: { code: 0, signal: null },
    output: readyOutput,
  },
} as const;

test("a clean exit heard right after the stop request was refused is not a clean stop", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-unread");
  const server = await fake.start(true);
  // 끝나는 서버는 채널이 먼저 닫힌다. 그때 멈춤을 부르므로 보내기가 거절된 바로 뒤에 종료가 온다.
  const stopped = owner.observe(
    new Promise<unknown>((resolve) => {
      server.child.once("disconnect", () =>
        resolve(failureFrom(server.stop()))
      );
    }),
    "the stop called as the server exits"
  );
  fake.letExit();
  expect(await owner.wait(stopped, "FAKE_SERVER_STOPPED")).toBeFailureOf(
    ServerProcessFailure,
    endedBeforeStop
  );
});

test("a clean exit with the stop request still unread is not a clean stop", async ({
  owner,
}) => {
  test.skip(process.platform === "win32", noAnswerOrderOnWindows);
  const fake = await misbehaving(owner, "exit-unread");
  const server = await fake.start(true);
  // 서버가 읽지 않는 채널을 채워, 멈춤 메시지가 서버에 닿지 못하게 한다.
  server.child.send({ type: "filler", data: "x".repeat(16 * 1024 * 1024) });
  const stopped = failureFrom(server.stop());
  fake.letExit();
  expect(await stopped).toBeFailureOf(ServerProcessFailure, endedBeforeStop);
});

test("a server that fails its own cleanup keeps the folder, and its Postgres is still ended", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "fail-on-stop");
  const server = await fake.start();
  const failure = await failureFrom(server.stop());
  const { cleanup, kept } = await fake.cleanedUp();
  for (const received of [failure, cleanup])
    expect(received).toBeFailureOf(ServerProcessFailure, {
      detail: {
        code: "CLEANUP_FAILED",
        label,
        exit: { code: 3, signal: null },
        output: readyOutput,
      },
    });
  expect(alive(server.postgresPid)).toBe(false);
  expect(kept).toBe("present");
});

test("a Postgres the server left running with its data is named and ended, and the folder is kept", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "leave-locked-postgres-on-stop");
  const server = await fake.start();
  const failure = await failureFrom(server.stop());
  const { kept } = await fake.cleanedUp();
  expect(failure).toContainFailureOf(ServerProcessFailure, {
    detail: {
      code: "TEMP_POSTGRES_LEFT",
      label,
      entries: ["babojubot-pg-fake"],
      output: readyOutput,
    },
  });
  expect(failure).toContainFailureOf(ServerProcessFailure, {
    detail: {
      code: "POSTGRES_LEFT",
      label,
      pid: server.postgresPid,
      output: readyOutput,
    },
  });
  expect(alive(server.postgresPid)).toBe(false);
  expect(kept).toBe("present");
});

test("a Postgres that outlives its removed lock file is not killed and keeps the folder, and the failure names it", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "leave-postgres-on-stop");
  const { postgresPid, folder, stop } = await fake.start();
  const failure = await failureFrom(stop());
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  const [postgresLeft, kept, ...more] = failure.errors;
  expect(more).toEqual([]);
  expect(postgresLeft).toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "POSTGRES_LEFT",
      label,
      pid: postgresPid,
      output: readyOutput,
    },
  });
  expect(kept).toBeFailureOf(
    ServerProcessFailure,
    folderKept(folder, { kind: "processes_left", pids: [postgresPid] })
  );
  // 정리도 같은 끝의 실패를 받는다(놓기는 한 번이다).
  const cleaned = await fake.cleanedUp();
  expect(failureNodes(cleaned.cleanup)).toContain(postgresLeft);
  expect(alive(postgresPid)).toBe(true);
  expect(cleaned.kept).toBe("present");
});

test("a Postgres whose state cannot be asked is not taken as ended and keeps the folder", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "unanswerable-postgres");
  const { postgresPid, folder, stop } = await fake.start();
  const failure = await failureFrom(stop());
  expect(failure).toContainFailureOf(ProcessCheckFailure, {
    detail: { code: "ALIVE_UNKNOWN", pid: postgresPid },
  });
  expect(failure).toContainFailureOf(
    ServerProcessFailure,
    folderKept(folder, { kind: "processes_unchecked" })
  );
  expect((await fake.cleanedUp()).kept).toBe("present");
});

test("a server that ends before it is ready and whose folder cannot be removed reports both failures", async ({
  owner,
}) => {
  test.skip(process.platform === "win32", noFolderPermissionsOnWindows);
  const fake = await misbehaving(owner, "exit-before-ready-undeletable");
  const { failure, cleanup, folder } = await fake.failedStart();
  expect(failure).toBeFailureOf(ServerProcessFailure, endedBeforeStart);
  expect(cleanup).toContainFailureOf(SystemError, {
    code: "EACCES",
    path: path.join(folder, "tmp", "undeletable", "file"),
  });
  expect(alive(fake.state().postgresPid)).toBe(false);
});

test("a cleanup step that fails does not hide the start failure, and an unchecked folder is kept and named", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-without-temp");
  const { failure, cleanup, folder, kept } = await fake.failedStart();
  expect(failure).toBeFailureOf(ServerProcessFailure, endedBeforeStart);
  expect(cleanup).toContainFailureOf(SystemError, {
    code: "ENOENT",
    path: fake.state().temp,
  });
  expect(cleanup).toContainFailureOf(
    ServerProcessFailure,
    folderKept(folder, { kind: "postgres_unchecked" })
  );
  expect(kept).toBe("present");
});

test("a lock file that cannot be read is reported with its path, and the folder is kept", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-unreadable-lock");
  const { failure, cleanup, folder, kept } = await fake.failedStart();
  const lock = path.join(
    fake.state().temp,
    "babojubot-pg-unreadable",
    "postmaster.pid"
  );
  expect(failure).toBeFailureOf(ServerProcessFailure, endedBeforeStart);
  expect(cleanup).toContainFailureOf(ServerProcessFailure, {
    detail: { code: "LOCK_UNREADABLE", file: lock, osCode: "EISDIR" },
  });
  expect(cleanup).toContainFailureOf(
    ServerProcessFailure,
    folderKept(folder, { kind: "postgres_unchecked" })
  );
  expect(kept).toBe("present");
});
