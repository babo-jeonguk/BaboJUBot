import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realClock } from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import {
  failureOf,
  needs,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import {
  entryState,
  stageTierMs,
  watchDiagnostics,
} from "@babojubot/process/test-support";
import { describe, expect, it, vi } from "vitest";
import { logName, ownerDir, prepareClusterEnd } from "./cluster-end.ts";
import {
  EmbeddedPostgresFailure,
  ephemeralCluster,
  startEmbeddedCluster,
  startLimitMs,
} from "./embedded.ts";
import { stagePrefix } from "./initdb.ts";
import { acquireEmbeddedCluster, ownCluster } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 제품이 안에서 만드는 임시 cluster 폴더와 옵션을 얻는 단계. */
    EPHEMERAL_OPTIONS: Record<string, never>;
    /** 주인 기록 폴더와 기록 파일을 만들고 읽고 보는 단계. */
    OWNER_RECORD_IO: Record<string, never>;
    /** 정지한 cluster의 폴더를 꾸미고 도는 cluster를 보는 단계. */
    LOCK_SCENE_IO: Record<string, never>;
    /** 시작이 잠금 파일을 읽지 못하기까지. */
    LOCK_READ_REFUSED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

// 임시 cluster를 만들다 실패한 뒤 그 폴더를 지우는 정리까지 실패하게 한다. 지우기·주인 기록 폴더 만들기·주인 기록 읽기를 그 시험의 경로에서만 실패시킨다.
const inject = vi.hoisted(() => ({
  removeFails: undefined as
    { at: string; error: Error; failedAt: string[] } | undefined,
  ownerReadFails: undefined as
    { in: string; error: Error; failedAt: string[] } | undefined,
  /** 있는 파일을 `times`번 읽지 못하게 한다. 없는 파일은 그대로 없다. */
  lockReadFails: undefined as
    | { at: string; error: Error; times: number; onFail?: () => void }
    | undefined,
}));
/**
 * 제품이 안에서 만드는 임시 cluster 폴더는 경로를 미리 알 수 없어, 시험은 제품 호출을 `madeCalls.run(무장, …)`로 감싸고 대역은 불린 순간 그 호출의 무장을 잡는다.
 * 다른 시험의 호출이나 문맥 밖 호출은 무장이 없어 실패하지 않는다.
 */
const madeCalls = callArming<{
  made: string[];
  removeFails?: Error;
  /** 폴더마다 이만큼만 지우지 못한다. 없으면 계속 지우지 못한다. */
  removeFailsFor?: number;
  ownerFolderFails?: Error;
  /** 새 cluster를 만들 옆 폴더를 만들지 못한다. */
  stageFails?: Error;
  failedAt: string[];
}>();
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof real.rm = async (target, options) => {
    const fault = inject.removeFails;
    if (fault?.at === String(target)) {
      fault.failedAt.push(String(target));
      throw fault.error;
    }
    const arming = madeCalls.current();
    if (
      arming?.removeFails &&
      arming.made.flatMap(clusterFolders).includes(String(target)) &&
      arming.failedAt.filter((at) => at === String(target)).length <
        (arming.removeFailsFor ?? Infinity)
    ) {
      arming.failedAt.push(String(target));
      throw arming.removeFails;
    }
    return real.rm(target, options);
  };
  // 무장의 문맥에서 만드는 폴더는 무장을 맡은 소유자에 등록한 뒤 만든다(끝난 무장이면 만들지 않고 던진다). 소유자의 정리가 그
  // 만들기의 끝을 확인한 뒤, 그 폴더를 쓰는 호출이 끝난 것을 확인하고 그 폴더와 주인 기록 폴더를 지운다.
  const mkdtemp = async (prefix: string): Promise<string> => {
    const armed = madeCalls.current();
    if (armed?.stageFails && path.basename(prefix) === stagePrefix) {
      armed.failedAt.push(prefix);
      throw armed.stageFails;
    }
    return (
      madeCalls.acquire(
        async (arming) => {
          const made = await real.mkdtemp(prefix);
          arming.made.push(made);
          return made;
        },
        { removeFolders: (made) => clusterFolders(made) },
        "a temporary cluster folder the armed call made"
      ) ?? real.mkdtemp(prefix)
    );
  };
  return {
    ...real,
    rm,
    mkdtemp,
    default: { ...real, rm, mkdtemp },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const { beforeCall } = await import("@babojubot/contracts/testing");
  const mkdirSync = beforeCall(real.mkdirSync, ([target]) => {
    const arming = madeCalls.current();
    if (
      arming?.ownerFolderFails &&
      arming.made.some((made) => `${made}.owner` === String(target))
    ) {
      arming.failedAt.push(String(target));
      throw arming.ownerFolderFails;
    }
    return undefined;
  });
  const readFileSync = (...args: Parameters<typeof real.readFileSync>) => {
    const fault = inject.ownerReadFails;
    if (fault?.in === path.dirname(String(args[0]))) {
      fault.failedAt.push(String(args[0]));
      throw fault.error;
    }
    const lock = inject.lockReadFails;
    if (lock?.at === String(args[0]) && lock.times > 0) {
      real.readFileSync(...args);
      lock.times--;
      lock.onFail?.();
      throw lock.error;
    }
    return real.readFileSync(...args);
  };
  return {
    ...real,
    mkdirSync,
    readFileSync,
    default: { ...real, mkdirSync, readFileSync },
  };
});

/** console.error·warn으로 남긴 값들. 정리 실패가 원래 오류와 따로 기록됐는지 본다. */
const logged = () => watchDiagnostics(owner, "error", "warn");

const clusterFolders = (dataDir: string) => [dataDir, `${dataDir}.owner`];

/** 아무도 쥐지 않은 통로를 둔다. 이 폴더에는 Postgres를 띄운 적이 없고, 통로가 없으면 끝을 확인하지 못한 폴더로 남는다. */
const nobodyHolds = (dataDir: string) => prepareClusterEnd(dataDir);
/** 주인 기록 폴더의 기록들(통로는 뺀다). */
const recordsIn = (owners: string) =>
  fs
    .readdirSync(owners)
    .filter((name) => name !== "alive")
    .sort();

/** 실패 주입은 소유자의 되돌리기로 건다(놓기가 끈다). 주입이 지우기를 막는 폴더는 이보다 먼저 얻어 끈 뒤에 지운다. */
function injectUntilCleanup<K extends keyof typeof inject>(
  key: K,
  fault: (typeof inject)[K]
) {
  const token = owner.restore(() => {
    inject[key] = undefined;
  }, "the injected failure");
  inject[key] = fault;
  return token;
}

/** 임시 cluster를 만들지 못하게 한다. 돌려준 `failure`는 그 시작의 거절이다. */
async function refusedCreation(
  arming: { removeFails?: Error; removeFailsFor?: number } = {}
) {
  await ownTemporaryFolder();
  // 지우기를 실패시킨 폴더는 시험 정리가 지운다. 정리는 그 폴더를 쓰는 시작 호출의 끝을 확인한 뒤에 지운다.
  const options = await owner.within(
    owner.acquire(
      () => ephemeralCluster(realClock),
      { removeFolders: ({ dataDir }) => clusterFolders(dataDir) },
      "a temporary cluster folder"
    ),
    "EPHEMERAL_OPTIONS"
  );
  const stageFails = Object.assign(
    new Error("injected: the folder of the new cluster could not be made"),
    { code: "ENOSPC" }
  );
  const armed = {
    ...arming,
    made: [options.dataDir],
    stageFails,
    failedAt: [] as string[],
  };
  const failure = await acquireEmbeddedCluster(owner, options, {
    start: () =>
      madeCalls.run(
        armed,
        () => startEmbeddedCluster(options, realClock),
        owner
      ),
    what: "a cluster start that should fail",
    refused: true,
  });
  expect(failure).toBe(stageFails);
  return { dataDir: options.dataDir, failedAt: armed.failedAt.slice(1) };
}

// 임시 cluster는 dataDir와 주인 기록을 함께 가진다. 켜기 전에 실패하면 둘 다 남지 않아야 한다.
it("removes a temporary cluster with its owner record when it cannot be created", async () => {
  const { dataDir } = await refusedCreation();
  expect(
    await owner.step("OWNER_RECORD_IO", async () =>
      clusterFolders(dataDir).map((folder) => entryState(folder))
    )
  ).toEqual(["absent", "absent"]);
});

// Windows는 검사 프로그램이 잠시 붙잡은 파일이 있는 폴더를 지우지 못한다.
it("removes a temporary cluster and its owner record once a brief lock on them is gone", async () => {
  const logs = logged();
  const { dataDir, failedAt } = await refusedCreation({
    removeFails: Object.assign(new Error("injected: the folder is locked"), {
      code: "EBUSY",
    }),
    removeFailsFor: 1,
  });
  expect(failedAt).toEqual(clusterFolders(dataDir));
  expect(
    await owner.step("OWNER_RECORD_IO", async () =>
      clusterFolders(dataDir).map((folder) => entryState(folder))
    )
  ).toEqual(["absent", "absent"]);
  expect(logs.seen()).toEqual([]);
});

describe("a temporary cluster whose cleanup fails after a failed start", () => {
  it("keeps the creation error and records the removal failure", async () => {
    const logs = logged();
    const { dataDir, failedAt } = await refusedCreation({
      removeFails: Object.assign(
        new Error("injected: removing the folder failed"),
        { code: "EACCES" }
      ),
    });
    // 지우기 실패는 그 시험의 cluster 폴더에서 났다.
    expect(failedAt).toEqual([dataDir]);
    expect(logs.seen()).toEqual([
      { event: "db.start-cleanup-failed", cause: "EACCES" },
    ]);
  });

  it("keeps the ownership error and records the removal failure", async () => {
    const ownerError = Object.assign(
      new Error("injected: the owner record folder could not be made"),
      { code: "EACCES" }
    );
    const removeError = Object.assign(
      new Error("injected: removing the folder failed"),
      { code: "EBUSY" }
    );
    const arming = {
      made: [] as string[],
      ownerFolderFails: ownerError,
      removeFails: removeError,
      failedAt: [] as string[],
    };
    await ownTemporaryFolder();
    const logs = logged();
    // 호출을 소유자에 등록한 뒤 무장의 문맥에서 시작한다. 정리는 무장을 끝내고, 이 호출과 그 안의 폴더 만들기가 끝난 것을 확인한 뒤
    // 만든 폴더를 지운다(같은 사슬).
    // 기대한 거절은 소유자의 `rejection`으로 받는다(받은 거절은 정리가 다시 알리지 않는다).
    expect(
      await owner.rejection(
        owner.acquire(
          () => madeCalls.run(arming, () => ephemeralCluster(realClock), owner),
          { removeFolders: ({ dataDir }) => clusterFolders(dataDir) },
          "a temporary cluster creation that should fail"
        ),
        "EPHEMERAL_OPTIONS"
      )
    ).toBe(ownerError);
    // 그 호출이 만든 폴더 하나에서 두 실패가 났다: 주인 기록 폴더 만들기, 그다음 그 폴더 지우기(처음 한 번과 다시 시도 세 번).
    expect(arming.made).toHaveLength(1);
    const [made] = arming.made;
    expect(arming.failedAt).toEqual([
      `${made}.owner`,
      ...Array.from({ length: 4 }, () => made),
    ]);
    // 지우기 실패는 소유 오류와 다른 원인 코드로 남는다.
    expect(logs.seen()).toEqual([
      { event: "db.temporary-folder-kept", cause: "EBUSY" },
    ]);
  });
});

// 주인 기록을 읽지 못한 것은 주인이 없는 것과 다르다. 주인 없음으로 보면 살아 있는 다른 주인의 cluster를 다음 세대로 가져간다.
describe("an owner record that cannot be read", () => {
  it("fails the start with the read error and does not take ownership", async () => {
    const root = owner.acquire(
      () => fs.mkdtempSync(path.join(os.tmpdir(), "babojubot-owner-")),
      "remove folder",
      "the test folder"
    );
    // dataDir에 cluster가 아닌 폴더(PG_VERSION만 있음)를 두어, 주인을 잘못 가져가더라도 Postgres가 준비 전에 끝나게 한다.
    const dataDir = path.join(root, "data");
    const owners = `${dataDir}.owner`;
    await owner.step("OWNER_RECORD_IO", async () => {
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "0\n");
      fs.mkdirSync(owners);
      fs.writeFileSync(
        path.join(owners, "1"),
        JSON.stringify({ pid: process.pid, persistent: true })
      );
      await nobodyHolds(dataDir);
    });
    const denied = Object.assign(
      new Error("injected: the owner record could not be read"),
      { code: "EACCES" }
    );
    const ownerReadFails = {
      in: owners,
      error: denied,
      failedAt: [] as string[],
    };
    const ownerReadFailsInjection = injectUntilCleanup(
      "ownerReadFails",
      ownerReadFails
    );
    logged();

    // 주입을 겪는 시작도 소유자에 등록한 뒤 부른다. 정리는 그 끝을 확인한 뒤에 주입을 끄고 폴더를 지운다.
    expect(
      await acquireEmbeddedCluster(
        owner,
        { dataDir, persistent: true },
        {
          what: "a cluster start that should fail",
          refused: true,
        }
      )
    ).toBe(denied);
    await owner.end(ownerReadFailsInjection);
    expect(ownerReadFails.failedAt).toEqual([path.join(owners, "1")]);
    expect(
      await owner.step("OWNER_RECORD_IO", async () => recordsIn(owners))
    ).toEqual(["1"]);
  });
});

/** 임시 폴더를 이 시험만 쓰는 곳으로 바꾼다. 동시에 도는 다른 시험 프로세스는 여기 둔 남은 cluster를 보지 않는다. */
async function ownTemporaryFolder() {
  owner.restore(() => {
    vi.unstubAllEnvs();
  }, "restoring the environment");
  const base = owner.acquire(
    () => fs.mkdtempSync(path.join(os.tmpdir(), "babojubot-left-")),
    "remove folder",
    "the test folder"
  );
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
  return base;
}

// 번호만 적은 예전 형식 기록은 주인이 끝났는지 알려 주지 않는다. 그 번호의 프로세스가 없어도 주인 자리를 가져가지 않는다.
describe("an owner record that names no owner connection", () => {
  /** 어느 OS도 내주지 않는 큰 번호라 살아 있는 프로세스를 가리키지 않는다. */
  const gonePid = 2 ** 31 - 2;

  async function recordWithoutConnection(dataDir: string, persistent: boolean) {
    const owners = `${dataDir}.owner`;
    await owner.step("OWNER_RECORD_IO", async () => {
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "0\n");
      fs.mkdirSync(owners);
      fs.writeFileSync(
        path.join(owners, "1"),
        JSON.stringify({ pid: gonePid, persistent })
      );
      await nobodyHolds(dataDir);
    });
    return owners;
  }

  it("refuses the start and keeps the record", async () => {
    const dataDir = path.join(await ownTemporaryFolder(), "data");
    const owners = await recordWithoutConnection(dataDir, true);
    const refusal = await acquireEmbeddedCluster(
      owner,
      { dataDir, persistent: true },
      { what: "a cluster start that should fail", refused: true }
    );
    expect(refusal).toBeInstanceOf(EmbeddedPostgresFailure);
    expect(refusal).toMatchObject({
      detail: { code: "EMBEDDED_OWNER_UNCHECKED" },
    });
    expect(
      await owner.step("OWNER_RECORD_IO", async () => recordsIn(owners))
    ).toEqual(["1"]);
  });

  it("leaves a leftover temporary cluster with a warning", async () => {
    const leftover = path.join(
      await ownTemporaryFolder(),
      "babojubot-pg-without-connection"
    );
    const owners = await recordWithoutConnection(leftover, false);
    const logs = logged();
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(realClock),
        { removeFolders: ({ dataDir }) => clusterFolders(dataDir) },
        "a new temporary cluster folder"
      ),
      "EPHEMERAL_OPTIONS"
    );
    expect(logs.seen()).toEqual([
      {
        event: "db.temporary-cluster-owner-unverified",
        fields: { dataDir: leftover },
        cause: "EMBEDDED_OWNER_UNCHECKED",
      },
    ]);
    expect(
      await owner.step("OWNER_RECORD_IO", async () => ({
        dataDir: entryState(leftover),
        records: recordsIn(owners),
      }))
    ).toEqual({ dataDir: "present", records: ["1"] });
  });
});

// 남은 임시 cluster를 치우는 것은 덤이다. 그중 하나의 주인 기록을 읽지 못해도 새 임시 cluster는 뜨고, 그 항목은 손대지 않고 남긴다.
describe("a leftover temporary cluster whose owner record cannot be read", () => {
  it("is left with a warning while a new temporary cluster still starts", async () => {
    const leftover = path.join(await ownTemporaryFolder(), "babojubot-pg-left");
    const owners = owner.acquire(
      () => `${leftover}.owner`,
      "remove folder",
      "the leftover cluster's owner records"
    );
    await owner.step("OWNER_RECORD_IO", async () => {
      fs.mkdirSync(owners);
      fs.writeFileSync(
        path.join(owners, "1"),
        JSON.stringify({ pid: process.pid, persistent: false })
      );
    });
    const ownerReadFails = {
      in: owners,
      error: Object.assign(
        new Error("injected: the leftover owner record could not be read"),
        { code: "EACCES" }
      ),
      failedAt: [] as string[],
    };
    const ownerReadFailsInjection = injectUntilCleanup(
      "ownerReadFails",
      ownerReadFails
    );
    const logs = logged();

    const options = await owner.within(
      owner.acquire(
        () => ephemeralCluster(realClock),
        { removeFolders: ({ dataDir }) => clusterFolders(dataDir) },
        "a new temporary cluster folder"
      ),
      "EPHEMERAL_OPTIONS"
    );
    await owner.end(ownerReadFailsInjection);

    // 읽기 실패는 그 남은 cluster의 주인 기록에서 났다.
    expect(ownerReadFails.failedAt).toEqual([path.join(owners, "1")]);
    expect(
      await owner.step("OWNER_RECORD_IO", async () =>
        entryState(options.dataDir)
      )
    ).toBe("present");
    expect(
      await owner.step("OWNER_RECORD_IO", async () => recordsIn(owners))
    ).toEqual(["1"]);
    // 남긴 줄이 그 남은 cluster와 원인 코드를 함께 담는다.
    expect(logs.seen()).toEqual([
      {
        event: "db.temporary-cluster-uninspected",
        fields: { dataDir: leftover },
        cause: "EACCES",
      },
    ]);
  });
});

// Windows는 지워지는 중이거나 남이 잡은 파일을 잠시 열어 주지 않는다. 그 읽기 실패는 "없음"도 시작의 실패도 아니다.
describe("a lock file that cannot be read for a moment", () => {
  const refusedRead = () =>
    Object.assign(new Error("injected: the lock file could not be read"), {
      code: "EPERM",
    });
  /** 그 폴더의 잠금 파일을 읽지 못하게 한다. */
  function refuseLockReads(
    dataDir: string,
    times: number,
    onFail?: () => void
  ) {
    const fault = {
      at: path.join(dataDir, "postmaster.pid"),
      error: refusedRead(),
      times,
      ...(onFail && { onFail }),
    };
    injectUntilCleanup("lockReadFails", fault);
    return fault;
  }
  const scene = <T>(work: () => T | Promise<T>) =>
    owner.step("LOCK_SCENE_IO", async () => work());
  const newDataDir = async () => path.join(await ownTemporaryFolder(), "data");
  /** 한 번 켰다 끄고, 스스로 죽은 Postgres가 남긴 것 같은 잠금 파일을 둔 폴더. */
  async function deadCluster() {
    const cluster = ownCluster(owner, await newDataDir());
    const { dataDir } = cluster;
    const first = await acquireEmbeddedCluster(owner, {
      dataDir,
      persistent: true,
    });
    await owner.end(first);
    await scene(() => cluster.leaveDeadLock({ port: first.port }));
    return cluster;
  }

  it("does not fail a start that is waiting for Postgres to be ready", async () => {
    const dataDir = await newDataDir();
    const fault = refuseLockReads(dataDir, 1);
    const { port } = await acquireEmbeddedCluster(owner, {
      dataDir,
      persistent: true,
    });
    expect(port).toBeGreaterThan(0);
    expect(fault.times).toBe(0);
  });

  it("does not fail a start that looks at what an earlier Postgres left", async () => {
    const { dataDir } = await deadCluster();
    const fault = refuseLockReads(dataDir, 1);
    const { port } = await acquireEmbeddedCluster(owner, {
      dataDir,
      persistent: true,
    });
    expect(port).toBeGreaterThan(0);
    expect(fault.times).toBe(0);
  });

  // 통로를 새로 두는 것은 잠금 파일이 없음을 본 때뿐이다. 도는 Postgres가 있으면 새 통로는 아무도 쥐지 않아 끝난 것으로 보인다.
  it(
    "is not taken as the lock file of a Postgres that shut down",
    needs("fifo"),
    async () => {
      const cluster = await deadCluster();
      const { dataDir } = cluster;
      await scene(() => fs.rmSync(path.join(ownerDir(dataDir), "alive")));
      const fault = refuseLockReads(dataDir, 1);
      const started = await acquireEmbeddedCluster(owner, {
        dataDir,
        persistent: true,
      });
      expect(fault.times).toBe(0);
      expect(await scene(cluster.look)).toEqual({
        state: "no-evidence",
      });
      await owner.end(started);
      // 시험의 정리도 통로로 끝을 본다. 끝난 것을 본 뒤라 새로 두어도 된다.
      await scene(() => prepareClusterEnd(dataDir));
    }
  );

  it.each([
    { when: "while Postgres starts", dead: false },
    { when: "before Postgres starts", dead: true },
  ])(
    "ends the start at its limit with the last failed read when it stays so $when",
    async ({ dead }) => {
      const dataDir = dead ? (await deadCluster()).dataDir : await newDataDir();
      // 시작의 상한만 이 시계로 잰다. 다시 보는 간격과 Postgres는 실제 시간으로 돈다.
      owner.restore(() => {
        vi.useRealTimers();
      }, "the clock of the start limit");
      vi.useFakeTimers({ toFake: ["performance"] });
      const refusedOnce = owner.signal();
      const fault = refuseLockReads(dataDir, Infinity, () => {
        refusedOnce.fire();
      });
      const refusal = owner.acquire(
        () =>
          acquireEmbeddedCluster(
            owner,
            { dataDir, persistent: true },
            { refused: true }
          ),
        "ends by itself",
        "the refused start"
      );
      await owner.wait(refusedOnce.arrived, "LOCK_READ_REFUSED", {
        cap: stageTierMs.boot,
        unless: refusal,
      });
      vi.advanceTimersByTime(startLimitMs);
      expect(await owner.within(refusal, "LOCK_READ_REFUSED")).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: { code: "EMBEDDED_START_TIMEOUT", limitMs: startLimitMs },
          cause: sameAs(fault.error),
        })
      );
      // 앞 Postgres가 남긴 글을 모르는 동안에는 켜지 않는다. 켰으면 로그가 생긴다.
      expect(entryState(path.join(dataDir, logName))).toBe(
        dead ? "absent" : "present"
      );
    }
  );

  it("fails the start at once when the read failure cannot pass", async () => {
    const dataDir = await newDataDir();
    const denied = Object.assign(new Error("injected: denied"), {
      code: "EACCES",
    });
    injectUntilCleanup("lockReadFails", {
      at: path.join(dataDir, "postmaster.pid"),
      error: denied,
      times: 1,
    });
    expect(
      await acquireEmbeddedCluster(
        owner,
        { dataDir, persistent: true },
        { refused: true }
      )
    ).toBe(denied);
  });
});
