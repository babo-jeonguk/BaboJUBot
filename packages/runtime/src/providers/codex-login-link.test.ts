import { realClock } from "@babojubot/process";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  hasErrorCode,
  orIfMissing,
  type RunRequest,
} from "@babojubot/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { environmentSchema, jsonLines } from "../testing.ts";
import { createCodexProvider as unownedCodexProvider } from "./codex.ts";
import { loginLink } from "./login-link.ts";
import { runtimeFakes } from "./fake-programs-support.ts";
import { request, codexCallLimits } from "./test-support.ts";
import { testFolders } from "@babojubot/process/testing";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { providerOwnership } from "./test-folders.ts";
import { insideFolder, realPlace } from "@babojubot/process/test-support";
import { connectionFolders } from "./folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Codex 로그인 시험 폴더가 만들어지기까지. */
    CODEX_LOGIN_LINK_FOLDER: Record<string, never>;
    /** Codex 로그인 시험의 파일 읽기·쓰기·경로 확인. */
    CODEX_LOGIN_LINK_IO: Record<string, never>;
    /** 원본 로그인을 옮기는 첫 rename에 닿기까지. */
    CODEX_LOGIN_LINK_RENAME: Record<string, never>;
    /** 맡긴 로그인 링크 호출이 끝나기까지. */
    CODEX_LOGIN_LINK_CALL: Record<string, never>;
    /** 맡긴 제공자 준비 확인이 답하기까지. */
    PROVIDER_READINESS: Record<string, never>;
  }
}

// Codex 로그인 하나를 연결의 모든 조직이 링크로 같이 쓴다.

/**
 * 이 폴더(`in`, 그 시험의 폴더) 안의 링크 만들기를 권한 없는 Windows·링크를 모르는 파일 시스템처럼 거절한다.
 * `refused`는 거절이 실제로 그 시험의 자리에서 났는지 보려고 남긴다.
 */
let refusal: { in: string; refused: string[] } | undefined;
// 원본 로그인을 옮기는 rename 하나를 그 시험의 소유자 gate로 붙잡아 둔다(본문이 열지 못하고 실패해도 정리의 첫 동기 단계가 연다).
// 링크를 임시 이름에서 제자리로 옮기는 rename은 세지 않는다.
let gatedOriginal: string | undefined;
let heldOriginalRename:
  Pick<ReturnType<typeof folders.gate>, "wait"> | undefined;
let originalRenameArrived: (() => void) | undefined;
let originalRenames = 0;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const notPermitted = () =>
    Object.assign(new Error("EPERM: operation not permitted"), {
      code: "EPERM",
    });
  return {
    ...actual,
    symlink: (...args: Parameters<typeof actual.symlink>) => {
      // 결함은 불린 순간(대역 몸 안, 기다리기 전) 읽는다.
      if (!refusal || !insideFolder(refusal.in, String(args[1])))
        return actual.symlink(...args);
      // handle을 거친 경로(`/proc/self/fd/<n>/…`)는 시험이 handle을 닫은 뒤에도 볼 수 있게 폴더의 실제 경로로 남긴다.
      const link = String(args[1]);
      refusal.refused.push(realPlace(link));
      return Promise.reject(notPermitted());
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      if (gatedOriginal && String(args[1]) === gatedOriginal) {
        originalRenames += 1;
        if (originalRenames === 1) originalRenameArrived?.();
        // 붙잡힌 rename은 gate가 열리기를 기다린다. 멈춤 신호는 받지 않는다: gate는 정리의 첫 동기 단계에서 열린다.
        if (heldOriginalRename)
          return heldOriginalRename
            .wait(neverAborted)
            .then(() => actual.rename(...args));
      }
      return actual.rename(...args);
    },
  };
});

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
beforeEach(() => {
  folders.restore(() => {
    refusal = undefined;
    gatedOriginal = undefined;
    heldOriginalRename = undefined;
    originalRenameArrived = undefined;
    originalRenames = 0;
  }, "the codex login link double reset");
});
const providers = providerOwnership(folders);
const createCodexProvider = providers.owning(
  unownedCodexProvider,
  codexCallLimits
);
const control = () => ({
  signal: new AbortController().signal,
  emit: async () => {},
});

async function setup() {
  // 제품이 확인한 폴더 handle로 다루는 경로도 이 폴더로 가를 수 있게 실제 경로로 둔다(`insideFolder`).
  const created = await folders.within(
    folders.make("babojubot-codex-login-"),
    "CODEX_LOGIN_LINK_FOLDER"
  );
  const root = await folders.step("CODEX_LOGIN_LINK_IO", () =>
    realpath(created)
  );
  const dump = path.join(root, "env.jsonl");
  const script = path.join(root, "dump-env.cjs");
  const connection = path.join(root, "providers/codex");
  // 받은 환경을 한 줄로 남기고 끝나는 프로그램. 실행은 실패하지만 어느 폴더로 띄웠는지는 남는다.
  await folders.step("CODEX_LOGIN_LINK_IO", async () => {
    await writeFile(
      script,
      `require("node:fs").appendFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env) + "\\n");`
    );
    await mkdir(connection, { recursive: true });
    // 연결 폴더에 바로 있는 로그인(로그인 명령이 쓴 파일, 예전 판의 로그인).
    await writeFile(path.join(connection, "auth.json"), '{"synthetic":1}');
  });
  const provider = createCodexProvider({
    dataDir: root,
    command: fake.written(script),
    clock: realClock,
    now: () => new Date(),
  });
  const requestFor = async (organizationId: string): Promise<RunRequest> => {
    const input = request();
    input.identity.organizationId = organizationId;
    input.context.organization.id = organizationId;
    const shared = path.join(root, "organizations", organizationId, "shared");
    await folders.step("CODEX_LOGIN_LINK_IO", () =>
      mkdir(shared, { recursive: true })
    );
    return { ...input, workspace: { cwd: shared, organization: shared } };
  };
  // 프로그램이 돌기 전에는 파일이 없다.
  const dumps = async (): Promise<NodeJS.ProcessEnv[]> =>
    folders.step("CODEX_LOGIN_LINK_IO", async () =>
      jsonLines(
        await orIfMissing(
          () => readFile(dump, "utf8"),
          hasErrorCode("ENOENT"),
          ""
        ),
        environmentSchema
      )
    );
  return { root, connection, provider, requestFor, dumps };
}

describe("Codex login link", () => {
  it("leaves the login in the connection folder when this machine cannot create file links", async () => {
    const env = await setup();
    const refused = { in: env.root, refused: [] as string[] };
    refusal = refused;
    await folders.within(
      env.provider.adapter.checkReadiness(new AbortController().signal),
      "PROVIDER_READINESS"
    );
    const input = await env.requestFor(crypto.randomUUID());
    await folders.within(
      env.provider.adapter.execute(input, control()),
      "PROVIDER_EXECUTE"
    );
    // 링크 없이 도는 실행은 연결 폴더를 쓰므로 로그인도 그 자리에 그대로 있어야 한다.
    const login = path.join(env.connection, "auth.json");
    const [isFile, contents] = await folders.step(
      "CODEX_LOGIN_LINK_IO",
      async () => [(await lstat(login)).isFile(), await readFile(login, "utf8")]
    );
    expect(isFile).toBe(true);
    expect(contents).toBe('{"synthetic":1}');
    const absent = await folders.step("CODEX_LOGIN_LINK_IO", () =>
      lstat(path.join(env.connection, "login", "auth.json")).then(
        () => undefined,
        (error: NodeJS.ErrnoException) => ({
          code: error.code,
          path: error.path,
        })
      )
    );
    expect(absent).toEqual({
      code: "ENOENT",
      path: path.join(env.connection, "login", "auth.json"),
    });
    const dumped = await env.dumps();
    expect(dumped.length).toBeGreaterThan(0);
    for (const one of dumped) expect(one.CODEX_HOME).toBe(env.connection);
    // 제품은 링크를 그 자리의 폴더에 임시 이름으로 먼저 만들므로, 거절된 자리는 대역이 받은 경로의 폴더로 견준다.
    expect([...new Set(refused.refused.map(path.dirname))]).toEqual([
      env.connection,
      connectionFolders(env.root, "codex").host(input.identity.organizationId)
        .path,
    ]);
  });

  it("moves the connection's login once when several organizations start together", async () => {
    const env = await setup();
    const organizations = [1, 2, 3].map(() => crypto.randomUUID());
    const requests = await Promise.all(organizations.map(env.requestFor));
    // 함께 기다리므로 러너는 둘 가운데 긴 상한 하나로 센다.
    const [readiness, executions] = await Promise.all([
      Promise.all(
        Array.from({ length: 4 }, () =>
          folders.within(
            env.provider.adapter.checkReadiness(new AbortController().signal),
            "PROVIDER_READINESS"
          )
        )
      ),
      Promise.all(
        requests.map((input) =>
          folders.within(
            env.provider.adapter.execute(input, control()),
            "PROVIDER_EXECUTE"
          )
        )
      ),
    ]);
    expect(readiness).toEqual(
      Array.from({ length: 4 }, () => ({
        status: "unknown",
        reason: "credentials_unverified",
      }))
    );
    expect(executions).toHaveLength(requests.length);
    for (const execution of executions) {
      expect(execution).toMatchObject({
        stopReason: "failed",
        summary: null,
        usage: null,
        nextSession: null,
      });
      expect(execution.errorCode ?? null).toBeNull();
      expect(typeof execution.error).toBe("string");
    }
    expect((await env.dumps()).length).toBeGreaterThan(0);
    const original = path.join(env.connection, "login", "auth.json");
    const [originalFile, originalContents] = await folders.step(
      "CODEX_LOGIN_LINK_IO",
      async () => [
        (await lstat(original)).isFile(),
        await readFile(original, "utf8"),
      ]
    );
    expect(originalFile).toBe(true);
    expect(originalContents).toBe('{"synthetic":1}');
    for (const at of [
      path.join(env.connection, "auth.json"),
      ...organizations.map((organizationId) =>
        path.join(
          connectionFolders(env.root, "codex").host(organizationId).path,
          "auth.json"
        )
      ),
    ]) {
      const [target, content] = await folders.step(
        "CODEX_LOGIN_LINK_IO",
        async () => [await readlink(at), await readFile(at, "utf8")]
      );
      expect({ at, target, content }).toEqual({
        at,
        target: original,
        content: '{"synthetic":1}',
      });
    }
  });

  it("serializes concurrent link calls for one login at the original migration", async () => {
    // 제품이 확인한 폴더 handle로 다루는 경로도 이 폴더로 가를 수 있게 실제 경로로 둔다(`insideFolder`).
    const created = await folders.within(
      folders.make("babojubot-codex-login-"),
      "CODEX_LOGIN_LINK_FOLDER"
    );
    const root = await folders.step("CODEX_LOGIN_LINK_IO", () =>
      realpath(created)
    );
    const connection = path.join(root, "providers/codex");
    const original = path.join(connection, "login", "auth.json");
    const fallback = path.join(connection, "auth.json");
    const linkAt = (name: string) =>
      path.join(connection, "links", name, "auth.json");
    const links = [linkAt("one"), linkAt("two"), linkAt("three")] as const;
    await folders.step("CODEX_LOGIN_LINK_IO", async () => {
      await mkdir(connection, { recursive: true });
      await writeFile(fallback, '{"synthetic":1}');
    });
    // 제품처럼 연결 폴더의 set-aside에 치운 로그인을 둔다(codex.ts).
    const setAside = path.join(connection, "set-aside");
    const share = loginLink({ original, fallback, label: "Codex", setAside });
    // 같은 원본에 대한 별도의 loginLink 클로저도 같은 차례를 지켜야 한다.
    const otherShare = loginLink({
      original,
      fallback,
      label: "Codex",
      setAside,
    });

    originalRenames = 0;
    gatedOriginal = original;
    const held = folders.gate();
    heldOriginalRename = held;
    const arrived = folders.signal();
    originalRenameArrived = arrived.fire;
    let completed = 0;
    // 링크 호출은 본문이 시작하는 일이라 이 시험의 소유자가 얻는다: 본문이 결과를 받기 전에 실패해도 정리가 gate를 연 뒤 그 끝을 확인한다.
    const results = awaitedLater(
      Promise.all(
        [
          () => share(fallback),
          () => otherShare(links[0]),
          () => share(links[1]),
          () => otherShare(links[2]),
        ].map((call) =>
          folders.step("CODEX_LOGIN_LINK_CALL", async () => {
            const value = await call();
            completed += 1;
            return value;
          })
        )
      )
    );
    // 첫 호출이 원본 로그인을 옮기는 rename에 들어갔다. 그동안 다른 호출은 그 rename에 들어오지 못한다.
    await folders.wait(arrived.arrived, "CODEX_LOGIN_LINK_RENAME", {
      unless: folders.observe(
        results,
        "the link calls ended before the original rename"
      ),
    });
    expect(originalRenames).toBe(1);
    expect(completed).toBe(0);
    held.open();
    expect(await results).toEqual([true, true, true, true]);
    expect(completed).toBe(4);
    expect(originalRenames).toBe(1);
    const [originalFile, originalContents] = await folders.step(
      "CODEX_LOGIN_LINK_IO",
      async () => [
        (await lstat(original)).isFile(),
        await readFile(original, "utf8"),
      ]
    );
    expect(originalFile).toBe(true);
    expect(originalContents).toBe('{"synthetic":1}');
    for (const at of [fallback, ...links]) {
      const [target, content] = await folders.step(
        "CODEX_LOGIN_LINK_IO",
        async () => [await readlink(at), await readFile(at, "utf8")]
      );
      expect({ at, target, content }).toEqual({
        at,
        target: original,
        content: '{"synthetic":1}',
      });
    }
  });
});
