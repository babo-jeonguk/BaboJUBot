// 장면 준비가 실패해도 그때까지 만든 폴더를 남기지 않고 원래 실패를 드러내는지 본다(#255 리뷰 권고). 실제 모델은 부르지 않는다.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  folderMakeMs,
  folderRemoveMs,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import {
  cleanupScene,
  commandEndWaitMs,
  prepareScene,
  signalCommands,
} from "./chaos-run.mjs";
import { removeEndedFolder } from "./chaos-server.mjs";
import { pgrepLimitMs } from "./processes.mjs";

/**
 * 장면 준비(`prepareScene`)의 상한: 장면 폴더 둘 만들기(각 `folderMakeMs`), 준비가 실패하면 만든 폴더를 차례로 지우기(각
 * `folderRemoveMs`, 첫 시험이 일부러 타는 길), 권한·준비 콜백 몫의 여유.
 */
const scenePrepareMs = 2 * folderMakeMs + 2 * folderRemoveMs + outerMarginMs;
/**
 * 가짜 서버로 하는 장면 정리(`cleanupScene`)의 상한: 남은 시험용 명령 조회 둘(각 `pgrepLimitMs`), 끈 명령의 끝 확인(`commandEndWaitMs`),
 * harness 폴더 지우기(`folderRemoveMs`), 여유. 가짜 서버의 정리(`dispose`)는 곧 돌아온다.
 */
const sceneCleanupMs =
  2 * pgrepLimitMs + commandEndWaitMs + folderRemoveMs + outerMarginMs;

/** 장면 준비를 소유자가 얻는다. 시험이 어디서 실패해도 정리가 그 끝을 확인한 뒤에 폴더를 지운다. */
const preparing = (owner, ready, root) =>
  owner.acquire(
    () => prepareScene(ready, root),
    "ends by itself",
    "the scene preparation",
    { startMs: scenePrepareMs }
  );

test("a failing scene preparation removes the folders it made and keeps its error", async () => {
  await withOwner(async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-prepare-"),
      folderMakeMs,
      "the chaos-prepare folder was not made"
    );
    const failure = new Error("budget was not written");
    const refused = await owner.rejection(
      preparing(
        owner,
        () => {
          // 두 폴더를 만든 뒤 실패한다.
          assert.equal(readdirSync(root).length, 2);
          throw failure;
        },
        root
      ),
      scenePrepareMs,
      "the scene preparation was not refused"
    );
    assert.equal(refused, failure);
    assert.deepEqual(readdirSync(root), []);
  });
});

test("a prepared scene has its home and harness folders, private to the owner", async () => {
  await withOwner(async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-prepare-"),
      folderMakeMs,
      "the chaos-prepare folder was not made"
    );
    const { home, harnessDir } = await owner.within(
      preparing(owner, () => {}, root),
      scenePrepareMs,
      "the scene preparation did not end"
    );
    assert.deepEqual(
      readdirSync(root).sort(),
      [path.basename(home), path.basename(harnessDir)].sort()
    );
    // Windows는 POSIX 권한 비트를 쓰지 않는다.
    if (process.platform !== "win32")
      for (const dir of [home, harnessDir])
        assert.equal(statSync(dir).mode & 0o777, 0o700);
  });
});

/**
 * 준비한 장면을 가짜 서버(`dispose`만 있음)로 정리하고 결과, harness 폴더, 정리가 터미널에 알린 줄을 돌려준다. 장면 폴더는 시험이
 * 소유한 임시 폴더 아래에 만든다. `dispose`는 받은 인수 없이 한 번만 불려야 한다. 알린 줄은 기록만 한다(원래대로 출력된다).
 */
async function cleanedUpWith(t, owner, dispose) {
  const root = await owner.within(
    owner.make("babojubot-chaos-cleanup-"),
    folderMakeMs,
    "the chaos-cleanup folder was not made"
  );
  const { harnessDir } = await owner.within(
    preparing(owner, () => {}, root),
    scenePrepareMs,
    "the scene preparation did not end"
  );
  let disposed = 0;
  const server = {
    running: false,
    dispose: async (...received) => {
      assert.deepEqual(received, []);
      disposed += 1;
      return dispose();
    },
  };
  const reported = t.mock.method(console, "error");
  const cleanup = await owner.within(
    owner.acquire(
      () =>
        cleanupScene({
          server,
          harnessDir,
          marker: `chaos-cleanup-test-${randomUUID()}`,
        }),
      "ends by itself",
      "the scene cleanup",
      { startMs: sceneCleanupMs }
    ),
    sceneCleanupMs,
    "the scene cleanup did not end"
  );
  reported.mock.restore();
  assert.equal(disposed, 1);
  return {
    cleanup,
    harnessDir,
    reported: reported.mock.calls.map((call) => call.arguments),
  };
}

// 장면 서버와 시험용 명령은 harness 폴더를 쓴다. 서버 정리가 실패하면 그 끝을 확인하지 못했으므로 폴더를 지우지 않고 남기고, 정리
// 실패로 센다(#298 자원 표에서 찾음: 그동안 dispose가 실패해도 지웠다). 홈도 지웠다고 적지 않는다: 정리 결과의 폴더 칸은 지우기를 실제로
// 한 결과이고, 뒤에 조회해 짐작하면 조회가 "없음"을 낸 홈(조회 실패도 그렇게 나온다)을 지운 것으로 적었다(#286 3b-3a 5회차 점검).
test("a scene whose server cleanup failed keeps its folders and counts the failure", async (t) => {
  await withOwner(async (owner) => {
    const { cleanup, harnessDir, reported } = await cleanedUpWith(
      t,
      owner,
      async () => {
        throw Object.assign(new Error("server did not stop"), {
          code: "EBUSY",
        });
      }
    );
    assert.equal(existsSync(harnessDir), true);
    assert.equal(cleanup.harness, "kept");
    assert.equal(cleanup.home, "kept");
    assert.equal(cleanup.problems, 1);
    assert.deepEqual(reported, [
      ["[chaos] scene server cleanup failed (EBUSY)"],
      [
        `[chaos] the scene harness folder ${harnessDir} is kept: the scene server or its commands were not confirmed ended`,
      ],
    ]);
  });
});

// 서버 정리가 실패하면 남은 DB·프로세스 기록을 알 수 없다. 그 칸을 "남은 것 없음"(false·0)으로 적지 않고 모름(null)으로 적고,
// 장면은 정리되지 않은 것으로 센다(#286 PR 3b-3b-1 감독 판정: 모름을 없음으로 접던 `?? false`·`?? 0`).
test("a scene whose server cleanup failed records its leftovers as unknown, not none", async (t) => {
  await withOwner(async (owner) => {
    const { cleanup } = await cleanedUpWith(t, owner, async () => {
      throw Object.assign(new Error("server did not stop"), {
        code: "EBUSY",
      });
    });
    assert.deepEqual(
      {
        postgresLeft: cleanup.postgresLeft,
        providerRecordsFound: cleanup.providerRecordsFound,
        providerRecordsLeft: cleanup.providerRecordsLeft,
      },
      {
        postgresLeft: null,
        providerRecordsFound: null,
        providerRecordsLeft: null,
      }
    );
  });
});

// 서버 정리가 홈 지우기를 시작했지만 그 끝을 확인하지 못했으면(실패·상한 초과, 그 뒤에 지워질 수 있다) 그 홈은 남긴 것이 아니라
// 지우기를 확인하지 못한 것이다. 결과 칸에 그대로 적고 정리 문제로 센다. 서버의 끝은 확인됐으므로 harness 폴더는 지운다
// (#286 PR #300 외부 리뷰 1회차 SPEC-1).
test("a scene whose home removal was not confirmed records it as unconfirmed, not kept, and counts it", async (t) => {
  await withOwner(async (owner) => {
    const { cleanup, harnessDir } = await cleanedUpWith(t, owner, async () => ({
      postgres: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      home: "unconfirmed",
    }));
    assert.deepEqual(
      {
        home: cleanup.home,
        harness: cleanup.harness,
        problems: cleanup.problems,
      },
      { home: "unconfirmed", harness: "removed", problems: 1 }
    );
    assert.equal(existsSync(harnessDir), false);
  });
});

// 서버 정리가 끝났어도 되살리지 못한 프로세스 기록이 남으면 사람이 볼 수 있게 홈을 남긴다(`dispose`가 지우지 않았다고 알림).
test("a scene whose server cleanup kept its home for left provider records does not report it removed", async (t) => {
  await withOwner(async (owner) => {
    const { cleanup } = await cleanedUpWith(t, owner, async () => ({
      postgres: false,
      providerRecordsFound: 1,
      providerRecordsLeft: 1,
      home: "kept",
    }));
    assert.equal(cleanup.home, "kept");
    assert.equal(cleanup.providerRecordsLeft, 1);
  });
});

// 끝을 확인한 폴더의 지우기 결과는 둘이다: 이행하면 지움, 실패하거나 상한을 넘기면 확인 못 함(그 실패와 함께). 지우기 실패를 "남김"으로
// 적지 않는다(#286 PR #300 외부 리뷰 1회차 SPEC-1).
test("removing an ended folder is removed when the removal ends and unconfirmed with its failure when it fails", async () => {
  await withOwner(async (owner) => {
    const folder = await owner.within(
      owner.make("babojubot-chaos-removal-"),
      folderMakeMs,
      "the chaos-removal folder was not made"
    );
    const refused = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    assert.deepEqual(
      await removeEndedFolder(folder, {
        rm: async () => {
          throw refused;
        },
      }),
      { end: "unconfirmed", failure: refused }
    );
    assert.equal(existsSync(folder), true);
    assert.deepEqual(await removeEndedFolder(folder), { end: "removed" });
    assert.equal(existsSync(folder), false);
  });
});

// 신호를 못 보낸 명령이 여럿이면 모은 실패의 원인 코드는 하나("AggregateError")라, 그 줄만 남기면 어느 명령인지 잃었다(#270 PR 5c-1 외부
// 리뷰 2회차 SPEC-1-R2). 명령마다 번호와 원인 코드를 한 줄씩 남기고, 모은 실패로 거절한다(정리는 이 단계 하나를 문제 하나로 센다).
test("names every test command it could not signal, each with its cause code", async (t) => {
  const refused = (pid) =>
    Object.assign(new Error(`프로세스 ${pid}에 SIGKILL을 보내지 못했다`), {
      cause: Object.assign(new Error("operation not permitted"), {
        code: "EPERM",
      }),
    });
  const reported = t.mock.method(console, "error", () => {});
  await assert.rejects(
    signalCommands([4101, 4202], (pid) => {
      throw refused(pid);
    }),
    (error) => error instanceof AggregateError && error.errors.length === 2
  );
  reported.mock.restore();
  assert.deepEqual(
    reported.mock.calls.map((call) => call.arguments),
    [
      ["[chaos] could not stop test command 4101 (EPERM)"],
      ["[chaos] could not stop test command 4202 (EPERM)"],
    ]
  );
});
