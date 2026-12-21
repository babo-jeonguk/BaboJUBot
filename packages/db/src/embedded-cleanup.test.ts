import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  callArming,
  type TieredArmingOwner,
} from "@babojubot/process/call-arming";
import {
  drivenTestFolders,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import { loggedCauses, loggedCodes } from "@babojubot/process/test-support";
import { describe, expect, it, vi } from "vitest";
import { ephemeralCluster } from "./embedded.ts";
import {
  acquireEmbeddedCluster,
  embeddedFailure,
  ephemeralClusterWaitMs,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 제품이 안에서 만드는 임시 cluster 폴더와 옵션을 얻는 단계. */
    EPHEMERAL_OPTIONS: Record<string, never>;
    /** 주인 기록 폴더와 기록 파일을 만들고 읽고 보는 단계. */
    OWNER_RECORD_IO: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

// 임시 cluster를 만들다 실패한 뒤 그 폴더를 지우는 정리까지 실패하게 한다. 지우기·주인 기록 폴더 만들기·주인 기록 읽기를 그 시험의 경로에서만 실패시킨다.
const inject = vi.hoisted(() => ({
  removeFails: undefined as
    { at: string; error: Error; failedAt: string[] } | undefined,
  ownerReadFails: undefined as
    { in: string; error: Error; failedAt: string[] } | undefined,
}));
/**
 * 제품이 안에서 만드는 임시 cluster 폴더는 경로를 미리 알 수 없어, 시험은 제품 호출을 `madeCalls.run(무장, …)`로 감싸고 대역은 불린 순간 그 호출의 무장을 잡는다.
 * 다른 시험의 호출이나 문맥 밖 호출은 무장이 없어 실패하지 않는다.
 */
const madeCalls = callArming<
  {
    made: string[];
    removeFails?: Error;
    ownerFolderFails?: Error;
    failedAt: string[];
  },
  TieredArmingOwner
>();
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof real.rm = async (target, options) => {
    const fault = inject.removeFails;
    if (fault?.at === String(target)) {
      fault.failedAt.push(String(target));
      throw fault.error;
    }
    const arming = madeCalls.current();
    if (arming?.removeFails && arming.made.includes(String(target))) {
      arming.failedAt.push(String(target));
      throw arming.removeFails;
    }
    return real.rm(target, options);
  };
  // 무장의 문맥에서 만드는 폴더는 무장을 맡은 소유자에 등록한 뒤 만든다(끝난 무장이면 만들지 않고 던진다). 소유자의 정리가 그
  // 만들기의 끝을 확인한 뒤, 그 폴더를 쓰는 호출이 끝난 것을 확인하고 그 폴더와 주인 기록 폴더를 지운다.
  const mkdtemp = (async (prefix: string) =>
    madeCalls.acquire(
      async (arming) => {
        const made = await real.mkdtemp(prefix);
        arming.made.push(made);
        return made;
      },
      { removeFolders: (made) => clusterFolders(made) },
      "a temporary cluster folder the armed call made"
    ) ?? real.mkdtemp(prefix)) as typeof real.mkdtemp;
  return {
    ...real,
    rm,
    mkdtemp,
    default: { ...real, rm, mkdtemp },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const mkdirSync = ((target, options) => {
    const arming = madeCalls.current();
    if (
      arming?.ownerFolderFails &&
      arming.made.some((made) => `${made}.owner` === String(target))
    ) {
      arming.failedAt.push(String(target));
      throw arming.ownerFolderFails;
    }
    return real.mkdirSync(target, options);
  }) as typeof real.mkdirSync;
  const readFileSync = ((...args: Parameters<typeof real.readFileSync>) => {
    const fault = inject.ownerReadFails;
    if (fault?.in === path.dirname(String(args[0]))) {
      fault.failedAt.push(String(args[0]));
      throw fault.error;
    }
    return real.readFileSync(...args);
  }) as typeof real.readFileSync;
  return {
    ...real,
    mkdirSync,
    readFileSync,
    default: { ...real, mkdirSync, readFileSync },
  };
});

/** console.error·warn으로 남긴 값들. 정리 실패가 원래 오류와 따로 기록됐는지 본다. */
function logged() {
  const doubles = ownedSpy(owner, () => {
    const error = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    return {
      mockRestore() {
        error.mockRestore();
        warn.mockRestore();
      },
      calls: () => [...error.mock.calls, ...warn.mock.calls],
    };
  });
  return doubles.calls;
}

const clusterFolders = (dataDir: string) => [dataDir, `${dataDir}.owner`];

/** 실패 주입은 소유자의 획득으로 건다(놓기가 끈다). 주입이 지우기를 막는 폴더는 이보다 먼저 얻어 끈 뒤에 지운다. */
function injectUntilCleanup<K extends keyof typeof inject>(
  key: K,
  fault: (typeof inject)[K]
) {
  return owner.acquire(
    () => {
      inject[key] = fault;
      return { key };
    },
    async () => {
      inject[key] = undefined;
    },
    "the injected failure"
  );
}

describe("a temporary cluster whose cleanup fails after a failed start", () => {
  // 정리 상한(300초)을 넘어 이 시험은 옛 소유자에 그대로 둔다: 임시 cluster 옵션 10 + 시작 끝 확인 120 + 정지 140 +
  // 시작 실패 판정 30 = 300에 주입 30과 console 복원 30이 더해 360초가 된다.
  it("keeps the creation error and records the removal failure", async () => {
    const legacy = drivenTestFolders();
    // 지우기를 실패시킨 폴더는 시험 정리가 지운다. 정리는 그 폴더를 쓰는 시작 호출의 끝을 확인하고 실패 주입을 끈 뒤에 지운다.
    const options = await legacy.within(
      legacy.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => clusterFolders(dataDir) },
        "a temporary cluster folder",
        { startMs: ephemeralClusterWaitMs }
      ),
      ephemeralClusterWaitMs,
      "a temporary cluster folder was not made"
    );
    // 비어 있지 않은 폴더에는 initdb가 cluster를 만들지 않는다.
    fs.writeFileSync(path.join(options.dataDir, "unrelated"), "");
    const removeError = Object.assign(
      new Error("injected: removing the folder failed"),
      { code: "EACCES" }
    );
    const doubles = ownedSpy(legacy, () => {
      const error = vi.spyOn(console, "error");
      const warn = vi.spyOn(console, "warn");
      return {
        mockRestore() {
          error.mockRestore();
          warn.mockRestore();
        },
        calls: () => [...error.mock.calls, ...warn.mock.calls],
      };
    });
    const logs = () => doubles.calls();
    const removeFails = {
      at: options.dataDir,
      error: removeError,
      failedAt: [] as string[],
    };
    legacy.acquire(
      () => {
        inject.removeFails = removeFails;
        return { key: "removeFails" };
      },
      async () => {
        inject.removeFails = undefined;
      },
      "the injected failure"
    );
    expect(
      await embeddedFailure(
        acquireEmbeddedCluster(legacy, options, {
          what: "a cluster start that should fail",
        })
      )
    ).toEqual({ code: "EMBEDDED_CREATE_FAILED" });
    // 지우기 실패는 그 시험의 cluster 폴더에서 났다.
    expect(removeFails.failedAt).toEqual([options.dataDir]);
    expect(loggedCodes(logs())).toEqual(["EACCES"]);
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
    const logs = logged();
    // 호출을 소유자에 등록한 뒤 무장의 문맥에서 시작한다. 정리는 무장을 끝내고, 이 호출과 그 안의 폴더 만들기가 끝난 것을 확인한 뒤
    // 만든 폴더를 지운다(같은 사슬).
    // 기대한 거절은 소유자의 `rejection`으로 받는다(받은 거절은 정리가 다시 알리지 않는다).
    expect(
      await owner.rejection(
        owner.acquire(
          () => madeCalls.run(arming, () => ephemeralCluster(), owner),
          { removeFolders: ({ dataDir }) => clusterFolders(dataDir) },
          "a temporary cluster creation that should fail"
        ),
        "EPHEMERAL_OPTIONS"
      )
    ).toBe(ownerError);
    // 그 호출이 만든 폴더 하나에서 두 실패가 났다: 주인 기록 폴더 만들기, 그다음 그 폴더 지우기.
    expect(arming.made).toHaveLength(1);
    const [made] = arming.made;
    expect(arming.failedAt).toEqual([`${made}.owner`, made]);
    // 지우기 실패는 소유 오류와 다른 원인 코드로 남는다.
    expect(loggedCodes(logs())).toEqual(["EBUSY"]);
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
    // dataDir에 cluster가 아닌 폴더(PG_VERSION만 있음)를 두어, 주인을 잘못 가져가더라도 Postgres가 준비 전에 끝나게 한다. 파일을
    // 두면 Postgres는 뜨지 않지만 그 폴더에 Postgres가 없는지를 `pg_ctl status`가 답하지 못해(exit 1) 거절된 시작의 끝을 확인할 수 없다.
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
      await owner.step("OWNER_RECORD_IO", async () =>
        fs.readdirSync(owners).sort()
      )
    ).toEqual(["1"]);
  });
});

// 남은 임시 cluster를 치우는 것은 덤이다. 그중 하나의 주인 기록을 읽지 못해도 새 임시 cluster는 뜨고, 그 항목은 손대지 않고 남긴다.
describe("a leftover temporary cluster whose owner record cannot be read", () => {
  it("is left with a warning while a new temporary cluster still starts", async () => {
    // 기록만 남은 남은 cluster. 주인은 살아 있는 이 시험 프로세스라 동시에 도는 다른 시험 프로세스는 치우지 않는다.
    const leftover = path.join(os.tmpdir(), `babojubot-pg-${randomUUID()}`);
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
        () => ephemeralCluster(),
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
        fs.existsSync(options.dataDir)
      )
    ).toBe(true);
    expect(
      await owner.step("OWNER_RECORD_IO", async () => fs.readdirSync(owners))
    ).toEqual(["1"]);
    // 남긴 줄이 그 남은 cluster와 원인 코드를 함께 담는다.
    expect(
      loggedCauses(logs()).map(({ line, code }) => ({
        code,
        namesLeftover: line.includes(leftover),
      }))
    ).toEqual([{ code: "EACCES", namesLeftover: true }]);
  });
});
