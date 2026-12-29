import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attemptAll } from "@babojubot/contracts";
import type { ClusterEnd } from "@babojubot/db/admin";
import { realClock } from "@babojubot/process";
import { fakePrograms } from "@babojubot/process/fake-program";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  lifelineHolder,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  entryState,
  failureNodes,
  stageTierMs,
  StageTimeout,
  testedRoundsOn,
  unreadableByMode,
} from "@babojubot/process/test-support";
import { z } from "zod";
import { expect, SystemError } from "./failure-of.ts";
import { requires } from "./needs.ts";
import { test } from "./owner.ts";
import {
  ServerProcessFailure,
  startServerProcess,
  stopWaitMs,
  type PostgresEnds,
} from "./server-process.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 가짜 서버의 상태 파일을 담을 폴더를 만들기까지. */
    FAKE_SERVER_FOLDER: Record<string, never>;
    /** 시작 줄을 낸 가짜 서버가 채널을 닫기까지. */
    FAKE_SERVER_DISCONNECTED: Record<string, never>;
  }
}

const entry = fileURLToPath(
  new URL("./misbehaving-server.mjs", import.meta.url)
);
/** `outputHeld`면 출력을 쥔 자손도 띄웠다. */
const fakeStateSchema = z.strictObject({
  temp: z.string(),
  outputHeld: z.boolean(),
});
type UnconfirmedEnd = Extract<ClusterEnd, { end: "unconfirmed" }>;
const held: UnconfirmedEnd = { end: "unconfirmed", why: "held" };
const label = "고장 난 시험 서버";
/** 가짜 서버의 출력(`ServerProcessFailure`의 `output`): 아무것도 내지 않았을 때와 시작 줄만 냈을 때. */
const noOutput = 'stdout="" stderr=""';
const readyOutput = `stdout=${JSON.stringify("BaboJUBot server on http://127.0.0.1:9 (misbehaving)\n")} stderr=""`;

const failureFrom = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error
  );

/**
 * 가짜 서버와 그것이 띄운 프로그램. 프로그램은 시험의 연결을 쥐고, 시험의 소유자(`owner`)가 그 연결로 끝낸다. 도움은 시험 대상
 * 회차(`rounds`)의 소유자로 부르고, 본문이 그 정리를 `rounds.finish`로 기다려 정리의 실패를 받는다.
 *
 * 가짜 Postgres는 서버와 함께 끝난다. `left`를 주면 서버보다 오래 살고, DB 패키지는 그 끝을 물을 때마다 그렇게 답한다.
 */
async function misbehaving(
  owner: TieredOwner,
  mode:
    | "exit-before-ready"
    | "exit-before-ready-output-held"
    | "exit-before-ready-output-held-by-another"
    | "hang"
    | "exit-unanswered"
    | "disconnect"
    | "fail-on-stop"
    | "remove-data-on-stop"
    | "leave-data-on-stop"
    | "exit-before-ready-undeletable"
    | "exit-before-ready-without-temp",
  left?: UnconfirmedEnd
) {
  const dir = await owner.within(
    owner.make("babojubot-misbehave-"),
    "FAKE_SERVER_FOLDER"
  );
  const file = path.join(dir, "state.json");
  const state = () =>
    fakeStateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const lifelines = await acquireLifelines(owner);
  const postgres = lifelineHolder(
    lifelines,
    "postgres",
    left
      ? ""
      : 'process.stdin.on("end", () => process.exit(0)); process.stdin.resume();'
  );
  const holder = lifelineHolder(lifelines, "holder");
  owner.own(async (deadline) => {
    if (entryState(file) === "absent") return;
    const undeletable = path.join(state().temp, "undeletable");
    await attemptAll(
      [
        () => postgres.end(deadline),
        ...(state().outputHeld ? [() => holder.end(deadline)] : []),
        () => {
          if (entryState(undeletable) === "present")
            chmodSync(undeletable, 0o700);
        },
      ],
      "the misbehaving server's leftovers could not be ended"
    );
  }, "the misbehaving server's leftovers");
  /** 도움이 Postgres의 끝을 물은 폴더와 기다린 상한. */
  const asked: { dataDir: string; limitMs: number }[] = [];
  let postgresOver = false;
  const postgresEnds: PostgresEnds = {
    awaitEnd: async (dataDir, limitMs) => {
      asked.push({ dataDir, limitMs });
      if (left) return left;
      await lifelines.closed("postgres");
      postgresOver = true;
      return { end: "ended" };
    },
    open: () => ({
      look: () => left ?? (postgresOver ? { end: "ended" } : held),
      close: () => {},
    }),
  };
  const command = fakePrograms(owner)(entry);
  const rounds = testedRoundsOn(owner, realClock, "process");
  const start = (stopFailureExpected = false) =>
    startServerProcess(rounds.owner, {
      command,
      env: {
        MISBEHAVE: mode,
        MISBEHAVE_STATE: file,
        MISBEHAVE_POSTGRES: postgres.code,
        MISBEHAVE_HOLDER: holder.code,
      },
      label,
      stopFailureExpected,
      postgresEnds,
    });
  return {
    state,
    start,
    asked,
    dataDir: () => path.join(state().temp, "babojubot-pg-fake"),
    postgresEnded: () => lifelines.endedWhenAsked("postgres"),
    postgresRuns: () => lifelines.answers("postgres"),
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
    await fake.postgresEnded();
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
  await fake.postgresEnded();
  expect(kept).toBe("present");
});

test("a server that stopped answering is killed with its Postgres within the deadline", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "hang");
  const server = await fake.start(true);
  await fake.postgresRuns();
  await expect(server.stop()).rejects.toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "STOP_TIMEOUT",
      label,
      ms: stopWaitMs,
      output: readyOutput,
    },
  });
  expect(server.child.signalCode).toBe("SIGKILL");
  await fake.postgresEnded();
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
  expect(server.child.signalCode).toBe("SIGKILL");
  await fake.postgresEnded();
  const { cleanup, kept } = await fake.cleanedUp();
  expect(cleanup).toBeUndefined();
  expect(kept).toBe("absent");
});

test("a clean exit of a server that did not answer the stop request is not a clean stop", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "exit-unanswered");
  const server = await fake.start(true);
  await expect(server.stop()).rejects.toBeFailureOf(ServerProcessFailure, {
    detail: {
      code: "ENDED_BEFORE_STOP",
      label,
      exit: { code: 0, signal: null },
      output: readyOutput,
    },
  });
  await fake.postgresEnded();
  const { cleanup, kept } = await fake.cleanedUp();
  expect(cleanup).toBeUndefined();
  expect(kept).toBe("absent");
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
  await fake.postgresEnded();
  expect(kept).toBe("present");
});

test("a Postgres the server left running with its data is named and not signalled, and the folder is kept", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "leave-data-on-stop", held);
  const { folder, dataDir, stop } = await fake.start();
  const failure = await failureFrom(stop());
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
    detail: { code: "POSTGRES_LEFT", label, dataDir, output: readyOutput },
  });
  expect(failure).toContainFailureOf(
    ServerProcessFailure,
    folderKept(folder, { kind: "postgres_unconfirmed", dataDir, why: "held" })
  );
  // 정상으로 멈춘 서버는 끝나기 전에 Postgres를 멈췄어야 하므로 기다려 주지 않는다.
  expect(fake.asked).toEqual([{ dataDir, limitMs: 0 }]);
  await fake.postgresRuns();
  expect(kept).toBe("present");
});

test("a Postgres that outlives its removed data is still named and keeps the folder", async ({
  owner,
}) => {
  const fake = await misbehaving(owner, "remove-data-on-stop", held);
  const { folder, dataDir, stop } = await fake.start();
  const failure = await failureFrom(stop());
  assert(failure instanceof AggregateError);
  const [postgresLeft, kept, ...more] = failure.errors;
  expect(more).toEqual([]);
  expect(postgresLeft).toBeFailureOf(ServerProcessFailure, {
    detail: { code: "POSTGRES_LEFT", label, dataDir, output: readyOutput },
  });
  expect(kept).toBeFailureOf(
    ServerProcessFailure,
    folderKept(folder, { kind: "postgres_unconfirmed", dataDir, why: "held" })
  );
  // 정리도 같은 끝의 실패를 모두 받는다(놓기는 한 번이다).
  const cleaned = await fake.cleanedUp();
  expect(failureNodes(cleaned.cleanup)).toEqual(
    expect.arrayContaining([postgresLeft, kept])
  );
  await fake.postgresRuns();
  expect(cleaned.kept).toBe("present");
});

const unread = () => new Error("the evidence could not be read");
for (const left of [
  held,
  { end: "unconfirmed", why: "no-evidence" },
  { end: "unconfirmed", why: "unreadable", cause: unread() },
] as const)
  test(`a Postgres whose end is not confirmed after its server failed is waited for, not signalled, and keeps the folder (${left.why})`, async ({
    owner,
  }) => {
    const fake = await misbehaving(owner, "exit-before-ready", left);
    const { failure, cleanup, folder, kept } = await fake.failedStart();
    const dataDir = fake.dataDir();
    expect(failure).toBeFailureOf(ServerProcessFailure, endedBeforeStart);
    expect(cleanup).toBeFailureOf(ServerProcessFailure, {
      ...folderKept(folder, {
        kind: "postgres_unconfirmed",
        dataDir,
        why: left.why,
      }),
      cause: "cause" in left ? left.cause : undefined,
    });
    expect(fake.asked).toEqual([{ dataDir, limitMs: stageTierMs.step }]);
    await fake.postgresRuns();
    expect(kept).toBe("present");
  });

test("an end that cannot be read after a clean stop is not told as a Postgres left running", async ({
  owner,
}) => {
  const cause = unread();
  const fake = await misbehaving(owner, "remove-data-on-stop", {
    end: "unconfirmed",
    why: "unreadable",
    cause,
  });
  const { folder, dataDir, stop } = await fake.start();
  expect(await failureFrom(stop())).toBeFailureOf(ServerProcessFailure, {
    ...folderKept(folder, {
      kind: "postgres_unconfirmed",
      dataDir,
      why: "unreadable",
    }),
    cause,
  });
  expect((await fake.cleanedUp()).kept).toBe("present");
});

test("a server that ends before it is ready and whose folder cannot be removed reports both failures", async ({
  owner,
}) => {
  requires(unreadableByMode());
  const fake = await misbehaving(owner, "exit-before-ready-undeletable");
  const { failure, cleanup, folder } = await fake.failedStart();
  expect(failure).toBeFailureOf(ServerProcessFailure, endedBeforeStart);
  expect(cleanup).toContainFailureOf(SystemError, {
    code: "EACCES",
    path: path.join(folder, "tmp", "undeletable", "file"),
  });
  await fake.postgresEnded();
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
