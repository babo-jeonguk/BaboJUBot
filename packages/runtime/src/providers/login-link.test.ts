import { realClock } from "@babojubot/process";
import { only } from "@babojubot/contracts/testing";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { RunRequest } from "@babojubot/contracts";
import { testFolders, needs } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeFakes } from "./fake-programs-support.ts";
import { loginLink } from "./login-link.ts";
import { createAntigravityProvider as unownedAntigravityProvider } from "./antigravity.ts";
import { createCodexProvider as unownedCodexProvider } from "./codex.ts";
import {
  fileLinks,
  insideFolder,
  watchDiagnostics,
  realPlace,
  unwritableByMode,
} from "@babojubot/process/test-support";
import {
  request,
  antigravityCallLimits,
  codexCallLimits,
} from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";
import { connectionFolders } from "./folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 로그인 링크 시험 폴더가 만들어지기까지. */
    LOGIN_LINK_FOLDER: Record<string, never>;
    /** 로그인 링크 시험의 파일 읽기·쓰기·확인. */
    LOGIN_LINK_IO: Record<string, never>;
    /** 맡긴 로그인 링크 연결의 준비 확인이 끝나기까지. */
    LOGIN_LINK_READINESS: Record<string, never>;
  }
}

// 링크를 만들 수 없는 컴퓨터에서는 실행이 연결 폴더로 대신 돈다. 그때도 연결의 로그인 하나를 읽어야 한다.
// 로그인 원본이 이미 로그인 전용 폴더로 옮겨진 뒤(다른 컴퓨터에서 옮긴 제품 폴더, 링크만 사라진 경우)도 같다.

/**
 * 이 폴더(`in`) 안의 링크 만들기를 이 오류 코드로 거절한다(권한 없는 Windows(EPERM)·링크를 모르는 파일 시스템(ENOTSUP·EOPNOTSUPP)).
 * 거절한 자리를 `refused`에 남겨 거절이 실제로 그 시험의 자리에서 났는지 본다.
 */
let refusal: { in: string; code: string; refused: string[] } | undefined;
/** 이 폴더(`in`) 안에서 옮기기(`rename`)와 지우기(`rm`)가 이 오류로 실패한다. */
let linkFailures:
  | {
      in: string;
      rename: Error;
      rm: Error;
      renamed: { from: string; to: string }[];
      removed: string[];
    }
  | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const cannotLink = (code: string) =>
    Object.assign(new Error(`${code}: cannot link`), { code });
  return {
    ...actual,
    // 결함은 불린 순간(대역 몸 안, 기다리기 전) 읽는다.
    rename: (...args: Parameters<typeof actual.rename>) => {
      if (!linkFailures || !insideFolder(linkFailures.in, String(args[0])))
        return actual.rename(...args);
      linkFailures.renamed.push({
        from: String(args[0]),
        to: String(args[1]),
      });
      return Promise.reject(linkFailures.rename);
    },
    rm: (...args: Parameters<typeof actual.rm>) => {
      if (!linkFailures || !insideFolder(linkFailures.in, String(args[0])))
        return actual.rm(...args);
      linkFailures.removed.push(String(args[0]));
      return Promise.reject(linkFailures.rm);
    },
    symlink: (...args: Parameters<typeof actual.symlink>) => {
      if (!refusal || !insideFolder(refusal.in, String(args[1])))
        return actual.symlink(...args);
      // handle을 거친 경로(`/proc/self/fd/<n>/…`)는 시험이 handle을 닫은 뒤에도 볼 수 있게 폴더의 실제 경로로 남긴다.
      const link = String(args[1]);
      refusal.refused.push(realPlace(link));
      return Promise.reject(cannotLink(refusal.code));
    },
  };
});

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
const createCodexProvider = providers.owning(
  unownedCodexProvider,
  codexCallLimits
);
const createAntigravityProvider = providers.owning(
  unownedAntigravityProvider,
  antigravityCallLimits
);
// 시험마다 맨 먼저 맡겨 맨 나중에 놓으므로, 버려진 실행을 멈추고 그 돌아옴을 확인한 뒤에 링크 거절·옮기기 실패를 끈다.
beforeEach(() => {
  folders.own(async () => {
    refusal = undefined;
    linkFailures = undefined;
    vi.restoreAllMocks();
  }, "the file system double's reset");
});
const control = () => ({
  signal: new AbortController().signal,
  emit: async () => {},
});

async function setup() {
  // 제품이 확인한 폴더 handle로 다루는 경로도 이 폴더로 가를 수 있게 실제 경로로 둔다(`insideFolder`).
  const made = await folders.within(
    folders.make("babojubot-login-link-"),
    "LOGIN_LINK_FOLDER"
  );
  const root = await folders.step("LOGIN_LINK_IO", () => realpath(made));
  const requestFor = async (
    organizationId = crypto.randomUUID()
  ): Promise<RunRequest> => {
    const input = request();
    input.identity.organizationId = organizationId;
    input.context.organization.id = organizationId;
    const shared = path.join(
      root,
      "organizations",
      input.identity.organizationId,
      "shared"
    );
    await folders.step("LOGIN_LINK_IO", () =>
      mkdir(shared, { recursive: true })
    );
    return { ...input, workspace: { cwd: shared, organization: shared } };
  };
  return { root, requestFor };
}

function refuseLinks(folder: string, code: string) {
  const armed = { in: folder, code, refused: [] as string[] };
  refusal = armed;
  return armed;
}
/** 처음 거절된 차례다. 제품은 링크를 그 자리의 폴더에 임시 이름으로 먼저 만들므로 폴더로 가린다. */
const refusedFolders = (refused: string[]) => [
  ...new Set(refused.map(path.dirname)),
];

const antigravityToken = (home: string) =>
  path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");

describe.each(["EPERM", "ENOTSUP", "EOPNOTSUPP"])(
  "a machine that refuses links with %s",
  (code) => {
    it("says once for each provider why links are not used", async () => {
      const warn = watchDiagnostics(folders, "warn");
      const { root } = await setup();
      refuseLinks(root, code);
      const label = `Synthetic ${code}`;
      const share = loginLink({
        original: path.join(root, "login", "auth.json"),
        fallback: path.join(root, "connection", "auth.json"),
        label,
        setAside: path.join(root, "set-aside"),
      });
      for (const organization of ["one", "two"])
        expect(
          await folders.within(
            folders.acquire(
              () => share(path.join(root, organization, "auth.json")),
              "ends by itself",
              "the login link"
            ),
            "LOGIN_LINK_IO"
          )
        ).toBe(false);
      expect(warn.seen()).toEqual([
        {
          event: "login.links-unavailable",
          fields: { provider: label },
          cause: code,
        },
      ]);
    });

    it("runs Antigravity with the connection's login that was already moved to the login folder", async () => {
      const env = await setup();
      const connection = path.join(env.root, "providers/antigravity");
      const token = path.join(connection, "login", "antigravity-oauth-token");
      await folders.step("LOGIN_LINK_IO", async () => {
        await mkdir(path.dirname(token), { recursive: true });
        await writeFile(token, '{"synthetic":1}');
      });
      const refused = refuseLinks(env.root, code);
      const provider = createAntigravityProvider({
        dataDir: env.root,
        command: fake("antigravity-simulator.mjs"),
        clock: realClock,
        now: () => new Date(),
      });
      expect(
        await folders.within(
          provider.adapter.checkReadiness(new AbortController().signal),
          "LOGIN_LINK_READINESS"
        )
      ).toEqual({ status: "ready", reason: null });
      const input = await env.requestFor();
      const result = await folders.within(
        provider.adapter.execute(input, control()),
        "PROVIDER_EXECUTE"
      );
      // 이 시험의 도구 주소는 닿지 않아 실행은 실패하지만, 로그인은 보여야 한다.
      expect(result.errorCode).toBeUndefined();
      expect(
        await folders.step("LOGIN_LINK_IO", () =>
          readFile(antigravityToken(connection), "utf8")
        )
      ).toBe('{"synthetic":1}');
      // 거절은 준비 확인과 실행이 연결 자리에, 실행이 그 조직 자리에 링크를 만들려 할 때 났다.
      expect(refusedFolders(refused.refused)).toEqual([
        path.dirname(antigravityToken(connection)),
        path.dirname(
          antigravityToken(
            connectionFolders(env.root, "antigravity").host(
              input.identity.organizationId
            ).path
          )
        ),
      ]);
    });

    it("runs Codex with the connection's login that was already moved to the login folder", async () => {
      const env = await setup();
      const connection = path.join(env.root, "providers/codex");
      const login = path.join(connection, "login", "auth.json");
      const dump = path.join(env.root, "auth.txt");
      const script = path.join(env.root, "read-login.cjs");
      await folders.step("LOGIN_LINK_IO", async () => {
        await mkdir(path.dirname(login), { recursive: true });
        await writeFile(login, '{"synthetic":1}');
        // 받은 CODEX_HOME의 로그인을 남기고 끝나는 프로그램.
        await writeFile(
          script,
          `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(dump)}, (() => { try { return fs.readFileSync(require("node:path").join(process.env.CODEX_HOME, "auth.json"), "utf8"); } catch { return "missing"; } })() + "\\n");`
        );
      });
      const refused = refuseLinks(env.root, code);
      const provider = createCodexProvider({
        dataDir: env.root,
        command: fake.written(script),
        clock: realClock,
        now: () => new Date(),
      });
      const input = await env.requestFor();
      await folders.within(
        provider.adapter.execute(input, control()),
        "PROVIDER_EXECUTE"
      );
      expect(
        (await folders.step("LOGIN_LINK_IO", () => readFile(dump, "utf8")))
          .trim()
          .split("\n")
          .at(-1)
      ).toBe('{"synthetic":1}');
      expect(refusedFolders(refused.refused)).toEqual([
        connection,
        connectionFolders(env.root, "codex").host(input.identity.organizationId)
          .path,
      ]);
    });

    it(
      "is not ready when the login that runs read cannot be rewritten",
      needs(unwritableByMode()),
      async () => {
        const env = await setup();
        const connection = path.join(env.root, "providers/antigravity");
        await folders.step("LOGIN_LINK_IO", async () => {
          await mkdir(path.dirname(antigravityToken(connection)), {
            recursive: true,
          });
          await writeFile(antigravityToken(connection), '{"synthetic":1}');
          await chmod(antigravityToken(connection), 0o400);
        });
        const refused = refuseLinks(env.root, code);
        expect(
          await folders.within(
            createAntigravityProvider({
              dataDir: env.root,
              command: fake("antigravity-simulator.mjs"),
              clock: realClock,
              now: () => new Date(),
            }).adapter.checkReadiness(new AbortController().signal),
            "LOGIN_LINK_READINESS"
          )
        ).toEqual({ status: "not_ready", reason: "check_failed" });
        expect(refused.refused.map(path.dirname)).toEqual([
          path.dirname(antigravityToken(connection)),
        ]);
      }
    );
  }
);

// 격리 실행의 에이전트는 조직 제품 폴더에 쓸 수 있다. 거기 남은 파일을 나중에 이 컴퓨터의 실행이 연결의 로그인으로 가져가면
// 컨테이너가 연결의 로그인을 바꿔 놓을 수 있다(실행 결과를 원본으로 되가져오지 않는다).
describe("a file left at an organization's login place", () => {
  it.each([
    ["Codex", "codex", ["auth.json"], "auth.json"],
    [
      "Antigravity",
      "antigravity",
      [".gemini", "antigravity-cli", "antigravity-oauth-token"],
      "antigravity-oauth-token",
    ],
  ] as const)(
    "is never taken as the %s connection's login: a run on this machine sets it aside in the connection folder and links the organization to the original",
    async (name, id, place, original) => {
      const env = await setup();
      const connection = path.join(env.root, "providers", id);
      const login = path.join(connection, "login", original);
      const input = await env.requestFor();
      const organization = connectionFolders(env.root, id).host(
        input.identity.organizationId
      ).path;
      const planted = path.join(organization, ...place);
      await folders.step("LOGIN_LINK_IO", async () => {
        await mkdir(path.dirname(login), { recursive: true });
        await writeFile(login, '{"real":1}');
        await mkdir(path.dirname(planted), { recursive: true });
        await writeFile(planted, '{"planted":1}');
      });
      const provider =
        name === "Codex"
          ? createCodexProvider({
              dataDir: env.root,
              command: [process.execPath, "-e", ""],
              clock: realClock,
              now: () => new Date(),
            })
          : createAntigravityProvider({
              dataDir: env.root,
              command: fake("antigravity-simulator.mjs"),
              clock: realClock,
              now: () => new Date(),
            });
      await folders.within(
        provider.adapter.execute(input, control()),
        "PROVIDER_EXECUTE"
      );
      expect(
        await folders.step("LOGIN_LINK_IO", () => readFile(login, "utf8"))
      ).toBe('{"real":1}');
      expect(await folders.step("LOGIN_LINK_IO", () => readlink(planted))).toBe(
        login
      );
      // 치운 파일은 컨테이너에 넣는 조직 제품 폴더가 아니라 이 컴퓨터만 쓰는 연결 폴더에 둔다.
      const setAside = await folders.rejection(
        folders.acquire(
          () => readFile(`${planted}.set-aside`, "utf8"),
          "ends by itself",
          "the set-aside file"
        ),
        "LOGIN_LINK_IO"
      );
      expect(setAside).toMatchObject({
        code: "ENOENT",
        path: `${planted}.set-aside`,
      });
      const kept = path.join(connection, "set-aside");
      const file = only(
        await folders.step("LOGIN_LINK_IO", () => readdir(kept)),
        "the file set aside"
      );
      expect(
        await folders.step("LOGIN_LINK_IO", () =>
          readFile(path.join(kept, file), "utf8")
        )
      ).toBe('{"planted":1}');
    }
  );

  it("is still taken from the connection's own folder, where only this machine writes", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/codex");
    // 로그인 전용 폴더가 생기기 전의 판은 연결 폴더에 로그인을 두었다.
    await folders.step("LOGIN_LINK_IO", async () => {
      await mkdir(connection, { recursive: true });
      await writeFile(path.join(connection, "auth.json"), '{"older":1}');
    });
    const provider = createCodexProvider({
      dataDir: env.root,
      command: [process.execPath, "-e", ""],
      clock: realClock,
      now: () => new Date(),
    });
    await folders.within(
      provider.adapter.execute(await env.requestFor(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(
      await folders.step("LOGIN_LINK_IO", () =>
        readFile(path.join(connection, "login", "auth.json"), "utf8")
      )
    ).toBe('{"older":1}');
  });
});

// 링크로 같이 쓰던 컴퓨터가 링크를 더 만들 수 없게 된 장면(권한이 바뀐 Windows, 링크를 모르는 저장소로 옮긴 제품 폴더 등).
// 이미 있는 링크와 대신 실행이 섞이면 조직마다 다른 로그인을 읽거나 원본이 사라진 링크를 읽는다.
describe("a machine that stops being able to create links", () => {
  const codexReader = async (root: string) => {
    const dump = path.join(root, "auth.txt");
    const script = path.join(root, "read-login.cjs");
    await folders.step("LOGIN_LINK_IO", () =>
      writeFile(
        script,
        `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(dump)}, (() => { try { return fs.readFileSync(require("node:path").join(process.env.CODEX_HOME, "auth.json"), "utf8"); } catch { return "missing"; } })() + "\\n");`
      )
    );
    const last = async () =>
      (await folders.step("LOGIN_LINK_IO", () => readFile(dump, "utf8")))
        .trim()
        .split("\n")
        .at(-1);
    return { command: fake.written(script), last };
  };

  it("keeps every Antigravity organization on the one login, including those that already had a link", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/antigravity");
    await folders.step("LOGIN_LINK_IO", async () => {
      await mkdir(path.dirname(antigravityToken(connection)), {
        recursive: true,
      });
      await writeFile(antigravityToken(connection), '{"synthetic":1}');
    });
    const provider = createAntigravityProvider({
      dataDir: env.root,
      command: fake("antigravity-simulator.mjs"),
      clock: realClock,
      now: () => new Date(),
    });
    const a = crypto.randomUUID(),
      b = crypto.randomUUID();
    // 링크를 만들 수 있을 때 조직 A가 먼저 돌아 링크가 생겼다.
    await folders.within(
      provider.adapter.execute(await env.requestFor(a), control()),
      "PROVIDER_EXECUTE"
    );
    const refused = refuseLinks(env.root, "EPERM");
    const signal = new AbortController().signal;
    for (const organizationId of [b, a]) {
      const result = await folders.within(
        provider.adapter.execute(
          await env.requestFor(organizationId),
          control()
        ),
        "PROVIDER_EXECUTE"
      );
      expect(result.errorCode).toBeUndefined();
    }
    expect(
      await folders.within(
        provider.adapter.checkReadiness(signal),
        "LOGIN_LINK_READINESS"
      )
    ).toEqual({
      status: "ready",
      reason: null,
    });
    const organization = (id: string) =>
      path.dirname(
        antigravityToken(
          connectionFolders(env.root, "antigravity").host(id).path
        )
      );
    expect(refusedFolders(refused.refused)).toEqual([
      path.dirname(antigravityToken(connection)),
      organization(b),
      organization(a),
    ]);
    // 다시 링크를 만들 수 있게 되어도 두 조직 모두 같은 로그인을 읽는다.
    refusal = undefined;
    for (const organizationId of [a, b]) {
      const result = await folders.within(
        provider.adapter.execute(
          await env.requestFor(organizationId),
          control()
        ),
        "PROVIDER_EXECUTE"
      );
      expect(result.errorCode).toBeUndefined();
    }
  });

  it("runs a Codex organization that already had a link with the login this machine wrote, not an older one", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/codex");
    await folders.step("LOGIN_LINK_IO", async () => {
      await mkdir(connection, { recursive: true });
      await writeFile(path.join(connection, "auth.json"), '{"old":1}');
    });
    const reader = await codexReader(env.root);
    const provider = createCodexProvider({
      dataDir: env.root,
      command: reader.command,
      clock: realClock,
      now: () => new Date(),
    });
    const a = crypto.randomUUID();
    await folders.within(
      provider.adapter.execute(await env.requestFor(a), control()),
      "PROVIDER_EXECUTE"
    );
    expect(await reader.last()).toBe('{"old":1}');
    const refused = refuseLinks(env.root, "EPERM");
    // 링크를 만들 수 없는 컴퓨터에서 다시 로그인하면 연결 폴더에 보통 파일로 남는다. 이것이 가장 최근 로그인이다.
    await folders.step("LOGIN_LINK_IO", async () => {
      await rm(path.join(connection, "auth.json"));
      await writeFile(path.join(connection, "auth.json"), '{"new":1}');
    });
    await folders.within(
      provider.adapter.execute(await env.requestFor(a), control()),
      "PROVIDER_EXECUTE"
    );
    expect(await reader.last()).toBe('{"new":1}');
    const other = await env.requestFor();
    await folders.within(
      provider.adapter.execute(other, control()),
      "PROVIDER_EXECUTE"
    );
    expect(await reader.last()).toBe('{"new":1}');
    const organization = (id: string) =>
      connectionFolders(env.root, "codex").host(id).path;
    expect(refusedFolders(refused.refused)).toEqual([
      connection,
      organization(a),
      organization(other.identity.organizationId),
    ]);
    // 다시 링크를 만들 수 있게 되면 가장 최근 로그인이 원본이 되어 모든 조직이 그것을 읽는다.
    refusal = undefined;
    await folders.within(
      provider.adapter.execute(await env.requestFor(a), control()),
      "PROVIDER_EXECUTE"
    );
    expect(await reader.last()).toBe('{"new":1}');
  });
});

it(
  "throws the failure to place the link, not the failure to remove the temporary link",
  needs(fileLinks()),
  async () => {
    const warn = watchDiagnostics(folders, "warn");
    const made = await folders.within(
      folders.make("babojubot-login-link-"),
      "LOGIN_LINK_FOLDER"
    );
    const root = await folders.step("LOGIN_LINK_IO", () => realpath(made));
    const original = path.join(root, "login", "auth.json");
    await folders.step("LOGIN_LINK_IO", async () => {
      await mkdir(path.dirname(original), { recursive: true });
      await writeFile(original, "{}");
    });
    const share = loginLink({
      original,
      fallback: path.join(root, "connection", "auth.json"),
      label: "Synthetic",
      setAside: path.join(root, "set-aside"),
    });
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    const at = path.join(root, "organization", "auth.json");
    const failing = {
      in: path.dirname(at),
      rename: busy,
      rm: Object.assign(new Error("io"), { code: "EIO" }),
      renamed: [] as { from: string; to: string }[],
      removed: [] as string[],
    };
    linkFailures = failing;
    const reason = await folders.rejection(
      folders.acquire(() => share(at), "ends by itself", "the login link"),
      "LOGIN_LINK_IO"
    );
    expect(reason).toBe(busy);
    expect(warn.seen()).toEqual([
      { event: "login.temporary-link-kept", cause: "EIO" },
    ]);
    // 옮기기는 그 자리로 옮기는 하나에서 실패했고, 지우기는 그때 옮기려던 임시 링크에서 실패했다.
    expect(failing.renamed.map(({ to }) => to)).toEqual([at]);
    expect(failing.removed).toEqual(failing.renamed.map(({ from }) => from));
  }
);
