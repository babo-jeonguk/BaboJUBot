import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { only } from "@babojubot/contracts/testing";
import {
  BoundChildFailure,
  boundChild,
  CommandOutputOpen,
  type BoundedRun,
  realClock,
} from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import {
  entryState,
  manualClock,
  watchDiagnostics,
} from "@babojubot/process/test-support";
import { describe, expect, it, vi } from "vitest";
import { EmbeddedPostgresFailure } from "./embedded-failure.ts";
import { initdbLimitMs, initialiseDataDir, stagePrefix } from "./initdb.ts";
import { refuseUnconfirmedStartEnd } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 만들기 호출 하나(실제 initdb면 몇 초). */
    INITDB_CALL: Record<string, never>;
    /** 시험 폴더를 만들고 읽는 단계. */
    INITDB_FS: Record<string, never>;
  }
}

/**
 * `result`가 있으면 initdb 대신 그 결과를 내고, 없으면 실제 initdb를 돌린다. `ran`은 돌리려 한 명령,
 * `afterRun`은 실행이 끝난 직후(옮기기 전)에 시험이 하는 일이다.
 */
type TreeArming = {
  ran: string[];
  result?: () => Promise<BoundedRun>;
  afterRun?: () => void;
  /** 옆 폴더를 `times`번 지우지 못한다. */
  stageLocked?: { error: Error; times: number };
};
const treeCalls = callArming<TreeArming>();

vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return {
    ...real,
    readCommand: async (...args: Parameters<typeof real.readCommand>) => {
      const arming = treeCalls.current();
      if (!arming) return real.readCommand(...args);
      arming.ran.push(path.basename(args[0]));
      const result = await (arming.result?.() ?? real.readCommand(...args));
      arming.afterRun?.();
      return result;
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof real.rm = async (target, options) => {
    const locked = treeCalls.current()?.stageLocked;
    if (
      locked &&
      locked.times > 0 &&
      path.basename(String(target)).startsWith(stagePrefix)
    ) {
      locked.times--;
      throw locked.error;
    }
    return real.rm(target, options);
  };
  return { ...real, rm, default: { ...real, rm } };
});

const owner = testFolders({ tier: "process" });

async function place() {
  const parent = await owner.within(
    owner.make("babojubot-initdb-"),
    "INITDB_FS"
  );
  return { parent, dataDir: path.join(parent, "data") };
}

const initdbCall = (arming: TreeArming, dataDir: string) =>
  owner.acquire(
    () =>
      treeCalls.run(arming, () => initialiseDataDir(dataDir, realClock), owner),
    "ends by itself",
    "the initdb call",
    {
      failedStart: async (failure) =>
        refuseUnconfirmedStartEnd(failure, dataDir),
    }
  );

const create = (arming: TreeArming, dataDir: string) =>
  owner.within(initdbCall(arming, dataDir), "INITDB_CALL");
/** 실제 initdb의 거절을 받는다: 그 끝은 시작처럼 판정한다. */
const realRefusal = (arming: TreeArming, dataDir: string) =>
  owner.rejection(initdbCall(arming, dataDir), "INITDB_CALL");
/** 거절을 그 단계 안에서 값으로 받는다(단계가 받지 못한 거절은 정리가 실패로 알린다). */
const refusal = (arming: TreeArming, dataDir: string) =>
  owner.step("INITDB_CALL", () =>
    treeCalls
      .run(arming, () => initialiseDataDir(dataDir, realClock), owner)
      .then(
        () => undefined,
        (error: unknown) => error
      )
  );

const listing = (folder: string) =>
  owner.step("INITDB_FS", async () => fs.readdirSync(folder).sort());
/** 남은 옆 폴더가 꼭 하나여야 그 자리를 돌려준다. */
const onlyStage = (parent: string) =>
  owner.step("INITDB_FS", async () => {
    const stages = fs
      .readdirSync(parent)
      .filter((name) => name.startsWith(stagePrefix));
    return path.join(parent, only(stages, "the creation folder"));
  });
const exists = (file: string) =>
  owner.step("INITDB_FS", async () => entryState(file));

const exited = (code: number): BoundedRun => ({
  code,
  signal: null,
  killed: false,
  stdout: "",
  stderr: "",
  excess: { stdout: false, stderr: false },
});
const killedAtLimit: BoundedRun = {
  code: null,
  signal: "SIGKILL",
  killed: true,
  stdout: "",
  stderr: "",
  excess: { stdout: false, stderr: false },
};

describe("creating a cluster beside its folder", () => {
  it.each([
    { case: "no folder", prepare: () => undefined },
    {
      case: "an empty folder",
      prepare: (dataDir: string) => fs.mkdirSync(dataDir),
    },
  ])(
    "creates the cluster beside $case and moves it there only after initdb ended",
    async ({ prepare }) => {
      const { parent, dataDir } = await place();
      await owner.step("INITDB_FS", async () => prepare(dataDir));
      const atEnd: { placed?: string; staged?: string[] } = {};
      const arming: TreeArming = {
        ran: [],
        afterRun: () => {
          atEnd.placed = entryState(path.join(dataDir, "PG_VERSION"));
          atEnd.staged = fs
            .readdirSync(parent)
            .filter((name) => name.startsWith(stagePrefix));
        },
      };
      await create(arming, dataDir);
      // initdb가 끝난 때 자리에는 아직 cluster가 없고 옆 폴더 하나에서 만들어졌다.
      expect(atEnd).toEqual({ placed: "absent", staged: [expect.any(String)] });
      expect(arming.ran).toHaveLength(1);
      expect(await exists(path.join(dataDir, "PG_VERSION"))).toBe("present");
      expect(await listing(parent)).toEqual(["data"]);
    }
  );

  it("refuses a folder that already has content without running initdb", async () => {
    const { parent, dataDir } = await place();
    await owner.step("INITDB_FS", async () => {
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(dataDir, "unrelated"), "");
    });
    const arming: TreeArming = { ran: [] };
    expect(await realRefusal(arming, dataDir)).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_INIT_TARGET_CONFLICT",
          phase: "prepare",
          target: "nonempty",
          stage: "not-created",
        },
      })
    );
    expect(arming.ran).toEqual([]);
    expect(await listing(dataDir)).toEqual(["unrelated"]);
    expect(await listing(parent)).toEqual(["data"]);
  });

  it("keeps the new cluster beside the folder and leaves the folder alone when content appears there before the move", async () => {
    const { parent, dataDir } = await place();
    const arming: TreeArming = {
      ran: [],
      afterRun: () => {
        fs.mkdirSync(dataDir);
        fs.writeFileSync(path.join(dataDir, "unrelated"), "");
      },
    };
    const refused = await realRefusal(arming, dataDir);
    const stage = await onlyStage(parent);
    expect(refused).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_INIT_TARGET_CONFLICT",
          phase: "publish",
          target: "nonempty",
          stage: "kept",
          stagePath: stage,
        },
      })
    );
    expect(await exists(path.join(stage, "data", "PG_VERSION"))).toBe(
      "present"
    );
    expect(await listing(dataDir)).toEqual(["unrelated"]);
  });

  it.each([
    { case: "initdb was ended", result: async () => killedAtLimit },
    {
      case: "initdb did not end after it was ended",
      result: () =>
        Promise.reject(
          new BoundChildFailure({
            code: "NOT_ENDED_AFTER_KILL",
            pid: undefined,
            graceMs: 0,
          })
        ),
    },
  ])(
    "keeps its folder and leaves the place alone at the limit when $case",
    async ({ result }) => {
      // 시한에 initdb만 끊으므로 그것이 띄운 postgres가 남아 옆 폴더에 쓰고 있을 수 있다.
      const { parent, dataDir } = await place();
      const refused = await refusal({ ran: [], result }, dataDir);
      const stage = await onlyStage(parent);
      expect(refused).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: {
            code: "EMBEDDED_INIT_TIMEOUT",
            limitMs: initdbLimitMs,
            treeEnd: "unconfirmed",
            stage: "kept",
            stagePath: stage,
          },
        })
      );
      expect(await exists(stage)).toBe("present");
      expect(await exists(dataDir)).toBe("absent");
    }
  );

  it("keeps the stage if signalling at the deadline fails and initdb exits by signal", async () => {
    const { parent, dataDir } = await place();
    const denied = Object.assign(new Error("signal refused"), {
      code: "EPERM",
    });
    const result = async () => {
      const clock = manualClock();
      const events = new EventEmitter();
      const child = Object.assign(events, {
        pid: 4242,
        kill: () => {
          events.emit("error", denied);
          return false;
        },
      });
      const exit = boundChild(child, { clock, limitMs: 10 });
      clock.advance(10);
      events.emit("exit", null, "SIGTERM");
      return { ...exited(0), ...(await exit) };
    };
    const refused = await refusal({ ran: [], result }, dataDir);
    expect(refused).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_INIT_TIMEOUT",
          limitMs: initdbLimitMs,
          treeEnd: "unconfirmed",
          stage: "kept",
          stagePath: expect.any(String),
        },
        cause: sameAs(denied),
      })
    );
    expect(await exists(await onlyStage(parent))).toBe("present");
    expect(await exists(dataDir)).toBe("absent");
  });

  // 시한이 아닌 신호로 끝났거나 끝난 모양을 모르는 initdb는 띄운 postgres를 기다리고 끝났다는 근거가 없다.
  it.each<{ case: string; signal: NodeJS.Signals | null }>([
    { case: "a signal it did not get from the limit", signal: "SIGTERM" },
    { case: "neither an exit code nor a signal", signal: null },
  ])(
    "keeps its folder and leaves the place alone when initdb ended by $case",
    async ({ signal }) => {
      const { parent, dataDir } = await place();
      const ended: BoundedRun = {
        code: null,
        signal,
        killed: false,
        stdout: "",
        stderr: "",
        excess: { stdout: false, stderr: false },
      };
      const refused = await refusal(
        { ran: [], result: async () => ended },
        dataDir
      );
      const stage = await onlyStage(parent);
      expect(refused).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: {
            code: "EMBEDDED_INIT_END_UNCONFIRMED",
            exitCode: null,
            signal,
            outputOpen: false,
            treeEnd: "unconfirmed",
            stage: "kept",
            stagePath: stage,
          },
        })
      );
      expect(await exists(stage)).toBe("present");
      expect(await exists(dataDir)).toBe("absent");
    }
  );

  // 출력을 쥔 것이 남았으면 initdb가 0으로 끝났어도 그 cluster를 쓰는 것이 없다고 볼 수 없다.
  it("keeps its folder and leaves the place alone when initdb ended but its output stayed open", async () => {
    const { parent, dataDir } = await place();
    const refused = await refusal(
      {
        ran: [],
        result: async () => {
          throw new CommandOutputOpen(exited(0));
        },
      },
      dataDir
    );
    const stage = await onlyStage(parent);
    expect(refused).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_INIT_END_UNCONFIRMED",
          exitCode: 0,
          signal: null,
          outputOpen: true,
          treeEnd: "unconfirmed",
          stage: "kept",
          stagePath: stage,
        },
      })
    );
    expect(await exists(stage)).toBe("present");
    expect(await exists(dataDir)).toBe("absent");
  });

  it("does not publish an errored run even if initdb exited with code zero", async () => {
    const { parent, dataDir } = await place();
    const childError = new Error("child error");
    const result = async () => ({ ...exited(0), childError });
    expect(await refusal({ ran: [], result }, dataDir)).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_CREATE_FAILED",
          treeEnd: "confirmed",
          stage: "removed",
        },
        cause: sameAs(childError),
      })
    );
    expect(await listing(parent)).toEqual([]);
  });

  it("removes its folder when initdb fails", async () => {
    const { parent, dataDir } = await place();
    const arming: TreeArming = { ran: [], result: async () => exited(1) };
    expect(await refusal(arming, dataDir)).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_CREATE_FAILED",
          treeEnd: "confirmed",
          stage: "removed",
        },
      })
    );
    expect(await listing(parent)).toEqual([]);
  });

  // Windows는 검사 프로그램이 잠시 붙잡은 파일이 있는 폴더를 지우지 못한다.
  describe("when its folder is locked", () => {
    const locked = (times: number) => ({
      error: Object.assign(new Error("injected: the folder is locked"), {
        code: "EBUSY",
      }),
      times,
    });
    /** 실제 initdb 대신 빈 cluster 폴더를 만들고 성공으로 끝난다. */
    const created = (
      parent: string,
      stageLocked: ReturnType<typeof locked>
    ): TreeArming => ({
      ran: [],
      result: async () => exited(0),
      afterRun: () => {
        for (const name of fs.readdirSync(parent))
          if (name.startsWith(stagePrefix))
            fs.mkdirSync(path.join(parent, name, "data"));
      },
      stageLocked,
    });

    it("removes it after a failed initdb once the lock is gone", async () => {
      const { parent, dataDir } = await place();
      const stageLocked = locked(1);
      const arming: TreeArming = {
        ran: [],
        result: async () => exited(1),
        stageLocked,
      };
      expect(await refusal(arming, dataDir)).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: {
            code: "EMBEDDED_CREATE_FAILED",
            treeEnd: "confirmed",
            stage: "removed",
          },
        })
      );
      expect(stageLocked.times).toBe(0);
      expect(await listing(parent)).toEqual([]);
    });

    it("names it with the cause after a failed initdb when the lock stays", async () => {
      const { parent, dataDir } = await place();
      const stageLocked = locked(Infinity);
      const refused = await refusal(
        { ran: [], result: async () => exited(1), stageLocked },
        dataDir
      );
      expect(refused).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: {
            code: "EMBEDDED_CREATE_FAILED",
            treeEnd: "confirmed",
            stage: "removal-failed",
            stagePath: await onlyStage(parent),
          },
          cause: sameAs(stageLocked.error),
        })
      );
    });

    it("removes it after the move once the lock is gone", async () => {
      const { parent, dataDir } = await place();
      const logs = watchDiagnostics(owner, "error", "warn");
      const stageLocked = locked(1);
      await create(created(parent, stageLocked), dataDir);
      expect(stageLocked.times).toBe(0);
      expect(await listing(parent)).toEqual(["data"]);
      expect(logs.seen()).toEqual([]);
    });

    it("leaves it with a diagnostic after the move when the lock stays", async () => {
      const { parent, dataDir } = await place();
      const logs = watchDiagnostics(owner, "error", "warn");
      await create(created(parent, locked(Infinity)), dataDir);
      expect(await exists(dataDir)).toBe("present");
      expect(logs.seen()).toEqual([
        {
          event: "db.stage-folder-kept",
          fields: { stage: await onlyStage(parent) },
          cause: "EBUSY",
        },
      ]);
    });
  });

  it("refuses a second creation of the same folder while one runs", async () => {
    const { dataDir } = await place();
    const gate = Promise.withResolvers<BoundedRun>();
    const first: TreeArming = { ran: [], result: () => gate.promise };
    const second: TreeArming = { ran: [] };
    const [firstOutcome, secondOutcome] = await Promise.all([
      refusal(first, dataDir),
      realRefusal(second, dataDir).finally(() => gate.resolve(exited(1))),
    ]);
    expect(secondOutcome).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: { code: "EMBEDDED_IN_USE", ownerPid: process.pid },
      })
    );
    expect(second.ran).toEqual([]);
    expect(firstOutcome).toEqual(
      failureOf(EmbeddedPostgresFailure, {
        detail: {
          code: "EMBEDDED_CREATE_FAILED",
          treeEnd: "confirmed",
          stage: "removed",
        },
      })
    );
  });

  it("relies on a folder move that does not replace a folder with content", async () => {
    const { parent } = await place();
    const from = path.join(parent, "from");
    const to = path.join(parent, "to");
    const moved = await owner.step("INITDB_FS", async () => {
      fs.mkdirSync(from);
      fs.writeFileSync(path.join(from, "new"), "");
      fs.mkdirSync(to);
      fs.writeFileSync(path.join(to, "kept"), "");
      try {
        fs.renameSync(from, to);
        return { refused: false };
      } catch (error) {
        return {
          refused: true,
          code: error instanceof Error && "code" in error ? error.code : error,
        };
      }
    });
    // Windows는 대상이 있으면 내용과 상관없이 거절한다(그 code는 CI에서 본다).
    expect(moved).toEqual(
      process.platform === "win32"
        ? { refused: true, code: expect.any(String) }
        : { refused: true, code: expect.stringMatching(/^(ENOTEMPTY|EEXIST)$/) }
    );
    expect(await listing(to)).toEqual(["kept"]);
  });
});
