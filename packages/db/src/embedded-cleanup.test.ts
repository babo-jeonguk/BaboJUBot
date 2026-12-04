import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { callArming } from "@babojubot/process/call-arming";
import { testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ephemeralCluster } from "./embedded.ts";
import {
  acquireEmbeddedCluster,
  embeddedTestTimeoutMs,
  ephemeralClusterWaitMs,
} from "./testing.ts";

// 임시 cluster를 만들다 실패한 뒤 그 폴더를 지우는 정리까지 실패하게 한다. 지우기·주인 기록 폴더 만들기·주인 기록 읽기를 그 시험의
// 경로에서만 실패시킨다(#286).
const inject = vi.hoisted(() => ({
  /** 정확히 이 경로(`at`, 그 시험의 임시 cluster 폴더)를 지우면 이 오류로 실패하고 그 경로를 `failedAt`에 남긴다. */
  removeFails: undefined as
    { at: string; error: Error; failedAt: string[] } | undefined,
  /** 이 폴더(`in`, 그 시험의 `<dataDir>.owner`) 안의 주인 기록 파일을 읽으면 이 오류로 실패하고 그 파일을 `failedAt`에 남긴다. */
  ownerReadFails: undefined as
    { in: string; error: Error; failedAt: string[] } | undefined,
}));
/**
 * 제품이 안에서 만드는 임시 cluster 폴더는 시험이 그 경로를 미리 알 수 없다. 시험은 제품 호출을
 * `madeCalls.run(무장, () => 제품 호출, owner)`로 감싸고(끝은 그 시험의 정리가 첫 동기 단계에서 정함), 대역은 불린 순간 그 호출의
 * 무장을 잡는다. 그 호출이 만든 폴더를 `made`에 남기고, 그 폴더의 지우기·주인 기록 폴더 만들기만 실패시키고 실패시킨 경로를
 * `failedAt`에 남긴다. 다른 시험의 호출이나 문맥 밖 호출은 무장이 없어 실패하지 않는다(#286).
 */
const madeCalls = callArming<{
  made: string[];
  removeFails?: Error;
  ownerFolderFails?: Error;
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
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => [...error.mock.calls, ...warn.mock.calls].flat();
}

/** 진단은 오류 문구·객체 대신 원인 코드로 남는다(#286, failureCode). 남긴 줄에 그 코드가 있고, 오류 객체는 남기지 않는다. */
function expectLoggedCode(values: unknown[], code: string) {
  expect(values.filter((value) => value instanceof Error)).toEqual([]);
  expect(values).toContainEqual(expect.stringContaining(`(${code})`));
}

/** 임시 cluster 폴더(`dataDir`)와 그 주인 기록 폴더. 소유자가 모두 확인한 뒤에만 지운다(`removeFolders`). */
const clusterFolders = (dataDir: string) => [dataDir, `${dataDir}.owner`];

/**
 * 시험이 얻는 것(임시 cluster 폴더, 그것을 쓰는 제품 호출, 호출 무장)의 소유자. 정리 사슬 하나가 무장을 끝내고, 진행 중인 획득(제품
 * 호출 포함)의 끝을 확인한 뒤, 얻은 것을 늦게 맡긴 것부터 놓는다.
 */
const owner = testFolders();
/**
 * 실패 주입을 거는 시험은 걸기를 소유자의 획득으로 한다(등록한 뒤 걸고, 놓기가 끈다). 그 주입을 겪는 호출이 끝난 것을 확인한 뒤에 끈다.
 * 시험 중간에 끄려면 돌려받은 값으로 소유자의 `end`를 부른다(정리는 그 결과를 받는다). 주입이 지우기를 막는 폴더는 이보다 먼저 얻어,
 * 끈 뒤에 지운다(놓기는 늦게 맡긴 것부터).
 */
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

// 기록을 보는 대역(console)은 시험마다 맨 먼저 맡겨 맨 나중에 되돌린다(그 시험의 호출이 끝난 뒤, 다른 hook의 순서에 기대지 않는다).
beforeEach(() => {
  owner.own(async () => {
    vi.restoreAllMocks();
  }, "restoring the console doubles");
});

describe("a temporary cluster whose cleanup fails after a failed start", () => {
  it(
    "keeps the creation error and records the removal failure",
    async () => {
      // 지우기를 실패시킨 폴더는 시험 정리가 지운다. 정리는 그 폴더를 쓰는 시작 호출의 끝을 확인하고 실패 주입을 끈 뒤에 지운다.
      const options = await owner.within(
        owner.acquire(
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
      const logs = logged();
      const removeFails = {
        at: options.dataDir,
        error: removeError,
        failedAt: [] as string[],
      };
      injectUntilCleanup("removeFails", removeFails);
      await expect(
        acquireEmbeddedCluster(owner, options, {
          what: "a cluster start that should fail",
        })
      ).rejects.toThrow("could not create embedded Postgres");
      // 지우기 실패는 그 시험의 cluster 폴더에서 났다.
      expect([...new Set(removeFails.failedAt)]).toEqual([options.dataDir]);
      expectLoggedCode(logs(), "EACCES");
    },
    embeddedTestTimeoutMs
  );

  it(
    "keeps the ownership error and records the removal failure",
    async () => {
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
            "a temporary cluster creation that should fail",
            { startMs: ephemeralClusterWaitMs }
          ),
          ephemeralClusterWaitMs,
          "a temporary cluster creation that should fail did not fail"
        )
      ).toBe(ownerError);
      // 그 호출이 만든 폴더 하나에서 두 실패가 났다: 주인 기록 폴더 만들기, 그다음 그 폴더 지우기.
      expect(arming.made).toHaveLength(1);
      const [made] = arming.made;
      expect([...new Set(arming.failedAt)]).toEqual([`${made}.owner`, made]);
      // 지우기 실패는 소유 오류와 다른 원인 코드로 남는다.
      expectLoggedCode(logs(), "EBUSY");
    },
    embeddedTestTimeoutMs
  );
});

// 주인 기록을 읽지 못한 것은 주인이 없는 것과 다르다. 주인 없음으로 보면 살아 있는 다른 주인의 cluster를 다음 세대로 가져간다.
describe("an owner record that cannot be read", () => {
  it(
    "fails the start with the read error and does not take ownership",
    async () => {
      const root = owner.acquire(
        () => fs.mkdtempSync(path.join(os.tmpdir(), "babojubot-owner-")),
        "remove folder",
        "the test folder"
      );
      // dataDir에 cluster가 아닌 폴더(PG_VERSION만 있음)를 두어, 주인을 잘못 가져가더라도 Postgres가 준비 전에 끝나게 한다. 파일을
      // 두면 Postgres는 뜨지 않지만 그 폴더에 Postgres가 없는지를 `pg_ctl status`가 답하지 못해(exit 1) 거절된 시작의 끝을 확인할 수 없다.
      const dataDir = path.join(root, "data");
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "0\n");
      const owners = `${dataDir}.owner`;
      fs.mkdirSync(owners);
      fs.writeFileSync(
        path.join(owners, "1"),
        JSON.stringify({ pid: process.pid, persistent: true })
      );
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
      await expect(
        acquireEmbeddedCluster(
          owner,
          { dataDir, persistent: true },
          {
            what: "a cluster start that should fail",
          }
        )
      ).rejects.toBe(denied);
      await owner.end(ownerReadFailsInjection);
      expect(ownerReadFails.failedAt).toEqual([path.join(owners, "1")]);
      expect(fs.readdirSync(owners).sort()).toEqual(["1"]);
    },
    embeddedTestTimeoutMs
  );
});

// 남은 임시 cluster를 치우는 것은 덤이다. 그중 하나의 주인 기록을 읽지 못해도 새 임시 cluster는 뜨고, 그 항목은 손대지 않고 남긴다.
describe("a leftover temporary cluster whose owner record cannot be read", () => {
  it(
    "is left with a warning while a new temporary cluster still starts",
    async () => {
      // 기록만 남은 남은 cluster. 주인은 살아 있는 이 시험 프로세스라 동시에 도는 다른 시험 프로세스는 치우지 않는다.
      const leftover = path.join(os.tmpdir(), `babojubot-pg-${randomUUID()}`);
      const owners = owner.acquire(
        () => {
          fs.mkdirSync(`${leftover}.owner`);
          return `${leftover}.owner`;
        },
        "remove folder",
        "the leftover cluster's owner records"
      );
      fs.writeFileSync(
        path.join(owners, "1"),
        JSON.stringify({ pid: process.pid, persistent: false })
      );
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
          "a new temporary cluster folder",
          { startMs: ephemeralClusterWaitMs }
        ),
        ephemeralClusterWaitMs,
        "a new temporary cluster folder was not made"
      );
      await owner.end(ownerReadFailsInjection);

      // 읽기 실패는 그 남은 cluster의 주인 기록에서 났다.
      expect([...new Set(ownerReadFails.failedAt)]).toEqual([
        path.join(owners, "1"),
      ]);
      expect(fs.existsSync(options.dataDir)).toBe(true);
      expect(fs.readdirSync(owners)).toEqual(["1"]);
      // 남긴 줄이 그 남은 cluster와 원인 코드를 함께 담는다.
      expect(
        logs().filter(
          (value) =>
            typeof value === "string" &&
            value.includes(leftover) &&
            value.includes("(EACCES)")
        )
      ).toHaveLength(1);
      expectLoggedCode(logs(), "EACCES");
    },
    embeddedTestTimeoutMs
  );
});
