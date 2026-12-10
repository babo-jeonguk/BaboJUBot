import { chmodSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import {
  folderMakeMs,
  folderRemoveMs,
  killUnlessGone,
  ownedStep,
  withOwner,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { TimeoutFailure } from "@babojubot/process";
import {
  failureNodes,
  outerMarginMs,
  within,
} from "@babojubot/process/test-support";
import { expect, SystemError } from "./failure-of.ts";
import { test } from "./owner.ts";
import {
  alive,
  exitWaitMs,
  gone,
  serverScopeMs,
  ServerProcessFailure,
  startServerProcess,
  stopChild,
  type StoppableChild,
} from "./server-process.ts";

const entry = fileURLToPath(
  new URL("./misbehaving-server.mjs", import.meta.url)
);
type FakeState = { postgresPid: number; temp: string };
const killWaitMs = 10_000;
const label = "고장 난 시험 서버";
/** 가짜 서버의 출력(`ServerProcessFailure`의 `output`): 아무것도 내지 않았을 때와 시작 줄만 냈을 때. */
const noOutput = 'stdout="" stderr=""';
const readyOutput = `stdout=${JSON.stringify("BaboJUBot server on http://127.0.0.1:9 (misbehaving)\n")} stderr=""`;

/** 건너뜀 이유는 scripts/check-e2e-report.mjs의 허용 목록과 같다. */
const noFolderPermissionsOnWindows =
  "Windows에서는 폴더 권한으로 삭제를 막을 수 없다";

const leftoversReleaseMs = killWaitMs + outerMarginMs;
/** 가짜 서버가 시작 줄을 낸 뒤 채널을 닫기까지의 상한. 시작 줄을 쓴 콜백에서 곧바로 닫는다. */
const disconnectMs = 10_000;
/** 시험 하나의 시한: 가짜 서버의 상태 폴더 만들기, 서버 범위(`serverScopeMs`), 여유. 범위 안에서 더 기다리는 시험은 그 몫을 더한다. */
const scopeTestMs = folderMakeMs + serverScopeMs + outerMarginMs;
test.describe.configure({ timeout: scopeTestMs });

/**
 * 범위의 실행은 시험의 소유자(시한 없는 fixture)가 스스로 끝나는 일로 얻는다: 본문이 시한을 넘겨도 fixture의 정리가 그 끝을 `ms` 안에서 확인한다.
 * 이행을 기대하는 범위는 공용 `ownedStep`으로 받는다.
 */
const serverScope =
  <T>(body: (server: ResourceOwner) => Promise<T>) =>
  () =>
    withOwner(body, { removeTimeoutMs: folderRemoveMs });
/**
 * 거절을 기대한 서버 범위의 실패(공용 입구가 없어 획득을 소유자의 `rejection`으로 받는다). 받은 거절이라 정리가 다시 알리지 않는다.
 */
const scopeFailure = <T>(
  owner: ResourceOwner,
  body: (server: ResourceOwner) => Promise<T>,
  ms = serverScopeMs
) =>
  owner.rejection(
    owner.acquire(serverScope(body), "ends by itself", "the server scope", {
      startMs: ms,
    }),
    ms,
    "the server scope did not fail"
  );

/**
 * 가짜 서버의 상태 폴더와 helper가 남긴 것의 정리는 시험 본문의 소유자(`owner`)가 맡는다: 가짜 Postgres를 끝내고 그 끝을 기한 안에서 확인한다.
 * helper가 남긴 서버 폴더는 `leftover()`로 같은 소유자에 맡겨 가짜 Postgres가 끝난 뒤에 지운다. `start`는 helper를 시험이 연 서버 범위의 소유자로 부른다.
 */
async function misbehaving(
  owner: ResourceOwner,
  mode:
    | "exit-before-ready"
    | "exit-before-ready-output-held"
    | "hang"
    | "disconnect"
    | "leave-postgres-on-stop"
    | "exit-before-ready-undeletable"
    | "exit-before-ready-without-temp"
    | "exit-before-ready-unreadable-lock"
) {
  const dir = await owner.within(
    owner.make("babojubot-misbehave-"),
    folderMakeMs,
    "the misbehaving server's state folder was not made"
  );
  const file = path.join(dir, "state.json");
  const state = () => JSON.parse(readFileSync(file, "utf8")) as FakeState;
  // 정리 단계의 기한은 안쪽 기다림보다 길어야 그 기다림의 실패가 먼저 나간다(`leftoversReleaseMs`).
  owner.acquire(
    () => file,
    async (stateFile, deadline) => {
      if (!existsSync(stateFile)) return;
      const { postgresPid, temp } = state();
      killUnlessGone(postgresPid);
      await deadline.within(
        gone(
          postgresPid,
          killWaitMs,
          () =>
            new Error(
              `가짜 Postgres(pid ${postgresPid})가 ${killWaitMs}ms 안에 끝나지 않아 폴더를 남겼다: ${temp}`
            )
        ),
        "the fake Postgres to end"
      );
      const undeletable = path.join(temp, "undeletable");
      if (existsSync(undeletable)) chmodSync(undeletable, 0o700);
    },
    "the misbehaving server's leftovers",
    { releaseMs: leftoversReleaseMs }
  );
  return {
    state,
    start: (server: ResourceOwner, stopFailureExpected = false) =>
      startServerProcess(server, {
        entry,
        env: { MISBEHAVE: mode, MISBEHAVE_STATE: file },
        label,
        stopFailureExpected,
      }),
    leftover: () => {
      const folder = path.dirname(state().temp);
      if (existsSync(folder)) owner.adopt(folder);
      return folder;
    },
  };
}

test("a server that ends before it is ready leaves behind no Postgres it started", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  expect(failure).toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "ENDED_BEFORE_START",
      label,
      exit: { code: 1, signal: null },
      output: noOutput,
    },
  });
  expect(alive(fake.state().postgresPid)).toBe(false);
  expect(existsSync(folder)).toBe(false);
});

test("a server that ends before it is ready while a descendant holds its output reports its exit code", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-output-held");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  expect(failure).toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "ENDED_BEFORE_START",
      label,
      exit: { code: 1, signal: null },
      output: noOutput,
    },
  });
  expect(alive(fake.state().postgresPid)).toBe(false);
  expect(existsSync(folder)).toBe(false);
});

test("a server that stopped answering is killed with its Postgres within the deadline, even when the stop request cannot be written", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "hang");
  const ended = await ownedStep(
    owner,
    "the server scope",
    serverScope(async (server) => {
      const started = await fake.start(server, true);
      expect(alive(started.postgresPid)).toBe(true);
      // 서버가 읽지 않는 채널을 채워, 멈춤 메시지를 보내는 일 자체가 끝나지 않게 한다.
      started.child.send({
        type: "filler",
        data: "x".repeat(16 * 1024 * 1024),
      });
      await expect(server.end(started.child)).rejects.toBeFailureOf(
        ServerProcessFailure,
        {
          detail: {
            code: "STOP_TIMEOUT",
            label,
            ms: exitWaitMs,
            output: readyOutput,
          },
        }
      );
      expect(alive(started.pid)).toBe(false);
      expect(alive(started.postgresPid)).toBe(false);
      return started;
    }),
    serverScopeMs
  );
  expect(existsSync(ended.folder)).toBe(false);
});

test("a server that closed its channel is reported and killed with its Postgres", async ({
  owner,
}) => {
  test.setTimeout(scopeTestMs + disconnectMs);
  const fake = await misbehaving(owner, "disconnect");
  const ended = await ownedStep(
    owner,
    "the server scope",
    serverScope(async (server) => {
      const started = await fake.start(server, true);
      if (started.child.connected)
        await within(
          once(started.child, "disconnect"),
          disconnectMs,
          "the fake server did not close its channel"
        );
      const unsent = await server.end(started.child).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(unsent).toBeFailureOf(ServerProcessFailure, {
        code: "STOP_UNSENT",
      });
      if (
        !(unsent instanceof ServerProcessFailure) ||
        unsent.detail.code !== "STOP_UNSENT"
      )
        throw unsent;
      // 보내기의 실패는 Node가 만든 오류라 그 code로 본다.
      const { sendError, ...unsentDetail } = unsent.detail;
      expect(unsentDetail).toEqual({
        code: "STOP_UNSENT",
        label,
        output: readyOutput,
      });
      expect(sendError).toBeFailureOf(SystemError, {
        code: "ERR_IPC_CHANNEL_CLOSED",
      });
      expect(alive(started.pid)).toBe(false);
      expect(alive(started.postgresPid)).toBe(false);
      return started;
    }),
    serverScopeMs + disconnectMs
  );
  expect(existsSync(ended.folder)).toBe(false);
});

test("a Postgres that outlives its removed lock file is not killed and keeps the folder, and the failure names it", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "leave-postgres-on-stop");
  const seen: { postgresPid?: number; folder?: string; error?: unknown } = {};
  const failure = await scopeFailure(owner, async (server) => {
    const started = await fake.start(server);
    seen.postgresPid = started.postgresPid;
    seen.folder = started.folder;
    seen.error = await server.end(started.child).then(
      () => undefined,
      (error: unknown) => error
    );
  });
  fake.leftover();
  const { postgresPid, folder } = seen;
  if (postgresPid === undefined || folder === undefined)
    throw new Error("the server scope did not start the server");
  const ended = seen.error;
  expect(ended).toBeInstanceOf(AggregateError);
  if (!(ended instanceof AggregateError)) throw ended;
  const [postgresLeft, folderKept, ...more] = ended.errors;
  expect(more).toEqual([]);
  expect(postgresLeft).toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "POSTGRES_LEFT",
      label,
      pid: postgresPid,
      output: readyOutput,
    },
  });
  expect(folderKept).toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "FOLDER_KEPT",
      label,
      folder,
      reason: { kind: "processes_left", pids: [postgresPid] },
    },
  });
  // 범위의 정리도 같은 끝의 실패를 받는다(놓기는 한 번이다).
  expect(failureNodes(failure)).toContain(seen.error);
  expect(alive(postgresPid)).toBe(true);
  expect(existsSync(folder)).toBe(true);
});

test("a server that ends before it is ready and whose folder cannot be removed reports both failures", async ({
  owner,
}) => {
  test.skip(process.platform === "win32", noFolderPermissionsOnWindows);
  const fake = await misbehaving(owner, "exit-before-ready-undeletable");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  const { postgresPid } = fake.state();
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  const [started, cleanup] = failure.errors;
  expect(started).toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "ENDED_BEFORE_START",
      label,
      exit: { code: 1, signal: null },
      output: noOutput,
    },
  });
  expect(cleanup).toContainFailureOf(SystemError, {
    code: "EACCES",
    path: path.join(folder, "tmp", "undeletable", "file"),
  });
  expect(alive(postgresPid)).toBe(false);
});

test("a cleanup step that fails does not hide the start failure, and an unchecked folder is kept and named", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-without-temp");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  expect(failure).toContainFailureOf(ServerProcessFailure, {
    detail: {
      code: "ENDED_BEFORE_START",
      label,
      exit: { code: 1, signal: null },
      output: noOutput,
    },
  });
  expect(failure).toContainFailureOf(SystemError, {
    code: "ENOENT",
    path: fake.state().temp,
  });
  expect(failure).toContainFailureOf(ServerProcessFailure, {
    detail: {
      code: "FOLDER_KEPT",
      label,
      folder,
      reason: { kind: "postgres_unchecked" },
    },
  });
  expect(existsSync(folder)).toBe(true);
});

test("a lock file that cannot be read is reported with its path, and the folder is kept", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-unreadable-lock");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  const { temp } = fake.state();
  const lock = path.join(temp, "babojubot-pg-unreadable", "postmaster.pid");
  expect(failure).toContainFailureOf(ServerProcessFailure, {
    detail: {
      code: "ENDED_BEFORE_START",
      label,
      exit: { code: 1, signal: null },
      output: noOutput,
    },
  });
  expect(failure).toContainFailureOf(ServerProcessFailure, {
    detail: { code: "LOCK_UNREADABLE", file: lock, osCode: "EISDIR" },
  });
  expect(failure).toContainFailureOf(ServerProcessFailure, {
    detail: {
      code: "FOLDER_KEPT",
      label,
      folder,
      reason: { kind: "postgres_unchecked" },
    },
  });
  expect(existsSync(folder)).toBe(true);
});

test("reports both the stop request deadline and the end check after SIGKILL when neither ends", async () => {
  const sent: unknown[] = [];
  const signals: unknown[] = [];
  const child: StoppableChild = {
    exitCode: null,
    signalCode: null,
    send: (message) => {
      sent.push(message);
      return true;
    },
    kill: (signal) => {
      signals.push(signal);
      return true;
    },
  };
  const neverEnds = new Promise<{ code: number | null; signal: null }>(
    () => undefined
  );
  const failure = await stopChild(child, neverEnds, "fake server", () => "", {
    exitWaitMs: 20,
    killWaitMs: 20,
  }).then(
    () => undefined,
    (error: unknown) => error
  );
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  const combined = failure;
  const [unstopped, unended, ...more] = combined.errors as Error[];
  expect(more).toEqual([]);
  expect(unstopped).toBeFailureOf(ServerProcessFailure, {
    detail: { code: "STOP_TIMEOUT", label: "fake server", ms: 20, output: "" },
  });
  expect(unstopped?.cause).toBeInstanceOf(TimeoutFailure);
  expect(unstopped?.cause).toMatchObject({
    what: "fake server did not end after the stop request",
    ms: 20,
  });
  expect(unended).toBeInstanceOf(TimeoutFailure);
  expect(unended).toMatchObject({
    what: "fake server did not end after SIGKILL",
    ms: 20,
  });
  expect(sent).toHaveLength(1);
  expect(signals).toEqual(["SIGKILL"]);
});
