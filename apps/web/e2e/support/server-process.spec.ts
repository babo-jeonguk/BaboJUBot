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
import { outerMarginMs, within } from "@babojubot/process/test-support";
import { expect } from "@playwright/test";
import { failureMessages as messages, test } from "./owner.ts";
import {
  alive,
  gone,
  serverScopeMs,
  startServerProcess,
  stopChild,
  type StoppableChild,
} from "./server-process.ts";

// E2E 서버 프로세스 helper의 실패 경로. 고장 난 가짜 서버(misbehaving-server.mjs)로 만든다. 어느 경우든 helper는 시한 안에
// 실패를 알리고, 그 서버와 서버가 자기 임시 폴더에 띄운 Postgres를 끝낸다. 서버와 그 폴더는 시험이 연 소유자 범위(`withOwner`,
// 아래 `serverScope`)가 얻고, 그 정리가 남은 것의 끝을 모두 확인했을 때만 폴더를 지운다. 끝나지 않은 프로세스가 있거나 확인하지 못하면
// 폴더를 남기고 그 경로를 실패에 남긴다. 실패가 여러 개면 모두 남긴다. Windows에서도 같은 길이다.

const entry = fileURLToPath(
  new URL("./misbehaving-server.mjs", import.meta.url)
);
type FakeState = { postgresPid: number; temp: string };
/** 정리가 SIGKILL을 보낸 가짜 Postgres가 끝나기까지. */
const killWaitMs = 10_000;

/** 지울 수 없는 폴더로 정리 실패를 만드는 시험의 건너뜀 이유(scripts/check-e2e-report.mjs의 허용 목록과 같다). */
const noFolderPermissionsOnWindows =
  "Windows에서는 폴더 권한으로 삭제를 막을 수 없다";

/** 가짜 Postgres를 끝낸 뒤 그 끝을 기다리는 정리 단계의 기한: 안쪽 기다림(`killWaitMs`)에 여유를 더한다. */
const leftoversReleaseMs = killWaitMs + outerMarginMs;
/** 가짜 서버가 시작 줄을 낸 뒤 채널을 닫기까지의 상한. 시작 줄을 쓴 콜백에서 곧바로 닫는다. */
const disconnectMs = 10_000;
/** 시험 하나의 시한: 가짜 서버의 상태 폴더 만들기, 서버 범위(`serverScopeMs`), 여유. 범위 안에서 더 기다리는 시험은 그 몫을 더한다. */
const scopeTestMs = folderMakeMs + serverScopeMs + outerMarginMs;
test.describe.configure({ timeout: scopeTestMs });

/**
 * 시험이 여는 서버 범위(`withOwner`, 폴더 지우기 기한 `folderRemoveMs`). 그 실행은 시험의 소유자(시한 없는 fixture)가 스스로 끝나는
 * 일로 얻는다: 본문이 시한을 넘겨도 fixture의 정리가 그 끝을 `ms` 안에서 확인하고 실패를 알린다. 이행을 기대하는 범위는 공용
 * `ownedStep`으로 받는다.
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
 * 가짜 서버를 `mode`로 띄울 준비를 한다. 가짜 서버가 상태를 적는 폴더는 시험 본문의 소유자(`owner`)가 만들고, 같은 소유자가 시험이
 * 실패하거나 helper가 남긴 것을 정리한다: 가짜 Postgres를 끝내고 그 끝을 기한 안에서 확인한다(끝나지 않으면 그 사실로 실패하고 폴더를
 * 남긴다). helper가 남긴 서버 폴더는 `leftover()`로 같은 소유자에 맡긴다(가짜 Postgres가 끝난 뒤에 지운다). `start`는 helper를
 * 시험이 연 서버 범위의 소유자로 부른다. `state()`는 가짜 서버가 적은 가짜 Postgres pid와 임시 폴더다.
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
      if (
        !(await deadline.within(
          gone(postgresPid, killWaitMs),
          "the fake Postgres to end"
        ))
      )
        throw new Error(
          `가짜 Postgres(pid ${postgresPid})가 ${killWaitMs}ms 안에 끝나지 않아 폴더를 남겼다: ${temp}`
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
        label: "고장 난 시험 서버",
        stopFailureExpected,
      }),
    /** helper가 남긴 서버 폴더(가짜 서버가 적은 임시 폴더의 부모)를 시험 본문의 소유자에 맡긴다. 지운 폴더면 지울 것이 없다. */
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
  expect(messages(failure)).toMatch(/시작 전에 끝났다\(code 1, signal null\)/);
  expect(alive(fake.state().postgresPid)).toBe(false);
  expect(existsSync(folder)).toBe(false);
});

// 서버가 끝났는데 출력을 물려받은 자손(여기서는 가짜 Postgres)이 출력을 쥐면 시작 줄 기다림은 출력의 끝을 확인하지 못해 실패한다.
// 그때도 이미 아는 종료 코드는 원인이라 알린다(출력이 끝나지 않았다고 "시작하지 않았다"로 알리면 잃는다).
test("a server that ends before it is ready while a descendant holds its output reports its exit code", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-output-held");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  expect(messages(failure)).toMatch(/시작 전에 끝났다\(code 1, signal null\)/);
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
      await expect(server.end(started.child)).rejects.toThrow(
        /끝나지 않아 강제로 끝냈다/
      );
      expect(alive(started.pid)).toBe(false);
      expect(alive(started.postgresPid)).toBe(false);
      return started;
    }),
    serverScopeMs
  );
  // 남은 것이 모두 끝난 것을 확인했으므로 범위의 정리가 폴더를 지웠다.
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
      await expect(server.end(started.child)).rejects.toThrow(
        /멈춤 요청을 보내지 못했다/
      );
      expect(alive(started.pid)).toBe(false);
      expect(alive(started.postgresPid)).toBe(false);
      return started;
    }),
    serverScopeMs + disconnectMs
  );
  expect(existsSync(ended.folder)).toBe(false);
});

test("a Postgres that outlives its removed lock file keeps the folder, and the failure names it", async ({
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
  expect(messages(seen.error)).toMatch(
    new RegExp(`내장 Postgres\\(pid ${seen.postgresPid}\\)가 남았다`)
  );
  expect(messages(seen.error)).toContain(seen.folder);
  // 범위의 정리도 같은 끝의 실패를 받는다(놓기는 한 번이다).
  expect(messages(failure)).toContain(messages(seen.error));
  // 잠금 파일이 없어 신원을 확인할 수 없는 프로세스는 끝내지 않고, 그 프로세스가 쓸 수 있는 폴더도 지우지 않는다.
  expect(alive(seen.postgresPid!)).toBe(true);
  expect(existsSync(seen.folder!)).toBe(true);
});

test("a server that ends before it is ready and whose folder cannot be removed reports both failures", async ({
  owner,
}) => {
  test.skip(process.platform === "win32", noFolderPermissionsOnWindows);
  const fake = await misbehaving(owner, "exit-before-ready-undeletable");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  const { postgresPid } = fake.state();
  // 시작 실패를 첫 자리에, 폴더를 지우지 못한 정리 실패를 그 뒤에 함께 알린다.
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  const [started, cleanup] = failure.errors;
  expect(messages(started)).toMatch(/시작 전에 끝났다/);
  expect(messages(cleanup)).toMatch(/EACCES/);
  expect(messages(cleanup)).toContain(folder);
  expect(alive(postgresPid)).toBe(false);
});

test("a cleanup step that fails does not hide the start failure, and an unchecked folder is kept and named", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-without-temp");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  const reported = messages(failure);
  expect(reported).toMatch(/시작 전에 끝났다/);
  expect(reported).toMatch(/ENOENT/);
  // 남은 Postgres를 확인하지 못했으므로 폴더를 지우지 않고 경로를 알린다.
  expect(reported).toContain(folder);
  expect(existsSync(folder)).toBe(true);
});

// 잠금 파일을 읽지 못하면 그 폴더의 Postgres가 남았는지 모른다. 없는 것으로 보고 폴더를 지우지 않고, 읽지 못한 파일과 원인을 알린다(#243).
test("a lock file that cannot be read is reported with its path, and the folder is kept", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-before-ready-unreadable-lock");
  const failure = await scopeFailure(owner, (server) => fake.start(server));
  const folder = fake.leftover();
  const { temp } = fake.state();
  const lock = path.join(temp, "babojubot-pg-unreadable", "postmaster.pid");
  const reported = messages(failure);
  expect(reported).toMatch(/시작 전에 끝났다/);
  expect(reported).toContain(`잠금 파일을 읽지 못했다(EISDIR): ${lock}`);
  expect(reported).toContain(
    `남은 Postgres를 확인하지 못해 고장 난 시험 서버의 폴더를 지우지 않았다: ${folder}`
  );
  expect(existsSync(folder)).toBe(true);
});

// 멈춤 요청 시한을 넘긴 뒤 강제로 끝내고 그 끝까지 시한 안에 확인하지 못하면, 두 실패를 모두 알린다. 끝 확인 실패만 던지면 첫 실패(멈춤
// 요청에 끝나지 않음)가 사라진다(#291 외부 리뷰 1회차 STD-1). 받은 신호와 메시지를 기록하는 가짜 자식으로 두 시한을 모두 넘기게 한다:
// 멈춤 요청의 보내기 콜백도, 종료도 오지 않는다.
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
  // 두 실패를 묶은 AggregateError(combinedFailure): 멈춤 요청 시한 실패(원인은 그 시한)와 SIGKILL 뒤 끝 확인 실패.
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  const combined = failure;
  expect(combined.message).toBe(
    "fake server could not be stopped: fake server가 멈춤 요청 뒤 20ms 안에 끝나지 않아 강제로 끝냈다:  — 그리고 fake server did not end after SIGKILL within 20 ms"
  );
  const [unstopped, unended, ...more] = combined.errors as Error[];
  expect(more).toEqual([]);
  expect(unstopped?.message).toBe(
    "fake server가 멈춤 요청 뒤 20ms 안에 끝나지 않아 강제로 끝냈다: "
  );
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
