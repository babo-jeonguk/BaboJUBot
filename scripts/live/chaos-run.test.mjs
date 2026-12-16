import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  folderRemoveMs,
  ProcessCheckFailure,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs } from "@babojubot/process/test-support";
import { ownedTest } from "@babojubot/process/owned-test";
import { cleanupScene, prepareScene, signalCommands } from "./chaos-run.mjs";
import { removeEndedFolder } from "./chaos-server.mjs";

const preparing = (owner, ready, root) =>
  owner.acquire(
    () => prepareScene(ready, root),
    "ends by itself",
    "the scene preparation"
  );

ownedTest(
  "a failing scene preparation removes the folders it made and keeps its error",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-prepare-"),
      "SCRIPT_TEST_FOLDER"
    );
    const failure = new Error("budget was not written");
    const refused = await owner.rejection(
      preparing(
        owner,
        () => {
          assert.equal(readdirSync(root).length, 2);
          throw failure;
        },
        root
      ),
      "CHAOS_RUN_SCENE_PREPARE_REFUSED"
    );
    assert.equal(refused, failure);
    assert.deepEqual(readdirSync(root), []);
  }
);

ownedTest(
  "a prepared scene has its home and harness folders, private to the owner",
  "quick",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-chaos-prepare-"),
      "SCRIPT_TEST_FOLDER"
    );
    const { home, harnessDir } = await owner.within(
      preparing(owner, () => {}, root),
      "CHAOS_RUN_SCENE_PREPARED"
    );
    assert.deepEqual(
      readdirSync(root).sort(),
      [path.basename(home), path.basename(harnessDir)].sort()
    );
    // Windows는 POSIX 권한 비트를 쓰지 않는다.
    if (process.platform !== "win32")
      for (const dir of [home, harnessDir])
        assert.equal(statSync(dir).mode & 0o777, 0o700);
  }
);

async function cleanedUpWith(owner, dispose) {
  const root = await owner.within(
    owner.make("babojubot-chaos-cleanup-"),
    "SCRIPT_TEST_FOLDER"
  );
  const { harnessDir } = await owner.within(
    preparing(owner, () => {}, root),
    "CHAOS_RUN_SCENE_PREPARED"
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
  const cleanup = await owner.within(
    owner.acquire(
      () =>
        cleanupScene({
          server,
          harnessDir,
          marker: `chaos-cleanup-test-${randomUUID()}`,
        }),
      "ends by itself",
      "the scene cleanup"
    ),
    "CHAOS_RUN_SCENE_CLEANED_UP"
  );
  assert.equal(disposed, 1);
  return { cleanup, harnessDir };
}

ownedTest(
  "a scene whose server cleanup failed keeps its folders and counts the failure",
  "quick",
  async (owner) => {
    const { cleanup, harnessDir } = await cleanedUpWith(owner, async () => {
      throw Object.assign(new Error("server did not stop"), {
        code: "EBUSY",
      });
    });
    assert.equal(existsSync(harnessDir), true);
    assert.equal(cleanup.harness, "kept");
    assert.equal(cleanup.home, "kept");
    assert.equal(cleanup.problems, 1);
    assert.deepEqual(cleanup.failures, ["EBUSY"]);
  }
);

ownedTest(
  "a scene whose server cleanup failed records its leftovers as unknown, not none",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(owner, async () => {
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
  }
);

// 서버의 끝은 확인됐으므로 harness 폴더는 지운다.
ownedTest(
  "a scene whose home removal was not confirmed records it as unconfirmed, not kept, and counts it",
  "quick",
  async (owner) => {
    const { cleanup, harnessDir } = await cleanedUpWith(owner, async () => ({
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
  }
);

ownedTest(
  "a scene whose server cleanup kept its home for left provider records does not report it removed",
  "quick",
  async (owner) => {
    const { cleanup } = await cleanedUpWith(owner, async () => ({
      postgres: false,
      providerRecordsFound: 1,
      providerRecordsLeft: 1,
      home: "kept",
    }));
    assert.equal(cleanup.home, "kept");
    assert.equal(cleanup.providerRecordsLeft, 1);
  }
);

ownedTest(
  "removing an ended folder is removed when the removal ends and unconfirmed with its failure when it fails",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("babojubot-chaos-removal-"),
      "SCRIPT_TEST_FOLDER"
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
    assert.deepEqual(
      // 지우기는 자기 상한(`folderRemoveMs`) 안에서 끝을 낸다: 단계는 그 상한을 감싸 기다린다.
      await owner.step(
        "CHAOS_RUN_FOLDER_REMOVED",
        () => removeEndedFolder(folder),
        { cap: folderRemoveMs + outerMarginMs }
      ),
      { end: "removed" }
    );
    assert.equal(existsSync(folder), false);
  }
);

test("keeps the failure of every test command it could not signal, each with its number and cause", async () => {
  const refused = (pid) =>
    new ProcessCheckFailure(
      { code: "SIGNAL_FAILED", pid, signal: "SIGKILL" },
      {
        cause: Object.assign(new Error("operation not permitted"), {
          code: "EPERM",
        }),
      }
    );
  await assert.rejects(
    signalCommands([4101, 4202], (pid) => {
      throw refused(pid);
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(
        error.errors.map((failure) => [
          failure instanceof ProcessCheckFailure,
          failure.detail.pid,
          failure.cause.code,
        ]),
        [
          [true, 4101, "EPERM"],
          [true, 4202, "EPERM"],
        ]
      );
      return true;
    }
  );
});
