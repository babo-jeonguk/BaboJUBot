import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  attemptEach,
  combinedFailure,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import { fileLinks, loggedDiagnostics } from "@babojubot/process/test-support";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import {
  failureOf,
  neverAborted,
  ownedSpy,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fileLogin,
  LoginPlaceRefusal,
  type FileLoginShape,
} from "./file-login.ts";
import { readRegularFile } from "./regular-file.ts";
import { attemptFolder } from "./attempt-folder.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** file-login 시험 폴더가 만들어지기까지. */
    FILE_LOGIN_FOLDER: Record<string, never>;
    /** file-login 시험의 파일 읽기·쓰기·목록·링크 확인. */
    FILE_LOGIN_FS: Record<string, never>;
    /** 맡긴 로그인 준비가 끝나기까지. */
    FILE_LOGIN_PREPARE: Record<string, never>;
    /** 맡긴 로그인 자리 표시 배치가 끝나기까지. */
    FILE_LOGIN_PLACE: Record<string, never>;
    /** 둘째 로그인 시도가 자리에 닿기까지 기다리는 단계. */
    FILE_LOGIN_ARRIVED: Record<string, never>;
    /** 첫 로그인 쓰기가 붙잡히기까지 기다리는 단계. */
    FILE_LOGIN_HELD: Record<string, never>;
  }
}

const attemptAt = (folder: string) =>
  attemptFolder(
    { home: folder, parent: folder, name: "attempt", container: false },
    { kind: "attempt folder", connection: "test" }
  );

// 결함·붙잡기는 그 시험이 고른 폴더(`in`, 실제 경로)에서만 건다.
// 제품은 그 폴더를 handle을 거친 경로(Linux `/proc/self/fd/<n>/…`)로 다루므로 대역은 쓰는 자리의 폴더를 실제 경로로 풀어 비교한다.
const race = vi.hoisted(() => ({
  holdFirstWrite: undefined as
    | undefined
    | { in: string; hold: (write: () => Promise<void>) => Promise<void> },
  /** 이 폴더의 열기를 모두 적고(`opened`), "없음"으로 실패한 열기마다 `missing`을 부른다. */
  onOpen: undefined as
    undefined | { in: string; missing: () => Promise<void>; opened: string[] },
  /** 이 폴더의 열기가 폴더가 아니라며 거절되면 `gone`을 부르고 그 자리를 `refused`에 남긴다. */
  onNotFolder: undefined as
    undefined | { in: string; gone: () => Promise<void>; refused: string[] },
  /** 이 폴더의 쓰기가 파일을 만든 뒤 이 오류로 실패한다(디스크가 찬 경우처럼). */
  failAfterCreate: undefined as undefined | { in: string; error: Error },
  /** 로그인 자리 이름(`token`)으로 옮긴 것이 자리 표시를 게시한 것이다. */
  published: undefined as undefined | { in: string; renamed: string[] },
  turnRequested: undefined as
    undefined | { at: string; requested: string[]; arrived: () => void },
}));
// 같은 자리의 확인과 게시는 키마다 차례로 한다(`./one-at-a-time.ts`). 차례를 청한 것을 시험이 본다. 기다리는 쪽은 아무 일도
// 하지 않으므로, 이 신호가 없으면 "기다리는 중"을 알 수 없다.
vi.mock("./one-at-a-time.ts", async (importOriginal) => {
  const real = await importOriginal<{
    oneAtATime: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  }>();
  return {
    oneAtATime: <T>(key: string, task: () => Promise<T>) => {
      const turn = race.turnRequested;
      if (turn?.at === key) {
        turn.requested.push(key);
        turn.arrived();
      }
      return real.oneAtATime(key, task);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  /** 그 폴더가 없으면 시험이 고른(있는) 폴더가 아니다. */
  const folderOf = (file: unknown) =>
    orIfMissing(
      () => realpathSync(path.dirname(String(file))),
      hasErrorCode("ENOENT"),
      undefined
    );
  // 대역은 칸을 불린 순간(첫 await 전) 모두 잡고 그 뒤에는 잡은 것만 쓴다(tests/hoisted-state-at-call).
  const writeFile: typeof real.writeFile = async (file, ...rest) => {
    const { failAfterCreate: failure, holdFirstWrite: hold } = race;
    const folder = folderOf(file);
    const failing = failure?.in === folder ? failure : undefined;
    const held = !failing && hold?.in === folder ? hold : undefined;
    if (held) race.holdFirstWrite = undefined;
    if (failing) {
      await real.writeFile(file, "", rest[1]);
      throw failing.error;
    }
    if (held) return held.hold(() => real.writeFile(file, ...rest));
    return real.writeFile(file, ...rest);
  };
  const open: typeof real.open = async (...args) => {
    const { onOpen, onNotFolder } = race;
    const folder = folderOf(args[0]);
    const watched = onOpen?.in === folder ? onOpen : undefined;
    const vanishing = onNotFolder?.in === folder ? onNotFolder : undefined;
    watched?.opened.push(String(args[0]));
    try {
      return await real.open(...args);
    } catch (error) {
      if (vanishing && hasErrorCode("ENOTDIR", "ELOOP")(error)) {
        vanishing.refused.push(path.basename(String(args[0])));
        await vanishing.gone();
      }
      // 불린 순간 잡은 동작만 부른다. 그 동작(시험이 둔 것)은 여러 번 불려도 같은 결과다(표시와 풀기).
      if (watched && hasErrorCode("ENOENT")(error)) {
        const failures = await attemptEach([watched.missing]);
        if (failures.length)
          throw combinedFailure(
            [error, ...failures],
            "the open failed and the hook injected at that moment failed too"
          );
      }
      throw error;
    }
  };
  const rename: typeof real.rename = async (from, to) => {
    const { published } = race;
    const recording =
      published?.in === folderOf(to) && path.basename(String(to)) === "token"
        ? published
        : undefined;
    await real.rename(from, to);
    recording?.renamed.push(String(to));
  };
  return {
    ...real,
    writeFile,
    open,
    rename,
    default: { ...real, writeFile, open, rename },
  };
});
const folders = testFolders({ tier: "quick" });
beforeEach(() => {
  folders.restore(() => {
    race.holdFirstWrite = undefined;
    race.onOpen = undefined;
    race.onNotFolder = undefined;
    race.failAfterCreate = undefined;
    race.published = undefined;
    race.turnRequested = undefined;
  }, "the file login double reset");
});
const organizationId = "0b7f3c1e-0000-4000-8000-000000000002";

/** 로그인 자리가 조직 폴더 안 폴더 두 칸 아래에 있는 연결(Antigravity와 같은 모양). */
const nested: FileLoginShape = Object.freeze({
  label: "Nested",
  loginFile: path.join(".gemini", "antigravity-cli", "token"),
  contents: (token) => JSON.stringify({ token }),
  isStandIn: async (file) => {
    const text = await readRegularFile(file);
    return text !== undefined && text === JSON.stringify({ token: "" });
  },
});

// 조직 제품 폴더는 그 조직의 모든 컨테이너에 쓰기로 들어간다. 다른 실행 시도의 컨테이너가 로그인 자리로 가는 폴더를
// 연결의 로그인 전용 폴더를 가리키는 링크로 바꿔도, 서버가 자리 표시를 두면서 그 링크를 따라가 원본 로그인을 지우거나
// 덮어쓰면 안 된다. 검사(prepare)와 자리 표시(attemptLogin) 사이에 링크를 넣어 그 순서를 만든다.
describe("placing the login stand-in in a folder an isolated agent can write", () => {
  // 폴더 링크는 모든 시스템에서 본다. Windows의 폴더 링크(junction)는 권한 없이 만들 수 있고, 다른 시스템은 `"junction"`을
  // 무시하고 폴더를 가리키는 링크를 만든다(Node `fs.symlink`). junction의 대상은 절대 경로여야 한다.
  it("does not follow a folder link to the connection's own login", async () => {
    const root = await folders.within(
      folders.make("babojubot-file-login-"),
      "FILE_LOGIN_FOLDER"
    );
    const login = fileLogin(root, "nested", nested);
    const original = path.join(root, "providers", "nested", "login", "token");
    const organization = path.join(
      root,
      "providers",
      "nested",
      "organizations",
      organizationId
    );
    await folders.step("FILE_LOGIN_FS", async () => {
      await mkdir(path.dirname(original), { recursive: true });
      await writeFile(original, "REAL LOGIN");
    });

    const prepared = await folders.step("FILE_LOGIN_PREPARE", () =>
      login.prepare(organizationId, true)
    );
    if (prepared.refusal !== undefined || !prepared.attemptLogin)
      throw new Error(`no isolated login: ${prepared.refusal}`);
    await folders.step("FILE_LOGIN_FS", async () => {
      await mkdir(path.join(organization, ".gemini"), { recursive: true });
      // .gemini/antigravity-cli → providers/nested/login
      await symlink(
        path.dirname(original),
        path.join(organization, ".gemini", "antigravity-cli"),
        "junction"
      );
    });
    const attempt = await folders.within(
      folders.make("babojubot-attempt-"),
      "FILE_LOGIN_FOLDER"
    );

    const failed = await folders.rejection(
      folders.acquire(
        () => prepared.attemptLogin!(attemptAt(attempt), "grant"),
        "ends by itself",
        "placing the login stand-in"
      ),
      "FILE_LOGIN_PLACE"
    );
    expect(failed).toEqual(
      failureOf(LoginPlaceRefusal, {
        code: "LOGIN_PLACE_NOT_FOLDER",
        stage: "stand-in",
      })
    );
    expect(
      await folders.step("FILE_LOGIN_FS", () => readFile(original, "utf8"))
    ).toBe("REAL LOGIN");
  });

  it("places the stand-in in the organization's own folders", async () => {
    const root = await folders.within(
      folders.make("babojubot-file-login-"),
      "FILE_LOGIN_FOLDER"
    );
    const login = fileLogin(root, "nested", nested);
    const prepared = await folders.step("FILE_LOGIN_PREPARE", () =>
      login.prepare(organizationId, true)
    );
    if (prepared.refusal !== undefined || !prepared.attemptLogin)
      throw new Error(`no isolated login: ${prepared.refusal}`);
    const attempt = await folders.within(
      folders.make("babojubot-attempt-"),
      "FILE_LOGIN_FOLDER"
    );

    const placed = await folders.step("FILE_LOGIN_PLACE", () =>
      prepared.attemptLogin!(attemptAt(attempt), "grant")
    );
    const contents = await folders.step("FILE_LOGIN_FS", async () => [
      await readFile(placed.source, "utf8"),
      await readFile(placed.target, "utf8"),
    ]);
    expect(contents).toEqual([
      JSON.stringify({ token: "grant" }),
      JSON.stringify({ token: "" }),
    ]);
  });

  // 격리 실행의 컨테이너가 심어 둔 링크는 격리를 끈 뒤에도 남는다. 이 컴퓨터의 실행이 조직 자리에 링크를 만들며 그 링크를 따라가면
  // 연결의 원본 로그인을 set-aside로 옮기거나 지운다.
  it("does not follow a folder link an isolated run left when a host run links the login", async () => {
    const root = await folders.within(
      folders.make("babojubot-file-login-"),
      "FILE_LOGIN_FOLDER"
    );
    const login = fileLogin(root, "nested", nested);
    const original = path.join(root, "providers", "nested", "login", "token");
    const organization = path.join(
      root,
      "providers",
      "nested",
      "organizations",
      organizationId
    );
    await folders.step("FILE_LOGIN_FS", async () => {
      await mkdir(path.dirname(original), { recursive: true });
      await writeFile(original, "REAL LOGIN");
      await mkdir(path.join(organization, ".gemini"), { recursive: true });
      await symlink(
        path.dirname(original),
        path.join(organization, ".gemini", "antigravity-cli"),
        "junction"
      );
    });

    const failed = await folders.rejection(
      folders.acquire(
        () => login.prepare(organizationId, false),
        "ends by itself",
        "preparing the login"
      ),
      "FILE_LOGIN_PREPARE"
    );
    expect(failed).toEqual(
      failureOf(LoginPlaceRefusal, {
        code: "LOGIN_PLACE_NOT_FOLDER",
        stage: "run",
      })
    );
    expect(
      await folders.step("FILE_LOGIN_FS", () => readFile(original, "utf8"))
    ).toBe("REAL LOGIN");
  });

  // 폴더가 아니라고 연 뒤 확인하기 전에 그 자리가 사라졌다. 무엇이었는지 모르므로 폴더가 아니라고 하지 않는다.
  it.each([
    { stage: "stand-in", isolated: true },
    { stage: "run", isolated: false },
  ] as const)(
    "says that the login place changed when it vanishes while it is checked ($stage)",
    needs("procfs"),
    async ({ stage, isolated }) => {
      const root = await folders.within(
        folders.make("babojubot-file-login-"),
        "FILE_LOGIN_FOLDER"
      );
      const login = fileLogin(root, "nested", nested);
      const organization = path.join(
        root,
        "providers",
        "nested",
        "organizations",
        organizationId
      );
      const place = path.join(organization, ".gemini", "antigravity-cli");
      const original = path.join(root, "providers", "nested", "login", "token");
      const prepared = isolated
        ? await folders.step("FILE_LOGIN_PREPARE", () =>
            login.prepare(organizationId, true)
          )
        : undefined;
      if (prepared?.refusal !== undefined)
        throw new Error(`no isolated login: ${prepared.refusal}`);
      const attempt = await folders.within(
        folders.make("babojubot-attempt-"),
        "FILE_LOGIN_FOLDER"
      );
      await folders.step("FILE_LOGIN_FS", async () => {
        await mkdir(path.dirname(original), { recursive: true });
        await writeFile(original, "REAL LOGIN");
        await mkdir(path.dirname(place), { recursive: true });
        await writeFile(place, "not a folder");
      });
      const vanishing = {
        in: realpathSync(path.dirname(place)),
        gone: () => rm(place),
        refused: [] as string[],
      };
      race.onNotFolder = vanishing;

      const failed = await folders.rejection(
        folders.acquire(
          async () =>
            prepared
              ? prepared.attemptLogin!(attemptAt(attempt), "grant")
              : login.prepare(organizationId, false),
          "ends by itself",
          "placing the login"
        ),
        "FILE_LOGIN_PLACE"
      );
      expect(failed).toEqual(
        failureOf(LoginPlaceRefusal, { code: "LOGIN_PLACE_CHANGED", stage })
      );
      expect(vanishing.refused).toEqual(["antigravity-cli"]);
    }
  );

  // 자리 표시는 완성된 파일로 한 번에 나타나야 하고, 먼저 게시한 것은 바뀌면 안 된다(그 위에 넣은 컨테이너의 마운트가 떨어진다).
  // 그래서 자리를 확인하고 게시하는 일은 자리마다 하나씩 한다.
  // 먼저 온 시도가 임시 파일을 쓰는 도중, 다른 시도가 차례를 청하거나(차례로 함) 자리를 확인해 없음을 보면(함께 함) 그 쓰기를 푼다.
  it("lets two attempts of one organization place the stand-in one after the other, never replacing the one placed first", async () => {
    const root = await folders.within(
      folders.make("babojubot-file-login-"),
      "FILE_LOGIN_FOLDER"
    );
    const login = fileLogin(root, "nested", nested);
    const prepared = await folders.step("FILE_LOGIN_PREPARE", () =>
      login.prepare(organizationId, true)
    );
    if (prepared.refusal !== undefined || !prepared.attemptLogin)
      throw new Error(`no isolated login: ${prepared.refusal}`);
    const attemptLogin = prepared.attemptLogin;
    const place = path.join(
      root,
      "providers",
      "nested",
      "organizations",
      organizationId,
      nested.loginFile
    );
    // 붙잡기·감시·게시 기록은 이 시험의 자리 표시 폴더에서만 한다(준비가 연결 폴더에 `token`으로 옮기는 것은 세지 않는다).
    // 그 폴더는 제품이 나중에 만들므로 있는 `root`의 실제 경로 아래로 적는다.
    const placeFolder = path.join(
      realpathSync(root),
      path.relative(root, path.dirname(place))
    );
    const published = { in: placeFolder, renamed: [] as string[] };
    race.published = published;
    const first = await folders.within(
      folders.make("babojubot-attempt-"),
      "FILE_LOGIN_FOLDER"
    );
    const second = await folders.within(
      folders.make("babojubot-attempt-"),
      "FILE_LOGIN_FOLDER"
    );
    let checkedWhilePlacing = false;
    const opened: string[] = [];
    const firstWriting = folders.signal();
    const releaseFirst = folders.gate();
    race.holdFirstWrite = {
      in: placeFolder,
      hold: async (write) => {
        firstWriting.fire();
        await releaseFirst.wait(neverAborted);
        await write();
      },
    };

    const firstAttempt = folders.acquire(
      () => attemptLogin(attemptAt(first), "grant-one"),
      "ends by itself",
      "the first login attempt"
    );
    const placedWork = awaitedLater(
      folders.within(firstAttempt, "FILE_LOGIN_PLACE")
    );
    await folders.wait(firstWriting.arrived, "FILE_LOGIN_HELD", {
      unless: firstAttempt,
    });
    // 둘째 시도가 그 자리의 차례를 청하거나(`oneAtATime`) 자리 표시가 없다고 보면 신호가 난다.
    const secondArrived = folders.signal();
    race.turnRequested = {
      at: place,
      requested: [] as string[],
      arrived: secondArrived.fire,
    };
    const turn = race.turnRequested;
    race.onOpen = {
      in: placeFolder,
      missing: async () => {
        checkedWhilePlacing = true;
        secondArrived.fire();
      },
      opened,
    };
    const secondRun = folders.acquire(
      () => attemptLogin(attemptAt(second), "grant-two"),
      "ends by itself",
      "the second login attempt"
    );
    const otherWork = awaitedLater(
      folders.within(secondRun, "FILE_LOGIN_PLACE")
    );
    await folders.wait(secondArrived.arrived, "FILE_LOGIN_ARRIVED", {
      unless: secondRun,
    });
    const turnsWhileHeld = [...turn.requested];
    releaseFirst.open();
    const placed = await placedWork;
    const other = await otherWork;
    expect(checkedWhilePlacing).toBe(false);
    // 첫 쓰기를 붙잡은 동안 둘째 시도가 그 자리의 차례를 청해 기다렸다(붙잡기가 실제로 그 사이를 만들었다).
    expect(turnsWhileHeld).toEqual([place]);
    // 감시가 이 시험의 자리 표시 폴더를 실제로 보았다(고르기가 어긋나 감시가 꺼진 채 통과하지 않게).
    expect(opened.length).toBeGreaterThan(0);
    expect(published.renamed).toHaveLength(1);
    expect([placed.target, other.target]).toEqual([place, place]);
    const contents = await folders.step("FILE_LOGIN_FS", async () => [
      await readFile(placed.source, "utf8"),
      await readFile(other.source, "utf8"),
      await readFile(place, "utf8"),
      await readdir(path.dirname(place)),
    ]);
    expect(contents).toEqual([
      JSON.stringify({ token: "grant-one" }),
      JSON.stringify({ token: "grant-two" }),
      JSON.stringify({ token: "" }),
      ["token"],
    ]);
  });

  // 격리를 끈 실행은 조직 자리의 자리 표시를 지우고 연결의 로그인 링크를 두며, 그 자리의 보통 파일은 연결 폴더의 set-aside로 옮긴다.
  // 링크를 만들 권한이 없는 Windows에서는 이유와 함께 건너뛴다. CI는 필수로 정한다(`fileLinks`).
  it(
    "does not remove a file put in place of the stand-in after it was checked, when a host run links the login",
    needs(fileLinks()),
    async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const root = await folders.within(
        folders.make("babojubot-file-login-"),
        "FILE_LOGIN_FOLDER"
      );
      let hostRun = false;
      let swapped = false;
      const login = fileLogin(root, "nested", {
        ...nested,
        isStandIn: async (file) => {
          const real = await nested.isStandIn(file);
          if (hostRun && real && !swapped) {
            swapped = true;
            const saving = path.join(path.dirname(file), ".agent-save");
            await writeFile(saving, "agent file");
            await rename(saving, file);
          }
          return real;
        },
      });
      const original = path.join(root, "providers", "nested", "login", "token");
      await folders.step("FILE_LOGIN_FS", async () => {
        await mkdir(path.dirname(original), { recursive: true });
        await writeFile(original, "REAL LOGIN");
      });
      const isolated = await folders.step("FILE_LOGIN_PREPARE", () =>
        login.prepare(organizationId, true)
      );
      if (isolated.refusal !== undefined || !isolated.attemptLogin)
        throw new Error(`no isolated login: ${isolated.refusal}`);
      const attempt = await folders.within(
        folders.make("babojubot-attempt-"),
        "FILE_LOGIN_FOLDER"
      );
      await folders.step("FILE_LOGIN_PLACE", () =>
        isolated.attemptLogin!(attemptAt(attempt), "grant")
      );

      hostRun = true;
      warned.mockClear().mockImplementation(() => {});
      await folders.step("FILE_LOGIN_PREPARE", () =>
        login.prepare(organizationId, false)
      );
      expect(swapped).toBe(true);
      // 확인해 보니 자리 표시가 아니어서 되돌린 것은 지운 것이 아니다. 그 까닭을 남긴다.
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        {
          event: "login.stand-in-replacement-restored",
          fields: { provider: "Nested" },
        },
        {
          event: "login.organization-login-set-aside",
          fields: { provider: "Nested" },
        },
      ]);
      const setAside = path.join(root, "providers", "nested", "set-aside");
      const [kept, originalContent] = await folders.step(
        "FILE_LOGIN_FS",
        async () => [
          await Promise.all(
            (await readdir(setAside)).map((name) =>
              readFile(path.join(setAside, name), "utf8")
            )
          ),
          await readFile(original, "utf8"),
        ]
      );
      expect(kept).toEqual(["agent file"]);
      expect(originalContent).toBe("REAL LOGIN");
    }
  );

  // 옮긴 자리 표시를 다시 확인하는 사이 원래 이름에 다른 파일이 저장돼 되돌리지 못하면 옮긴 이름에 남긴다.
  it(
    "records where it kept an unconfirmed file relative to the organization folder, so it can be found after the folder is let go",
    needs(fileLinks()),
    async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const root = await folders.within(
        folders.make("babojubot-file-login-"),
        "FILE_LOGIN_FOLDER"
      );
      let hostRun = false;
      const login = fileLogin(root, "nested", {
        ...nested,
        isStandIn: async (file) => {
          // 옮긴 이름의 확인: 그 사이 원래 이름에 다른 파일이 저장되고, 옮긴 것은 자리 표시가 아니라고 답한다.
          if (hostRun && file.endsWith(".removing")) {
            await writeFile(
              path.join(path.dirname(file), "token"),
              "agent file"
            );
            return false;
          }
          return nested.isStandIn(file);
        },
      });
      const original = path.join(root, "providers", "nested", "login", "token");
      await folders.step("FILE_LOGIN_FS", async () => {
        await mkdir(path.dirname(original), { recursive: true });
        await writeFile(original, "REAL LOGIN");
      });
      const isolated = await folders.step("FILE_LOGIN_PREPARE", () =>
        login.prepare(organizationId, true)
      );
      if (isolated.refusal !== undefined || !isolated.attemptLogin)
        throw new Error(`no isolated login: ${isolated.refusal}`);
      const attempt = await folders.within(
        folders.make("babojubot-attempt-"),
        "FILE_LOGIN_FOLDER"
      );
      await folders.step("FILE_LOGIN_PLACE", () =>
        isolated.attemptLogin!(attemptAt(attempt), "grant")
      );

      hostRun = true;
      warned.mockClear().mockImplementation(() => {});
      await folders.step("FILE_LOGIN_PREPARE", () =>
        login.prepare(organizationId, false)
      );
      const keptLines = loggedDiagnostics(warned.mock.calls);
      expect(keptLines).toEqual([
        {
          event: "login.stand-in-replacement-kept",
          fields: {
            provider: "Nested",
            keptAs: expect.any(String),
          },
        },
        {
          event: "login.organization-login-set-aside",
          fields: { provider: "Nested" },
        },
      ]);
      const kept = String(keptLines[0]?.fields?.keptAs);
      expect(path.dirname(kept)).toBe(path.join(".gemini", "antigravity-cli"));
      expect(path.basename(kept)).toMatch(
        /^\.token\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.removing$/
      );
      const organizationFolder = path.join(
        root,
        "providers",
        "nested",
        "organizations",
        organizationId
      );
      expect(
        await folders.step("FILE_LOGIN_FS", () =>
          readFile(path.join(organizationFolder, kept), "utf8")
        )
      ).toBe(JSON.stringify({ token: "" }));
    }
  );

  it("leaves no temporary file in the organization folder when writing the stand-in fails", async () => {
    const root = await folders.within(
      folders.make("babojubot-file-login-"),
      "FILE_LOGIN_FOLDER"
    );
    const login = fileLogin(root, "nested", nested);
    const prepared = await folders.step("FILE_LOGIN_PREPARE", () =>
      login.prepare(organizationId, true)
    );
    if (prepared.refusal !== undefined || !prepared.attemptLogin)
      throw new Error(`no isolated login: ${prepared.refusal}`);
    const attempt = await folders.within(
      folders.make("babojubot-attempt-"),
      "FILE_LOGIN_FOLDER"
    );
    const place = path.join(
      root,
      "providers",
      "nested",
      "organizations",
      organizationId,
      ".gemini",
      "antigravity-cli"
    );
    const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    // 그 폴더는 제품이 나중에 만들므로 있는 `root`의 실제 경로 아래로 적는다(대역은 쓰는 자리의 폴더를 실제 경로로 푼다).
    race.failAfterCreate = {
      in: path.join(realpathSync(root), path.relative(root, place)),
      error: full,
    };
    const failed = await folders.rejection(
      folders.acquire(
        () => prepared.attemptLogin!(attemptAt(attempt), "grant"),
        "ends by itself",
        "placing the login stand-in"
      ),
      "FILE_LOGIN_PLACE"
    );
    expect(failed).toBe(full);
    expect(await folders.step("FILE_LOGIN_FS", () => readdir(place))).toEqual(
      []
    );
  });
});
