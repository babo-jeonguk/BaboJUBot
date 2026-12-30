import { realClock } from "@babojubot/process";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import {
  fileLinks,
  unreadableByMode,
  watchDiagnostics,
} from "@babojubot/process/test-support";
import { failureOf, testFolders, needs } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { residueRefusalFor } from "./credential-relay.ts";
import {
  fileLogin,
  LoginPlaceRefusal,
  type FileLoginShape,
} from "./file-login.ts";
import { connectionFolders } from "./folders.ts";
import { attemptFolder } from "./attempt-folder.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** file-login 시험 폴더가 만들어지기까지. */
    FILE_LOGIN_FOLDER: Record<string, never>;
    /** file-login 시험의 파일 읽기·쓰기·목록·링크 확인. */
    FILE_LOGIN_FS: Record<string, never>;
    /** 맡긴 로그인 준비가 끝나기까지. */
    FILE_LOGIN_PREPARE: Record<string, never>;
    /** 함께 맡긴 로그인 준비가 모두 자리 파일을 만들려는 데까지. */
    FILE_LOGIN_MAKING: Record<string, never>;
    /** 실행 시도의 로그인 파일 쓰기가 끝나기까지. */
    FILE_LOGIN_ATTEMPT: Record<string, never>;
  }
}

const attemptAt = (folder: string) =>
  attemptFolder(
    {
      home: folder,
      parent: folder,
      name: "babojubot-attempt",
      container: false,
      clock: realClock,
    },
    { kind: "attempt folder", connection: "test" }
  );

// 끼움은 그 시험이 고른 폴더(`in`, 실제 경로)에서만 건다.
// 제품은 그 폴더를 handle을 거친 경로(Linux `/proc/self/fd/<n>/…`)로 다루므로 대역은 여는 자리의 폴더를 실제 경로로 풀어 비교한다.
type Vanishing = {
  in: string;
  codes: readonly string[];
  gone: () => Promise<void>;
  refused: string[];
};
/** 이 폴더에서 새 파일을 만드는 열기. 부르면 `arrive`가 풀 때까지 서 있고, 만들었으면 `made`에 남긴다. */
type Making = {
  in: string;
  arrive: () => Promise<void>;
  made: string[];
};
const race = vi.hoisted(() => ({
  onMaking: undefined as undefined | Making,
  /** 이 폴더의 열기가 이 오류로 거절되면 `gone`을 부르고 그 자리를 `refused`에 남긴다. */
  onRefusedOpen: undefined as undefined | Vanishing,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  /** 그 폴더가 없으면 시험이 고른(있는) 폴더가 아니다. */
  const folderOf = (file: unknown) =>
    orIfMissing(
      () => realpathSync(path.dirname(String(file))),
      hasErrorCode("ENOENT"),
      undefined
    );
  const open: typeof real.open = async (...args) => {
    const { onRefusedOpen, onMaking } = race;
    const folder = folderOf(args[0]);
    const vanishing = onRefusedOpen?.in === folder ? onRefusedOpen : undefined;
    const making =
      args[1] === "wx" && onMaking?.in === folder ? onMaking : undefined;
    try {
      await making?.arrive();
      const opened = await real.open(...args);
      making?.made.push(path.basename(String(args[0])));
      return opened;
    } catch (error) {
      if (vanishing && hasErrorCode(...vanishing.codes)(error)) {
        vanishing.refused.push(path.basename(String(args[0])));
        await vanishing.gone();
      }
      throw error;
    }
  };
  return { ...real, open, default: { ...real, open } };
});
const folders = testFolders({ tier: "quick" });
beforeEach(() => {
  folders.restore(() => {
    race.onRefusedOpen = undefined;
    race.onMaking = undefined;
  }, "the file login double reset");
});
const organizationId = "0b7f3c1e-0000-4000-8000-000000000002";

/** 로그인 자리가 조직 폴더 안 폴더 두 칸 아래에 있는 연결(Antigravity와 같은 모양). */
const nested: FileLoginShape = Object.freeze({
  label: "Nested",
  loginFile: path.join(".gemini", "antigravity-cli", "token"),
  contents: (token) => JSON.stringify({ token }),
});

const fs = <T>(work: () => Promise<T>) => folders.step("FILE_LOGIN_FS", work);

async function setup() {
  const root = await folders.within(
    folders.make("babojubot-file-login-"),
    "FILE_LOGIN_FOLDER"
  );
  const homes = connectionFolders(root, "nested");
  const original = path.join(homes.connection, "login", "token");
  await fs(async () => {
    await mkdir(path.dirname(original), { recursive: true });
    await writeFile(original, "REAL LOGIN");
  });
  const login = fileLogin(root, "nested", nested);
  const container = homes.home(organizationId, "container").path;
  const host = homes.host(organizationId).path;
  return {
    login,
    original,
    container,
    host,
    /** 격리 실행의 홈에서 로그인 파일을 붙이는 자리. */
    place: path.join(container, nested.loginFile),
    prepareContainer: () =>
      folders.step("FILE_LOGIN_PREPARE", () =>
        login.prepare(organizationId, "container")
      ),
  };
}

const sameFile = async (at: string) => {
  const info = await lstat(at, { bigint: true });
  return { file: info.isFile(), ino: info.ino, links: info.nlink };
};

describe("the place an isolated run's login is mounted over", () => {
  it("is an empty private file, and the run's own login is written only in the attempt's folder", async () => {
    const env = await setup();
    const prepared = await env.prepareContainer();
    if (prepared.refusal !== undefined || !prepared.attemptLogin)
      throw new TestEvidenceFailure({
        code: "SETUP_FAILED",
        what: `the isolated login (${prepared.refusal})`,
      });
    expect(prepared.home.path).toBe(env.container);
    const attempt = await folders.within(
      folders.make("babojubot-attempt-"),
      "FILE_LOGIN_FOLDER"
    );
    const written = await folders.step("FILE_LOGIN_ATTEMPT", () =>
      prepared.attemptLogin(attemptAt(attempt), "grant")
    );
    expect(written.target).toBe(env.place);
    expect(path.relative(attempt, written.source)).not.toMatch(/^\.\./);
    expect(
      await fs(async () => ({
        source: await readFile(written.source, "utf8"),
        place: await readFile(env.place, "utf8"),
        names: await readdir(path.dirname(env.place)),
        original: await readFile(env.original, "utf8"),
      }))
    ).toEqual({
      source: JSON.stringify({ token: "grant" }),
      place: "",
      names: ["token"],
      original: "REAL LOGIN",
    });
  });

  it("is not readable by other users", needs(unreadableByMode()), async () => {
    const env = await setup();
    await env.prepareContainer();
    expect((await fs(() => stat(env.place))).mode & 0o777).toBe(0o600);
  });

  // 도는 컨테이너의 mount는 그 파일에 붙어 있다. 파일이 바뀌면 mount가 떨어진다.
  it("stays the same file for every later run of the organization", async () => {
    const env = await setup();
    await env.prepareContainer();
    const first = await fs(() => sameFile(env.place));
    await env.prepareContainer();
    expect(first).toMatchObject({ file: true, links: 1n });
    expect(await fs(() => sameFile(env.place))).toEqual(first);
  });

  it("is made once when several runs of one organization reach making it together", async () => {
    const env = await setup();
    await fs(() => mkdir(path.dirname(env.place), { recursive: true }));
    const together = 4;
    const all = folders.signal();
    const held = folders.gate();
    let arrived = 0;
    const making: Making = {
      in: realpathSync(path.dirname(env.place)),
      arrive: () => {
        arrived += 1;
        if (arrived === together) all.fire();
        return held.wait(new AbortController().signal);
      },
      made: [],
    };
    race.onMaking = making;
    const preparing = folders.acquire(
      () =>
        Promise.all(
          Array.from({ length: together }, () =>
            env.login.prepare(organizationId, "container")
          )
        ),
      "ends by itself",
      "preparing the logins"
    );
    await folders.wait(all.arrived, "FILE_LOGIN_MAKING", { unless: preparing });
    expect(making.made).toEqual([]);
    held.open();
    const prepared = await folders.within(preparing, "FILE_LOGIN_PREPARE");
    expect(making.made).toEqual(["token"]);
    expect(prepared.map((one) => one.refusal)).toEqual(
      Array(4).fill(undefined)
    );
    expect(
      await fs(async () => ({
        place: await readFile(env.place, "utf8"),
        names: await readdir(path.dirname(env.place)),
      }))
    ).toEqual({ place: "", names: ["token"] });
  });

  it.each([
    {
      name: "a login",
      put: (at: string) => writeFile(at, "SOME LOGIN"),
      refused: { state: "left" } as const,
      kept: (at: string): Promise<unknown> => readFile(at, "utf8"),
      expected: "SOME LOGIN",
    },
    {
      name: "a folder",
      put: async (at: string) => {
        await mkdir(at);
      },
      refused: { state: "unverified", reason: "not_regular" } as const,
      kept: async (at: string) => (await lstat(at)).isDirectory(),
      expected: true,
    },
    {
      name: "a file with another name elsewhere",
      put: async (at: string) => {
        await writeFile(`${at}.other`, "");
        await link(`${at}.other`, at);
      },
      refused: { state: "unverified", reason: "not_regular" } as const,
      kept: async (at: string) => (await sameFile(at)).links,
      expected: 2n,
    },
  ])(
    "refuses the run and leaves $name found there as it is",
    async ({ put, refused, kept, expected }) => {
      const env = await setup();
      await fs(async () => {
        await mkdir(path.dirname(env.place), { recursive: true });
        await put(env.place);
      });
      expect(await env.prepareContainer()).toEqual({
        refusal: residueRefusalFor(refused),
      });
      expect(await fs(() => kept(env.place))).toBe(expected);
    }
  );

  it(
    "refuses the run and does not follow a link to the connection's own login found there",
    needs(fileLinks()),
    async () => {
      const env = await setup();
      await fs(async () => {
        await mkdir(path.dirname(env.place), { recursive: true });
        await symlink(env.original, env.place);
      });
      expect(await env.prepareContainer()).toEqual({
        refusal: residueRefusalFor({
          state: "unverified",
          reason: "not_regular",
        }),
      });
      expect(await fs(() => readFile(env.original, "utf8"))).toBe("REAL LOGIN");
    }
  );

  // 폴더 링크는 모든 시스템에서 본다. Windows의 폴더 링크(junction)는 권한 없이 만들 수 있고, 다른 시스템은 `"junction"`을
  // 무시하고 폴더를 가리키는 링크를 만든다(Node `fs.symlink`). junction의 대상은 절대 경로여야 한다.
  it("does not follow a folder link on the way to it", async () => {
    const env = await setup();
    await fs(async () => {
      await mkdir(path.join(env.container, ".gemini"), { recursive: true });
      await symlink(
        path.dirname(env.original),
        path.dirname(env.place),
        "junction"
      );
    });
    expect(await env.prepareContainer()).toEqual({
      refusal: residueRefusalFor({
        state: "unverified",
        reason: "path_unverifiable",
      }),
    });
    expect(
      await fs(async () => ({
        original: await readFile(env.original, "utf8"),
        names: await readdir(path.dirname(env.original)),
      }))
    ).toEqual({ original: "REAL LOGIN", names: ["token"] });
  });

  it("refuses the run when the file there vanishes between finding it and looking at it", async () => {
    const env = await setup();
    await env.prepareContainer();
    const vanishing: Vanishing = {
      in: realpathSync(path.dirname(env.place)),
      codes: ["EEXIST"],
      gone: () => rm(env.place),
      refused: [],
    };
    race.onRefusedOpen = vanishing;
    expect(await env.prepareContainer()).toEqual({
      refusal: residueRefusalFor({
        state: "unverified",
        reason: "changed_while_checked",
      }),
    });
    expect(vanishing.refused).toEqual(["token"]);
  });

  it(
    "refuses the run and leaves why when its folder cannot be used",
    needs(unreadableByMode()),
    async () => {
      const warned = watchDiagnostics(folders, "warn");
      const env = await setup();
      await fs(async () => {
        await mkdir(path.dirname(env.place), { recursive: true });
        await chmod(path.dirname(env.place), 0o500);
      });
      expect(await env.prepareContainer()).toEqual({
        refusal: residueRefusalFor({
          state: "unverified",
          reason: "unreadable",
        }),
      });
      expect(warned.seen()).toEqual([
        { event: "login.mount-place-unverified", cause: "EACCES" },
      ]);
    }
  );
});

describe("the login place of a run on this computer", () => {
  it("is not reached through a folder link to the connection's own login", async () => {
    const env = await setup();
    await fs(async () => {
      await mkdir(path.join(env.host, ".gemini"), { recursive: true });
      await symlink(
        path.dirname(env.original),
        path.join(env.host, ".gemini", "antigravity-cli"),
        "junction"
      );
    });
    const failed = await folders.rejection(
      folders.acquire(
        () => env.login.prepare(organizationId, "host"),
        "ends by itself",
        "preparing the login"
      ),
      "FILE_LOGIN_PREPARE"
    );
    expect(failed).toEqual(
      failureOf(LoginPlaceRefusal, { code: "LOGIN_PLACE_NOT_FOLDER" })
    );
    expect(await fs(() => readFile(env.original, "utf8"))).toBe("REAL LOGIN");
  });

  // 폴더가 아니라고 연 뒤 확인하기 전에 그 자리가 사라졌다. 무엇이었는지 모르므로 폴더가 아니라고 하지 않는다.
  it(
    "is said to have changed when it vanishes while it is checked",
    needs("procfs"),
    async () => {
      const env = await setup();
      const place = path.join(env.host, ".gemini", "antigravity-cli");
      await fs(async () => {
        await mkdir(path.dirname(place), { recursive: true });
        await writeFile(place, "not a folder");
      });
      const vanishing: Vanishing = {
        in: realpathSync(path.dirname(place)),
        codes: ["ENOTDIR", "ELOOP"],
        gone: () => rm(place),
        refused: [],
      };
      race.onRefusedOpen = vanishing;
      const failed = await folders.rejection(
        folders.acquire(
          () => env.login.prepare(organizationId, "host"),
          "ends by itself",
          "preparing the login"
        ),
        "FILE_LOGIN_PREPARE"
      );
      expect(failed).toEqual(
        failureOf(LoginPlaceRefusal, { code: "LOGIN_PLACE_CHANGED" })
      );
      expect(vanishing.refused).toEqual(["antigravity-cli"]);
    }
  );
});
